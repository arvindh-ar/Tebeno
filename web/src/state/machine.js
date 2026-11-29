/**
 * The conversation state machine.
 *
 * This is where the SRS's failure handling actually lives: FR-11 echo,
 * FR-13 lastSpokenText, FR-16 repeat-never-overwrites, FR-17 silence,
 * FR-18 low confidence, FR-19 cancel, FR-20 two-strikes, FR-21 wrong
 * language, FR-22 interrupts, FR-25/26 confirmation.
 *
 * States: idle -> listening -> thinking -> answering -> idle
 */
import { recordUtterance, recorderSupported } from '../voice/recorder.js';
import { listenOnce, webSpeechSupported } from '../voice/webSpeech.js';
import { speak, stopSpeaking, canSpeakLang } from '../voice/tts.js';
import { chimeListening, chimeStopped, chimeAlert, chimeConfirm, BT_SWITCH_DELAY_MS } from '../voice/chime.js';
import { matchIntent, isCancel, isConfirm, detectScript, segmentByScript, readbackText, CONFIDENCE_THRESHOLD } from '../intent/localMatcher.js';
import * as api from '../api.js';
import * as trip from './tripContext.js';
import { logInteraction } from '../telemetry/log.js';

export const STATES = {
  IDLE: 'idle',
  LISTENING: 'listening',
  THINKING: 'thinking',
  ANSWERING: 'answering',
};

/** FR-20: after this many consecutive failures, stop asking the rider to repeat. */
const MAX_CONSECUTIVE_FAILURES = 2;

/**
 * How many dismissals in a row before the app stops reopening the microphone.
 * Same spirit as MAX_CONSECUTIVE_FAILURES: after two strikes, stop asking.
 * Here the helpful thing is silence, not a spoken turn - the rider is actively
 * telling us to go away.
 */
const MAX_DISMISSALS = 2;

export function createMachine(deps = {}) {
  // deps supplies live values the machine must read fresh each turn:
  //   getContext()   -> { position, progressM, progressS, home, drop, speedKmh, mode }
  //   getVocabulary() -> string[]   (FR-09 custom vocabulary)
  //   getLanguages() -> { primary:'en-IN', secondary:'ta-IN' }
  //   onState(state), onTranscript(text), onLevel(rms), onError(msg)

  let state = STATES.IDLE;

  // FR-13: every successful answer is stored here. FR-16: repeat must never
  // overwrite it, which is why only storeAnswer() writes to it.
  let lastSpokenText = '';
  let consecutiveFailures = 0;

  // FR-26: a state-changing action waits here for an explicit yes.
  let pendingAction = null;

  /**
   * Readback confirmation. When enabled, a question is NOT answered until the
   * rider confirms we heard it right: we speak the transcript back, listen,
   * and only then run the tool. This holds the question while we wait.
   *
   * It is deliberately separate from `pendingAction`: that one guards an
   * action that would CHANGE something (a reroute), while this one guards
   * whether we understood at all. They can never both be live - a readback is
   * resolved before any tool runs, and only a tool can raise a pendingAction.
   */
  let pendingReadback = null;
  /**
   * Consecutive dismissals (a cancel, or a readback the rider would not
   * confirm). Both paths used to reopen the microphone unconditionally, so a
   * rider repeating "never mind" or "no" was answered with "Okay, ask again"
   * forever - and because neither path counts as a failure, FR-20's two-strike
   * rule never fired. After MAX_DISMISSALS the app goes quiet instead.
   */
  let consecutiveDismissals = 0;

  /** How many times we have re-prompted for a yes/no on the current readback. */
  let readbackPrompts = 0;

  /**
   * When to read a question back before answering it.
   *
   *   'off'     never. The FR-11 echo in the answer still states what was
   *             understood, so nothing is silently guessed.
   *   'unsure'  only when the local matcher is NOT confident - the default,
   *             and the only setting a rider should ever be on. A phrase the
   *             matcher knows is answered straight away.
   *   'always'  every question, no matter how clear. Kept because the
   *             confirmation flow is otherwise impossible to demonstrate on
   *             purpose: you would have to invent a phrase the matcher
   *             happens to miss. Judges and TESTS.txt use this.
   *
   * 'always' used to be the only behaviour, and it is what riders objected
   * to: it asked for a yes/no on every single turn and roughly tripled the
   * time to an answer.
   *
   * A boolean from an older stored setting still works - true means 'unsure'.
   */
  const confirmMode = () => {
    const v = deps.getConfirmTranscript?.();
    if (v === 'always' || v === 'unsure' || v === 'off') return v;
    return v ? 'unsure' : 'off';
  };

  let abort = null;
  let sttEngine = 'gemini';

  /**
   * Whether Gemini speech-to-text is usable THIS SESSION.
   *
   * This exists because the two engines capture audio in completely different
   * ways, and the choice has to be made BEFORE the microphone opens:
   *
   *   Gemini    we record a clip with MediaRecorder, then upload it.
   *   Web Speech  recognises LIVE audio and cannot be handed a stored clip.
   *
   * The old flow recorded first and only fell back to Web Speech after the
   * upload failed - which opened the microphone a SECOND time, during the
   * "Thinking" state, and threw the rider's actual question away. On screen
   * the app said it was transcribing while it was in fact listening, and the
   * only words that counted were the ones spoken after the label said it had
   * stopped listening. That is the desync this latch removes.
   *
   * Seeded from /health (no key = never try Gemini) and latched off after a
   * failure, so a session pays the cost of discovering this at most once.
   */
  let geminiSttOk = true;
  const geminiSttUsable = () =>
    geminiSttOk &&
    deps.getGeminiAvailable?.() !== false &&
    // deps.recordUtterance is the test seam. If one is injected, a recorder
    // exists by definition - checking the real MediaRecorder here would send
    // every test down the Web Speech branch and quietly stop exercising the
    // seam at all.
    (Boolean(deps.recordUtterance) || recorderSupported());

  const setState = (s) => {
    state = s;
    deps.onState?.(s);
  };

  const storeAnswer = (text) => {
    consecutiveDismissals = 0; // a real answer ends a run of dismissals
    lastSpokenText = text;
    consecutiveFailures = 0; // FR-13
  };

  /**
   * Did the rider mean yes, no, or neither?
   *
   * Hybrid, for the same reason intent routing is hybrid (FR-10): the word
   * list answers the common cases instantly and offline, and anything it
   * cannot decide goes to the model.
   *
   * A list on its own was the bug here. Riders confirm with "aama", "seri",
   * "haan", "theek hai", "houdu", "correct", "right right", and refuse with
   * "illa", "nahi", "alla", "adhu illa", "wrong" - across five languages and
   * however the transcriber chose to spell them that day. No list covers
   * that, and a list long enough to try starts eating real questions.
   *
   * Returns 'unclear' rather than guessing. Acting on a guessed yes is the
   * exact failure FR-26 exists to prevent, so an unclear reply must never
   * become a confirmation.
   *
   * @returns {Promise<'yes'|'no'|'unclear'>}
   */
  async function yesNo(transcript) {
    const text = String(transcript || '').trim();
    if (!text) return 'unclear';

    // Fast path: no network, microseconds. Covers "yes", "no", "aama",
    // "illa" and the rest of the list in phrases.js.
    if (isConfirm(text)) return 'yes';
    if (isCancel(text)) return 'no';

    // Ambiguous - ask the model. A failure here degrades to 'unclear', which
    // re-prompts; it never degrades to 'yes'.
    try {
      const r = await api.confirmYesNo(text, { signal: abort?.signal });
      const a = r?.answer;
      return a === 'yes' || a === 'no' ? a : 'unclear';
    } catch {
      return 'unclear';
    }
  }

  /** Speak an answer and settle back to idle. */
  async function say(text, { store = true, lang } = {}) {
    setState(STATES.ANSWERING);
    if (store) storeAnswer(text);
    await speak(text, { lang: lang || deps.getLanguages?.().primary || 'en-IN' });
    setState(STATES.IDLE);
  }

  /**
   * FR-22 / NFR-02: a safety alert interrupts any answer immediately and
   * updates lastSpokenText, so "repeat" afterwards repeats the ALERT.
   */
  async function interrupt(alertText) {
    stopSpeaking();
    chimeAlert();
    abort?.abort();
    logInteraction({
      trigger: 'alert',
      mode: deps.getContext?.().mode,
      speedKmh: deps.getContext?.().speedKmh,
      spokenText: alertText,
      interruptedBy: 'safety_alert',
      matchedTool: 'safety_alert',
      matchMethod: 'direct',
    });
    await say(alertText);
  }

  /**
   * Proactive guidance: the app speaking without being asked.
   *
   * Distinct from interrupt(), which is a safety alert and outranks
   * everything. This is a turn call or a flyover note, which is useful but
   * never worth talking over the rider.
   *
   * The refusal rules are the whole value of this function:
   *   THINKING / ANSWERING  refuse. The rider asked a question and is owed
   *                         that answer; cutting it off to narrate a turn
   *                         trades something they wanted for something they
   *                         did not ask for.
   *   LISTENING             pre-empt, but only with the microphone open for a
   *                         new question. A readback or a pending action is a
   *                         question we asked THEM, and abandoning it would
   *                         lose their half-given consent (FR-26).
   *
   * Returns true only if the line was actually spoken, so the caller knows
   * whether to retire the announcement or offer it again.
   */
  async function announce(text, { kind = 'guidance' } = {}) {
    if (!String(text || '').trim()) return false;
    if (state === STATES.THINKING || state === STATES.ANSWERING) return false;
    if (state === STATES.LISTENING) {
      if (pendingReadback || pendingAction) return false;
      // Close the microphone we opened for a question that has not arrived.
      abort?.abort();
    }

    const ctx = deps.getContext?.() || {};
    logInteraction({
      trigger: 'proactive',
      mode: ctx.mode,
      speedKmh: ctx.speedKmh,
      spokenText: text,
      matchedTool: kind,
      matchMethod: 'guidance',
    });

    // Stored like any other answer, so "repeat" right after a turn call
    // repeats the turn call (FR-13, FR-16).
    await say(text);
    return true;
  }

  /** FR-19: stop at once, reopen listening. */
  async function cancel() {
    stopSpeaking();
    abort?.abort();
    pendingAction = null;
    pendingReadback = null;
    consecutiveDismissals += 1;

    // Reopening the mic after every cancel is a loop the rider cannot leave by
    // speaking: every escape phrase is itself a cancel. Stop offering.
    if (consecutiveDismissals >= MAX_DISMISSALS) {
      consecutiveDismissals = 0;
      await speak('Okay. Tap when you need me.', { lang: deps.getLanguages?.().primary });
      setState(STATES.IDLE);
      return undefined;
    }

    await speak('Okay, ask again', { lang: deps.getLanguages?.().primary });
    setState(STATES.IDLE);
    return start({ trigger: 'cancel-reopen' });
  }

  /**
   * FR-20: after two consecutive failures, stop asking the rider to repeat.
   * Speak the next turn instead, unprompted - no screen tap needed - and
   * reset the counter.
   *
   * WHY THE NEXT TURN, AND NOT SOMETHING ELSE
   * -----------------------------------------
   * We do not know what was asked - that is the whole situation - so this is
   * a guess. It is not an arbitrary one, for three reasons.
   *
   * 1. It is the question riders ask most. The next turn is asked at every
   *    junction; fare, ETA and distance-from-home are asked once or twice in
   *    a whole trip. On frequency alone it is the best single guess.
   *
   * 2. The cost of guessing wrong is lopsided. Every other answer keeps: the
   *    fare, the ETA, the clock and the distance home are all still true in
   *    thirty seconds, and still true once the rider has pulled over. A turn
   *    expires in metres. Guess "turn" when they wanted the fare and they
   *    lose three seconds of audio and ask again at the next light. Guess
   *    "fare" - or say nothing - when they wanted the turn and they miss it,
   *    then make a late lane change to recover, which is the specific
   *    dangerous act this product exists to remove.
   *
   * 3. It is the only one of the six that is useful UNASKED. An unprompted
   *    fare is noise; an unprompted turn instruction is what any turn-by-turn
   *    navigator would have said anyway. So the fallback degrades the app to
   *    an ordinary navigator rather than to a broken assistant.
   *
   * The reply is prefixed "Didn't catch that." precisely so it cannot be
   * mistaken for an answer to the question that was actually asked. The rider
   * hears that it failed, and hears something useful in the same breath. The
   * counter then resets, so asking again immediately costs nothing.
   *
   * Known limitation: if the rider really did ask about the fare, this is a
   * non-sequitur and the app cannot tell. Trip context (FR-27) holds the last
   * six exchanges, so a smarter fallback could lean on the topic already
   * under discussion. Not built - see README, "Known gaps".
   */
  async function giveUpAndHelp(t0) {
    const ctx = deps.getContext?.() || {};
    let next = 'Next: keep going straight';
    try {
      const r = await api.resolveIntent({
        tool: 'get_next_maneuver_details',
        args: { aspect: 'turn' },
        context: ctx,
      });
      if (r.spokenText) next = r.spokenText;
    } catch { /* fall through to the generic line */ }

    const text = `Didn't catch that. ${next}`;
    logInteraction({
      trigger: 'auto', mode: ctx.mode, speedKmh: ctx.speedKmh,
      sttEngine, failureType: 'gave_up', consecutiveFailures,
      matchedTool: 'get_next_maneuver_details', matchMethod: 'auto',
      spokenText: text, latencyTotalMs: Date.now() - t0,
    });
    consecutiveFailures = 0; // FR-20 resets after helping
    await say(text);
  }

  /** One failure step: either ask once more (FR-18) or give up helpfully (FR-20). */
  async function handleFailure({ failureType, transcript, t0, ctx }) {
    // A readback that cannot be confirmed must never trap the rider into
    // re-asking the whole question - that is the loop this caused in the
    // demo. Prompt once for a plain yes/no, then stop gating and just answer,
    // which is FR-20's rule (after two strikes, stop asking and help) applied
    // to confirmation. The on-screen Yes/No buttons stay live throughout.
    if (pendingReadback) {
      const asked = pendingReadback;
      if (readbackPrompts < 1) {
        readbackPrompts += 1;
        await speak('Yes or no?', { lang: deps.getLanguages?.().primary });
        return start({ trigger: 'readback-listen' });
      }
      readbackPrompts = 0;
      pendingReadback = null;
      // Answer it anyway. The FR-11 echo still states what was understood.
      return resolve(asked.transcript, {
        t0: asked.t0, clip: asked.clip, ctx: ctx || deps.getContext?.() || {},
        triedSecondLanguage: true, skipReadback: true,
      });
    }

    consecutiveFailures += 1;
    logInteraction({
      trigger: 'voice', mode: ctx.mode, speedKmh: ctx.speedKmh,
      sttEngine, transcript, failureType, consecutiveFailures,
      latencyTotalMs: Date.now() - t0,
    });

    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return giveUpAndHelp(t0);

    // FR-18: one clarifying question, then listen once more.
    await speak('Say that again?', { lang: deps.getLanguages?.().primary });
    return start({ trigger: 'retry' });
  }

  /**
   * Resolve a transcript to an answer.
   * Local matcher first (FR-10) - no network. Gemini only on a miss.
   */
  /**
   * Settle a live readback.
   *
   * Driven by a spoken yes/no AND by the on-screen Yes / No buttons, which is
   * why it is a function rather than inline: without a button path there is no
   * way to confirm a demo chip, and clicking the chip again is not a
   * confirmation - it just re-asks the same question forever.
   */
  async function settleReadback(confirmed, ctx) {
    const asked = pendingReadback;
    pendingReadback = null;
    readbackPrompts = 0;
    if (!asked) return undefined;

    if (confirmed) {
      // Answer the ORIGINAL question, not the word "yes".
      return resolve(asked.transcript, {
        t0: asked.t0,
        clip: asked.clip,
        ctx: ctx || deps.getContext?.() || {},
        triedSecondLanguage: true,
        skipReadback: true,
      });
    }

    // Anything that is not a clear yes means "wrong, let me re-ask". Acting on
    // an unconfirmed question is the exact failure this feature prevents, so a
    // vague answer must never fall through to a tool.
    stopSpeaking();
    consecutiveDismissals += 1;

    // The loop the rider reported: saying "never mind" to a readback produced
    // another readback of "never mind", forever. Give up gracefully.
    if (consecutiveDismissals >= MAX_DISMISSALS) {
      consecutiveDismissals = 0;
      await speak('Okay. Tap when you need me.', { lang: deps.getLanguages?.().primary });
      setState(STATES.IDLE);
      return undefined;
    }

    await speak('Okay, ask again', { lang: deps.getLanguages?.().primary });
    setState(STATES.IDLE);
    return start({ trigger: 'readback-retry' });
  }

  async function resolve(transcript, { t0, clip, ctx, triedSecondLanguage = false, skipReadback = false }) {
    // A live readback consumes this turn and nothing else. Checked BEFORE
    // isCancel, because here "no" does not mean "cancel everything" - it
    // means "that is not what I said", which reopens listening instead.
    if (pendingReadback) {
      const verdict = await yesNo(transcript);
      // Neither yes nor no: the rider said something else entirely. Do not
      // read it as a refusal - that used to throw the question away and
      // reopen the mic, which is how one misheard word became three turns.
      // handleFailure prompts "Yes or no?" once, then answers anyway.
      if (verdict === 'unclear') {
        return handleFailure({ failureType: 'unclear_confirmation', transcript, t0, ctx });
      }
      return settleReadback(verdict === 'yes', ctx);
    }

    // FR-19 first: a cancellation must never be routed to a tool.
    if (isCancel(transcript)) return cancel();

    // FR-26: a pending action consumes the next yes/no and nothing else.
    if (pendingAction) {
      const verdict = await yesNo(transcript);
      if (verdict === 'yes') {
        const action = pendingAction;
        pendingAction = null;
        const text = action.action === 'reroute' ? `Rerouted ${action.to}` : 'Done';
        trip.addExchange({ transcript, tool: 'confirm', answer: text });
        return say(text);
      }
      // "No", silence, or anything unclear changes nothing. An action is
      // carried out on an explicit yes and on nothing else (FR-26).
      pendingAction = null;
      return say('Okay, no change');
    }

    // --- FR-21: wrong language, detected on the clip, without asking the
    // rider to repeat. Unicode script, not confidence - noise lowers
    // confidence too, which would cause false positives.
    const script = detectScript(transcript);
    const langs = deps.getLanguages?.() || {};
    const local = matchIntent(transcript);
    const unmatched = !local || local.score < CONFIDENCE_THRESHOLD;

    if (!triedSecondLanguage && (script.wrongScript || unmatched) && langs.secondary) {
      const hint = script.suggestedLang || langs.secondary;
      if (clip?.blob) {
        // Re-read the SAME stored clip once with the second language.
        try {
          const second = await api.transcribe(clip.blob, {
            vocabulary: deps.getVocabulary?.(),
            languageCodes: [hint],
            signal: abort?.signal,
          });
          if (second.transcript && second.transcript !== transcript) {
            deps.onTranscript?.(second.transcript, { pass: 2, lang: hint, engine: 'gemini' });
            return resolve(second.transcript, { t0, clip, ctx, triedSecondLanguage: true });
          }
        } catch { /* fall through - counts as a failure below */ }
      } else if (webSpeechSupported() && script.wrongScript) {
        // Web Speech cannot re-process audio, so listen once more instead -
        // and the screen must SAY so. Listening under a "Thinking" label is
        // the same desync as the old STT fallback: the rider talks into a mic
        // the app is not admitting to, or stays quiet while it waits.
        setState(STATES.LISTENING);
        chimeListening();
        try {
          const again = await listenOnce({
            lang: hint,
            signal: abort?.signal,
            onPartial: (text) => deps.onTranscript?.(text, { pass: 2, lang: hint, engine: 'webspeech', partial: true }),
          });
          setState(STATES.THINKING);
          if (again.transcript) {
            deps.onTranscript?.(again.transcript, { pass: 2, lang: hint, engine: 'webspeech' });
            return resolve(again.transcript, { t0, clip, ctx, triedSecondLanguage: true });
          }
        } catch {
          setState(STATES.THINKING); /* fall through */
        }
      }
    }

    // --- readback confirmation, if enabled.
    //
    // Placed HERE, after the FR-21 second pass, so we read back the corrected
    // transcript rather than the one we already know was misheard. Skipped for
    // demo chips (nothing was heard, so there is nothing to confirm) and for
    // the turn that follows a "yes".
    //
    // Cost: this adds a full speak-listen round trip to every question. That is
    // the trade being made deliberately - see the flag's comment in App.jsx.
    // ...and, on the default 'unsure' setting, ONLY when the local matcher
    // is not confident about what it heard. Confirming every single question
    // was the behaviour riders objected to: it asked for a yes/no even when
    // the match was unambiguous. A readback earns its cost only where there
    // is real doubt - which is exactly where `unmatched` is true, and exactly
    // the turns that would otherwise cost a model round trip anyway.
    const cmode = confirmMode();
    const wantReadback = cmode === 'always' || (cmode === 'unsure' && unmatched);
    if (!skipReadback && wantReadback && transcript.trim()) {
      pendingReadback = { transcript, t0, clip };
      readbackPrompts = 0;

      // ONE voice for the whole readback: the app's primary language.
      // Switching voices mid-sentence for code-mixed speech ("Anna Salai
      // வழியா") was tried and rejected - it sounds like two speakers.
      //
      // A primary voice can read Latin script (English, Tanglish) plus its own
      // native script. If the rider used a script it cannot read - Tamil words
      // with an English primary, say - those words would be silent and the
      // rider would hear half a sentence they did not say. Then we ask a
      // question it CAN say instead; the words are on screen either way.
      const primary = deps.getLanguages?.().primary || 'en-IN';
      const primaryBase = primary.split('-')[0];
      const spokenText = readbackText(transcript);
      const readable = canSpeakLang(primary) && segmentByScript(spokenText)
        .every((r) => !r.lang || r.lang.split('-')[0] === primaryBase);
      setState(STATES.ANSWERING);
      if (spokenText && readable) {
        await speak(`Did you say ${spokenText}?`, { lang: primary });
      } else {
        await speak('Did you say that? Say yes or no.', { lang: primary });
      }
      setState(STATES.IDLE);
      return start({ trigger: 'readback-listen' });
    }

    // --- local match: answers most queries with no network at all (FR-10)
    if (local && local.score >= CONFIDENCE_THRESHOLD) {
      return runTool(local.tool, local.args, {
        transcript, t0, ctx, matchMethod: local.method, confidence: local.score,
      });
    }

    // --- escalate to Gemini function calling
    try {
      const r = await api.resolveIntent({
        transcript,
        tripContext: trip.getContext(), // FR-27
        context: ctx,
        signal: abort?.signal,
      });

      if (r.lowConfidence || !r.spokenText) {
        // No tool chosen: the FR-18 low-confidence signal, since the
        // transcriber gives us no confidence score of its own.
        return handleFailure({ failureType: 'low_confidence', transcript, t0, ctx });
      }
      return deliver(r, { transcript, t0, ctx, matchMethod: 'gemini', confidence: local?.score ?? 0 });
    } catch (e) {
      // A 503 with no_gemini_key is NOT a misunderstanding - the phrasing was
      // unknown to the local matcher and there is no model to ask. Saying
      // "Say that again?" would blame the rider for a missing config value,
      // so tell the UI the real reason while the spoken reply stays calm.
      if (e.body?.error === 'no_gemini_key') {
        deps.onDegraded?.({
          reason: 'no_key',
          detail: 'That phrasing is not in the offline list, and the Gemini fallback needs an API key.',
        });
      }
      return handleFailure({
        failureType: e.body?.error === 'no_gemini_key' ? 'no_key' : e.status === 429 ? 'quota' : 'intent_error',
        transcript, t0, ctx,
      });
    }
  }

  /** Run a named tool directly - Highway buttons and local matches. */
  async function runTool(tool, args, { transcript = '', t0 = Date.now(), ctx, matchMethod = 'direct', confidence = 1 } = {}) {
    const context = ctx || deps.getContext?.() || {};
    try {
      // FR-16: repeat is answered locally so it can never overwrite state.
      if (tool === 'repeat_last_utterance') {
        const text = lastSpokenText || 'Nothing to repeat yet';
        logInteraction({
          trigger: 'voice', mode: context.mode, speedKmh: context.speedKmh,
          sttEngine, transcript, confidence, matchedTool: tool, matchMethod,
          spokenText: text, consecutiveFailures: 0,
          latencyTotalMs: Date.now() - t0, riderFollowUp: 'repeat',
        });
        return say(text, { store: false }); // never overwrites lastSpokenText
      }

      const r = await api.resolveIntent({ tool, args, context, signal: abort?.signal });
      return deliver(r, { transcript, t0, ctx: context, matchMethod, confidence });
    } catch (e) {
      return handleFailure({ failureType: 'tool_error', transcript, t0, ctx: context });
    }
  }

  /** Speak a backend reply and record it. */
  async function deliver(r, { transcript, t0, ctx, matchMethod, confidence }) {
    const text = r.spokenText;

    // FR-26: an action that changes something asks first and changes nothing.
    if (r.needsConfirmation) {
      pendingAction = r.pendingAction;
      logInteraction({
        trigger: 'voice', mode: ctx.mode, speedKmh: ctx.speedKmh,
        sttEngine, transcript, confidence,
        matchedTool: r.tool || r.matchedTool, matchMethod,
        spokenText: text, latencyTotalMs: Date.now() - t0,
      });
      await say(text);
      // Reopen listening so the rider can answer yes/no hands-free.
      return start({ trigger: 'confirm-listen' });
    }

    trip.addExchange({ transcript, tool: r.tool || r.matchedTool, answer: text }); // FR-27
    logInteraction({
      trigger: 'voice', mode: ctx.mode, speedKmh: ctx.speedKmh,
      sttEngine, transcript, confidence,
      matchedTool: r.tool || r.matchedTool, matchMethod,
      spokenText: text, replyLang: deps.getLanguages?.().primary || 'en-IN',
      failureType: null, consecutiveFailures: 0,
      latencySpeechEndToAnswerMs: Date.now() - t0,
      latencyTotalMs: Date.now() - t0,
    });
    return say(text, { store: !r.doNotStore }); // FR-16
  }

  /**
   * Begin a turn: chime, record, transcribe, resolve.
   * FR-05: tap, handlebar BLE key, or the simulated wake word.
   */
  async function start({ trigger = 'button' } = {}) {
    if (state === STATES.LISTENING) return;
    abort?.abort();
    abort = new AbortController();

    const ctx = deps.getContext?.() || {};
    const t0 = Date.now();
    setState(STATES.LISTENING);

    // FR-07: chime AFTER the Bluetooth audio switch, or the rider starts
    // talking into a mic that is not live yet.
    await new Promise((r) => setTimeout(r, deps.btDelayMs ?? BT_SWITCH_DELAY_MS));
    // A readback reopens the mic for a yes/no, not for a new question - say
    // so with a different chime.
    if (trigger === 'readback-listen') chimeConfirm();
    else chimeListening();
    const listenReadyAt = Date.now();

    let transcript = '';

    // THE ENGINE IS CHOSEN HERE, before a single byte is captured, because
    // the two engines listen in incompatible ways. See geminiSttOk above.
    const useGemini = geminiSttUsable();

    try {
      if (useGemini) {
        // ---- Gemini path -------------------------------------------------
        // Record a clip, close the microphone, THEN upload it.
        let clip = null;
        try {
          // deps.recordUtterance is a test seam - the app never passes it.
          clip = await (deps.recordUtterance || recordUtterance)({
            signal: abort.signal,
            onLevel: deps.onLevel,
            onSilenceStop: () => chimeStopped(), // FR-17
          });
        } catch {
          clip = null;
        }

        const speechEndAt = Date.now();

        if (clip && !clip.heardVoice) {
          // FR-17: silence - chime already played, just stop. Not a failure.
          setState(STATES.IDLE);
          logInteraction({
            trigger, mode: ctx.mode, speedKmh: ctx.speedKmh,
            failureType: 'silence', consecutiveFailures,
            latencyTriggerToListenMs: listenReadyAt - t0,
          });
          return undefined;
        }

        // A turn aborted on purpose (the Yes/No buttons, a new question, an
        // alert) is NOT a failure. Without this the abort fired by a button
        // press came back as a spurious "Say that again?".
        if (abort?.signal?.aborted) return undefined;

        // The microphone is CLOSED from this line on, so the label is now
        // telling the truth. Nothing below reopens it within this turn.
        setState(STATES.THINKING);

        if (!clip?.blob?.size) return sttFallback(null);

        try {
          const r = await api.transcribe(clip.blob, {
            vocabulary: deps.getVocabulary?.(), // FR-09
            signal: abort.signal,
          });
          transcript = r.transcript || '';
          sttEngine = 'gemini';
        } catch (e) {
          if (abort?.signal?.aborted) return undefined;
          return sttFallback(e);
        }

        deps.onTranscript?.(transcript, { pass: 1, engine: sttEngine, noiseDb: clip?.peakDb });

        if (!transcript.trim()) {
          return handleFailure({ failureType: 'no_transcript', transcript: '', t0: speechEndAt, ctx });
        }

        return await resolve(transcript, { t0: speechEndAt, clip, ctx });
      }

      // ---- Web Speech path -----------------------------------------------
      // Recognition IS the listening window here. The microphone opens once,
      // while the screen says Listening, and closes when the rider stops
      // talking. There is no clip and no second capture.
      sttEngine = 'webspeech';

      if (!webSpeechSupported()) {
        // Neither engine can hear. Failing silently looks like a dead
        // microphone, which is the one thing a rider cannot debug at 50 km/h.
        deps.onDegraded?.({
          reason: 'no_voice',
          detail: 'This browser has no speech recognition, and Gemini speech-to-text is unavailable. Use the demo-panel chips, or try Chrome.',
        });
        setState(STATES.IDLE);
        return undefined;
      }

      let heard;
      try {
        heard = await listenOnce({
          lang: deps.getLanguages?.().primary,
          signal: abort.signal,
          // Partial results go straight to the screen. Without them the
          // Listening panel stays empty until the rider stops, which reads as
          // "it is not hearing me" and provokes a repeat mid-sentence.
          onPartial: (text) => deps.onTranscript?.(text, { pass: 1, engine: 'webspeech', partial: true }),
        });
      } catch {
        heard = { transcript: '' };
      }

      const speechEndAt = Date.now();
      if (abort?.signal?.aborted) return undefined;

      transcript = heard.transcript || '';

      if (!transcript.trim() && heard.noSpeech) {
        // FR-17: the rider said nothing. Same outcome as the Gemini path.
        chimeStopped();
        setState(STATES.IDLE);
        logInteraction({
          trigger, mode: ctx.mode, speedKmh: ctx.speedKmh,
          sttEngine, failureType: 'silence', consecutiveFailures,
          latencyTriggerToListenMs: listenReadyAt - t0,
        });
        return undefined;
      }

      setState(STATES.THINKING);
      deps.onTranscript?.(transcript, { pass: 1, engine: 'webspeech' });

      if (!transcript.trim()) {
        return handleFailure({ failureType: 'no_transcript', transcript: '', t0: speechEndAt, ctx });
      }

      return await resolve(transcript, { t0: speechEndAt, clip: null, ctx });
    } catch (e) {
      deps.onError?.(e.message || String(e));
      setState(STATES.IDLE);
    }
  }

  /**
   * Gemini speech-to-text could not transcribe this turn.
   *
   * Web Speech cannot be handed the clip we just recorded - it only
   * recognises live audio - so the rider genuinely has to say it again. The
   * old code did this silently, reopening the microphone while the screen
   * still said "Thinking", so the rider never knew their first answer had
   * been discarded. Say so out loud, reopen a REAL listening window, and
   * latch the engine off so no later turn repeats the detour.
   */
  async function sttFallback(e) {
    geminiSttOk = false;

    deps.onDegraded?.(
      e?.body?.error === 'no_gemini_key'
        ? {
            reason: 'no_key_stt',
            detail: 'Switched to the browser transcriber. Gemini speech-to-text needs an API key.',
          }
        : {
            reason: 'stt_failed',
            detail: 'Gemini speech-to-text did not answer, so the browser transcriber takes over.',
          }
    );

    if (!webSpeechSupported()) {
      deps.onDegraded?.({
        reason: 'no_voice',
        detail: 'This browser has no speech recognition, and Gemini speech-to-text is unavailable. Use the demo-panel chips, or try Chrome.',
      });
      setState(STATES.IDLE);
      return undefined;
    }

    setState(STATES.IDLE);
    await speak('One moment. Say that again?', { lang: deps.getLanguages?.().primary });
    return start({ trigger: 'stt-fallback' });
  }

  /** Stop everything (button released mid-turn, trip ended). */
  function stop() {
    abort?.abort();
    stopSpeaking();
    pendingReadback = null;
    setState(STATES.IDLE);
  }

  /** FR-28: trip ended or cancelled - context must not survive it. */
  function endTrip() {
    stop();
    trip.clearContext();
    pendingAction = null;
    consecutiveFailures = 0;
    lastSpokenText = '';
  }

  /**
   * Resolve a transcript as if it had just been heard. This is what the demo
   * panel's query chips use, so a chip exercises the REAL path - local
   * matcher, escalation, confirmation, failure handling - rather than a
   * shortcut that would prove nothing.
   */
  async function resolveText(text) {
    const ctx = deps.getContext?.() || {};
    const t0 = Date.now();
    setState(STATES.THINKING);
    sttEngine = 'simulated';
    deps.onTranscript?.(text, { pass: 1, engine: 'simulated' });
    try {
      // Chips go through the readback too. The file comment above is the
      // reason: a chip must exercise the REAL path. The FR-26 reroute chip
      // already expects a spoken yes after it, so this is consistent - and it
      // is how a judge sees the confirmation flow at all.
      return await resolve(text, { t0, clip: null, ctx });
    } catch (e) {
      deps.onError?.(e.message || String(e));
      setState(STATES.IDLE);
    }
  }

  return {
    start, stop, cancel, interrupt, announce, runTool, endTrip, resolveText,
    /**
     * Answer a live readback from a button press rather than from speech.
     * The plan's FR-25/26 wording is "a clear Yes or a button press"; this is
     * the button press, and it is the only way to confirm a demo chip.
     */
    answerReadback(confirmed) {
      abort?.abort();          // close the mic we opened for the spoken yes
      abort = new AbortController(); // ...and do NOT answer through the signal
                                     // we just aborted, or the tool call dies
                                     // and surfaces as "Say that again?".
      stopSpeaking();
      return settleReadback(Boolean(confirmed));
    },
    get state() { return state; },
    get lastSpokenText() { return lastSpokenText; },
    get consecutiveFailures() { return consecutiveFailures; },
    get pendingAction() { return pendingAction; },
    /** The question awaiting confirmation, or null. Drives the Yes/No buttons. */
    get pendingReadback() { return pendingReadback ? pendingReadback.transcript : null; },
    // Test seams for the demo panel's failure chips.
    _forceFailure: (type) => handleFailure({ failureType: type, transcript: '', t0: Date.now(), ctx: deps.getContext?.() || {} }),
  };
}

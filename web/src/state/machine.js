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
import { recordUtterance } from '../voice/recorder.js';
import { listenOnce, webSpeechSupported } from '../voice/webSpeech.js';
import { speak, stopSpeaking, canSpeakLang, speakSequence } from '../voice/tts.js';
import { chimeListening, chimeStopped, chimeAlert, chimeConfirm, BT_SWITCH_DELAY_MS } from '../voice/chime.js';
import { matchIntent, isCancel, isConfirm, detectScript, segmentByScript, CONFIDENCE_THRESHOLD } from '../intent/localMatcher.js';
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

  let abort = null;
  let sttEngine = 'gemini';

  const setState = (s) => {
    state = s;
    deps.onState?.(s);
  };

  const storeAnswer = (text) => {
    consecutiveDismissals = 0; // a real answer ends a run of dismissals
    lastSpokenText = text;
    consecutiveFailures = 0; // FR-13
  };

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
    if (pendingReadback) return settleReadback(isConfirm(transcript), ctx);

    // FR-19 first: a cancellation must never be routed to a tool.
    if (isCancel(transcript)) return cancel();

    // FR-26: a pending action consumes the next yes/no and nothing else.
    if (pendingAction) {
      if (isConfirm(transcript)) {
        const action = pendingAction;
        pendingAction = null;
        const text = action.action === 'reroute' ? `Rerouted ${action.to}` : 'Done';
        trip.addExchange({ transcript, tool: 'confirm', answer: text });
        return say(text);
      }
      // Silence or "No" changes nothing.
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
        // Web Speech cannot re-process audio, so listen once more instead.
        try {
          const again = await listenOnce({ lang: hint, signal: abort?.signal });
          if (again.transcript) {
            deps.onTranscript?.(again.transcript, { pass: 2, lang: hint, engine: 'webspeech' });
            return resolve(again.transcript, { t0, clip, ctx, triedSecondLanguage: true });
          }
        } catch { /* fall through */ }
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
    if (!skipReadback && deps.getConfirmTranscript?.() && transcript.trim()) {
      pendingReadback = { transcript, t0, clip };
      readbackPrompts = 0;

      // Read it back in the language(s) it was SPOKEN in, not the reply
      // language. Handing Tamil script to an en-IN voice produces silence -
      // the rider hears nothing, sees the buttons appear, and concludes the
      // app is broken.
      //
      // Code-mixing is the normal case here ("Anna Salai வழியா"), so the
      // readback is spoken run by run, each in a voice that can pronounce it.
      const primary = deps.getLanguages?.().primary || 'en-IN';
      const parts = segmentByScript(transcript)
        .map((r) => ({ text: r.text, lang: r.lang || primary }))
        .filter((r) => canSpeakLang(r.lang));

      // Only read back what we can actually pronounce. If a run would be
      // silent we drop it, and if that leaves nothing we ask a question the
      // phone CAN say - the words are on screen either way, and a prompt the
      // rider can hear beats a perfect sentence they cannot.
      const complete = parts.length === segmentByScript(transcript).length;
      setState(STATES.ANSWERING);
      if (parts.length && complete) {
        await speakSequence([{ text: 'Did you say', lang: primary }, ...parts]);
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

    let clip = null;
    let transcript = '';

    try {
      // --- capture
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
        return;
      }

      // A turn aborted on purpose (the Yes/No buttons, a new question, an
      // alert) is NOT a failure. Without this the abort fired by a button
      // press came back as a spurious "Say that again?".
      if (abort?.signal?.aborted) return undefined;

      setState(STATES.THINKING);

      // --- transcribe: Gemini first, Web Speech on failure or quota (FR-08)
      if (clip?.blob?.size) {
        try {
          const r = await api.transcribe(clip.blob, {
            vocabulary: deps.getVocabulary?.(), // FR-09
            signal: abort.signal,
          });
          transcript = r.transcript || '';
          sttEngine = 'gemini';
        } catch (e) {
          sttEngine = 'webspeech';
          if (e?.body?.error === 'no_gemini_key') {
            deps.onDegraded?.({
              reason: 'no_key_stt',
              detail: 'Transcribed by the browser. Gemini speech-to-text needs an API key.',
            });
          }
        }
      } else {
        sttEngine = 'webspeech';
      }

      // Neither Gemini (no key) nor Web Speech (browser cannot) - voice input
      // is impossible, and silently failing looks like a broken microphone.
      if (!transcript && !webSpeechSupported() && sttEngine === 'webspeech') {
        deps.onDegraded?.({
          reason: 'no_voice',
          detail: 'This browser has no speech recognition, and Gemini speech-to-text needs an API key. Use the demo-panel chips, or try Chrome.',
        });
      }

      if (!transcript && webSpeechSupported()) {
        try {
          const r = await listenOnce({ lang: deps.getLanguages?.().primary, signal: abort.signal });
          transcript = r.transcript || '';
          sttEngine = 'webspeech';
        } catch { /* handled below */ }
      }

      deps.onTranscript?.(transcript, { pass: 1, engine: sttEngine, noiseDb: clip?.peakDb });

      if (!transcript.trim()) {
        return handleFailure({ failureType: 'no_transcript', transcript: '', t0: speechEndAt, ctx });
      }

      return await resolve(transcript, { t0: speechEndAt, clip, ctx });
    } catch (e) {
      deps.onError?.(e.message || String(e));
      setState(STATES.IDLE);
    }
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
    start, stop, cancel, interrupt, runTool, endTrip, resolveText,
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

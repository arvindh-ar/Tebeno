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
import { createListener, ENDED } from '../voice/listener.js';
import { createSpeaker, PRIORITY } from '../voice/speaker.js';
import { canSpeakLang } from '../voice/tts.js';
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

/**
 * The most times the app may ask the rider for anything about ONE question.
 *
 * FR-20 says two strikes and help, but "a strike" was counted in three
 * places that could not see each other - the failure ladder, the readback
 * ladder, and the speech-to-text fallback - so a single misunderstood
 * question could spend four prompts and three open microphones before it
 * gave up. Reported as: "I was asked to say that again, and it gave no time
 * to say anything."
 *
 * This is the budget for the whole question, whatever the reason for asking.
 * Spending it ends the question with something useful instead of another
 * request the rider has already failed to satisfy twice.
 */
const MAX_PROMPTS_PER_QUESTION = 2;

/**
 * Triggers that CONTINUE the question already in flight rather than starting
 * a new one.
 *
 * The distinction is what makes the budget above mean anything: a rider
 * tapping the button again is owed a fresh start, while the app reopening the
 * microphone because it failed to understand is still working on the same
 * question and must not reset its own allowance for doing so.
 */
const CONTINUATION_TRIGGERS = new Set([
  'retry',            // FR-18: "Say that again?"
  'stt-fallback',     // the transcriber failed; "One moment. Say that again?"
  'readback-listen',  // "Did you say X?" / "Yes or no?"
  'readback-retry',   // the readback was refused
  'confirm-listen',   // FR-26: waiting for a yes on a state-changing action
  'webspeech-reopen', // retained for logs; the listener now handles this itself
]);

/** FR-20: after this many consecutive failures, stop asking the rider to repeat. */
const MAX_CONSECUTIVE_FAILURES = 2;

/**
 * How long a failure stays "consecutive".
 *
 * FR-20 is about two misunderstandings IN A ROW - a rider the app is actively
 * failing to understand right now. The counter only ever reset on a successful
 * answer, so a failure from ten minutes ago stayed on the books indefinitely
 * and combined with one unrelated hiccup to trigger the two-strike fallback
 * immediately. The rider got "Didn't catch that" on what was, to them, their
 * first failure of the conversation.
 *
 * That is how one unanswerable question made the whole app feel broken: the
 * question could never succeed, so the counter could never clear, and every
 * attempt after the first went straight to the fallback.
 *
 * 90 seconds is sized from the turn it has to span. A failed turn runs to
 * about 20s at worst - up to 12s of recording, ~2.5s of transcription, and the
 * spoken re-prompt - so two genuinely consecutive failures can sit 40s apart.
 * 90s covers that with room, and still treats a failure from two minutes ago
 * as the separate event it is.
 */
const FAILURE_DECAY_MS = 90_000;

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
  /** When the last failure landed, for FAILURE_DECAY_MS. */
  let lastFailureAt = 0;

  /**
   * Who opened the microphone that is currently open, and whether the rider
   * has started talking into it.
   *
   * Proactive guidance may pre-empt a listening window, but ONLY one the app
   * opened for itself. A window the rider asked for - a tap, the handlebar
   * button, or the one that follows "Say that again?" - is a promise that we
   * are waiting for them, and a turn call that cuts it off is the app talking
   * over the person it just asked to speak.
   */
  let listeningTrigger = null;
  let heardVoiceThisWindow = false;
  /** Matches SILENCE_RMS in voice/recorder.js. */
  const VOICE_RMS = 0.015;
  /** Injectable clock, so the decay can be tested without waiting 90 seconds. */
  const nowMs = () => deps.now?.() ?? Date.now();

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
   * Which turn is current.
   *
   * Every turn gets an id, and every step of that turn checks the id it was
   * born with before it acts. The abort signal alone was not enough: each
   * check read the machine's CURRENT controller, so once a new turn replaced
   * it, the old turn's checks saw a fresh un-aborted signal and carried on.
   * Two turns then ran side by side, both believing they were the only one,
   * and both spoke. That is the top of the chain for "the voice asks me to
   * take a u-turn after the map has already passed it".
   */
  let turnSeq = 0;
  let currentTurn = 0;
  /** Prompts spent on the question in flight. See MAX_PROMPTS_PER_QUESTION. */
  let promptsThisQuestion = 0;

  /**
   * THE TWO PIPELINES.
   *
   * The machine owns conversation policy - what to ask, when to give up, what
   * to confirm - and nothing else. How a microphone is opened and how a voice
   * comes out of the helmet are now whole subsystems with one owner each, and
   * this file no longer knows which speech-to-text engine is in use.
   */
  const speaker = deps.speaker || createSpeaker({ now: deps.now });
  const listener = deps.listener || createListener({
    speaker,
    now: deps.now,
    btDelayMs: deps.btDelayMs,
    transcribe: (blob, o) => api.transcribe(blob, o),
    recordUtterance: deps.recordUtterance, // test seam
    listenOnce: deps.listenOnce,           // test seam
    getLanguages: () => deps.getLanguages?.() || {},
    getVocabulary: () => deps.getVocabulary?.(),
    getGeminiAvailable: () => deps.getGeminiAvailable?.(),
    onDegraded: (d) => deps.onDegraded?.(d),
    onLevel: (rms) => {
      // Once the rider is talking, nothing pre-empts this window.
      if (rms > VOICE_RMS) heardVoiceThisWindow = true;
      deps.onLevel?.(rms);
    },
    onPartial: (text) => {
      if (String(text || '').trim()) heardVoiceThisWindow = true;
      deps.onTranscript?.(text, { pass: 1, engine: 'webspeech', partial: true });
    },
  });

  /**
   * FR-12: reply in English for English or code-mixed input; in Hindi, Tamil
   * or Kannada only for single-language input, else fall back to en-IN.
   *
   * This was specified and never implemented on the output side - every
   * reply went out in the configured primary language regardless of what the
   * rider had just spoken. A rider who asks entirely in Tamil and is answered
   * in English has been understood but not answered, and the mismatch reads
   * as the app not having understood at all.
   *
   * Code-mixed stays English deliberately: "Anna Salai வழியா" read by a Tamil
   * voice mispronounces the English half, and the place names are the part
   * the rider most needs to recognise.
   */
  function replyLang(transcript) {
    const langs = deps.getLanguages?.() || {};
    const primary = langs.primary || 'en-IN';
    const text = String(transcript || '').trim();
    if (!text) return primary;

    const runs = segmentByScript(text).filter((r) => r.lang);
    const distinct = new Set(runs.map((r) => r.lang.split('-')[0]));
    if (distinct.size !== 1) return primary;           // mixed, or nothing to go on

    const only = runs[0].lang;
    if (only.split('-')[0] === 'en') return primary;   // English input
    // A single non-English script, and a voice that can actually pronounce
    // it. Without the voice check this produces silence, which is worse than
    // answering in the wrong language.
    return canSpeakLang(only) ? only : primary;
  }

  /**
   * WHICH ENGINE IS NO LONGER THIS FILE'S BUSINESS.
   *
   * Engine choice, the latch that follows a failure, the cooldown that undoes
   * it and the reason string the rider reads all moved into
   * voice/listener.js. They belong together, they were four variables here
   * that only made sense as one, and every one of the symptoms traced back to
   * this file's two capture branches disagreeing about them.
   *
   * What the machine still needs to know is one question - did this listening
   * window produce something usable - which listen() answers for both
   * engines in the same words.
   */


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
  async function say(text, { store = true, lang, priority = PRIORITY.ANSWER } = {}) {
    setState(STATES.ANSWERING);
    const r = await speaker.say(text, {
      lang: lang || deps.getLanguages?.().primary || 'en-IN', priority,
    });
    // Refused: something more important is talking. Storing it would make
    // "repeat" replay a line the rider never heard.
    if (r?.spoken === false) {
      setState(STATES.IDLE);
      return false;
    }
    if (store) storeAnswer(text);
    setState(STATES.IDLE);
    return true;
  }

  /**
   * FR-22 / NFR-02: a safety alert interrupts any answer immediately and
   * updates lastSpokenText, so "repeat" afterwards repeats the ALERT.
   */
  async function interrupt(alertText) {
    speaker.stop();
    speaker.chime('alert');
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
    await say(alertText, { priority: PRIORITY.ALERT });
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

      // Only a window the APP opened for itself may be cut short, and only
      // before the rider has started talking into it.
      //
      // Reported from use: "I was asked to say that again, and it gave no
      // time to say anything." A guidance call falls due while a failed turn
      // is being handled, the machine returns to LISTENING, and this aborted
      // the microphone a fraction of a second after the rider was asked to
      // speak. Being asked to repeat yourself and then cut off is worse than
      // the original failure.
      const riderAsked = listeningTrigger !== 'always_on';
      if (riderAsked || heardVoiceThisWindow) return false;

      // Hands-free, silent so far: nobody is mid-sentence, so take the turn.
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
    //
    // GUIDANCE priority is the backstop under the state checks above. Those
    // read the machine's state, which is a snapshot: between the check and
    // the utterance an alert can land, and the speaker is the only thing that
    // sees it. If it refuses, the line was not spoken and must stay due.
    const said = await say(text, { priority: PRIORITY.GUIDANCE });
    return said !== false;
  }

  /** FR-19: stop at once, reopen listening. */
  async function cancel() {
    speaker.stop();
    abort?.abort();
    pendingAction = null;
    pendingReadback = null;
    consecutiveDismissals += 1;

    // Reopening the mic after every cancel is a loop the rider cannot leave by
    // speaking: every escape phrase is itself a cancel. Stop offering.
    if (consecutiveDismissals >= MAX_DISMISSALS) {
      consecutiveDismissals = 0;
      await speaker.say('Okay. Tap when you need me.', { lang: deps.getLanguages?.().primary, priority: PRIORITY.PROMPT });
      setState(STATES.IDLE);
      return undefined;
    }

    await speaker.say('Okay, ask again', { lang: deps.getLanguages?.().primary, priority: PRIORITY.PROMPT });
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
  /**
   * The prefix tells the rider WHY they are getting something they did not
   * ask for. "Didn't catch that" is a lie when they confirmed the readback
   * word for word, and a rider who is told they were misheard will repeat
   * themselves - into a question the app still cannot answer.
   */
  const GIVE_UP_PREFIX = {
    misheard: "Didn't catch that.",
    confirmed: "I can't answer that.",
  };

  async function giveUpAndHelp(t0, { reason = 'misheard' } = {}) {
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

    // Capped as a whole: `next` is already under 15 words, and the prefix
    // pushes the pair over NFR-07 on the longest street names.
    const words = `${GIVE_UP_PREFIX[reason] || GIVE_UP_PREFIX.misheard} ${next}`
      .trim().split(/\s+/).filter(Boolean);
    const text = words.length <= 15 ? words.join(' ') : `${words.slice(0, 15).join(' ')}.`;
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
  async function handleFailure({ failureType, transcript, t0, ctx, final = false }) {
    // A readback that cannot be confirmed must never trap the rider into
    // re-asking the whole question - that is the loop this caused in the
    // demo. Prompt once for a plain yes/no, then stop gating and just answer,
    // which is FR-20's rule (after two strikes, stop asking and help) applied
    // to confirmation. The on-screen Yes/No buttons stay live throughout.
    if (pendingReadback) {
      const asked = pendingReadback;
      if (readbackPrompts < 1 && promptsThisQuestion < MAX_PROMPTS_PER_QUESTION) {
        readbackPrompts += 1;
        promptsThisQuestion += 1;
        await speaker.say('Yes or no?', { lang: deps.getLanguages?.().primary, priority: PRIORITY.PROMPT });
        return start({ trigger: 'readback-listen' });
      }
      readbackPrompts = 0;
      pendingReadback = null;
      // Answer it anyway. The FR-11 echo still states what was understood.
      //
      // finalAttempt matters here. The rider has already been asked twice -
      // "Did you say X?" and "Yes or no?" - and if this resolution ALSO fails
      // it used to fall into a fresh failure ladder: "Say that again?", a
      // third listening window, and only then the fallback. Four prompts and
      // three open microphones for one misunderstood question, when FR-20
      // says two strikes and help.
      //
      // Worse, "Say that again?" at that point asks the rider to restate the
      // original QUESTION, which they were never being asked about - they
      // were answering yes or no. It reads as the app losing the thread.
      return resolve(asked.transcript, {
        t0: asked.t0, clip: asked.clip, fromMic: asked.fromMic,
        ctx: ctx || deps.getContext?.() || {},
        triedSecondLanguage: true, skipReadback: true, finalAttempt: 'exhausted',
      });
    }

    // Stale failures are not consecutive ones. Without this the count only
    // ever cleared on a successful answer, so a question the app could never
    // answer left it pinned at 1 forever and every later attempt went straight
    // to the two-strike fallback.
    const at = nowMs();
    const decayed = consecutiveFailures > 0 && at - lastFailureAt > FAILURE_DECAY_MS;
    if (decayed) consecutiveFailures = 0;
    lastFailureAt = at;

    consecutiveFailures += 1;
    logInteraction({
      trigger: 'voice', mode: ctx.mode, speedKmh: ctx.speedKmh,
      sttEngine, transcript, failureType, consecutiveFailures,
      // Recorded so the telemetry shows WHY a turn was treated as a first
      // strike: without it a log of two failures and no fallback looks wrong.
      ...(decayed ? { failureCountDecayed: true } : {}),
      latencyTotalMs: Date.now() - t0,
    });

    // `final` means the caller has already exhausted the rider's patience on
    // this question. Prompting again would be asking for input we have
    // decided not to act on, which is the thing a rider at 50 km/h least
    // needs: a question that costs attention and changes nothing.
    if (
      final
      || consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
      // The rider has already been asked twice about this one question, by
      // whichever of the three ladders got there first. Asking a third time
      // is asking for attention we have decided not to act on.
      || promptsThisQuestion >= MAX_PROMPTS_PER_QUESTION
    ) {
      return giveUpAndHelp(t0, { reason: final === 'confirmed' ? 'confirmed' : 'misheard' });
    }

    // FR-18: one clarifying question, then listen once more.
    promptsThisQuestion += 1;
    await speaker.say('Say that again?', { lang: deps.getLanguages?.().primary, priority: PRIORITY.PROMPT });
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
        fromMic: asked.fromMic,
        ctx: ctx || deps.getContext?.() || {},
        triedSecondLanguage: true,
        skipReadback: true,
        // The rider has just confirmed this is what they said. If it cannot
        // be answered, asking them to repeat it is the one response that
        // cannot possibly help.
        finalAttempt: 'confirmed',
      });
    }

    // Anything that is not a clear yes means "wrong, let me re-ask". Acting on
    // an unconfirmed question is the exact failure this feature prevents, so a
    // vague answer must never fall through to a tool.
    speaker.stop();
    consecutiveDismissals += 1;

    // The loop the rider reported: saying "never mind" to a readback produced
    // another readback of "never mind", forever. Give up gracefully.
    if (consecutiveDismissals >= MAX_DISMISSALS) {
      consecutiveDismissals = 0;
      await speaker.say('Okay. Tap when you need me.', { lang: deps.getLanguages?.().primary, priority: PRIORITY.PROMPT });
      setState(STATES.IDLE);
      return undefined;
    }

    await speaker.say('Okay, ask again', { lang: deps.getLanguages?.().primary, priority: PRIORITY.PROMPT });
    setState(STATES.IDLE);
    return start({ trigger: 'readback-retry' });
  }

  async function resolve(transcript, {
    t0, clip, ctx, triedSecondLanguage = false, skipReadback = false,
    /**
     * Did these words come from a live microphone this turn?
     *
     * FR-21's second pass can re-read a stored clip, but when there is no
     * clip the only way to try again is to listen again - and that is only
     * meaningful if the rider is actually there, mid-turn, having just
     * spoken. A demo chip has no rider and no audio: reopening the
     * microphone for one asks a question nobody was asked.
     *
     * This used to be decided by whether the browser had Web Speech at all,
     * which is not the same question. It happened to be false in the test
     * runner, and true in the browser - so in a real browser a chip in the
     * wrong script DID open the microphone.
     */
    fromMic = false,
    /**
     * The LAST attempt at this question, and WHY it is the last - there is no
     * point asking the rider for anything else, so a failure here goes
     * straight to the help instead of opening a fresh failure ladder.
     *
     *   'confirmed' the rider said yes to the readback. We know exactly what
     *               they said; we just cannot answer it.
     *   'exhausted' the readback was never confirmed and has given up.
     *
     * The distinction is audible. "Say that again?" after a confirmed yes is
     * nonsense - repeating it cannot help - and so is "Didn't catch that",
     * because we did catch it.
     */
    finalAttempt = false,
  }) {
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
            return resolve(second.transcript, { t0, clip, ctx, triedSecondLanguage: true, fromMic });
          }
        } catch { /* fall through - counts as a failure below */ }
      } else if (fromMic && script.wrongScript) {
        // No clip to re-read - the browser recogniser does not keep one - so
        // the rider has to say it again, in the language we now think they
        // were speaking. The screen must SAY so: listening under a "Thinking"
        // label is the desync that made riders talk into a microphone the app
        // was not admitting to.
        //
        // This goes through the ordinary listening window rather than calling
        // the recogniser directly, so the second pass gets the same chime,
        // the same quiet-before-open rule and the same definition of silence
        // as the first. It used to get none of them.
        const mine = currentTurn;
        setState(STATES.LISTENING);
        const again = await listener.listen({
          signal: abort?.signal,
          purpose: 'question',
          lang: hint,
        });
        if (mine !== currentTurn) return undefined;
        setState(STATES.THINKING);
        if (again.transcript) {
          deps.onTranscript?.(again.transcript, { pass: 2, lang: hint, engine: again.engine });
          return resolve(again.transcript, { t0, clip: again.clip, ctx, triedSecondLanguage: true, fromMic: true });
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
      pendingReadback = { transcript, t0, clip, fromMic };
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
        // Capped like any other utterance: a readback quotes the rider
        // verbatim, so without a cap here one rambling question becomes one
        // rambling prompt, and NFR-07 is a pass/fail requirement.
        await speaker.say(`Did you say ${spokenText}?`, { lang: primary, priority: PRIORITY.PROMPT });
      } else {
        await speaker.say('Did you say that? Say yes or no.', { lang: primary, priority: PRIORITY.PROMPT });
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
        return handleFailure({ failureType: 'low_confidence', transcript, t0, ctx, final: finalAttempt });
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
        transcript, t0, ctx, final: finalAttempt,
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
    // FR-12: single-language question, single-language answer.
    return say(text, { store: !r.doNotStore, lang: replyLang(transcript) }); // FR-16
  }

  /**
   * Begin a turn: open a listening window, and act on whatever comes back.
   *
   * FR-05: tap, handlebar BLE key, or the simulated wake word.
   *
   * This function used to contain the whole input pipeline twice - once for
   * each speech-to-text engine - and the two copies disagreed about when to
   * chime, what counted as silence, how long a window had to stay open and
   * which failures deserved a retry. Every bug fix landed on one copy. The
   * capture logic now lives in voice/listener.js, which answers the only
   * question this function actually has: did that window produce something
   * usable, and if not, why not.
   */
  async function start({ trigger = 'button' } = {}) {
    if (state === STATES.LISTENING) return undefined;

    /**
     * Claim the turn.
     *
     * Re-entry was previously guarded only against LISTENING, so a handlebar
     * press or an always-on re-arm during THINKING started a SECOND turn
     * which replaced `abort` with a fresh controller. Every in-flight check
     * in the first turn then read that new, un-aborted signal, concluded it
     * was still the current turn, and carried on to speak. Two turns ran side
     * by side, each certain it was the only one.
     *
     * The id is what the signal could not be: it is captured per turn and
     * never reassigned, so a stale turn can always tell that it is stale.
     */
    const mine = ++turnSeq;
    currentTurn = mine;
    const stale = () => mine !== currentTurn;
    abort?.abort();
    const myAbort = new AbortController();
    abort = myAbort;

    // A new question gets a fresh prompt budget. Continuing one does not -
    // that is the whole point of the budget (see MAX_PROMPTS_PER_QUESTION).
    if (!CONTINUATION_TRIGGERS.has(trigger)) promptsThisQuestion = 0;

    const ctx = deps.getContext?.() || {};
    const t0 = Date.now();
    listeningTrigger = trigger;
    heardVoiceThisWindow = false;
    setState(STATES.LISTENING);

    let heard;
    try {
      heard = await listener.listen({
        signal: myAbort.signal,
        // A readback reopens the microphone for a yes/no, not for a new
        // question, and the rider is told which by the chime.
        purpose: trigger === 'readback-listen' ? 'confirm' : 'question',
      });
    } catch (e) {
      deps.onError?.(e.message || String(e));
      if (!stale()) setState(STATES.IDLE);
      return undefined;
    }

    if (stale()) return undefined;

    sttEngine = heard.engine || sttEngine;
    // heard.degraded has already been reported by the listener - it owns that
    // channel now. Forwarding it here as well would raise every banner twice.
    if (heard.handback) {
      deps.onDegraded?.({
        reason: 'webspeech_empty',
        detail: `The browser transcriber heard nothing. It was being used because ${heard.handback}. The next question goes back to Gemini.`,
      });
    }

    const listenReadyAt = heard.openedAt || t0;
    const speechEndAt = heard.closedAt || Date.now();

    // The microphone is CLOSED from here on, whichever engine held it, so
    // the label is telling the truth. Nothing below reopens it in this turn.
    if (heard.endedBy === ENDED.ABORTED) return undefined;

    if (heard.endedBy === ENDED.SILENCE) {
      // FR-17: the rider said nothing. The stop chime has already played.
      // Silence is not a failure and costs no strike - conflating the two is
      // what answered a quiet moment with "Say that again?".
      setState(STATES.IDLE);
      logInteraction({
        trigger, mode: ctx.mode, speedKmh: ctx.speedKmh,
        sttEngine, failureType: 'silence', consecutiveFailures,
        latencyTriggerToListenMs: listenReadyAt - t0,
      });
      return undefined;
    }

    if (heard.endedBy === ENDED.UNAVAILABLE) {
      setState(STATES.IDLE);
      return undefined;
    }

    if (heard.endedBy === ENDED.ERROR) {
      setState(STATES.IDLE);
      return sttRetry(heard, { t0, ctx });
    }

    setState(STATES.THINKING);

    if (heard.endedBy === ENDED.EMPTY) {
      // Audio was captured, the rider spoke, and nothing usable came back.
      // Unlike silence, this IS a misunderstanding.
      return handleFailure({ failureType: 'no_transcript', transcript: '', t0: speechEndAt, ctx });
    }

    deps.onTranscript?.(heard.transcript, {
      pass: 1, engine: heard.engine, noiseDb: heard.noiseDb,
    });
    return resolve(heard.transcript, { t0: speechEndAt, clip: heard.clip, ctx, fromMic: true });
  }

  /**
   * The listening window failed in a way the rider has to pay for.
   *
   * A clip that could not be transcribed cannot be handed to the browser
   * recogniser - that engine only hears live audio - so the rider genuinely
   * has to say it again. The listener has already demoted Gemini and told the
   * UI why; what is left is the conversation decision, which is whether the
   * rider has any patience left to spend.
   *
   * The old version always asked again, on top of whatever the failure ladder
   * and the readback ladder had already asked. That is how one misunderstood
   * question cost four prompts.
   */
  async function sttRetry(heard, { t0, ctx }) {
    if (heard.error) deps.onError?.(heard.error?.message || String(heard.error));

    if (promptsThisQuestion >= MAX_PROMPTS_PER_QUESTION) {
      return giveUpAndHelp(t0, { reason: 'misheard' });
    }
    promptsThisQuestion += 1;

    await speaker.say('One moment. Say that again?', {
      lang: deps.getLanguages?.().primary, priority: PRIORITY.PROMPT,
    });
    return start({ trigger: 'stt-fallback' });
  }


  /** Stop everything (button released mid-turn, trip ended). */
  function stop() {
    abort?.abort();
    // Retire the turn id as well. Aborting alone left any step already past
    // its last signal check free to finish and speak, seconds after the rider
    // had stopped the app.
    currentTurn = ++turnSeq;
    speaker.stop();
    pendingReadback = null;
    promptsThisQuestion = 0;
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
      speaker.stop();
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

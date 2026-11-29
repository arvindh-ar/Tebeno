/**
 * THE INPUT PIPELINE: trigger to transcript, one way in.
 *
 * The two speech-to-text engines capture audio in incompatible ways:
 *
 *   Gemini      MediaRecorder captures a clip, the microphone closes, the
 *               clip is uploaded, a transcript comes back.
 *   Web Speech  recognition IS the microphone; it streams live audio and
 *               cannot be handed a stored clip.
 *
 * The state machine used to contain one branch for each, inline, in the
 * middle of the turn logic. They started identical and drifted, which is
 * where the inconsistencies the rider reported actually came from - not from
 * either engine being wrong, but from the two branches disagreeing about when
 * to chime, what counts as silence, how long a window must stay open, and
 * which failures are worth a retry. Every fix landed on one branch.
 *
 * So this module exists to make that difference invisible above it. One
 * listen() call, one shape of answer, and the guarantees below hold on BOTH
 * engines because there is now only one place to state them:
 *
 *   - The chime means THE MICROPHONE IS LIVE NOW. Not "about to be", not
 *     "the permission dialog is open". On the Gemini path that is the
 *     recorder's onReady; on Web Speech it is onstart. It was previously
 *     fired up front on the Web Speech path, which is the chime-then-nothing
 *     the rider described.
 *   - The microphone never opens while the app is still speaking. It waits
 *     for the speaker to say the air is clear (see speaker.quietUntil).
 *   - A window that was never really open is not the rider staying silent.
 *     Chrome closes a recognition session in well under a second when it
 *     recognises nothing, which on code-mixed speech is routine.
 *   - Nothing heard is SILENCE (FR-17), on either engine. Only a transcript
 *     we could not use is a misunderstanding. Conflating the two is what
 *     turned a quiet moment into "Say that again?".
 *
 * It also owns engine HEALTH, which the machine previously tracked in four
 * separate variables. One object, one reason string, one question to ask:
 * can Gemini take this turn?
 */
import {
  recordUtterance as defaultRecord,
  recorderSupported,
  WARMUP_MS,
  MIN_LISTEN_MS,
  SILENCE_TIMEOUT_MS,
  MAX_RECORDING_MS,
} from './recorder.js';
import { listenOnce as defaultListenOnce, webSpeechSupported } from './webSpeech.js';
import { BT_SWITCH_DELAY_MS } from './chime.js';

/**
 * How long to wait before re-arming a recognition session that ended early.
 *
 * Chrome throws InvalidStateError if start() comes too soon after end(), and
 * a zero-gap loop would also spin the CPU on a recogniser that is refusing to
 * run. Short enough that the rider cannot hear the seam.
 */
const RESTART_GAP_MS = 120;

/**
 * The listening window is bounded by the SAME budget on both engines.
 *
 * These come from the recorder rather than being restated here, so that
 * "what a listening window is" has one definition. If they ever diverge, the
 * two engines are back to behaving differently, which is the whole class of
 * bug this module exists to end.
 */
export { MIN_LISTEN_MS, SILENCE_TIMEOUT_MS, MAX_RECORDING_MS };

/**
 * How long a transient Gemini failure keeps the browser recogniser in charge
 * before Gemini is tried again.
 *
 * The latch used to be permanent for the session. One timed-out request and
 * every later turn silently used the browser recogniser - markedly worse on
 * code-mixed speech, and not something the rider can undo at 50 km/h.
 */
export const GEMINI_RETRY_MS = 60_000;

/** How the listening window ended. The machine branches on exactly this. */
export const ENDED = {
  /** The rider spoke and we have a transcript. */
  SPEECH: 'speech',
  /** FR-17: nothing was said. Not a failure - costs no strike. */
  SILENCE: 'silence',
  /** Heard something, but no usable transcript came back. A failure. */
  EMPTY: 'empty',
  /** The turn was deliberately cut short - a button, an alert, a new question. */
  ABORTED: 'aborted',
  /** The engine failed. The machine decides whether the rider repeats. */
  ERROR: 'error',
  /** Neither engine can hear at all. */
  UNAVAILABLE: 'unavailable',
};

/** Which chime announces this window. */
const CHIME_FOR = { confirm: 'confirm', question: 'listening' };

/**
 * What a Web Speech error code actually means to the person holding the
 * phone.
 *
 * `network` is the one worth spelling out. Chrome's recogniser is not local:
 * it streams the audio to Google and reads back the text. On a blocked
 * network, a restrictive VPN, or simply offline, it fails with `network`,
 * hears nothing, and looks exactly like a dead microphone - which sends the
 * rider off checking their headset, which is fine.
 */
const WEBSPEECH_REASONS = {
  network: "Chrome could not reach its speech service. The browser transcriber sends audio to Google to turn it into text, so it needs a working internet connection - it cannot transcribe offline.",
  'not-allowed': 'the browser refused microphone access to speech recognition.',
  'service-not-allowed': 'the browser blocked its speech service, which usually means the page is not on https or localhost.',
  'audio-capture': 'no microphone could be read.',
  'language-not-supported': 'this browser has no recogniser for that language.',
  aborted: 'recognition was interrupted.',
};

function webSpeechReason(e) {
  const raw = String(e?.message || e || '').trim();
  return WEBSPEECH_REASONS[raw] || raw || 'no reason given.';
}

export function createListener(deps = {}) {
  const now = () => deps.now?.() ?? Date.now();
  const record = deps.recordUtterance || defaultRecord;
  const listenOnce = deps.listenOnce || defaultListenOnce;
  const speaker = deps.speaker;

  /**
   * Engine health, in one place.
   *
   * `ok`       is Gemini currently trusted with a turn
   * `until`    when a transient demotion expires (Infinity = permanent)
   * `reason`   why, in words a rider can read - and the thing that was
   *            missing when the rider asked "why does it start with browser
   *            transcriber?". The banner explaining the original failure had
   *            been overwritten by its own consequence, so the cause has to
   *            survive long enough to be restated on every later turn.
   */
  const gemini = { ok: true, until: 0, reason: null };

  /**
   * Can Gemini take this turn?
   *
   * `deps.recordUtterance` is the test seam. If one is injected, a recorder
   * exists by definition - checking the real MediaRecorder here would send
   * every test down the Web Speech branch and quietly stop exercising the
   * seam at all.
   */
  const canRecord = () => Boolean(deps.recordUtterance) || recorderSupported();
  /**
   * Same seam, same reason, for the other engine. Checking the real
   * SpeechRecognition here would send every injected-recogniser test down the
   * "no engine at all" branch and quietly stop exercising the seam - which is
   * exactly what it did until the pipeline tests caught it.
   */
  const canListenLive = () => Boolean(deps.listenOnce) || webSpeechSupported();
  function geminiUsable() {
    if (deps.getGeminiAvailable?.() === false) return false;
    if (!canRecord()) return false;
    return gemini.ok || now() >= gemini.until;
  }

  /**
   * Why we are not on Gemini, phrased for a human.
   *
   * Three genuinely different causes, which the rider used to see as one
   * undifferentiated "browser transcriber" message. The middle one matters
   * most: navigator.mediaDevices is undefined on an insecure origin, so
   * opening the app on a LAN IP rather than localhost lands on Web Speech
   * from the very first turn, with Gemini never attempted.
   */
  function offReason() {
    if (deps.getGeminiAvailable?.() === false) return 'the server reports no API key';
    if (!canRecord()) return 'this browser cannot record audio - needs https or localhost';
    return gemini.reason || 'an earlier speech-to-text failure';
  }

  /**
   * Demote Gemini after a failure.
   *
   * Permanent only when retrying is certain to fail again - a missing key, a
   * browser with no recorder. Anything that might be a one-off expires, so
   * one bad request does not downgrade the whole ride.
   */
  function demote(e) {
    gemini.ok = false;
    const permanent = e?.body?.error === 'no_gemini_key' || e?.code === 'NO_RECORDER';
    gemini.until = permanent ? Infinity : now() + GEMINI_RETRY_MS;
    gemini.reason = e?.body?.error === 'no_gemini_key'
      ? 'the server has no API key'
      : `speech-to-text failed (${String(e?.message || e || 'no reason given').slice(0, 60)})`;
    return gemini.reason;
  }

  /**
   * Hand the next turn back to Gemini.
   *
   * An engine that has just produced nothing has no claim on the next turn.
   * Reported from use: "was working fine at first... afterwards clicking the
   * button only stopped immediately". One failed /stt request handed the
   * session to the browser recogniser, which on that device and language
   * produced nothing at all, so every turn chimed and stopped while the
   * engine that had been working sat disabled for a minute.
   */
  function promote() {
    if (gemini.ok || deps.getGeminiAvailable?.() === false) return null;
    const was = gemini.reason;
    gemini.ok = true;
    gemini.until = 0;
    gemini.reason = null;
    return was || 'an earlier speech-to-text failure';
  }

  /** Wait until the app's own voice has finished, then for the BT switch. */
  async function waitForQuiet() {
    const quiet = speaker?.quietUntil?.() ?? 0;
    const wait = Math.max(0, quiet - now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    // FR-07: a helmet headset takes ~0.6-1.2s to switch into HFP, and clips
    // whatever is playing while it does. A chime fired before the switch is
    // simply not heard, and the rider talks into a microphone that is not
    // live yet.
    const bt = deps.btDelayMs ?? BT_SWITCH_DELAY_MS;
    if (bt > 0) await new Promise((r) => setTimeout(r, bt));
  }

  /**
   * Open the microphone once and return what was heard.
   *
   * @param {object} o
   *   signal     AbortSignal for this turn and no other
   *   purpose    'question' | 'confirm' - chooses the chime
   *   lang       language hint for the recogniser
   * @returns {Promise<object>} see ENDED for the shape of `endedBy`
   */
  async function listen(o = {}) {
    const { signal, purpose = 'question', lang } = o;
    const t0 = now();
    const aborted = () => Boolean(signal?.aborted);

    const base = { transcript: '', clip: null, heardVoice: false, openedAt: t0, engine: null };

    await waitForQuiet();
    if (aborted()) return { ...base, engine: 'none', endedBy: ENDED.ABORTED, closedAt: now() };

    const useGemini = geminiUsable();
    const engine = useGemini ? 'gemini' : 'webspeech';

    // The chime fires from inside the engine, the moment the microphone is
    // genuinely live, and openedAt is stamped with it. Every window-length
    // judgement below measures from the chime the rider actually heard.
    let openedAt = now();
    const announceOpen = () => {
      openedAt = now();
      speaker?.chime?.(CHIME_FOR[purpose] || 'listening');
      deps.onOpen?.({ engine, purpose, at: openedAt });
    };

    if (!useGemini) {
      // Say WHY, every single turn. This message used to be written once and
      // then overwritten by the next banner, leaving the rider reading a
      // consequence with its cause erased.
      deps.onDegraded?.({
        reason: 'using_webspeech',
        detail: `Using the browser transcriber: ${offReason()}.`,
      });
    }

    if (useGemini) return listenViaGemini({ signal, aborted, announceOpen, openedAt: () => openedAt, base, lang });
    return listenViaWebSpeech({ signal, aborted, announceOpen, openedAt: () => openedAt, base, lang });
  }

  /**
   * A second recogniser running alongside the recording, on the same words.
   *
   * THE ORDER THIS FIXES
   * --------------------
   * The engine used to be chosen BEFORE the microphone opened, because the
   * two capture audio in incompatible ways and the choice could not be
   * deferred. The cost of that landed on the rider: ask the question, wait,
   * and then be told to say the whole thing again - having already said it
   * perfectly well once.
   *
   * There was never a real reason to choose first. Chrome will run
   * getUserMedia and SpeechRecognition at the same time, so the question can
   * be captured BOTH ways at once and the engine chosen afterwards, when we
   * actually know which one worked. Gemini still wins whenever it answers,
   * because it is markedly better on code-mixed speech; the browser's attempt
   * costs the rider nothing and is only ever read when Gemini comes back
   * empty-handed.
   *
   * It is deliberately a SHADOW: it never chimes, never ends the window and
   * never reports a failure of its own. The recorder owns the window. This
   * listens to the same moment and keeps what it heard, so a Gemini failure
   * costs a round trip instead of the rider's patience.
   */
  function startShadow({ signal, lang }) {
    if (!canListenLive()) return null;

    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    let heardVoice = false;
    const running = listenOnce({
      lang: lang || deps.getLanguages?.().primary,
      signal: ctrl.signal,
      continuous: true,
      onPartial: (text) => {
        if (String(text || '').trim()) heardVoice = true;
        // Partials still reach the screen, so the rider watches their words
        // appear as they speak whichever engine ends up answering.
        deps.onPartial?.(text);
      },
    }).catch((e) => ({ transcript: '', error: e }));

    return {
      async stop() {
        ctrl.abort();
        const r = await running;
        signal?.removeEventListener?.('abort', onOuterAbort);
        return { transcript: String(r?.transcript || '').trim(), error: r?.error, heardVoice };
      },
    };
  }

  // --- Gemini: record a clip, close the mic, then upload -------------------
  async function listenViaGemini({ signal, aborted, announceOpen, openedAt, base, lang }) {
    const shape = { ...base, engine: 'gemini' };
    let clip = null;
    let recordError = null;

    // Listening both ways, from the same instant.
    const shadow = startShadow({ signal, lang });

    try {
      clip = await record({
        signal,
        isAppSpeaking: () => Boolean(speaker?.isSpeaking?.()),
        onLevel: (rms) => deps.onLevel?.(rms),
        onSilenceStop: () => speaker?.chime?.('stopped'), // FR-17
        onReady: announceOpen,
      });
    } catch (e) {
      // Swallowing this made a microphone that could not open indistinguishable
      // from a rider who said nothing. They need different answers: one is the
      // rider's to fix, the other is not a problem at all.
      recordError = e;
    }

    const closedAt = now();
    const heard = shadow ? await shadow.stop() : null;

    if (aborted()) return { ...shape, clip, closedAt, endedBy: ENDED.ABORTED };

    /** The question survived, just not by the route we intended. */
    const rescued = (why, degradedReason) => ({
      ...shape,
      engine: 'webspeech',
      clip,
      transcript: heard.transcript,
      heardVoice: true,
      lang: lang || deps.getLanguages?.().primary,
      openedAt: openedAt(),
      closedAt,
      endedBy: ENDED.SPEECH,
      degraded: {
        reason: degradedReason,
        detail: `${why} The browser transcriber heard the same question, so you do not need to repeat it.`,
      },
    });

    if (recordError) {
      // The recorder failed, but the shadow may still hold the words.
      if (heard?.transcript) return rescued('The microphone could not be recorded.', 'stt_failed');
      return {
        ...shape, closedAt, endedBy: ENDED.ERROR, error: recordError,
        latch: false, // a mic that would not open says nothing about Gemini
        degraded: {
          reason: 'mic_error',
          detail: `The microphone could not be opened: ${String(recordError?.message || recordError).slice(0, 120)}`,
        },
      };
    }

    // FR-17: the rider said nothing. The recorder already played the stop
    // chime. Not a failure, and it must not be reported as one.
    //
    // The shadow is consulted first: the recorder judges speech by signal
    // level, which a quiet rider on a loud road can fail, and actual words on
    // the recogniser are better evidence of speech than decibels are.
    if (clip && !clip.heardVoice && !heard?.transcript) {
      return { ...shape, clip, closedAt, openedAt: openedAt(), endedBy: ENDED.SILENCE };
    }

    // No audio captured at all. Most often the first turn, where the
    // permission dialog ate the recording - which says nothing about Gemini,
    // so this does NOT demote the engine.
    if (!clip?.blob?.size) {
      if (heard?.transcript) return rescued('No audio was captured for Gemini.', 'no_audio');
      return {
        ...shape, closedAt, openedAt: openedAt(), endedBy: ENDED.ERROR, latch: false,
        degraded: {
          reason: 'no_audio',
          detail: 'No audio was captured - the microphone may not have been ready. Try again.',
        },
      };
    }

    try {
      const r = await deps.transcribe(clip.blob, {
        vocabulary: deps.getVocabulary?.(), // FR-09
        signal,
      });
      if (aborted()) return { ...shape, clip, closedAt, endedBy: ENDED.ABORTED };
      const transcript = (r.transcript || '').trim();

      // Gemini answered, but with nothing. The question is still not lost:
      // the browser heard it too.
      if (!transcript && heard?.transcript) {
        return rescued('Gemini returned no transcript.', 'stt_failed');
      }

      return {
        ...shape,
        clip,
        transcript,
        heardVoice: true,
        openedAt: openedAt(),
        closedAt,
        // Audio was captured and the transcriber returned nothing usable.
        // That is not silence - the rider spoke - so it costs a strike.
        endedBy: transcript ? ENDED.SPEECH : ENDED.EMPTY,
        noiseDb: clip?.peakDb,
      };
    } catch (e) {
      if (aborted()) return { ...shape, clip, closedAt, endedBy: ENDED.ABORTED };
      const reason = demote(e);

      // THE WHOLE POINT OF THE SHADOW. Gemini failed, and the rider is asked
      // for nothing, because we already have the words they said.
      if (heard?.transcript) {
        return {
          ...rescued(`Gemini speech-to-text did not answer (${reason}).`, 'stt_failed'),
          error: e,
          latch: true,
        };
      }

      return {
        ...shape, clip, closedAt, openedAt: openedAt(), endedBy: ENDED.ERROR, error: e, latch: true,
        degraded: e?.body?.error === 'no_gemini_key'
          ? { reason: 'no_key_stt', detail: 'Switched to the browser transcriber. Gemini speech-to-text needs an API key.' }
          : { reason: 'stt_failed', detail: `Gemini speech-to-text did not answer (${reason}), so the browser transcriber takes over.` },
      };
    }
  }

  // --- Web Speech: recognition IS the window -------------------------------
  /**
   * Hold ONE listening window open, however many recognition sessions that
   * takes.
   *
   * Chrome's SpeechRecognition is not a microphone you open and close. It is
   * a recogniser that ends itself whenever it feels it has heard enough -
   * including, routinely, a few hundred milliseconds after it starts, having
   * heard nothing. That happens most often when the rider's language is not
   * the one it is set to, which for this app is the normal case.
   *
   * Reported from use: "browser transcriber keeps cutting before someone can
   * speak." It did. The previous version re-armed exactly once, and went back
   * through the top of listen() to do it - so it paid the Bluetooth delay
   * again and chimed again. The rider heard chime, cut, chime, cut, stopped,
   * the whole thing over in well under a second, and never got a window to
   * speak into at all.
   *
   * So the restart is invisible and the WINDOW is what is bounded, not the
   * number of sessions. The budget is the recorder's, deliberately: the same
   * five seconds of silence (FR-17), the same hard ceiling, the same floor
   * before silence may be declared. Two engines, one definition of a
   * listening window - which is the entire reason this module exists.
   */
  async function listenViaWebSpeech({ signal, aborted, announceOpen, openedAt, base, lang }) {
    const shape = { ...base, engine: 'webspeech' };

    if (!canListenLive()) {
      // Neither engine can hear. Failing silently looks like a dead
      // microphone, which is the one thing a rider cannot debug at 50 km/h.
      return {
        ...shape, closedAt: now(), endedBy: ENDED.UNAVAILABLE,
        degraded: {
          reason: 'no_voice',
          detail: 'This browser has no speech recognition, and Gemini speech-to-text is unavailable. Use the demo-panel chips, or try Chrome.',
        },
      };
    }

    const startedAt = now();
    const budgetEndsAt = startedAt + SILENCE_TIMEOUT_MS;
    let heardVoice = false;
    let transcript = '';
    let endedBy = null;
    let fatal = null;
    /**
     * The last thing the recogniser complained about.
     *
     * Kept because a window that ends having heard nothing is NOT necessarily
     * silence. Chrome's recogniser sends audio to Google to be transcribed,
     * so on a blocked or offline network every session errors with `network`
     * and hears nothing - and reporting that as silence tells the rider their
     * microphone is fine and they simply said nothing, which is the one
     * explanation that is certainly wrong.
     */
    let lastError = null;
    let usedLang = lang || deps.getLanguages?.().primary || 'en-IN';

    /**
     * When to give the rider's OTHER language a turn.
     *
     * Reported from use: "browser transcriber not caught by mic." A recogniser
     * set to en-IN does not mishear Tamil, it returns nothing at all - no
     * final result, no partials, no error. From the rider's side the
     * microphone is simply deaf, and every other explanation they might reach
     * for (a dead mic, a broken app) is wrong.
     *
     * The Gemini path has an answer for this: FR-21 re-reads the stored clip
     * with the second language. This engine keeps no clip, and FR-21's other
     * branch only fires once a transcript EXISTS in the wrong script - which
     * is exactly the case that never happens here.
     *
     * So when half the window has gone by with nothing heard at all, spend
     * the rest of it listening in the second language. Gated on having heard
     * nothing: a rider who has started speaking is mid-sentence, and
     * switching the recogniser under them would throw their words away.
     */
    const secondary = lang ? null : deps.getLanguages?.().secondary;
    const switchAt = secondary ? startedAt + Math.round(SILENCE_TIMEOUT_MS / 2) : Infinity;
    let switched = false;

    // The chime fires once, for the window - not once per recognition
    // session. The rider is being invited to speak a single time.
    let chimed = false;
    const chimeOnce = () => { if (!chimed) { chimed = true; announceOpen(); } };

    /**
     * Sessions that ended instantly AND with an error, back to back.
     *
     * A microphone the browser will not grant fails this way every time, and
     * without this the loop below would spin on it for the whole window
     * instead of saying what is wrong.
     */
    let instantErrors = 0;

    while (!aborted()) {
      const remaining = budgetEndsAt - now();
      if (remaining <= 0) { endedBy = ENDED.SILENCE; break; }

      // Nothing caught in the first half of the window: the language is the
      // most likely reason. Hand the rest of it to the other one.
      if (!heardVoice && !switched && secondary && now() >= switchAt) {
        switched = true;
        usedLang = secondary;
      }

      /**
       * This session's deadline.
       *
       * `continuous` keeps Chrome from ending the session itself, so
       * something has to - and it is this, not the recogniser, that decides
       * how long the rider is listened to. The session also ends early at the
       * language switch, which is the one deliberate seam in the window.
       */
      const sessionEndsAt = !switched && secondary ? Math.min(budgetEndsAt, switchAt) : budgetEndsAt;
      const session = new AbortController();
      const stopSession = () => session.abort();
      const timer = setTimeout(stopSession, Math.max(50, sessionEndsAt - now()));
      signal?.addEventListener('abort', stopSession, { once: true });

      const sessionAt = now();
      let heard;
      try {
        heard = await listenOnce({
          lang: usedLang,
          signal: session.signal,
          // One session for the whole window, so the microphone is never
          // deaf between restarts. See webSpeech.js.
          continuous: true,
          // The chime waits for onstart, so it means the same thing it means
          // on the Gemini path: the microphone is live NOW.
          onStart: chimeOnce,
          // Partial results go straight to the screen. Without them the
          // Listening panel stays empty until the rider stops, which reads as
          // "it is not hearing me" and provokes a repeat mid-sentence.
          onPartial: (text) => {
            if (String(text || '').trim()) heardVoice = true;
            deps.onPartial?.(text);
          },
        });
      } catch (e) {
        heard = { transcript: '', error: e };
        lastError = e;
        const why = String(e?.message || e || '');

        // A refusal is not a quirk to retry around. The rider can fix this
        // one, but only if they are told about it.
        if (/not-allowed|service-not-allowed|audio-capture/.test(why)) {
          fatal = e;
        } else {
          instantErrors = now() - sessionAt < 150 ? instantErrors + 1 : 0;
          if (instantErrors >= 3) fatal = e;
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', stopSession);
      }

      if (fatal || aborted()) break;

      transcript = String(heard?.transcript || '').trim();
      if (transcript) { endedBy = ENDED.SPEECH; break; }

      // The rider spoke and nothing usable came back. That is a
      // misunderstanding, not silence, and re-arming would talk past them.
      if (heardVoice) { endedBy = ENDED.EMPTY; break; }

      if (now() >= budgetEndsAt) { endedBy = ENDED.SILENCE; break; }

      // The session ended before its deadline with nothing heard - either the
      // language switch, or Chrome ending it anyway. Re-arm without telling
      // anyone: from the rider's side nothing has happened yet, they are
      // still being listened to. The pause is for Chrome's benefit, which
      // throws InvalidStateError if start() comes too soon after end().
      await new Promise((r) => setTimeout(r, RESTART_GAP_MS));
    }

    const closedAt = now();
    if (aborted()) return { ...shape, closedAt, endedBy: ENDED.ABORTED };

    if (fatal) {
      return {
        ...shape, closedAt, openedAt: openedAt(), endedBy: ENDED.ERROR, error: fatal,
        latch: false, // the browser recogniser failing says nothing about Gemini
        degraded: {
          reason: 'mic_error',
          detail: `The browser could not listen: ${String(fatal?.message || fatal).slice(0, 120)}`,
        },
      };
    }

    if (endedBy === ENDED.SPEECH) {
      return { ...shape, transcript, heardVoice: true, lang: usedLang, openedAt: openedAt(), closedAt, endedBy };
    }

    // Nothing heard, and the recogniser was complaining the whole time. That
    // is a broken engine, not a quiet rider, and saying so is the difference
    // between a rider who knows to switch to the buttons and one who keeps
    // talking into a microphone that was never going to answer.
    if (!heardVoice && !transcript && lastError) {
      return {
        ...shape, openedAt: openedAt(), closedAt, lang: usedLang,
        endedBy: ENDED.ERROR, error: lastError, latch: false,
        degraded: {
          reason: 'webspeech_failed',
          detail: `The browser transcriber could not listen: ${webSpeechReason(lastError)}`,
        },
      };
    }

    speaker?.chime?.('stopped');
    return {
      ...shape, openedAt: openedAt(), closedAt, heardVoice, lang: usedLang,
      endedBy: endedBy || ENDED.SILENCE,
      // Hand the next turn back to Gemini. See promote().
      handback: promote(),
    };
  }

  return {
    listen: async (o) => {
      const r = await listen(o);
      // ONE path for "tell the rider something is wrong".
      //
      // Some of these reports used to be pushed through the callback and
      // others returned for the caller to forward, which meant the caller had
      // to know which was which - and when it got that wrong, a banner was
      // simply never shown. The listener knows, so the listener tells; the
      // result still carries it, for the log.
      if (r?.degraded) deps.onDegraded?.(r.degraded);
      return r;
    },
    ENDED,
    /** Current engine choice, without opening anything. */
    engine: () => (geminiUsable() ? 'gemini' : 'webspeech'),
    offReason,
    demote,
    promote,
    /** For tests and the demo panel. */
    get health() { return { ...gemini, usable: geminiUsable() }; },
  };
}

export { WARMUP_MS };

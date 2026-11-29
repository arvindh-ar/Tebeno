/**
 * THE OUTPUT PIPELINE: everything the rider hears.
 *
 * One owner for all audio out - chimes and speech both. Before this existed,
 * "what comes out of the helmet speaker" was decided in four places that could
 * not see each other: the state machine called speak(), guidance called
 * announce(), alerts called interrupt(), and chimes were fired directly from
 * wherever happened to need one. Each of them called speechSynthesis.cancel()
 * because each of them had to assume the others were wrong to be talking.
 *
 * That is why this pipeline was mistuned rather than broken. Every individual
 * call was correct; it was the seams between them that produced the symptoms -
 * answers cut off mid-word, prompts talked over, and a microphone opened while
 * the app was still speaking into it.
 *
 * Three jobs, which only make sense together:
 *
 *   1. PRIORITY. An alert outranks an answer, an answer outranks a prompt, a
 *      prompt outranks proactive guidance. Lower-ranked speech never starts
 *      while higher-ranked speech is playing, and higher-ranked speech always
 *      pre-empts. speechSynthesis has no such notion: it queues, which is why
 *      every caller cancelled, which is why anything could cut off anything.
 *
 *   2. AN HONEST "AM I TALKING". Chrome leaves speechSynthesis.speaking stuck
 *      true after cancel() and sometimes drops onend entirely, so the browser
 *      flag cannot be trusted in either direction. This module tracks what it
 *      started and when it should be finished, so the input pipeline can ask
 *      quietUntil() and get a real answer instead of guessing with a bounded
 *      timeout.
 *
 *   3. THE WORD CAP AT THE BOUNDARY (NFR-07). Replies were capped in the three
 *      places that generate them, so anything else - a readback quoting the
 *      rider verbatim - reached the speaker uncapped. The last gate before
 *      audio is the only place a cap cannot be bypassed.
 */
import { speak as rawSpeak, stopSpeaking as rawStop } from './tts.js';
import { chimeListening, chimeStopped, chimeAlert, chimeConfirm } from './chime.js';

/**
 * What outranks what.
 *
 * The gaps are deliberate: they leave room to slot a level in without
 * renumbering, and they make an accidental equality obvious.
 */
export const PRIORITY = {
  /** Turn calls and flyover notes. Useful, never worth talking over anyone. */
  GUIDANCE: 20,
  /** "Did you say X?" / "Yes or no?" - the app asking the rider something. */
  PROMPT: 40,
  /** The answer to a question the rider actually asked. */
  ANSWER: 50,
  /** FR-22: a safety alert. Pre-empts everything, including itself. */
  ALERT: 100,
};

/** NFR-07: no spoken reply longer than this. Enforced here, at the boundary. */
export const MAX_WORDS = 15;

/**
 * How long after speech ends before the microphone may open.
 *
 * A helmet speaker and a helmet microphone are centimetres apart. The tail of
 * the app's own voice is still in the air when onend fires, and a microphone
 * opened into it registers the app as the rider - which starts the silence
 * timer against someone who has not spoken yet. This was previously handled
 * inside the recorder by polling speechSynthesis.speaking, a flag Chrome is
 * known to leave stuck; the guard there had to be bounded at 2s so that a
 * stuck flag could not silence the whole turn, and a bounded guard is a guess.
 *
 * Owning the speech means we know exactly when it finished, so the quiet
 * period can be short, exact, and not a guess.
 */
export const SPEECH_TAIL_MS = 250;

/**
 * Words per second of synthesised speech at rate 1.0.
 *
 * Used only to predict when an utterance should be over - for the watchdog
 * and for quietUntil(). Measured across en-IN voices at roughly 2.6-3.0; the
 * low end is the safe one, because over-estimating keeps the microphone shut
 * a moment longer and under-estimating opens it into the app's own voice.
 */
const WORDS_PER_SECOND = 2.6;

const SPEECH_RATE = 1.05;

function wordCount(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

/** Expected duration of an utterance, in ms. */
export function estimateMs(text, rate = SPEECH_RATE) {
  const words = wordCount(text);
  if (!words) return 0;
  return Math.max(700, Math.round((words / (WORDS_PER_SECOND * rate)) * 1000));
}

/**
 * NFR-07, applied to anything on its way to the speaker.
 *
 * Truncation is a last resort and reads badly, so it keeps the START of the
 * sentence: every reply in this app is built echo-first ("Next turn: ..."),
 * so the first words are the ones carrying the meaning.
 */
export function capWords(text, max = MAX_WORDS) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length <= max) return words.join(' ');
  const kept = words.slice(0, max).join(' ');
  return /[.?!]$/.test(kept) ? kept : `${kept}.`;
}

export function createSpeaker(opts = {}) {
  const now = () => opts.now?.() ?? Date.now();

  /**
   * The utterance currently playing, or null.
   *
   * `endsAt` is when we expect it to finish. It is not authoritative - a voice
   * can run long - but it is far more reliable than speechSynthesis.speaking,
   * and it is never stuck, which is the property that matters here.
   */
  let current = null;
  /** Monotonic id, so a late callback cannot settle a newer utterance. */
  let seq = 0;
  /** When the air is clear again: end of speech plus the tail. */
  let quietAt = 0;

  const clear = (id) => {
    if (current?.id === id) {
      quietAt = now() + SPEECH_TAIL_MS;
      current = null;
    }
  };

  /**
   * Speak, subject to priority.
   *
   * @returns {Promise<{spoken:boolean, refused?:string, cut?:boolean}>}
   *   spoken=false means nothing was said and the caller still owes the rider
   *   this line - guidance relies on that to stay due rather than be lost.
   */
  async function say(text, {
    lang,
    priority = PRIORITY.ANSWER,
    cap = MAX_WORDS,
    rate = SPEECH_RATE,
  } = {}) {
    const body = cap ? capWords(text, cap) : String(text || '').trim();
    if (!body) return { spoken: false, refused: 'empty' };

    // Equal priority pre-empts: a newer answer supersedes an older one, and a
    // second alert must not wait behind the first. Only LOWER priority is
    // refused outright, which is the rule that keeps guidance off the air
    // while the rider is being spoken to.
    if (current && priority < current.priority) {
      return { spoken: false, refused: 'busy' };
    }

    if (current) {
      current.cut = true;
      const outgoing = current;
      current = null;
      outgoing.settle?.({ spoken: true, cut: true });
    }

    const id = ++seq;
    const expected = estimateMs(body, rate);
    const entry = { id, priority, endsAt: now() + expected, cut: false, settle: null };
    current = entry;
    quietAt = entry.endsAt + SPEECH_TAIL_MS;

    return new Promise((resolve) => {
      let settled = false;
      const settle = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        resolve(v);
      };
      entry.settle = settle;

      /**
       * Chrome drops onend for short utterances often enough that the state
       * machine cannot depend on it. The watchdog is generous - twice the
       * estimate plus two seconds - because its job is to stop a hang, not to
       * time the speech. If it ever fires, the utterance really is stuck, so
       * it also cancels: leaving the synthesiser running behind a state
       * machine that has moved on is what produced answers cut off mid-word
       * by the NEXT utterance's cancel().
       */
      const watchdog = setTimeout(() => {
        if (current?.id === id) rawStop();
        clear(id);
        settle({ spoken: true, cut: false, watchdog: true });
      }, expected * 2 + 2000);

      rawSpeak(body, {
        lang,
        rate,
        onEnd: () => {
          clear(id);
          settle({ spoken: true, cut: entry.cut });
        },
      }).then(() => {
        // rawSpeak resolves on its own estimate as well; harmless once
        // settled, and a second safety net if onEnd never arrives.
        clear(id);
        settle({ spoken: true, cut: entry.cut });
      });
    });
  }

  /** FR-19 / FR-22: stop at once and leave the air clear. */
  function stop() {
    rawStop();
    const entry = current;
    current = null;
    quietAt = now() + SPEECH_TAIL_MS;
    entry?.settle?.({ spoken: true, cut: true });
  }

  /**
   * When the microphone may safely open.
   *
   * The input pipeline waits for this instead of polling the browser's
   * speaking flag. Returns a timestamp in the past when the air is already
   * clear, so the caller can subtract and get zero or less.
   */
  function quietUntil() {
    if (current) return Math.max(quietAt, current.endsAt + SPEECH_TAIL_MS);
    return quietAt;
  }

  /** Our own truth, not the browser's. */
  function isSpeaking() {
    return Boolean(current) && now() < current.endsAt + SPEECH_TAIL_MS;
  }

  const CHIMES = {
    listening: chimeListening,
    stopped: chimeStopped,
    confirm: chimeConfirm,
    alert: chimeAlert,
  };

  /**
   * Chimes go through the speaker too, so that "the app is making a sound"
   * has one meaning. A chime does not pre-empt speech - they occupy different
   * moments by design - but routing them here is what lets the input pipeline
   * guarantee the listening chime is never fired while the app is still
   * talking, which is how the rider ended up being invited to speak over the
   * end of a prompt.
   */
  function chime(kind) {
    const fn = CHIMES[kind];
    if (!fn) return false;
    try { fn(); } catch { /* no audio context - the UI still shows the state */ }
    return true;
  }

  return {
    say,
    stop,
    chime,
    quietUntil,
    isSpeaking,
    get speaking() { return isSpeaking(); },
  };
}

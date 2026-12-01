/**
 * Spoken replies, as the web app's `voice/tts.js` contract.
 *
 * `voice/speaker.js` is shared unchanged and sits on top of this: it owns
 * priority, the NFR-07 word cap and the "am I talking" truth that keeps the
 * microphone from opening into the app's own voice. This file only has to
 * start and stop sound.
 *
 * Android's TextToSpeech is a genuine improvement on the browser's, and for a
 * reason that mattered all through the web build: it does not drop the
 * completion callback. The web version needed a watchdog because Chrome
 * silently loses `onend` for short utterances and leaves `speaking` stuck
 * true after `cancel()`. The speaker's watchdog stays - it costs nothing and
 * this has not been measured on cheap handsets - but it should stop firing.
 */
import * as Speech from 'expo-speech';

let voices = [];
let loaded = false;

async function loadVoices() {
  if (loaded) return voices;
  try {
    voices = await Speech.getAvailableVoicesAsync();
    loaded = true;
  } catch {
    voices = [];
  }
  return voices;
}
loadVoices();

/**
 * Pick a voice for a language, preferring Indian variants.
 * FR-12: English for English or code-mixed input; Hindi, Tamil or Kannada
 * only for single-language input, else fall back to en-IN.
 */
export function pickVoice(lang = 'en-IN') {
  const want = String(lang).replace('_', '-');
  const exact = voices.find((v) => v.language?.replace('_', '-') === want);
  if (exact) return exact;

  const base = want.split('-')[0];
  const sameLang = voices.find((v) => v.language?.startsWith(base));
  if (sameLang) return sameLang;

  return voices.find((v) => v.language?.replace('_', '-') === 'en-IN')
    || voices.find((v) => v.language?.startsWith('en'))
    || null;
}

/**
 * Is there a voice that can actually pronounce this language?
 *
 * pickVoice falls back to en-IN when the phone has no Tamil or Kannada voice,
 * which is right for an English reply but WRONG for reading a rider's own
 * words back: an English voice handed Tamil script produces silence, and the
 * rider concludes the app is broken. Callers that speak user-supplied text
 * check this first.
 *
 * Unlike the browser, Android can install a missing language on request -
 * worth offering once, while stationary, rather than silently degrading for
 * the whole trip. Not built; see README.
 */
export function canSpeakLang(lang = 'en-IN') {
  const base = String(lang).split('-')[0];
  return voices.some((v) => v.language?.replace('_', '-').startsWith(base));
}

export function availableLangs() {
  return [...new Set(voices.map((v) => v.language?.replace('_', '-')).filter(Boolean))];
}

/**
 * Speak, cancelling anything already playing.
 *
 * Always pre-empts, like the web version: queueing would make a safety alert
 * wait for the sentence it is meant to interrupt (FR-22, NFR-02).
 */
export function speak(text, opts = {}) {
  return new Promise((resolve) => {
    const body = String(text || '').trim();
    if (!body) return resolve();

    Speech.stop();

    let settled = false;
    const done = () => { if (!settled) { settled = true; opts.onEnd?.(); resolve(); } };

    const voice = pickVoice(opts.lang || 'en-IN');
    Speech.speak(body, {
      language: voice?.language || opts.lang || 'en-IN',
      voice: voice?.identifier,
      // Slightly brisk: an answer has to fit inside 4s of audio (NFR-07).
      rate: opts.rate ?? 1.05,
      pitch: opts.pitch ?? 1,
      onStart: () => opts.onStart?.(),
      onDone: done,
      onStopped: done,
      onError: done,
    });
  });
}

/** FR-19 ("No"/Cancel) and FR-22 (alerts). */
export function stopSpeaking() {
  try { Speech.stop(); } catch { /* nothing playing */ }
}

export const ttsSupported = () => true;

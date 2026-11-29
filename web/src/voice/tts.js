/**
 * Spoken replies via the browser's speechSynthesis.
 *
 * FR-22 / NFR-02: a safety alert or a cancellation must interrupt an answer
 * already in progress, with the alert audible within 500ms. speak() therefore
 * always cancels whatever is queued first - speechSynthesis queues by default,
 * which would make an alert wait for the sentence it is meant to pre-empt.
 */

const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;

let voices = [];
function loadVoices() {
  if (!synth) return;
  voices = synth.getVoices() || [];
}
if (synth) {
  loadVoices();
  synth.onvoiceschanged = loadVoices;
}

/**
 * Pick the best available voice for a language, preferring Indian variants.
 * FR-12: reply in English for English or code-mixed input; in Hindi, Tamil or
 * Kannada only for single-language input, else fall back to en-IN.
 */
export function pickVoice(lang = 'en-IN') {
  loadVoices(); // re-read every time: a headset or a new language pack
                // can add voices mid-session, and a stale list reads as "no
                // voice for this language", which silently degrades replies.
  const exact = voices.find((v) => v.lang?.replace('_', '-') === lang);
  if (exact) return exact;

  const base = lang.split('-')[0];
  const sameLang = voices.find((v) => v.lang?.startsWith(base));
  if (sameLang) return sameLang;

  // Phone lacks a Tamil/Kannada voice - fall back to en-IN rather than
  // producing silence (SRS section 10 risk).
  const indianEnglish = voices.find((v) => v.lang?.replace('_', '-') === 'en-IN');
  return indianEnglish || voices.find((v) => v.lang?.startsWith('en')) || null;
}

/** Which languages this phone can actually speak - shown in the demo panel. */
export function availableLangs() {
  loadVoices(); // re-read every time: a headset or a new language pack
                // can add voices mid-session, and a stale list reads as "no
                // voice for this language", which silently degrades replies.
  return [...new Set(voices.map((v) => v.lang?.replace('_', '-')).filter(Boolean))];
}

/**
 * Is there a voice that can actually pronounce this language?
 *
 * pickVoice() falls back to en-IN when the phone has no Tamil/Kannada voice,
 * which is right for an English reply but WRONG for reading back a rider's
 * own words: an English voice handed Tamil script renders silence, so the
 * rider hears nothing and assumes the app is broken. Callers that speak
 * user-supplied text check this first.
 */
export function canSpeakLang(lang = 'en-IN') {
  loadVoices(); // re-read every time: a headset or a new language pack
                // can add voices mid-session, and a stale list reads as "no
                // voice for this language", which silently degrades replies.
  const base = String(lang).split('-')[0];
  return voices.some((v) => v.lang?.replace('_', '-').startsWith(base));
}

/**
 * Speak text, cancelling anything in progress.
 *
 * @param {string} text
 * @param {object} opts { lang, rate, onStart, onEnd, priority }
 * @returns {Promise<void>} resolves when speech ends (or immediately if cut off)
 */
export function speak(text, opts = {}) {
  return new Promise((resolve) => {
    if (!synth || !text) return resolve();

    // Always pre-empt. Queuing would delay an alert past NFR-02's 500ms.
    synth.cancel();

    const u = new SpeechSynthesisUtterance(String(text));
    const lang = opts.lang || 'en-IN';
    const v = pickVoice(lang);
    if (v) u.voice = v;
    u.lang = v?.lang || lang;
    // Slightly brisk: the answer must fit inside 4s of audio (NFR-07).
    u.rate = opts.rate ?? 1.05;
    u.pitch = opts.pitch ?? 1;
    u.volume = opts.volume ?? 1;

    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    u.onstart = () => opts.onStart?.();
    u.onend = () => { opts.onEnd?.(); done(); };
    u.onerror = () => { opts.onEnd?.(); done(); };

    // Chrome occasionally drops onend for short utterances; never hang the
    // state machine on it.
    const ms = Math.max(1500, String(text).split(/\s+/).length * 420);
    setTimeout(done, ms + 1200);

    synth.speak(u);
  });
}

/**
 * (removed) speakSequence()
 *
 * This spoke a code-mixed sentence as several utterances, one per script, so
 * each run could use a voice that could pronounce it. It was written for the
 * readback, and the readback no longer wants it: switching voices mid-sentence
 * sounds like two speakers arguing about what the rider said, and the rule
 * now is one utterance in one voice, falling back to a question the primary
 * voice CAN say when it cannot read the script.
 *
 * Kept as a note rather than deleted silently, because "read each script in
 * its own voice" is an obvious idea that someone will have again.
 */

/** Stop immediately - FR-19 ("No"/Cancel) and FR-22 (alerts). */
export function stopSpeaking() {
  try { synth?.cancel(); } catch { /* no-op */ }
}

// NOTE: there is deliberately no isSpeaking() here. The browser's flag is
// not trustworthy - Chrome leaves it stuck true after cancel() and sometimes
// never sets it at all for short utterances - and anything that asks this
// question is about to decide whether to open a microphone. voice/speaker.js
// answers it from what it actually started, which is the only honest source.
export const ttsSupported = () => Boolean(synth);

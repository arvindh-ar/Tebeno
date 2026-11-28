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
 * Speak several parts back to back, each in its own language.
 *
 * Needed because speak() cancels whatever is playing before it starts - that
 * is deliberate (NFR-02: an alert must pre-empt, not queue), but it makes
 * speak() unusable for a code-mixed sentence, where each call would cut off
 * the one before it. This cancels ONCE, then queues the parts.
 *
 * @param {Array<{text:string, lang:string}>} parts
 * @returns {Promise<void>} resolves when the last part ends
 */
export function speakSequence(parts, opts = {}) {
  const list = (parts || []).filter((p) => p && String(p.text).trim());
  if (!synth || !list.length) return Promise.resolve();

  synth.cancel(); // once, for the whole sequence

  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };

    let totalWords = 0;
    list.forEach((part, i) => {
      const u = new SpeechSynthesisUtterance(String(part.text));
      const lang = part.lang || 'en-IN';
      const v = pickVoice(lang);
      if (v) u.voice = v;
      u.lang = v?.lang || lang;
      u.rate = opts.rate ?? 1.05;
      u.pitch = opts.pitch ?? 1;
      u.volume = opts.volume ?? 1;
      totalWords += String(part.text).split(/\s+/).length;

      if (i === list.length - 1) {
        u.onend = () => { opts.onEnd?.(); done(); };
        u.onerror = () => { opts.onEnd?.(); done(); };
      }
      synth.speak(u);
    });

    // Same guard as speak(): Chrome drops onend for short utterances, and a
    // sequence must never hang the state machine.
    const ms = Math.max(1500, totalWords * 420);
    setTimeout(done, ms + 1200);
  });
}

/** Stop immediately - FR-19 ("No"/Cancel) and FR-22 (alerts). */
export function stopSpeaking() {
  try { synth?.cancel(); } catch { /* no-op */ }
}

export const isSpeaking = () => Boolean(synth?.speaking);
export const ttsSupported = () => Boolean(synth);

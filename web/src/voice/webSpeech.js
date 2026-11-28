/**
 * Web Speech API fallback (FR-08).
 *
 * Used when the backend or Gemini is unreachable or over quota. It is free,
 * needs no key, and runs entirely in Chrome - which is exactly why it is the
 * safety net for the SRS section 10 risk "Gemini free-tier rate limit hit
 * during the demo".
 *
 * Its limitation matters for FR-21: it recognises live audio and cannot
 * re-process a stored clip. So in fallback mode a wrong-language retry has to
 * listen once more in the second language instead of re-reading the same clip.
 */

function Recognition() {
  return typeof window !== 'undefined'
    ? window.SpeechRecognition || window.webkitSpeechRecognition
    : null;
}

export const webSpeechSupported = () => Boolean(Recognition());

/**
 * Listen once and resolve with a transcript.
 *
 * @param {object} opts { lang, signal, onPartial }
 * @returns {Promise<{transcript:string, confidence:number, engine:string, lang:string}>}
 */
export function listenOnce(opts = {}) {
  const Ctor = Recognition();
  if (!Ctor) return Promise.reject(Object.assign(new Error('Web Speech unavailable'), { code: 'NO_WEBSPEECH' }));

  return new Promise((resolve, reject) => {
    const rec = new Ctor();
    rec.lang = opts.lang || 'en-IN';
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.continuous = false;

    let finalText = '';
    // Unlike Gemini, Web Speech DOES give a confidence score. We keep it for
    // the engine comparison in the log, but intent confidence still comes
    // from the local matcher so both engines are scored the same way.
    let confidence = 0;
    let settled = false;

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      try { rec.stop(); } catch { /* already stopped */ }
      fn(arg);
    };

    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          finalText += r[0].transcript;
          confidence = r[0].confidence ?? 0;
        } else {
          interim += r[0].transcript;
        }
      }
      if (interim) opts.onPartial?.(interim);
    };

    rec.onerror = (e) => {
      if (e.error === 'no-speech') {
        // Treat as an empty turn, not a hard failure - FR-17 handles it.
        return finish(resolve, { transcript: '', confidence: 0, engine: 'webspeech', lang: rec.lang, noSpeech: true });
      }
      finish(reject, Object.assign(new Error(e.error || 'web speech error'), { code: 'WEBSPEECH_ERROR' }));
    };

    rec.onend = () =>
      finish(resolve, {
        transcript: finalText.trim(),
        confidence,
        engine: 'webspeech',
        lang: rec.lang,
      });

    if (opts.signal) {
      if (opts.signal.aborted) return finish(resolve, { transcript: '', confidence: 0, engine: 'webspeech', lang: rec.lang });
      opts.signal.addEventListener('abort', () => { try { rec.stop(); } catch { /* noop */ } }, { once: true });
    }

    try {
      rec.start();
    } catch (e) {
      finish(reject, e);
    }
  });
}

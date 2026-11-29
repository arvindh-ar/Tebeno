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
    /**
     * `continuous` is what stops Chrome ending the session on its own.
     *
     * With it false - the old default here - the recogniser decides when the
     * turn is over, and it decides early: a few hundred milliseconds in,
     * having heard nothing, most often when the rider's language is not the
     * one it is set to. The caller was left restarting it, and every restart
     * is a moment the microphone is not listening, which is how speech ends
     * up falling between two sessions and never being caught at all.
     *
     * With it true the session stays open and the CALLER decides when the
     * window is over, which is what voice/listener.js is for. Endpointing is
     * not lost: the first final result still resolves immediately, below.
     */
    rec.continuous = opts.continuous ?? false;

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

    // The microphone is live from here. The caller chimes from this, not
    // before start() - on this engine the gap between "we asked" and "it is
    // listening" includes a permission prompt on the first turn, and a chime
    // fired across that gap invites the rider to speak into nothing.
    rec.onstart = () => opts.onStart?.();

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

      // The rider finished a phrase. Answer it now rather than holding the
      // window open for the rest of its budget - in continuous mode nothing
      // else would end the session, and a rider who has asked their question
      // should not have to wait out a timeout to be answered.
      if (finalText.trim()) {
        finish(resolve, {
          transcript: finalText.trim(), confidence, engine: 'webspeech', lang: rec.lang,
        });
      }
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

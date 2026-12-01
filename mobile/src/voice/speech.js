/**
 * On-device speech recognition, as the web app's `voice/webSpeech.js`
 * contract: `listenOnce({ lang, signal, continuous, onStart, onPartial })`.
 *
 * THIS IS THE REASON FOR THE MOBILE APP.
 *
 * The browser's recogniser is not local. Chrome streams the audio to Google
 * and reads the text back, so it needs a working route to that service - and
 * when it does not have one it fails with `network`, hears nothing, and looks
 * exactly like a dead microphone. That single limitation produced a long run
 * of bug reports on the web version, and no amount of client-side care fixes
 * it, because the failure is not on the client.
 *
 * Android's recogniser runs on the device. With `requiresOnDeviceRecognition`
 * it needs no network at all, which removes in one step: the `network`
 * failure, the Gemini speech-to-text round trip (measured 3.3-4.0s), and the
 * free-tier daily quota that silenced the whole app for eleven hours.
 *
 * Gemini stays the better transcriber for code-mixed Tanglish and stays the
 * primary when it is reachable. The difference is that the fallback is now
 * genuinely offline rather than differently-online.
 */
import {
  ExpoSpeechRecognitionModule,
  addSpeechRecognitionListener,
} from 'expo-speech-recognition';

export const webSpeechSupported = () => true;

/**
 * Listen once and resolve with a transcript.
 *
 * The contract is the web one exactly, so `voice/listener.js` is shared
 * unchanged - including `continuous`, which the listener sets to true so that
 * IT owns when the window ends rather than the recogniser ending it early.
 * On the web that mattered enormously: Chrome ends a session a few hundred
 * milliseconds in when it recognises nothing, which is routine on code-mixed
 * speech, and the rider was cut off before they could speak.
 */
export function listenOnce(opts = {}) {
  return new Promise((resolve, reject) => {
    const lang = opts.lang || 'en-IN';
    let finalText = '';
    let confidence = 0;
    let settled = false;
    const subs = [];

    const cleanup = () => {
      subs.forEach((s) => { try { s.remove(); } catch { /* already gone */ } });
      try { ExpoSpeechRecognitionModule.stop(); } catch { /* already stopped */ }
    };

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(arg);
    };

    subs.push(addSpeechRecognitionListener('start', () => opts.onStart?.()));

    subs.push(addSpeechRecognitionListener('result', (e) => {
      const best = e.results?.[0];
      if (!best) return;
      if (e.isFinal) {
        finalText += best.transcript || '';
        confidence = best.confidence ?? 0;
        // Resolve on the first final result rather than waiting out the
        // window. In continuous mode nothing else would end the session, and
        // a rider who has finished asking should not wait for a timeout.
        if (finalText.trim()) {
          finish(resolve, {
            transcript: finalText.trim(), confidence, engine: 'android', lang,
          });
        }
      } else {
        opts.onPartial?.(best.transcript || '');
      }
    }));

    subs.push(addSpeechRecognitionListener('error', (e) => {
      // Treated as an empty turn, not a hard failure - FR-17 handles silence.
      if (e.error === 'no-speech') {
        return finish(resolve, { transcript: '', confidence: 0, engine: 'android', lang, noSpeech: true });
      }
      finish(reject, Object.assign(new Error(e.error || 'speech error'), { code: 'SPEECH_ERROR' }));
    }));

    subs.push(addSpeechRecognitionListener('end', () => {
      finish(resolve, { transcript: finalText.trim(), confidence, engine: 'android', lang });
    }));

    if (opts.signal) {
      if (opts.signal.aborted) return finish(resolve, { transcript: '', confidence: 0, engine: 'android', lang });
      opts.signal.addEventListener('abort', () => {
        // Resolve with whatever was heard, never discard it: the listener
        // aborts this when the window's budget is spent, and the words so far
        // are still the rider's question.
        finish(resolve, { transcript: finalText.trim(), confidence, engine: 'android', lang });
      }, { once: true });
    }

    try {
      ExpoSpeechRecognitionModule.start({
        lang,
        interimResults: true,
        continuous: opts.continuous ?? false,
        // The whole point. Falls back to the network recogniser automatically
        // when the device has no offline model for this language, so a phone
        // without a Tamil pack still works, just not offline.
        requiresOnDeviceRecognition: opts.onDevice ?? true,
        // FR-09: route place names, so "Nungambakkam" survives.
        contextualStrings: opts.vocabulary || [],
        addsPunctuation: false,
      });
    } catch (e) {
      finish(reject, e);
    }
  });
}

/** Ask once, while stationary. Denied permission is not a mid-ride problem. */
export async function requestPermissions() {
  const r = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
  return Boolean(r?.granted);
}

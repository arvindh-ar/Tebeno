/**
 * Push-to-talk capture from the Bluetooth helmet mic (FR-05, FR-06, FR-17).
 *
 * Two things this deliberately does:
 *
 *  - It KEEPS the recorded Blob after upload. FR-21 re-transcribes the *same*
 *    clip with a second language hint rather than asking the rider to repeat,
 *    so the audio has to survive the first attempt.
 *  - It measures noise level while recording, which goes into the interaction
 *    log (section 8) as `noiseDb` for the accuracy-vs-noise analysis.
 *
 * Recording happens ONLY inside a push-to-talk window - never continuously -
 * so pillion conversations are not captured (section 8, privacy).
 */

/** FR-17: stop after this much silence, with a chime. */
export const SILENCE_TIMEOUT_MS = 5000;
/** Hard ceiling - a rider question is short; this stops a stuck session. */
export const MAX_RECORDING_MS = 12000;
/** Below this RMS we consider the rider not to be speaking. */
const SILENCE_RMS = 0.015;

function preferredMimeType() {
  // Gemini accepts audio/webm; the ;codecs= suffix is not documented as
  // accepted, so the server strips it before sending.
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const t of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(t)) return t;
  }
  return '';
}

export function recorderSupported() {
  return typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
}

/**
 * Record one push-to-talk utterance.
 *
 * @param {object} opts
 *   onLevel(rms)      live mic level, for the UI meter
 *   onSilenceStop()   fired when FR-17's silence timeout ends the recording
 *   signal            AbortSignal to stop early (button released, cancel)
 * @returns {Promise<{blob:Blob, mimeType:string, durationMs:number, peakDb:number, stoppedBy:string}>}
 */
export async function recordUtterance(opts = {}) {
  if (!recorderSupported()) throw Object.assign(new Error('MediaRecorder unavailable'), { code: 'NO_RECORDER' });

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      // A helmet mic in 75-95dB wind needs the browser's own cleanup.
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });

  const mimeType = preferredMimeType();
  const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks = [];
  const startedAt = Date.now();

  // --- level metering + silence detection --------------------------------
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  const source = ac.createMediaStreamSource(stream);
  const analyser = ac.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);

  let peakRms = 0;
  let lastVoiceAt = Date.now();
  let heardVoice = false;
  let stoppedBy = 'manual';

  const meter = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const rms = Math.sqrt(sum / buf.length);
    if (rms > peakRms) peakRms = rms;
    opts.onLevel?.(rms);

    if (rms > SILENCE_RMS) {
      lastVoiceAt = Date.now();
      heardVoice = true;
    } else if (heardVoice && Date.now() - lastVoiceAt > SILENCE_TIMEOUT_MS) {
      // FR-17: 5s of silence after speech ends the turn.
      stoppedBy = 'silence';
      stop();
    }
  }, 100);

  const hardStop = setTimeout(() => { stoppedBy = 'timeout'; stop(); }, MAX_RECORDING_MS);

  function stop() {
    if (rec.state !== 'inactive') {
      try { rec.stop(); } catch { /* already stopping */ }
    }
  }

  if (opts.signal) {
    if (opts.signal.aborted) stop();
    else opts.signal.addEventListener('abort', () => { stoppedBy = 'released'; stop(); }, { once: true });
  }

  const result = await new Promise((resolve, reject) => {
    rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    rec.onerror = (e) => reject(e.error || new Error('recording failed'));
    rec.onstop = () => {
      const type = rec.mimeType || mimeType || 'audio/webm';
      resolve({
        blob: new Blob(chunks, { type }),
        mimeType: type,
        durationMs: Date.now() - startedAt,
        // Rough dB SPL estimate for the log. Not calibrated - it is only used
        // to correlate accuracy with noise, not as an absolute measurement.
        peakDb: peakRms > 0 ? Math.round(20 * Math.log10(peakRms) + 94) : 0,
        stoppedBy,
        heardVoice,
      });
    };
    rec.start();
  });

  clearInterval(meter);
  clearTimeout(hardStop);
  stream.getTracks().forEach((t) => t.stop());
  ac.close().catch(() => {});

  if (result.stoppedBy === 'silence') opts.onSilenceStop?.();
  return result;
}

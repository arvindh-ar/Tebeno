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

/**
 * How long after the microphone opens before anything counts as the rider
 * speaking.
 *
 * The listening chime is two tones totalling about 240ms, and it is played
 * JUST BEFORE this recorder opens the microphone - so the mic is live while
 * the chime is still sounding, and on a laptop speaker or an open-face helmet
 * it is loud enough to cross the voice threshold.
 *
 * The damage is not that the chime is recorded. It is that `heardVoice` gets
 * set by it, which means (a) the 5-second silence timer starts running from
 * the chime instead of from the rider's last word, and (b) a clip containing
 * nothing but a chime is treated as speech and sent to be transcribed, so an
 * empty result is reported as a failure rather than as silence.
 *
 * Audio from this window is still captured and still reaches the transcriber.
 * It is only ignored for the purpose of deciding whether a human spoke.
 */
export const WARMUP_MS = 400;

/**
 * The turn cannot end on silence before this long, whatever the microphone
 * thinks it heard.
 *
 * Reported from use: after "Say that again?" the app "started recording and
 * immediately stopped, giving me no time to speak". Two things can set
 * `heardVoice` before the rider has said anything - the tail of the app's own
 * spoken prompt leaking from the helmet speaker into the helmet microphone,
 * and a single cough or horn. Once it is set, the 5-second silence timer runs
 * from THAT moment, so a rider who takes a breath first can find the window
 * already closing.
 *
 * This floor means the rider always gets a usable window. It costs nothing
 * when they speak immediately, because the timer only matters after they
 * stop.
 */
export const MIN_LISTEN_MS = 2500;

/**
 * How long the app's own speech is allowed to suppress voice detection.
 * Long enough to cover a short spoken prompt, short enough that Chrome's
 * stuck `speaking` flag cannot silence the whole turn.
 */
export const SPEAKING_GUARD_MS = 2000;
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
/**
 * (removed) warmMic()
 *
 * This used to open the microphone on the first gesture and immediately stop
 * the tracks, to get the permission dialog out of the way before a turn. It
 * solved the right problem the wrong way: acquiring and releasing the device
 * microseconds before acquiring it again is churn that some Windows audio
 * drivers simply fail, which looks to the rider like "mic on, chime, mic off"
 * and no audio at all.
 *
 * The permission race is now handled by chiming from `onReady` instead - the
 * chime fires once the stream is genuinely open, so the dialog can take as
 * long as it likes and the rider is never invited to speak into a microphone
 * that does not exist yet.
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

  // The microphone is OPEN from here. The caller chimes now rather than
  // before, so the chime means "I am listening" instead of "I am about to ask
  // the browser whether I may listen" - on the first turn those are seconds
  // apart, because the permission dialog sits between them.
  opts.onReady?.();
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
    opts.onLevel?.(rms);

    const openFor = Date.now() - startedAt;

    // Still hearing the chime. Show the level so the meter looks alive, but
    // do not let it decide that the rider has started talking.
    if (openFor < (opts.warmupMs ?? WARMUP_MS)) return;

    // The app is talking. Anything the microphone picks up right now is the
    // app's own voice coming back through the helmet speaker, not the rider -
    // and counting it starts the silence timer against someone who has not
    // spoken yet.
    //
    // `isAppSpeaking` comes from voice/speaker.js, which KNOWS what it
    // started and when it should be finished. That is why the guard below it
    // is bounded and this one is not: the fallback reads
    // speechSynthesis.speaking, which Chrome is known to leave stuck true
    // after cancel(), and an unbounded check on a stuck flag would disable
    // voice detection for the ENTIRE window - the rider talks, nothing is
    // ever registered, and the turn runs to the hard cap and is discarded.
    //
    // With an authoritative answer there is nothing to be defensive about,
    // and the microphone is never open into the app's own voice at all,
    // because the listener waits for quiet before opening it.
    if (opts.isAppSpeaking) {
      if (opts.isAppSpeaking()) return;
    } else if (openFor < SPEAKING_GUARD_MS) {
      try {
        if (globalThis.speechSynthesis?.speaking) return;
      } catch { /* no speechSynthesis - nothing to exclude */ }
    }

    if (rms > peakRms) peakRms = rms;

    if (rms > SILENCE_RMS) {
      lastVoiceAt = Date.now();
      heardVoice = true;
    } else if (
      heardVoice
      && openFor > (opts.minListenMs ?? MIN_LISTEN_MS)
      && Date.now() - lastVoiceAt > SILENCE_TIMEOUT_MS
    ) {
      // FR-17: 5s of silence after speech ends the turn - but never before
      // the rider has had a real window to start in.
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

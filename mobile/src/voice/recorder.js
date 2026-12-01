/**
 * Push-to-talk capture, as the web app's `voice/recorder.js` contract:
 * `recordUtterance(opts) -> { clip, heardVoice, peakDb, stoppedBy, ... }`.
 *
 * Recording happens ONLY inside a push-to-talk window, never continuously, so
 * pillion conversations are not captured.
 *
 * The thresholds below are the web app's, and they are not arbitrary - each
 * one is a bug that was reported from riding:
 *
 *   WARMUP_MS       the chime is still sounding when the microphone opens,
 *                   and on a helmet speaker it crosses the voice threshold.
 *                   Counting it starts the silence timer from the chime
 *                   rather than from the rider.
 *   MIN_LISTEN_MS   "it started recording and immediately stopped, giving me
 *                   no time to speak." A cough, a horn, or the tail of the
 *                   app's own prompt sets heardVoice before the rider has
 *                   said anything.
 *   SILENCE_TIMEOUT 5s of quiet after speech ends the turn (FR-17).
 */
import { AudioModule, RecordingPresets } from 'expo-audio';

/** FR-17: stop after this much silence, with a chime. */
export const SILENCE_TIMEOUT_MS = 5000;
/** A rider's question is short; this stops a stuck session. */
export const MAX_RECORDING_MS = 12000;
/** Nothing counts as speech before this - see CHIME_LISTENING_MS in chime.js. */
export const WARMUP_MS = 400;
/** The turn cannot end on silence before this, whatever the mic thinks. */
export const MIN_LISTEN_MS = 2500;
/** Kept for contract parity; the speaker's exact quietUntil() supersedes it. */
export const SPEAKING_GUARD_MS = 2000;

/** Below this RMS the rider is not speaking. Matches VOICE_RMS in machine.js. */
const SILENCE_RMS = 0.015;
/** Metering arrives as dBFS; this is SILENCE_RMS expressed that way. */
const SILENCE_DBFS = 20 * Math.log10(SILENCE_RMS); // about -36.5

export const recorderSupported = () => true;

const dbfsToRms = (db) => (Number.isFinite(db) ? Math.pow(10, db / 20) : 0);

/**
 * Record one push-to-talk utterance.
 *
 * ONE CONTRACT DIFFERENCE from the web version, and it is unavoidable: there
 * is no Blob. React Native uploads a file as `{ uri, name, type }`, so that
 * is what `clip.blob` carries here. `api.transcribe` has to accept either
 * shape - it is the only place in the shared code that touches it.
 */
export async function recordUtterance(opts = {}) {
  const granted = await AudioModule.requestRecordingPermissionsAsync();
  if (!granted?.granted) {
    throw Object.assign(new Error('microphone permission denied'), { code: 'NO_PERMISSION' });
  }

  // TODO(bluetooth): select the HFP route explicitly rather than waiting
  // BT_SWITCH_DELAY_MS and hoping. Android exposes setCommunicationDevice,
  // which reports when the route is actually live - that would replace a
  // blind 700ms delay with a real signal, and is one of the main reasons to
  // be native at all. Needs a small native module; not written.
  await AudioModule.setAudioModeAsync({
    allowsRecording: true,
    playsInSilentMode: true,
    shouldRouteThroughEarpiece: false,
  });

  const recorder = new AudioModule.AudioRecorder({
    ...RecordingPresets.HIGH_QUALITY,
    isMeteringEnabled: true,
  });

  await recorder.prepareToRecordAsync();
  recorder.record();

  // The microphone is OPEN from here. The caller chimes now rather than
  // before, so the chime means "I am listening" rather than "I am about to
  // ask whether I may listen" - on the first turn those are seconds apart.
  opts.onReady?.();

  const startedAt = Date.now();
  let peakRms = 0;
  let lastVoiceAt = Date.now();
  let heardVoice = false;
  let stoppedBy = 'manual';

  await new Promise((resolve) => {
    const finish = (why) => {
      stoppedBy = why;
      clearInterval(meter);
      clearTimeout(hardStop);
      resolve();
    };

    const meter = setInterval(() => {
      const status = recorder.getStatus?.() || {};
      const rms = dbfsToRms(status.metering ?? SILENCE_DBFS);
      opts.onLevel?.(rms);

      const openFor = Date.now() - startedAt;

      // Still hearing the chime: show the level so the meter looks alive, but
      // do not let it decide the rider has started talking.
      if (openFor < (opts.warmupMs ?? WARMUP_MS)) return;

      // The app is talking, and what the microphone hears is the app's own
      // voice returning through the helmet speaker. The speaker knows exactly
      // when it started and when it should be done, so unlike the web version
      // this needs no bounded guess.
      if (opts.isAppSpeaking?.()) return;

      if (rms > peakRms) peakRms = rms;

      if (rms > SILENCE_RMS) {
        lastVoiceAt = Date.now();
        heardVoice = true;
      } else if (
        heardVoice
        && openFor > (opts.minListenMs ?? MIN_LISTEN_MS)
        && Date.now() - lastVoiceAt > SILENCE_TIMEOUT_MS
      ) {
        finish('silence');
      }
    }, 100);

    const hardStop = setTimeout(() => finish('timeout'), MAX_RECORDING_MS);

    if (opts.signal) {
      if (opts.signal.aborted) finish('released');
      else opts.signal.addEventListener('abort', () => finish('released'), { once: true });
    }
  });

  await recorder.stop();
  const uri = recorder.uri;

  const result = {
    blob: uri ? { uri, name: 'utterance.m4a', type: 'audio/m4a' } : null,
    mimeType: 'audio/m4a',
    durationMs: Date.now() - startedAt,
    // Rough dB SPL estimate for the interaction log. Not calibrated - it is
    // only used to correlate accuracy with noise.
    peakDb: peakRms > 0 ? Math.round(20 * Math.log10(peakRms) + 94) : 0,
    stoppedBy,
    heardVoice,
  };

  if (stoppedBy === 'silence') opts.onSilenceStop?.();
  return result;
}

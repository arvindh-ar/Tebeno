/**
 * Short Web Audio chimes.
 *
 * FR-07: the "listening" chime plays AFTER the Bluetooth audio switch
 * completes, not before. Switching a helmet headset into HFP takes ~1s and
 * clips whatever is playing, so a chime fired too early is simply not heard -
 * and the rider starts talking into a mic that is not live yet.
 */

let ctx = null;

function audioCtx() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

function tone(freq, startAt, durationS, gainPeak = 0.25) {
  const ac = audioCtx();
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  osc.type = 'sine';
  osc.frequency.value = freq;

  // Shaped envelope - a raw square edge sounds like a glitch in a helmet.
  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.exponentialRampToValueAtTime(gainPeak, startAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + durationS);

  osc.connect(gain).connect(ac.destination);
  osc.start(startAt);
  osc.stop(startAt + durationS + 0.02);
}

/** Rising two-tone: "I am listening". */
const LISTEN_TONE_A_S = 0.1;
const LISTEN_TONE_B_S = 0.14;

/**
 * How long the listening chime sounds for.
 *
 * Exported because the recorder has to outwait it: the microphone opens while
 * this is still playing, and if the chime is allowed to count as speech the
 * silence timer starts from the chime rather than from the rider. See
 * WARMUP_MS in voice/recorder.js, which must stay larger than this.
 */
export const CHIME_LISTENING_MS = (LISTEN_TONE_A_S + LISTEN_TONE_B_S) * 1000;

export function chimeListening() {
  const t = audioCtx().currentTime;
  tone(660, t, LISTEN_TONE_A_S);
  tone(880, t + LISTEN_TONE_A_S, LISTEN_TONE_B_S);
}

/** Falling two-tone: "I stopped listening" (FR-17 silence timeout). */
export function chimeStopped() {
  const t = audioCtx().currentTime;
  tone(660, t, 0.1);
  tone(440, t + 0.1, 0.16);
}

/**
 * Questioning rise: "I heard you - now say yes or no".
 *
 * Deliberately different from chimeListening: that one means "ask me
 * something", this one means "answer me". A rider who cannot tell those
 * apart does not know whether the app is waiting for a question or a yes,
 * which is exactly the confusion the readback is meant to remove.
 */
export function chimeConfirm() {
  const t = audioCtx().currentTime;
  tone(740, t, 0.09);
  tone(990, t + 0.1, 0.1);
  tone(1240, t + 0.21, 0.16);
}

/** Urgent triple tone for safety alerts (FR-22). */
export function chimeAlert() {
  const t = audioCtx().currentTime;
  tone(980, t, 0.08, 0.35);
  tone(980, t + 0.12, 0.08, 0.35);
  tone(980, t + 0.24, 0.12, 0.35);
}

/**
 * The browser blocks audio until the page has had a user gesture. Call this
 * from the first tap so the chime is actually audible later.
 */
export function unlockAudio() {
  try {
    const ac = audioCtx();
    const buf = ac.createBuffer(1, 1, 22050);
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(ac.destination);
    src.start(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * How long to wait for the Bluetooth HFP switch before chiming (FR-07).
 * Measured on real headsets at roughly 0.6-1.2s; 700ms is a safe middle.
 * Zero when the rider is on the phone speaker, where there is no switch.
 */
export const BT_SWITCH_DELAY_MS = 700;

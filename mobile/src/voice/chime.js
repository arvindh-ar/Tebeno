/**
 * Chimes, as the web app's `voice/chime.js` contract.
 *
 * The web version synthesises these with Web Audio oscillators. There is no
 * Web Audio here, and shipping four .wav assets for four beeps is a poor
 * trade - so the tones are generated as WAV bytes in JavaScript and handed to
 * the audio player. Same sounds, same frequencies, no binary assets, and the
 * timings stay in one place rather than being baked into files nobody can
 * read.
 *
 * The timings are not decorative. CHIME_LISTENING_MS must stay SMALLER than
 * the recorder's WARMUP_MS, or the chime is heard as the rider speaking and
 * the silence timer starts against someone who has not said anything yet.
 */
import { AudioPlayer } from 'expo-audio';

const SAMPLE_RATE = 22050;

/** Build a mono 16-bit PCM WAV of summed tone segments, as a data URI. */
function wav(segments) {
  const total = Math.ceil(segments.reduce((n, s) => Math.max(n, s.at + s.dur), 0) * SAMPLE_RATE);
  const pcm = new Float32Array(total);

  for (const { freq, at, dur, gain = 0.25 } of segments) {
    const start = Math.floor(at * SAMPLE_RATE);
    const len = Math.floor(dur * SAMPLE_RATE);
    for (let i = 0; i < len; i++) {
      // Matches the Web Audio version's shaped envelope. A raw square edge
      // sounds like a glitch in a helmet, which reads as a fault.
      const t = i / len;
      const env = Math.min(1, t * 20) * Math.pow(1 - t, 1.5);
      pcm[start + i] += Math.sin(2 * Math.PI * freq * (i / SAMPLE_RATE)) * gain * env;
    }
  }

  const bytes = new Uint8Array(44 + total * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };

  ascii(0, 'RIFF');
  view.setUint32(4, 36 + total * 2, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);            // PCM
  view.setUint16(22, 1, true);            // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, total * 2, true);

  for (let i = 0; i < total; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(44 + i * 2, s * 0x7fff, true);
  }

  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return `data:audio/wav;base64,${global.btoa ? global.btoa(bin) : Buffer.from(bytes).toString('base64')}`;
}

const LISTEN_A_S = 0.1;
const LISTEN_B_S = 0.14;

/**
 * How long the listening chime sounds for.
 * Exported because the recorder has to outwait it - see WARMUP_MS there,
 * which must stay larger than this.
 */
export const CHIME_LISTENING_MS = (LISTEN_A_S + LISTEN_B_S) * 1000;

// Built once. Generating ~5KB of PCM per chime on every turn would be waste
// on the cheap handsets this is for.
const SOUNDS = {
  listening: wav([
    { freq: 660, at: 0, dur: LISTEN_A_S },
    { freq: 880, at: LISTEN_A_S, dur: LISTEN_B_S },
  ]),
  stopped: wav([
    { freq: 660, at: 0, dur: 0.1 },
    { freq: 440, at: 0.1, dur: 0.16 },
  ]),
  // Deliberately unlike `listening`: that one means "ask me something", this
  // means "answer me". A rider who cannot tell them apart does not know
  // whether a question or a yes is wanted.
  confirm: wav([
    { freq: 740, at: 0, dur: 0.09 },
    { freq: 990, at: 0.1, dur: 0.1 },
    { freq: 1240, at: 0.21, dur: 0.16 },
  ]),
  alert: wav([
    { freq: 980, at: 0, dur: 0.08, gain: 0.35 },
    { freq: 980, at: 0.12, dur: 0.08, gain: 0.35 },
    { freq: 980, at: 0.24, dur: 0.12, gain: 0.35 },
  ]),
};

const players = {};
function play(kind) {
  try {
    if (!players[kind]) players[kind] = new AudioPlayer({ uri: SOUNDS[kind] });
    players[kind].seekTo(0);
    players[kind].play();
  } catch {
    // A chime that will not play is not worth failing a turn over. The screen
    // still shows the state.
  }
}

export const chimeListening = () => play('listening');
export const chimeStopped = () => play('stopped');
export const chimeConfirm = () => play('confirm');
export const chimeAlert = () => play('alert');

/** Web-only: audio needs no user gesture to unlock here. */
export const unlockAudio = () => true;

/**
 * How long to wait for the Bluetooth HFP switch before chiming (FR-07).
 *
 * Measured on real headsets at roughly 0.6-1.2s on the web. Native can do
 * better than waiting blindly - `setCommunicationDevice` reports when the
 * route is actually live - so this is the fallback, not the plan. See the
 * TODO in recorder.js.
 */
export const BT_SWITCH_DELAY_MS = 700;

/**
 * Trace the EXACT speechSynthesis call order during a readback, with speech
 * that takes real time (as a browser does) rather than resolving instantly.
 *
 * Needs the server running. Run: node web/scripts/traceReadback.mjs
 */
const realFetch = globalThis.fetch;
globalThis.fetch = (u, o) => realFetch(String(u).replace(/^\/api/, 'http://localhost:8787'), o);
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.navigator = globalThis.navigator || {};

const t0 = Date.now();
const log = (...a) => console.log(String(Date.now() - t0).padStart(5) + 'ms ', ...a);

let live = null;
globalThis.SpeechSynthesisUtterance = class {
  constructor(t) { this.text = t; }
};
globalThis.speechSynthesis = {
  speaking: false,
  cancel() {
    if (live) {
      log('  CANCEL   <-- kills: "' + live.text + '"');
      live = null;
    } else {
      log('  cancel   (nothing playing)');
    }
  },
  getVoices: () => [{ lang: 'en-IN', name: 'test' }],
  speak(u) {
    log('  SPEAK    "' + u.text + '"');
    live = u;
    // Real speech takes time; 900ms stands in for a short sentence.
    setTimeout(() => {
      if (live === u) {
        log('  finished "' + u.text + '"');
        live = null;
        u.onend?.();
      }
    }, 900);
  },
};

class FakeNode {
  connect() { return this; }
  start() {}
  stop() {}
  setValueAtTime() {}
  exponentialRampToValueAtTime() {}
  linearRampToValueAtTime() {}
  get frequency() { return this; }
  get gain() { return this; }
  get value() { return 0; }
  set value(_v) {}
}
globalThis.AudioContext = class {
  constructor() { this.currentTime = 0; this.destination = new FakeNode(); }
  createOscillator() { return new FakeNode(); }
  createGain() { return new FakeNode(); }
  resume() { return Promise.resolve(); }
  close() { return Promise.resolve(); }
};

const { createMachine } = await import('../src/state/machine.js');

const m = createMachine({
  getContext: () => ({ progressM: 3000, progressS: 220, speedKmh: 42, mode: 'city' }),
  getLanguages: () => ({ primary: 'en-IN', secondary: 'ta-IN' }),
  getVocabulary: () => [],
  getConfirmTranscript: () => true,
  onState: (s) => log('state -> ' + s),
  onLevel: () => {},
  onTranscript: () => {},
  onError: (e) => log('ERROR ' + e),
  recordUtterance: () => { log('  [mic opens, rider thinking...]'); return new Promise(() => {}); },
  btDelayMs: 700,
});

log('--- asking "how far" ---');
m.resolveText('how far');
await new Promise((r) => setTimeout(r, 4500));
log('--- pendingReadback = ' + JSON.stringify(m.pendingReadback) + ' ---');
process.exit(0);

/**
 * What happens when the rider keeps saying the same dismissive phrase?
 * Needs the server. Run: node web/scripts/traceCancel.mjs "never mind"
 */
const realFetch = globalThis.fetch;
globalThis.fetch = (u, o) => realFetch(String(u).replace(/^\/api/, 'http://localhost:8787'), o);
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.navigator = globalThis.navigator || {};

const said = [];
globalThis.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
globalThis.speechSynthesis = {
  speaking: false,
  cancel() {},
  getVoices: () => [{ lang: 'en-IN', name: 'test' }],
  speak(u) { said.push(u.text); setTimeout(() => u.onend?.(), 0); },
};
class FakeNode { connect(){return this;} start(){} stop(){} setValueAtTime(){} exponentialRampToValueAtTime(){} linearRampToValueAtTime(){} get frequency(){return this;} get gain(){return this;} get value(){return 0;} set value(_v){} }
globalThis.AudioContext = class { constructor(){ this.currentTime=0; this.destination=new FakeNode(); } createOscillator(){return new FakeNode();} createGain(){return new FakeNode();} resume(){return Promise.resolve();} close(){return Promise.resolve();} };

const { createMachine } = await import('../src/state/machine.js');

const phrase = process.argv[2] || 'never mind';
const withReadback = process.argv[3] !== 'noreadback';

const m = createMachine({
  getContext: () => ({ progressM: 3000, progressS: 220, speedKmh: 42, mode: 'city' }),
  getLanguages: () => ({ primary: 'en-IN', secondary: 'ta-IN' }),
  getVocabulary: () => [],
  getConfirmTranscript: () => withReadback,
  onState: () => {},
  onLevel: () => {},
  onTranscript: () => {},
  onError: () => {},
  recordUtterance: () => new Promise(() => {}), // mic stays open; rider is deciding
  btDelayMs: 0,
});

const settle = () => new Promise((r) => setTimeout(r, 300));

console.log(`\nRider says "${phrase}" five times (readback ${withReadback ? 'ON' : 'OFF'})\n`);
for (let i = 1; i <= 5; i++) {
  said.length = 0;
  m.resolveText(phrase);
  await settle();
  console.log(
    `  try ${i}: failures=${m.consecutiveFailures}  pending=${JSON.stringify(m.pendingReadback)}`
  );
  console.log(`          app said: ${said.join(' | ') || '(nothing)'}`);
}
console.log();
process.exit(0);

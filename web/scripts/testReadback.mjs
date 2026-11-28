/**
 * Readback-confirm flow, driven through the REAL state machine.
 *
 * Needs the server running (npm run dev:server).
 * Run: node web/scripts/testReadback.mjs
 *
 * Asserts the behaviour that matters: a question is never answered until the
 * rider says yes, "yes" answers the ORIGINAL question rather than the word
 * "yes", anything else reopens listening instead of guessing, and the whole
 * gate disappears when the flag is off.
 */

// --- browser surface the machine touches, stubbed just enough.
// speechSynthesis must exist BEFORE tts.js is imported: it captures
// window.speechSynthesis at module load, so a late stub is never seen.
const realFetch = globalThis.fetch;
globalThis.fetch = (u, o) => realFetch(String(u).replace(/^\/api/, 'http://localhost:8787'), o);
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
if (!globalThis.navigator) globalThis.navigator = {};

/** Everything the app tried to say, in order. */
const uttered = [];
globalThis.SpeechSynthesisUtterance = class {
  constructor(text) { this.text = text; }
};
globalThis.speechSynthesis = {
  speaking: false,
  cancel() {},
  getVoices: () => globalThis.__voices ?? [{ lang: 'en-IN', name: 'test-voice' }],
  speak(u) {
    uttered.push(u.text);
    setTimeout(() => u.onend?.(), 0); // resolve speak() immediately
  },
};

// chime.js builds a Web Audio graph; Node has none. Stub it so a failure here
// cannot be mistaken for a readback failure.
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

const CTX = { progressM: 3000, progressS: 220, speedKmh: 42, mode: 'city', home: { lat: 12.98, lon: 80.21 } };

/** Build a machine whose speech and recording are recorded, not performed. */
function harness({ confirm, primary = 'en-IN' }) {
  uttered.length = 0;
  let listenCount = 0;
  const m = createMachine({
    getContext: () => CTX,
    getLanguages: () => ({ primary, secondary: primary === 'en-IN' ? 'ta-IN' : 'en-IN' }),
    getVocabulary: () => [],
    getConfirmTranscript: () => confirm,
    onState: () => {},
    onLevel: () => {},
    onTranscript: () => {},
    onError: () => {},
    // Reopening listening must NOT consume the pending readback here: returning
    // a null clip leaves the machine waiting, which is what a real mic does
    // while the rider is still deciding what to say.
    // A real mic BLOCKS while the rider decides what to say. Returning
    // instantly would mean every readback died of 'no transcript' before a
    // test could answer it - which is not what a rider experiences.
    recordUtterance: () => { listenCount += 1; return new Promise(() => {}); },
    btDelayMs: 0,
  });
  return { m, spoken: uttered, listens: () => listenCount };
}

/** Let queued microtasks and the stubbed speech timers run. */
const settle = () => new Promise((r) => setTimeout(r, 350));

/** Ask a question and wait for the readback, without awaiting the open mic. */
async function ask(m, text) { m.resolveText(text); await settle(); }

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? '  -> ' + detail : ''}`); }
};

console.log('\nReadback confirmation\n');

// --- 1. flag ON: the question is read back, NOT answered.
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'what is my next turn');
  const first = spoken[0] || '';
  check('reads the question back', /did you say/i.test(first), JSON.stringify(first));
  // The readback is now a SEQUENCE (prompt, then each language run), so the
  // words live in a later utterance rather than the first.
  check('reads back the actual words', /next turn/i.test(spoken.join(' ')), JSON.stringify(spoken));
  check('does NOT answer yet', !spoken.some((s) => /Next turn:/.test(s)), JSON.stringify(spoken));
  check('readback does not become the repeat target (FR-16)',
    !/did you say/i.test(m.lastSpokenText || ''), JSON.stringify(m.lastSpokenText));
}

// --- 2. "yes" answers the ORIGINAL question.
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'what is my next turn');
  spoken.length = 0;
  m.resolveText('yes'); await settle();
  const answer = spoken.join(' | ');
  check('yes answers the original question', /Next turn:/.test(answer), answer);
  check('yes is not itself treated as a question', !/did you say/i.test(answer), answer);
}

// --- 3. Tamil / Hindi yes also confirms.
for (const word of ['sari', 'haan', 'correct', 'right', 'thats right', 'theek hai', 'ok']) {
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  spoken.length = 0;
  m.resolveText(word); await settle();
  check(`"${word}" confirms`, /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 4. a non-yes reopens listening and answers NOTHING.
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  spoken.length = 0;
  m.resolveText('something completely different'); await settle();
  const after = spoken.join(' | ');
  check('non-yes does not answer', !/Trip:/.test(after), after);
  check('non-yes reopens listening', /ask again/i.test(after), after);
}

// --- 5. flag OFF: straight to the answer, no readback at all.
{
  const { m, spoken } = harness({ confirm: false });
  await ask(m, 'how far');
  const after = spoken.join(' | ');
  check('flag off answers immediately', /Trip:/.test(after), after);
  check('flag off never reads back', !/did you say/i.test(after), after);
}

// --- 6. a readback must not leak into the next question.
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');      // raises a readback
  m.resolveText('yes'); await settle();          // consumes it
  spoken.length = 0;
  await ask(m, 'what time is it'); // must read back afresh, not be eaten as yes/no
  const after = spoken.join(' | ');
  check('next question starts a fresh readback', /did you say/i.test(after), after);
  check('next question not swallowed as a confirmation', !/Trip:/.test(after), after);
}

// --- 7. NATIVE SCRIPT confirmation. A rider answering in their own language is
//        often transcribed in native script, not romanised.
for (const word of ['ஆமாம்', 'சரி', 'हाँ', 'ठीक है', 'ಹೌದು', 'ಸರಿ']) {
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  spoken.length = 0;
  m.resolveText(word); await settle();
  check('native-script confirm: ' + word, /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 8. NATIVE SCRIPT rejection must re-ask, not answer.
for (const word of ['இல்லை', 'नहीं', 'ಇಲ್ಲ']) {
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  spoken.length = 0;
  m.resolveText(word); await settle();
  check('native-script reject: ' + word, !/Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 9. BUTTON path - the only way to confirm a demo chip.
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  check('readback exposed for the buttons', m.pendingReadback === 'how far', String(m.pendingReadback));
  spoken.length = 0;
  await m.answerReadback(true); await settle();
  check('Yes button answers the question', /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
  check('readback cleared after the button', m.pendingReadback === null, String(m.pendingReadback));
}
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  spoken.length = 0;
  m.answerReadback(false); await settle(); // reopens the mic; do not await it
  check('No button does not answer', !/Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
  check('No button reopens listening', /ask again/i.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 10. clicking the SAME chip again must not loop forever silently.
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  spoken.length = 0;
  await ask(m, 'how far'); // the reported bug
  check('re-clicking chip is not a confirmation', !/Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
  check('re-clicking chip reopens cleanly', /ask again/i.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 11. the rider must be TOLD a confirmation is wanted, not left guessing.
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  const said = spoken.join(' | ');
  check('readback is spoken aloud', /did you say/i.test(said), said);
  check('readback names the question', /how far/i.test(said), said);
  check('machine exposes the question for the UI', m.pendingReadback === 'how far', String(m.pendingReadback));
}

// --- 12. silence while confirming must re-prompt, then answer anyway -
//         never force the rider to re-ask the whole question.
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  spoken.length = 0;
  await m._forceFailure('no_transcript');
  await settle();
  check('silence re-prompts for a yes/no', /yes or no/i.test(spoken.join(' | ')), spoken.join(' | '));
  check('question still pending after one silence', m.pendingReadback === 'how far', String(m.pendingReadback));

  spoken.length = 0;
  await m._forceFailure('no_transcript');
  await settle();
  check('second silence answers anyway', /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
  check('readback released after giving up', m.pendingReadback === null, String(m.pendingReadback));
}

// --- 13. the readback must be AUDIBLE, in ONE voice: the primary language.
{
  globalThis.__voices = [{ lang: 'en-IN', name: 'en' }, { lang: 'ta-IN', name: 'ta' }];
  const { m, spoken } = harness({ confirm: true, primary: 'ta-IN' });
  await ask(m, 'வீட்டுக்கு எவ்வளவு தூரம்');
  const said = spoken.join(' | ');
  check('Tamil primary: readback repeats the Tamil words',
    /வீட்டுக்கு/.test(said), said);
  globalThis.__voices = undefined;
}
{
  // English primary, Tamil words: the English voice cannot read them, so the
  // readback must not be a silent half sentence - even with a Tamil voice
  // installed, because the readback no longer switches voices.
  globalThis.__voices = [{ lang: 'en-IN', name: 'en' }, { lang: 'ta-IN', name: 'ta' }];
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'வீட்டுக்கு எவ்வளவு தூரம்');
  const said = spoken.join(' | ');
  check('English primary, Tamil words: asks a speakable question', /did you say that/i.test(said), said);
  check('English primary, Tamil words: no unreadable text', !/வீட்டுக்கு/.test(said), said);
  globalThis.__voices = undefined;
}
{
  // Same question, but the phone has ONLY an English voice: repeating Tamil
  // through it is silence, so it must ask a speakable question instead.
  globalThis.__voices = [{ lang: 'en-IN', name: 'en' }];
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'வீட்டுக்கு எவ்வளவு தூரம்');
  const said = spoken.join(' | ');
  check('no Tamil voice -> still speaks something', /did you say/i.test(said), said);
  check('no Tamil voice -> does not emit unspeakable text',
    !/வீட்டுக்கு/.test(said), said);
  check('no Tamil voice -> still raises the readback', m.pendingReadback !== null, String(m.pendingReadback));
  globalThis.__voices = undefined;
}
{
  // English is the common case and must be read back verbatim.
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'what is my next turn');
  const joined = spoken.join(' ');
  check('English readback repeats the words',
    /did you say/i.test(joined) && /what is my next turn/i.test(joined), joined);
}

// --- 14. MIXED-LANGUAGE readback: the whole sentence in ONE voice.
{
  globalThis.__voices = [{ lang: 'en-IN', name: 'en' }, { lang: 'ta-IN', name: 'ta' }];
  const { m, spoken } = harness({ confirm: true, primary: 'ta-IN' });
  await ask(m, 'Anna Salai வழியா');
  const said = spoken.join(' | ');
  check('mixed: English words are spoken', /Anna Salai/.test(said), said);
  check('mixed: Tamil words are spoken', /வழியா/.test(said), said);
  check('mixed: one utterance, one voice', spoken.length === 1, 'utterances=' + spoken.length + ': ' + said);
  check('mixed: no trailing punctuation read out', !/\.\s*\?$|\.$/.test(said), said);
  globalThis.__voices = undefined;
}
{
  // Mixed, but the phone has NO Tamil voice: half the sentence would be
  // silent, so it must not read back a misleading fragment.
  globalThis.__voices = [{ lang: 'en-IN', name: 'en' }];
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'Anna Salai வழியா');
  const said = spoken.join(' | ');
  check('mixed, missing voice: no half sentence', !/Anna Salai/.test(said), said);
  check('mixed, missing voice: asks a speakable question', /did you say that/i.test(said), said);
  check('mixed, missing voice: readback still pending', m.pendingReadback !== null, String(m.pendingReadback));
  globalThis.__voices = undefined;
}
{
  // Romanised code-mixing is Latin script: one run, English voice, audible.
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'innum evlo dooram');
  check('romanised Tanglish is read back verbatim',
    /innum evlo dooram/.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 15. DISMISSALS must not loop (the reported bug).
{
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'never mind');
  check('"never mind" is a cancellation, not a question',
    m.pendingReadback === null, String(m.pendingReadback));
  check('"never mind" is not read back', !/did you say/i.test(spoken.join(' ')), spoken.join(' | '));
}
{
  // Say it repeatedly: the app must stop reopening the mic, not loop forever.
  const { m, spoken } = harness({ confirm: true });
  m.resolveText('never mind'); await settle();
  spoken.length = 0;
  m.resolveText('never mind'); await settle();
  check('second dismissal stops reopening',
    /tap when you need me/i.test(spoken.join(' | ')), spoken.join(' | '));
}
{
  // Same for a plain "no", which was its own infinite loop.
  const { m, spoken } = harness({ confirm: false });
  m.resolveText('no'); await settle();
  spoken.length = 0;
  m.resolveText('no'); await settle();
  check('repeated "no" stops reopening',
    /tap when you need me/i.test(spoken.join(' | ')), spoken.join(' | '));
}
{
  // A dismissal must NOT poison the next real question.
  const { m, spoken } = harness({ confirm: false });
  m.resolveText('never mind'); await settle();
  spoken.length = 0;
  m.resolveText('how far'); await settle();
  check('a real question still works after a dismissal',
    /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
}
{
  // Dismissal words inside a real question must not cancel it.
  const { m, spoken } = harness({ confirm: false });
  m.resolveText('never mind the flyover where do i turn'); await settle();
  check('dismissal word inside a question does not cancel',
    !/ask again|tap when you need me/i.test(spoken.join(' | ')), spoken.join(' | '));
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

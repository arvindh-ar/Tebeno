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

/**
 * Build a machine whose speech and recording are recorded, not performed.
 *
 * `confirm` is the readback mode, not a boolean: 'off', 'unsure' (the rider
 * default - confirm only what the matcher is unsure of) or 'always'. The
 * cases below use 'always' wherever they need a readback for a phrase the
 * matcher knows perfectly well, which under 'unsure' would correctly be
 * answered without asking. Section 'readback modes' covers 'unsure' itself.
 */
function harness({ confirm, primary = 'en-IN', now }) {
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
    // Injectable clock. The failure counter decays after 90 seconds of real
    // time, and no test should sit through that.
    ...(now ? { now } : {}),
  });
  return { m, spoken: uttered, listens: () => listenCount };
}

/** Let queued microtasks and the stubbed speech timers run. */
const settle = () => new Promise((r) => setTimeout(r, 350));

/**
 * Longer settle, for replies that are neither a listed yes nor a listed no.
 * Those go to the model to be classified - measured at 2.5-3.6s against the
 * live endpoint - so 350ms would check the assertion before the answer has
 * come back. Only the cases that deliberately use an off-list reply need it.
 */
const settleModel = () => new Promise((r) => setTimeout(r, 7000));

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
  const { m, spoken } = harness({ confirm: 'always' });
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
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'what is my next turn');
  spoken.length = 0;
  m.resolveText('yes'); await settle();
  const answer = spoken.join(' | ');
  check('yes answers the original question', /Next turn:/.test(answer), answer);
  check('yes is not itself treated as a question', !/did you say/i.test(answer), answer);
}

// --- 3. Tamil / Hindi yes also confirms.
for (const word of ['sari', 'haan', 'correct', 'right', 'thats right', 'theek hai', 'ok']) {
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  spoken.length = 0;
  m.resolveText(word); await settle();
  check(`"${word}" confirms`, /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 4. a reply that is NEITHER yes nor no answers nothing and re-prompts.
// It must not be read as a refusal. Treating every non-yes as a "no" threw
// the rider's question away and reopened the mic, which is how one unclear
// word turned into three turns. Now it asks "Yes or no?" once and keeps the
// question, and a second unclear reply answers it anyway (handleFailure).
{
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  spoken.length = 0;
  m.resolveText('something completely different'); await settleModel();
  const after = spoken.join(' | ');
  check('non-yes does not answer', !/Trip:/.test(after), after);
  check('non-yes re-prompts for a yes/no', /yes or no/i.test(after), after);
  check('non-yes keeps the question pending', m.pendingReadback !== null, String(m.pendingReadback));
}

// --- 5. flag OFF: straight to the answer, no readback at all.
{
  const { m, spoken } = harness({ confirm: 'off' });
  await ask(m, 'how far');
  const after = spoken.join(' | ');
  check('flag off answers immediately', /Trip:/.test(after), after);
  check('flag off never reads back', !/did you say/i.test(after), after);
}

// --- 6. a readback must not leak into the next question.
{
  const { m, spoken } = harness({ confirm: 'always' });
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
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  spoken.length = 0;
  m.resolveText(word); await settle();
  check('native-script confirm: ' + word, /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 8. NATIVE SCRIPT rejection must re-ask, not answer.
for (const word of ['இல்லை', 'नहीं', 'ಇಲ್ಲ']) {
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  spoken.length = 0;
  m.resolveText(word); await settle();
  check('native-script reject: ' + word, !/Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 9. BUTTON path - the only way to confirm a demo chip.
{
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  check('readback exposed for the buttons', m.pendingReadback === 'how far', String(m.pendingReadback));
  spoken.length = 0;
  await m.answerReadback(true); await settle();
  check('Yes button answers the question', /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
  check('readback cleared after the button', m.pendingReadback === null, String(m.pendingReadback));
}
{
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  spoken.length = 0;
  m.answerReadback(false); await settle(); // reopens the mic; do not await it
  check('No button does not answer', !/Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
  check('No button reopens listening', /ask again/i.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 10. clicking the SAME chip again must not loop forever silently.
{
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  spoken.length = 0;
  m.resolveText('how far'); await settleModel(); // the reported bug
  check('re-clicking chip is not a confirmation', !/Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
  // Re-asking the same question is not an answer to "Did you say ...?" - it
  // is neither a yes nor a no - so it re-prompts rather than being swallowed.
  check('re-clicking chip re-prompts rather than looping',
    /yes or no/i.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 11. the rider must be TOLD a confirmation is wanted, not left guessing.
{
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  const said = spoken.join(' | ');
  check('readback is spoken aloud', /did you say/i.test(said), said);
  check('readback names the question', /how far/i.test(said), said);
  check('machine exposes the question for the UI', m.pendingReadback === 'how far', String(m.pendingReadback));
}

// --- 12. silence while confirming must re-prompt, then answer anyway -
//         never force the rider to re-ask the whole question.
{
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  spoken.length = 0;
  m._forceFailure('no_transcript'); // not awaited: a failure reopens the mic, which never resolves here
  await settle();
  check('silence re-prompts for a yes/no', /yes or no/i.test(spoken.join(' | ')), spoken.join(' | '));
  check('question still pending after one silence', m.pendingReadback === 'how far', String(m.pendingReadback));

  spoken.length = 0;
  m._forceFailure('no_transcript'); // not awaited: a failure reopens the mic, which never resolves here
  await settle();
  check('second silence answers anyway', /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
  check('readback released after giving up', m.pendingReadback === null, String(m.pendingReadback));
}

// --- 13. the readback must be AUDIBLE, in ONE voice: the primary language.
{
  globalThis.__voices = [{ lang: 'en-IN', name: 'en' }, { lang: 'ta-IN', name: 'ta' }];
  const { m, spoken } = harness({ confirm: 'always', primary: 'ta-IN' });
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
  const { m, spoken } = harness({ confirm: 'always' });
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
  const { m, spoken } = harness({ confirm: 'always' });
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
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'what is my next turn');
  const joined = spoken.join(' ');
  check('English readback repeats the words',
    /did you say/i.test(joined) && /what is my next turn/i.test(joined), joined);
}

// --- 14. MIXED-LANGUAGE readback: the whole sentence in ONE voice.
{
  globalThis.__voices = [{ lang: 'en-IN', name: 'en' }, { lang: 'ta-IN', name: 'ta' }];
  const { m, spoken } = harness({ confirm: 'always', primary: 'ta-IN' });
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
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'Anna Salai வழியா');
  const said = spoken.join(' | ');
  check('mixed, missing voice: no half sentence', !/Anna Salai/.test(said), said);
  check('mixed, missing voice: asks a speakable question', /did you say that/i.test(said), said);
  check('mixed, missing voice: readback still pending', m.pendingReadback !== null, String(m.pendingReadback));
  globalThis.__voices = undefined;
}
{
  // Romanised code-mixing is Latin script: one run, English voice, audible.
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'innum evlo dooram');
  check('romanised Tanglish is read back verbatim',
    /innum evlo dooram/.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- 15. DISMISSALS must not loop (the reported bug).
{
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'never mind');
  check('"never mind" is a cancellation, not a question',
    m.pendingReadback === null, String(m.pendingReadback));
  check('"never mind" is not read back', !/did you say/i.test(spoken.join(' ')), spoken.join(' | '));
}
{
  // Say it repeatedly: the app must stop reopening the mic, not loop forever.
  const { m, spoken } = harness({ confirm: 'always' });
  m.resolveText('never mind'); await settle();
  spoken.length = 0;
  m.resolveText('never mind'); await settle();
  check('second dismissal stops reopening',
    /tap when you need me/i.test(spoken.join(' | ')), spoken.join(' | '));
}
{
  // Same for a plain "no", which was its own infinite loop.
  const { m, spoken } = harness({ confirm: 'off' });
  m.resolveText('no'); await settle();
  spoken.length = 0;
  m.resolveText('no'); await settle();
  check('repeated "no" stops reopening',
    /tap when you need me/i.test(spoken.join(' | ')), spoken.join(' | '));
}
{
  // A dismissal must NOT poison the next real question.
  const { m, spoken } = harness({ confirm: 'off' });
  m.resolveText('never mind'); await settle();
  spoken.length = 0;
  m.resolveText('how far'); await settle();
  check('a real question still works after a dismissal',
    /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
}
{
  // Dismissal words inside a real question must not cancel it.
  const { m, spoken } = harness({ confirm: 'off' });
  m.resolveText('never mind the flyover where do i turn'); await settle();
  check('dismissal word inside a question does not cancel',
    !/ask again|tap when you need me/i.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- readback modes --------------------------------------------------------
// The default a rider actually runs on. The complaint that produced it: with
// 'always', every single turn cost a "Did you say ...?" and a yes - roughly
// triple the time to an answer, for questions the matcher had already matched
// perfectly. 'unsure' spends that cost only where there is genuine doubt.
console.log('\nReadback modes\n');
{
  const { m, spoken } = harness({ confirm: 'unsure' });
  await ask(m, 'how far');
  check('unsure: a phrase the matcher knows is NOT read back',
    !/did you say/i.test(spoken.join(' | ')), spoken.join(' | '));
  check('unsure: it is answered straight away',
    /Trip:/.test(spoken.join(' | ')), spoken.join(' | '));
  check('unsure: nothing left pending', m.pendingReadback === null, String(m.pendingReadback));
}
{
  // Gibberish the local matcher cannot score. THIS is where a readback earns
  // its keep - the alternative is escalating a misheard phrase to the model
  // and answering a question the rider never asked.
  const { m, spoken } = harness({ confirm: 'unsure' });
  await ask(m, 'wokka bokka zimmer plonk');
  check('unsure: an unrecognised phrase IS read back',
    /did you say/i.test(spoken.join(' | ')), spoken.join(' | '));
  check('unsure: it is not answered yet',
    !/Trip:|Next turn:/.test(spoken.join(' | ')), spoken.join(' | '));
}
{
  const { m, spoken } = harness({ confirm: 'off' });
  await ask(m, 'wokka bokka zimmer plonk');
  check('off: even an unrecognised phrase is never read back',
    !/did you say/i.test(spoken.join(' | ')), spoken.join(' | '));
}
{
  // Old stored settings were booleans. They must still mean something sane
  // rather than silently disabling confirmation.
  const { m, spoken } = harness({ confirm: true });
  await ask(m, 'how far');
  check('legacy true behaves as unsure, not always',
    !/did you say/i.test(spoken.join(' | ')), spoken.join(' | '));
}

// --- the confirmation ladder must not chain into the failure ladder -------
// Reported from use: "it says say that again and then takes the next turn by
// default - why does it ask if it doesn't take any input?" Exactly right. The
// readback ladder and the FR-20 failure ladder were independent counters, so
// one misunderstood question produced FOUR spoken prompts and THREE open
// microphones: "Did you say X?", "Yes or no?", "Say that again?", then the
// fallback. The third prompt also asked the rider to restate the original
// question, which was never what they were being asked.
console.log('\nConfirmation ladder does not chain into the failure ladder\n');
{
  // A bare place name: the matcher misses it and /intent refuses it
  // deterministically (isJustPlaceName), so the fall-through answer always
  // fails. These blocks previously used "my bike is making a strange noise",
  // which the routing eval then showed the model ANSWERS about two times in
  // three - a test resting on a coin flip, which is how it started failing.
  // Drain first. `uttered` is shared by every block, and earlier blocks leave
  // machines with in-flight model calls that speak seconds later - landing in
  // THIS block's capture and failing it with a prompt it never caused.
  // harness() clears the array, so the drain has to happen before it.
  await settleModel();

  const { m, spoken, listens } = harness({ confirm: 'always' });
  // NOT ask(): that settles for 350ms, but this phrase is unknown to the
  // local matcher, so establishing the readback costs a model round trip.
  // Sending the first reply too early raced the opening turn and produced a
  // spurious failure - a flaky test, not a flaky product.
  m.resolveText('anna salai');
  await settleModel();

  // Two unclear replies: the readback gives up and answers anyway.
  m.resolveText('hmm');
  await settleModel();
  m.resolveText('hmm');
  await settleModel();

  const said = spoken.join(' | ');
  const prompts = spoken.filter((x) => /did you say|yes or no\?|say that again/i.test(x)).length;

  check('asks at most twice before giving up', prompts <= 2, `${prompts}: ${said}`);
  check('does NOT ask "say that again" after the readback gave up',
    !/say that again/i.test(said), said);
  check('ends with the fallback answer', /catch that/i.test(said), said);
  check('opens at most two listening windows', listens() <= 2, String(listens()));
}

// --- an empty browser-recogniser window is silence, not a failure --------
// Reported from use: "everything I say now is followed up by say that again
// without giving me time to speak." Chrome often fires onend with an empty
// transcript and NO no-speech error - most often when the rider speaks a
// language the recogniser is not set to, which here is the normal case. That
// empty result was treated as a misunderstanding, so the app said "Say that
// again?", reopened, and ended the same way. Forever.
console.log('\nAn empty recogniser window does not loop\n');
{
  // Both engines must agree on what a listening window IS, or they are back
  // to behaving differently - which is the whole class of bug the listener
  // exists to end. These are imported, not mirrored, so the check cannot
  // quietly pass against a stale copy of the number.
  const { SILENCE_TIMEOUT_MS, MIN_LISTEN_MS } = await import('../src/voice/listener.js');
  check('the silence budget is shared with the recorder',
    SILENCE_TIMEOUT_MS >= 5000, `${SILENCE_TIMEOUT_MS}ms`);
  check('and no window may be declared silent before the rider could speak',
    MIN_LISTEN_MS >= 2000 && SILENCE_TIMEOUT_MS > MIN_LISTEN_MS,
    `floor ${MIN_LISTEN_MS}ms, budget ${SILENCE_TIMEOUT_MS}ms`);
  //
  // These invariants now live in voice/listener.js. They were written when
  // the capture code was inline in the state machine, and they moved with it:
  // the engine quirks they guard against are the listener's business, which
  // is the whole reason that module exists.
  const src = await import('node:fs').then((fs) =>
    fs.readFileSync(new URL('../src/voice/listener.js', import.meta.url), 'utf8'));
  const msrc = await import('node:fs').then((fs) =>
    fs.readFileSync(new URL('../src/state/machine.js', import.meta.url), 'utf8'));
  // Reported from use: "browser transcriber keeps cutting before someone can
  // speak." Chrome ends a session on its own, often in under a second with
  // nothing heard. The WINDOW has to outlive that, and the re-arm has to be
  // silent - one window is one invitation to speak, not one per session.
  check('a recogniser session that ends early re-arms within the same window',
    /RESTART_GAP_MS/.test(src) && /while \(!aborted\(\)\)/.test(src), 'no re-arm loop');
  check('and the rider is only invited to speak once',
    /chimeOnce/.test(src) && /if \(!chimed\)/.test(src), 'chime not deduplicated');
  check('while a refused microphone still fails fast',
    /not-allowed/.test(src) && /instantErrors/.test(src), 'no fast-fail path');
  check('nothing-heard is judged on partials, not just the no-speech flag',
    /heardVoice = true/.test(src) && /onPartial/.test(src), 'guard missing');
  // Reported from use: "was working fine at first... afterwards clicking the
  // button only stopped immediately." One failed /stt handed the session to
  // the browser recogniser, which produced nothing on every turn while the
  // engine that had been working sat disabled. An engine that just produced
  // nothing has no claim to the next turn.
  // Reported from use: "why does it start with browser transcriber?" It did
  // not - it fell back, and the banner explaining why had been replaced by the
  // next one. A consequence with its cause erased is not a diagnosis.
  check('every browser-transcriber turn restates WHY it is being used',
    /using_webspeech/.test(src) && /offReason\(\)/.test(src),
    'reason not surfaced');
  check('and the three distinct causes are told apart',
    /no API key/.test(src) && /needs https or localhost/.test(src),
    'causes not distinguished');

  check('an empty browser-recogniser window hands control back to Gemini',
    /function promote\(\)/.test(src) && /handback/.test(src)
    && /webspeech_empty/.test(msrc),
    'no hand-back on an empty window');

  check('a transient Gemini failure expires instead of latching for the session',
    /gemini\.until/.test(src) && /GEMINI_RETRY_MS/.test(src), 'latch still permanent');
  check('but a missing key still latches permanently',
    /permanent [?] Infinity/.test(src), 'no permanent branch');
}

// --- the listening chime must not count as the rider speaking ------------
// Reported from use: the listening window "stops after hearing a single sound
// which is the chime". It did. The chime plays just BEFORE the recorder opens
// the microphone, so the mic is live while it is still sounding, and on a
// laptop speaker it crosses the voice threshold. That set heardVoice, which
// started the 5-second silence timer from the chime instead of from the
// rider - and made a clip containing nothing but a chime count as speech, so
// an empty transcript came back as a failure rather than as silence.
console.log('\nThe chime is not mistaken for the rider\n');
{
  const { WARMUP_MS } = await import('../src/voice/recorder.js');
  const { CHIME_LISTENING_MS } = await import('../src/voice/chime.js');
  check('the recorder ignores longer than the chime sounds',
    WARMUP_MS > CHIME_LISTENING_MS,
    `warmup ${WARMUP_MS}ms vs chime ${CHIME_LISTENING_MS}ms`);
  check('and not so long that a quick question is missed', WARMUP_MS <= 800,
    `${WARMUP_MS}ms`);

  // Reported from use: after "Say that again?" the window "started recording
  // and immediately stopped". The app's own spoken prompt leaking into the
  // helmet microphone can set heardVoice before the rider says anything, and
  // the 5s silence timer then runs against someone who has not spoken.
  const { MIN_LISTEN_MS, SILENCE_TIMEOUT_MS, MAX_RECORDING_MS } =
    await import('../src/voice/recorder.js');
  check('a turn cannot end on silence before the rider could have started',
    MIN_LISTEN_MS >= 2000, `${MIN_LISTEN_MS}ms`);
  check('but the floor is well inside the hard recording cap',
    MIN_LISTEN_MS + SILENCE_TIMEOUT_MS < MAX_RECORDING_MS,
    `${MIN_LISTEN_MS} + ${SILENCE_TIMEOUT_MS} vs ${MAX_RECORDING_MS}`);

  // Chrome leaves speechSynthesis.speaking stuck true after cancel(). If the
  // recorder trusted it for the whole window, the rider could talk for twelve
  // seconds and never be registered at all.
  const { SPEAKING_GUARD_MS } = await import('../src/voice/recorder.js');
  check('the app-is-speaking guard is bounded, not open-ended',
    SPEAKING_GUARD_MS > 0 && SPEAKING_GUARD_MS < MAX_RECORDING_MS,
    `${SPEAKING_GUARD_MS}ms vs ${MAX_RECORDING_MS}ms cap`);
  check('and it is short enough to leave most of the window usable',
    SPEAKING_GUARD_MS <= 3000, `${SPEAKING_GUARD_MS}ms`);

  // The recorder's own error must reach the rider, not be swallowed into a
  // generic "say that again".
  const src = await import('node:fs').then((fs) =>
    fs.readFileSync(new URL('../src/voice/listener.js', import.meta.url), 'utf8'));
  // The chime must fire once the stream is OPEN, not before. On the first
  // turn the permission dialog sits between those two moments, and chiming
  // early invites the rider to talk into a microphone that does not exist.
  const rsrc = await import('node:fs').then((fs) =>
    fs.readFileSync(new URL('../src/voice/recorder.js', import.meta.url), 'utf8'));
  check('the recorder signals when the microphone is actually live',
    /opts.onReady\?\.\(\)/.test(rsrc), 'no onReady hook');
  check('and nothing acquires then releases the mic just before using it',
    !/export async function warmMic/.test(rsrc), 'warmMic still present');

  check('a microphone error is captured, not discarded',
    /recordError/.test(src) && !/catch \{\s*clip = null;\s*\}/.test(src),
    'recorder error still swallowed');
}

// --- Yes on a question the app cannot answer -----------------------------
// Reported from use: "yes button does not work, it asks to say that again."
// It did. A confirmed yes re-resolved the question, and if that failed it
// opened an ordinary failure ladder - so the rider was asked to repeat a
// sentence they had JUST confirmed word for word. Repeating it cannot help:
// the app knows what they said, it cannot answer it.
console.log('\nYes on a question that cannot be answered\n');
{
  await settleModel(); // drain in-flight work from earlier blocks

  const { m, spoken } = harness({ confirm: 'always' });
  m.resolveText('anna salai');
  await settleModel();

  m.answerReadback(true);   // the Yes BUTTON
  await settleModel();

  const said = spoken.join(' | ');
  check('Yes does not ask the rider to repeat a confirmed question',
    !/say that again/i.test(said), said);
  check('and does not claim it was misheard', !/catch that/i.test(said), said);
  check('it says plainly that it cannot answer', /can.?t answer/i.test(said), said);
  check('and still gives something useful', /next turn/i.test(said), said);
  const last = spoken[spoken.length - 1] || '';
  check('the whole reply is still under 15 words (NFR-07)',
    last.trim().split(/\s+/).filter(Boolean).length <= 15, last);
}
{
  // A question it CAN answer must be unaffected.
  const { m, spoken } = harness({ confirm: 'always' });
  await ask(m, 'how far');
  m.answerReadback(true);
  await settle();
  check('Yes still answers an answerable question',
    spoken.some((x) => /^Trip:/.test(x)), spoken.join(' | '));
}

// --- guidance must not talk over a rider it just asked to speak ----------
// Reported from use: "I was asked to say that again, and it gave no time to
// say anything." Proactive guidance could pre-empt ANY listening window. A
// turn call falling due while a failed turn was being handled aborted the
// microphone a fraction of a second after the rider was asked to repeat
// themselves - which is worse than the failure that prompted it.
console.log('\nGuidance does not cut off a rider-opened microphone\n');
{
  await settleModel(); // drain earlier blocks, see the note in the next section

  const { m, listens } = harness({ confirm: 'off' });
  m.start({ trigger: 'tap' });
  await settle();

  const before = listens();
  const spoken = await m.announce('Next turn: left onto Usman Road');
  await settle();

  check('a tap-opened window is NOT interrupted by guidance', spoken === false,
    `announce returned ${spoken}`);
  check('and the microphone stays open', listens() === before,
    `listens ${before} -> ${listens()}`);
  check('the machine is still listening', m.state === 'listening', m.state);
}
{
  // The retry window after "Say that again?" is rider-requested too: the app
  // asked them to speak, so it must wait.
  const { m } = harness({ confirm: 'off' });
  m.start({ trigger: 'retry' });
  await settle();
  const spoken = await m.announce('Next turn: left onto Usman Road');
  check('nor is the window that follows "Say that again?"', spoken === false,
    `announce returned ${spoken}`);
}
{
  // Hands-free is different: the app opened that window for itself, and
  // nobody is mid-sentence, so a turn call may take it.
  const { m } = harness({ confirm: 'off' });
  m.start({ trigger: 'always_on' });
  await settle();
  const spoken = await m.announce('Next turn: left onto Usman Road');
  check('a hands-free window CAN be pre-empted', spoken === true,
    `announce returned ${spoken}`);
}

// --- failure counter decay (FR-20) ----------------------------------------
// FR-20 is about two failures IN A ROW. The counter used to clear only on a
// successful answer, so a question the app could never answer pinned it at 1
// forever and every later attempt went straight to the two-strike fallback.
// That is what made one unanswerable question feel like a broken app.
console.log('\nFailure counter decay\n');
{
  // Two failures close together: the second must trigger the fallback.
  let t = 1000000;
  const { m, spoken } = harness({ confirm: 'off', now: () => t });
  m._forceFailure('no_transcript'); // not awaited: a failure reopens the mic, which never resolves here
  await settle();
  check('one failure does not trigger the fallback',
    !spoken.some((x) => /catch that/i.test(x)), JSON.stringify(spoken));
  check('counter is 1 after one failure', m.consecutiveFailures === 1, String(m.consecutiveFailures));

  t += 10000; // ten seconds later - genuinely consecutive
  m._forceFailure('no_transcript'); // not awaited: a failure reopens the mic, which never resolves here
  await settle();
  check('two failures ten seconds apart DO trigger the fallback',
    spoken.some((x) => /catch that/i.test(x)), JSON.stringify(spoken));
}
{
  // The same two failures, far enough apart to be unrelated.
  let t = 2000000;
  const { m, spoken } = harness({ confirm: 'off', now: () => t });
  m._forceFailure('no_transcript'); // not awaited: a failure reopens the mic, which never resolves here
  await settle();

  t += 95000; // past FAILURE_DECAY_MS
  m._forceFailure('no_transcript'); // not awaited: a failure reopens the mic, which never resolves here
  await settle();
  check('a failure 95s later is treated as a FIRST strike',
    !spoken.some((x) => /catch that/i.test(x)), JSON.stringify(spoken));
  check('counter is back to 1, not 2', m.consecutiveFailures === 1, String(m.consecutiveFailures));
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

/**
 * The two voice pipelines, tested as units.
 *
 * Until they were separated, neither could be tested at all: capture and
 * speech were inline in the state machine, so every assertion about them had
 * to be made through a whole conversation, and several ended up as greps over
 * the source because there was no other way to reach the behaviour.
 *
 * What is checked here is the set of guarantees the machine now relies on and
 * no longer implements:
 *
 *   OUTPUT  priority (an alert pre-empts, guidance never interrupts), the
 *           word cap at the boundary, and an honest answer to "when may the
 *           microphone open".
 *   INPUT   one shape of answer from two engines, silence told apart from an
 *           empty transcript, the chime meaning the microphone is live, and
 *           engine health - demote, cooldown, permanent latch, hand-back.
 */

globalThis.window = globalThis;
if (!globalThis.navigator) globalThis.navigator = {};

/** Every utterance the synthesiser was asked for, in order. */
const uttered = [];
/** Utterances that were cancelled before they could finish. */
let cancels = 0;
globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
globalThis.speechSynthesis = {
  speaking: false,
  cancel() { cancels += 1; },
  getVoices: () => [{ lang: 'en-IN', name: 'test-voice' }],
  speak(u) { uttered.push(u.text); setTimeout(() => u.onend?.(), 0); },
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

const { createSpeaker, PRIORITY, capWords, estimateMs, SPEECH_TAIL_MS } =
  await import('../src/voice/speaker.js');
const { createListener, ENDED, SILENCE_TIMEOUT_MS, MIN_LISTEN_MS, GEMINI_RETRY_MS } =
  await import('../src/voice/listener.js');

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${detail ? '  -> ' + detail : ''}`); }
};
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

// =====================================================================
console.log('\nOutput pipeline: priority\n');

{
  uttered.length = 0;
  const s = createSpeaker();

  // A long answer is playing. Guidance must not take the air.
  const answer = s.say('Next turn: left onto Anna Salai in two hundred metres', {
    priority: PRIORITY.ANSWER,
  });
  const guided = await s.say('Then right at the signal.', { priority: PRIORITY.GUIDANCE });
  check('guidance is refused while an answer is playing', guided.spoken === false, JSON.stringify(guided));
  check('and the refusal says why, so the caller can keep it due', guided.refused === 'busy', guided.refused);
  check('the refused line is never synthesised',
    !uttered.join(' | ').includes('Then right'), uttered.join(' | '));

  // FR-22 / NFR-02: an alert pre-empts anything, including an answer.
  const alerted = await s.say('Careful, speed breaker.', { priority: PRIORITY.ALERT });
  check('an alert pre-empts an answer in progress', alerted.spoken === true, JSON.stringify(alerted));
  check('the pre-empted answer settles rather than hanging the machine',
    (await answer).cut === true, JSON.stringify(await answer));
  check('the alert reached the synthesiser',
    uttered.some((t) => /speed breaker/.test(t)), uttered.join(' | '));
}

{
  uttered.length = 0;
  const s = createSpeaker();
  // A prompt is the app asking the rider something. An answer outranks it,
  // because the rider asked for the answer and did not ask to be prompted.
  const prompt = s.say('Say that again?', { priority: PRIORITY.PROMPT });
  const answer = await s.say('Trip: four kilometres, twelve minutes', { priority: PRIORITY.ANSWER });
  check('an answer pre-empts a prompt', answer.spoken === true, JSON.stringify(answer));
  check('the prompt settles as cut', (await prompt).cut === true);

  // Equal priority pre-empts too: a newer answer supersedes an older one.
  const first = s.say('Fare: one hundred and twenty rupees', { priority: PRIORITY.ANSWER });
  const second = await s.say('Time: ten past four', { priority: PRIORITY.ANSWER });
  check('a newer answer supersedes an older one', second.spoken === true);
  check('the superseded answer does not hang', (await first).cut === true);
}

// =====================================================================
console.log('\nOutput pipeline: the word cap at the boundary (NFR-07)\n');

{
  uttered.length = 0;
  const s = createSpeaker();
  const long = 'Did you say how far is it from here to my house in Nungambakkam near the big junction please tell me now';
  await s.say(long, { priority: PRIORITY.PROMPT });
  const said = uttered[uttered.length - 1];
  check('an over-long utterance is capped before it is spoken',
    said.split(/\s+/).length <= 15, `${said.split(/\s+/).length} words: ${said}`);
  check('the cap keeps the start of the sentence, where the meaning is',
    /^Did you say how far/.test(said), said);
  check('capWords leaves a short reply untouched',
    capWords('Next turn: left in 200 metres') === 'Next turn: left in 200 metres');
}

// =====================================================================
console.log('\nOutput pipeline: an honest "am I talking"\n');

{
  const s = createSpeaker();
  check('nothing is speaking before anything is said', s.isSpeaking() === false);
  check('and the air is already clear', s.quietUntil() <= Date.now());

  const p = s.say('Next turn: left onto Anna Salai', { priority: PRIORITY.ANSWER });
  check('speaking is true while an utterance is live', s.isSpeaking() === true);
  check('and the microphone is told to wait', s.quietUntil() > Date.now());
  // The quiet window must outlast the speech itself: a helmet speaker and a
  // helmet microphone are centimetres apart, and the tail is still in the air.
  check('the quiet window extends past the end of the speech',
    s.quietUntil() >= Date.now() + SPEECH_TAIL_MS - 50, String(s.quietUntil() - Date.now()));
  await p;
  await tick(5);
  check('speaking is false once the utterance ends', s.isSpeaking() === false);

  // This is the property the old bounded 2s guard in the recorder was
  // standing in for. It could only ever be a guess, because Chrome leaves
  // speechSynthesis.speaking stuck true after cancel().
  s.stop();
  check('stop() clears "speaking" immediately, unlike the browser flag',
    s.isSpeaking() === false);

  // The estimate has to be rate-aware, or quietUntil is wrong for every
  // utterance that is not exactly average length.
  check('a longer line is estimated to take longer',
    estimateMs('one two three four five six seven eight') > estimateMs('one two'));
}

// =====================================================================
console.log('\nInput pipeline: one answer shape from two engines\n');

/** A listener wired to fakes, with a speaker that is never busy. */
function listenerWith({ record, listenOnce, transcribe, geminiAvailable = true, speaker } = {}) {
  const degraded = [];
  const opened = [];
  const l = createListener({
    speaker: speaker || { chime: (k) => opened.push(k), quietUntil: () => 0, isSpeaking: () => false },
    btDelayMs: 0,
    transcribe: transcribe || (async () => ({ transcript: 'how far' })),
    recordUtterance: record || (async (o) => { o.onReady?.(); return { blob: { size: 10 }, heardVoice: true, peakDb: 70 }; }),
    listenOnce: listenOnce || (async (o) => { o.onStart?.(); return { transcript: 'how far' }; }),
    getLanguages: () => ({ primary: 'en-IN', secondary: 'ta-IN' }),
    getVocabulary: () => [],
    getGeminiAvailable: () => geminiAvailable,
    onDegraded: (d) => degraded.push(d),
  });
  return { l, degraded, opened };
}

{
  const { l, opened } = listenerWith({});
  const r = await l.listen({ purpose: 'question' });
  check('the Gemini path returns a transcript', r.transcript === 'how far', JSON.stringify(r));
  check('and reports which engine produced it', r.engine === 'gemini', r.engine);
  check('and says the window ended in speech', r.endedBy === ENDED.SPEECH, r.endedBy);
  check('the listening chime fired', opened.includes('listening'), JSON.stringify(opened));
  check('the clip survives for the FR-21 second pass', Boolean(r.clip), JSON.stringify(r.clip));
}

{
  // Same call, same answer shape, different engine underneath.
  const { l, opened } = listenerWith({ geminiAvailable: false });
  const r = await l.listen({ purpose: 'question' });
  check('the Web Speech path returns the same shape', r.transcript === 'how far' && r.endedBy === ENDED.SPEECH, JSON.stringify(r));
  check('and names itself honestly', r.engine === 'webspeech', r.engine);
  check('the chime still fired from the moment the mic went live',
    opened.includes('listening'), JSON.stringify(opened));
}

{
  // A confirm window must sound different from a question window: the rider
  // has to know whether they are being asked FOR a question or FOR a yes.
  const { l, opened } = listenerWith({});
  await l.listen({ purpose: 'confirm' });
  check('a readback window uses the confirm chime', opened.includes('confirm'), JSON.stringify(opened));
}

// =====================================================================
console.log('\nInput pipeline: silence is not a failure\n');

{
  // Gemini path: the recorder captured audio but never heard a voice - and
  // neither did the shadow recogniser, so nobody heard anything. (With the
  // shadow hearing words this is correctly SPEECH; that case is covered
  // under the shadow tests below.)
  const { l } = listenerWith({
    record: async (o) => { o.onReady?.(); return { blob: { size: 10 }, heardVoice: false }; },
    listenOnce: async (o) => { o.onStart?.(); return { transcript: '' }; },
  });
  const r = await l.listen({});
  check('a quiet recording is silence, not an empty transcript', r.endedBy === ENDED.SILENCE, r.endedBy);
}

{
  // Web Speech: a window that stayed open for the full silence budget and
  // produced nothing. Reported from use: "everything I say now is followed up
  // by say that again without giving me time to speak." Silence must cost no
  // strike.
  let calls = 0;
  const { l } = listenerWith({
    geminiAvailable: false,
    listenOnce: async (o) => {
      calls += 1;
      o.onStart?.();
      await tick(SILENCE_TIMEOUT_MS + 100); // the rider really was quiet
      return { transcript: '' };
    },
  });
  const r = await l.listen({});
  check('an empty full-length window is silence', r.endedBy === ENDED.SILENCE, r.endedBy);
  check('and it is not re-armed, because the budget is spent', calls === 1, String(calls));
}

{
  // THE BUG: "browser transcriber keeps cutting before someone can speak."
  //
  // Chrome ends a recognition session on its own, often a few hundred
  // milliseconds in, having heard nothing - most often when the rider's
  // language is not the one it is set to. The window must survive that, so
  // the rider gets a window to speak into rather than a burst of chimes.
  let calls = 0;
  const started = Date.now();
  const { l, opened } = listenerWith({
    geminiAvailable: false,
    listenOnce: async (o) => { calls += 1; o.onStart?.(); return { transcript: '' }; },
  });
  const r = await l.listen({});
  const held = Date.now() - started;

  check('a recogniser that closes instantly does not end the window',
    calls > 2, `${calls} session(s)`);
  check('the rider gets a real window before silence is declared',
    held >= MIN_LISTEN_MS, `${held}ms held`);
  check('the window is bounded by TIME, not by a count of attempts',
    held >= SILENCE_TIMEOUT_MS - 200 && held < SILENCE_TIMEOUT_MS + 2000, `${held}ms`);
  check('and it still settles as silence, not as a failure',
    r.endedBy === ENDED.SILENCE, r.endedBy);

  // The restart has to be INVISIBLE. One window, one invitation to speak:
  // chiming per session is what the rider heard as "keeps cutting".
  check('the rider is invited to speak exactly once',
    opened.filter((k) => k === 'listening').length === 1, JSON.stringify(opened));
}

{
  // A session that closes early and a later one that catches the speech:
  // the transcript must survive the seam.
  let calls = 0;
  const { l, opened } = listenerWith({
    geminiAvailable: false,
    listenOnce: async (o) => {
      calls += 1;
      o.onStart?.();
      return { transcript: calls < 3 ? '' : 'how far' };
    },
  });
  const r = await l.listen({});
  check('speech from a later session is still the answer', r.transcript === 'how far', r.transcript);
  check('and it took more than one session to get it', calls === 3, String(calls));
  check('with still only one chime', opened.filter((k) => k === 'listening').length === 1, JSON.stringify(opened));
}

{
  // A microphone the browser will not grant fails instantly, every time.
  // Spinning on it for the full silence budget would hide the one failure
  // the rider can actually fix.
  let calls = 0;
  const started = Date.now();
  const { l, degraded } = listenerWith({
    geminiAvailable: false,
    listenOnce: async () => {
      calls += 1;
      throw Object.assign(new Error('not-allowed'), { code: 'WEBSPEECH_ERROR' });
    },
  });
  const r = await l.listen({});
  check('a refused microphone is reported, not retried around',
    r.endedBy === ENDED.ERROR, r.endedBy);
  check('and it is reported at once', Date.now() - started < 1000, `${Date.now() - started}ms`);
  check('without spinning through sessions', calls === 1, String(calls));
  check('the rider is told what happened',
    degraded.some((d) => /could not listen/i.test(d.detail || '')), JSON.stringify(degraded));
}

{
  // Audio captured, rider spoke, and NEITHER transcriber got anything usable.
  // That is a misunderstanding and SHOULD cost a strike - the opposite of
  // silence. (If only Gemini comes back empty, the browser's transcript is
  // used instead; that case is covered under the shadow tests below.)
  const { l } = listenerWith({
    transcribe: async () => ({ transcript: '   ' }),
    listenOnce: async (o) => { o.onStart?.(); return { transcript: '' }; },
  });
  const r = await l.listen({});
  check('speech with no usable transcript is EMPTY, not silence',
    r.endedBy === ENDED.EMPTY, r.endedBy);
}

{
  // The window must be ONE session, not a string of them. Every restart is a
  // moment the microphone is not listening, and speech that lands in one of
  // those gaps is never caught at all.
  const seen = [];
  const { l } = listenerWith({
    geminiAvailable: false,
    listenOnce: async (o) => { seen.push(o.continuous); o.onStart?.(); return { transcript: 'how far' }; },
  });
  await l.listen({});
  check('the recogniser is asked to stay open, not to end itself',
    seen[0] === true, JSON.stringify(seen));
}

{
  // Reported from use: "browser transcriber not caught by mic." A recogniser
  // set to en-IN does not mishear Tamil - it returns nothing at all, so the
  // microphone simply looks deaf. Half a window with nothing caught is the
  // signal that the language, not the microphone, is wrong.
  const langs = [];
  const { l } = listenerWith({
    geminiAvailable: false,
    listenOnce: async (o) => {
      langs.push(o.lang);
      o.onStart?.();
      if (o.lang === 'ta-IN') return { transcript: 'veetukku evvalavu dooram' };
      await tick(400);
      return { transcript: '' };
    },
  });
  const r = await l.listen({});
  check('a window that catches nothing tries the second language',
    langs.includes('ta-IN'), JSON.stringify(langs));
  check('and it starts with the primary, not the second',
    langs[0] === 'en-IN', JSON.stringify(langs));
  check('the second language catching it ends the window with speech',
    r.endedBy === ENDED.SPEECH && /veetukku/.test(r.transcript), JSON.stringify(r));
  check('and the window reports which language caught it', r.lang === 'ta-IN', r.lang);
}

{
  // ...but a rider who has STARTED speaking is mid-sentence. Switching the
  // recogniser under them would throw their words away.
  const langs = [];
  const { l } = listenerWith({
    geminiAvailable: false,
    listenOnce: async (o) => {
      langs.push(o.lang);
      o.onStart?.();
      o.onPartial?.('how far is');
      await tick(300);
      return { transcript: '' };
    },
  });
  const r = await l.listen({});
  check('a rider who is mid-sentence is not switched out from under',
    langs.every((x) => x === 'en-IN'), JSON.stringify(langs));
  check('and speech with no usable result is EMPTY, not silence',
    r.endedBy === ENDED.EMPTY, r.endedBy);
}

{
  // The FR-21 second pass asks for one specific language. That is an explicit
  // instruction, not a guess, so the window must not wander off it.
  const langs = [];
  const { l } = listenerWith({
    geminiAvailable: false,
    listenOnce: async (o) => { langs.push(o.lang); o.onStart?.(); await tick(300); return { transcript: '' }; },
  });
  await l.listen({ lang: 'hi-IN' });
  check('an explicitly requested language is never switched away from',
    langs.length > 1 && langs.every((x) => x === 'hi-IN'), JSON.stringify(langs));
}

{
  // THE ORDER. Reported from use: "the first run takes voice, then says
  // gemini is not available and asks me to say that again. isn't it supposed
  // to collect the voice and then decide?"
  //
  // It is, and now it does. The question is captured by the recorder AND the
  // browser recogniser at the same instant, so a Gemini failure costs a round
  // trip rather than the rider repeating a question they already asked.
  const { l, degraded } = listenerWith({
    transcribe: async () => { throw Object.assign(new Error('timeout'), { status: 504 }); },
    listenOnce: async (o) => { o.onStart?.(); return { transcript: 'how far is my house' }; },
  });
  const r = await l.listen({});
  check('a Gemini failure does not throw the question away',
    r.endedBy === ENDED.SPEECH, r.endedBy);
  check('the words the rider actually said survive',
    r.transcript === 'how far is my house', r.transcript);
  check('and the log says which engine really answered', r.engine === 'webspeech', r.engine);
  check('the rider is told they need not repeat themselves',
    degraded.some((d) => /not need to repeat/i.test(d.detail || '')), JSON.stringify(degraded));
  check('Gemini is still demoted, so the next turn does not repeat the detour',
    l.engine() === 'webspeech', l.engine());
}

{
  // Gemini answering with an empty transcript is the same situation.
  const { l } = listenerWith({
    transcribe: async () => ({ transcript: '   ' }),
    listenOnce: async (o) => { o.onStart?.(); return { transcript: 'what is my next turn' }; },
  });
  const r = await l.listen({});
  check('an empty Gemini transcript falls back to the browser one',
    r.endedBy === ENDED.SPEECH && r.transcript === 'what is my next turn', JSON.stringify(r));
}

{
  // Gemini working is still the normal case, and still wins - it is markedly
  // better on code-mixed speech, which is most of what this app hears.
  const { l } = listenerWith({
    transcribe: async () => ({ transcript: 'anna salai vazhiya' }),
    listenOnce: async (o) => { o.onStart?.(); return { transcript: 'anna sally where' }; },
  });
  const r = await l.listen({});
  check('when Gemini answers, its transcript is the one used',
    r.transcript === 'anna salai vazhiya' && r.engine === 'gemini', JSON.stringify(r));
}

{
  // The recorder judges speech by signal level. A quiet rider on a loud road
  // can fail that test while saying something perfectly audible to the
  // recogniser - words beat decibels as evidence that someone spoke.
  const { l } = listenerWith({
    record: async (o) => { o.onReady?.(); return { blob: { size: 0 }, heardVoice: false }; },
    listenOnce: async (o) => { o.onStart?.(); return { transcript: 'how far' }; },
  });
  const r = await l.listen({});
  check('words on the recogniser outrank a quiet recording',
    r.endedBy === ENDED.SPEECH && r.transcript === 'how far', JSON.stringify(r));
}

{
  // Reported from use: "browser still doesnt pick up any voice." Chrome's
  // recogniser streams audio to Google; with no route to it, every session
  // fails with `network` and hears nothing. Calling that silence tells the
  // rider their microphone is fine and they simply said nothing - the one
  // explanation that is certainly wrong.
  const { l, degraded } = listenerWith({
    geminiAvailable: false,
    listenOnce: async (o) => {
      o.onStart?.();
      await tick(200);
      throw Object.assign(new Error('network'), { code: 'WEBSPEECH_ERROR' });
    },
  });
  const r = await l.listen({});
  check('a recogniser that keeps erroring is not reported as silence',
    r.endedBy === ENDED.ERROR, r.endedBy);
  check('and the rider is told what network really means here',
    degraded.some((d) => /speech service/i.test(d.detail || '')), JSON.stringify(degraded));
}

// =====================================================================
console.log('\nInput pipeline: engine health\n');

{
  const { l, degraded } = listenerWith({
    transcribe: async () => { throw Object.assign(new Error('timeout'), { status: 504 }); },
    // Once demoted, the browser recogniser produces nothing on this device -
    // which is the situation the hand-back exists for.
    listenOnce: async (o) => {
      o.onStart?.();
      await tick(SILENCE_TIMEOUT_MS + 100);
      return { transcript: '' };
    },
  });
  check('Gemini is the engine to begin with', l.engine() === 'gemini', l.engine());
  const r = await l.listen({});
  check('a failed transcription is an error, not silence', r.endedBy === ENDED.ERROR, r.endedBy);
  check('the rider is told', degraded.some((d) => d.reason === 'stt_failed'), JSON.stringify(degraded));
  check('and the engine is demoted', l.engine() === 'webspeech', l.engine());
  check('transiently - the demotion has an expiry, not a life sentence',
    l.health.until > Date.now() && l.health.until < Date.now() + GEMINI_RETRY_MS + 1000,
    String(l.health.until - Date.now()));

  // Reported from use: "was working fine at first... afterwards clicking the
  // button only stopped immediately." The browser recogniser produced nothing
  // on every turn while the engine that had been working sat disabled.
  const empty = await l.listen({});
  check('an engine that produces nothing hands the next turn back',
    empty.handback && l.engine() === 'gemini', `${empty.handback} / ${l.engine()}`);
  check('and the hand-back carries the ORIGINAL cause, not just its consequence',
    /timeout/.test(String(empty.handback)), String(empty.handback));
}

{
  // A missing key will fail again every time. Retrying it wastes the rider's
  // turn, so this one latches for good.
  const { l } = listenerWith({
    transcribe: async () => { throw Object.assign(new Error('no key'), { body: { error: 'no_gemini_key' } }); },
  });
  await l.listen({});
  check('a missing key latches permanently', l.health.until === Infinity, String(l.health.until));
}

{
  // The three causes a rider can land on Web Speech through must read
  // differently, or the banner explains nothing. The middle one is the one
  // that actually catches people out: navigator.mediaDevices is undefined on
  // an insecure origin, so opening the app on a LAN IP rather than localhost
  // goes to the browser transcriber from the very first turn.
  const noKey = listenerWith({ geminiAvailable: false });
  await noKey.l.listen({});
  const why = noKey.degraded.find((d) => d.reason === 'using_webspeech');
  check('the no-key cause is stated on every Web Speech turn',
    why && /no API key/.test(why.detail), JSON.stringify(why));

  const failed = listenerWith({
    transcribe: async () => { throw new Error('econnrefused'); },
  });
  await failed.l.listen({});           // demote
  await failed.l.listen({});           // now on Web Speech, which must say why
  const why2 = failed.degraded.filter((d) => d.reason === 'using_webspeech').pop();
  check('an earlier failure is quoted, not summarised away',
    why2 && /econnrefused/.test(why2.detail), JSON.stringify(why2));
  check('and the two causes do not read the same',
    why && why2 && why.detail !== why2.detail);
}

// =====================================================================
console.log('\nThe seam: the microphone never opens into the app own voice\n');

{
  // This is the guarantee that replaced polling speechSynthesis.speaking from
  // inside the recorder. The listener asks the speaker when the air is clear
  // and waits; it does not guess.
  const speaker = createSpeaker();
  const opened = [];
  const l = createListener({
    speaker,
    btDelayMs: 0,
    transcribe: async () => ({ transcript: 'how far' }),
    recordUtterance: async (o) => { opened.push(Date.now()); o.onReady?.(); return { blob: { size: 10 }, heardVoice: true }; },
    getLanguages: () => ({ primary: 'en-IN' }),
    getGeminiAvailable: () => true,
  });

  speaker.say('Say that again?', { priority: PRIORITY.PROMPT });
  const quietAt = speaker.quietUntil();
  await l.listen({});
  check('the microphone waited for the app to stop talking',
    opened[0] >= quietAt - 30, `opened ${opened[0] - quietAt}ms relative to quiet`);
}

{
  // An aborted turn must not come back with a transcript the rider will be
  // answered on. A button press, an alert and a new question all abort.
  const ac = new AbortController();
  const { l } = listenerWith({
    record: async (o) => { o.onReady?.(); ac.abort(); return { blob: { size: 10 }, heardVoice: true }; },
  });
  const r = await l.listen({ signal: ac.signal });
  check('an aborted window reports itself as aborted', r.endedBy === ENDED.ABORTED, r.endedBy);
  check('and carries no transcript to act on', !r.transcript, r.transcript);
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

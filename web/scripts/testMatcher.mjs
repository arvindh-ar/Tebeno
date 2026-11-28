/**
 * Local matcher bench. Run: node web/scripts/testMatcher.mjs
 *
 * This is the harness for SRS section 9 item 3 (intent accuracy). Add real
 * rider phrases here as they are collected; the pass rate printed at the end
 * is the NFR-03 (>=95% stationary) number.
 */
import { matchIntent, isCancel, isConfirm, detectScript, CONFIDENCE_THRESHOLD } from '../src/intent/localMatcher.js';

// [transcript, expectedTool, note]
const CASES = [
  // --- clean English ---
  ['what is my next turn', 'get_next_maneuver_details', 'en'],
  ['where do i turn', 'get_next_maneuver_details', 'en'],
  ['next turn', 'get_next_maneuver_details', 'en'],
  ['should i take the flyover', 'get_next_maneuver_details', 'en flyover'],
  ['over or under', 'get_next_maneuver_details', 'en flyover'],
  ['is there a faster way', 'get_route_alternatives', 'en'],
  ['any shortcut', 'get_route_alternatives', 'en'],
  ['how far', 'get_trip_metadata', 'en'],
  ['how long more', 'get_trip_metadata', 'en'],
  ['what is my fare', 'get_trip_metadata', 'en'],
  ['how far is this from home', 'compare_destination_to_home', 'en'],
  ['what time is it', 'get_local_time', 'en'],
  ['when will i reach', 'get_local_time', 'en'],
  ['say again', 'repeat_last_utterance', 'en'],
  ['repeat', 'repeat_last_utterance', 'en'],

  // --- Tanglish ---
  ['flyover melaya keelaya', 'get_next_maneuver_details', 'ta flyover'],
  ['thirupu enga', 'get_next_maneuver_details', 'ta'],
  ['vera vazhi irukka', 'get_route_alternatives', 'ta'],
  ['innum evlo dooram', 'get_trip_metadata', 'ta'],
  ['veetukku evlo dooram', 'compare_destination_to_home', 'ta'],
  ['enna mani', 'get_local_time', 'ta'],
  ['marubadiyum sollu', 'repeat_last_utterance', 'ta'],
  ['onnum puriyala', 'repeat_last_utterance', 'ta'],

  // --- Hinglish ---
  ['agla turn kahan', 'get_next_maneuver_details', 'hi'],
  ['dusra rasta hai kya', 'get_route_alternatives', 'hi'],
  ['kitna door hai', 'get_trip_metadata', 'hi'],
  ['ghar se kitna door', 'compare_destination_to_home', 'hi'],
  ['kitne baje', 'get_local_time', 'hi'],
  ['phir se bolo', 'repeat_last_utterance', 'hi'],

  // --- Kanglish ---
  ['munde elli tirugodu', 'get_next_maneuver_details', 'kn'],
  ['manege estu doora', 'compare_destination_to_home', 'kn'],
  ['matte helu', 'repeat_last_utterance', 'kn'],

  // --- realistic mistranscriptions / noise ---
  ['wat is my next turn', 'get_next_maneuver_details', 'typo'],
  ['nxt turn', 'get_next_maneuver_details', 'clipped'],
  ['flyover mela keela', 'get_next_maneuver_details', 'ta flyover variant'],
  ['how far is it', 'get_trip_metadata', 'en'],
  ['traffic hai kya', 'get_route_alternatives', 'hi'],

  // --- NATIVE SCRIPT questions ---
  // Gemini transcribes spoken Tamil/Hindi/Kannada into NATIVE SCRIPT, not
  // romanised text. With a romanised-only table these all missed locally and
  // the model guessed - “எவ்வளவு தூரம்” (how far) was routed to
  // repeat_last_utterance and answered “Nothing to repeat yet”.
  ['இன்னும் எவ்வளவு தூரம்', 'get_trip_metadata', 'ta script - how far more'],
  ['எவ்வளவு தூரம்', 'get_trip_metadata', 'ta script - how far'],
  ['कितना दूर है', 'get_trip_metadata', 'hi script - how far'],
  ['ಇನ್ನೂ ಎಷ್ಟು ದೂರ', 'get_trip_metadata', 'kn script - how far more'],
  ['எவ்வளவு நேரம்', 'get_trip_metadata', 'ta script - how long'],
  ['அடுத்த திருப்பம் எங்கே', 'get_next_maneuver_details', 'ta script - next turn'],
  ['अगला मोड़ कहाँ', 'get_next_maneuver_details', 'hi script - next turn'],
  ['ಮುಂದೆ ಎಲ್ಲಿ ತಿರುಗಬೇಕು', 'get_next_maneuver_details', 'kn script - next turn'],
  ['வீட்டுக்கு எவ்வளவு தூரம்', 'compare_destination_to_home', 'ta script - from home'],
  ['घर से कितना दूर', 'compare_destination_to_home', 'hi script - from home'],
  ['எவ்வளவு காசு', 'get_trip_metadata', 'ta script - fare'],
  ['பாலம் மேலா கீழா', 'get_next_maneuver_details', 'ta script - flyover'],

  // --- REAL gemini-3.5-transcribe output ---
  // Not hand-written. These are verbatim transcripts returned by /stt for
  // spoken clips, punctuation and all. They are the only cases here that
  // prove the matcher survives what the transcriber actually emits rather
  // than what we assume it emits: a spoken "innum evlo dooram" came back as
  // "Enam evlo thooram" and MISSED (0.688, floor 0.72) until the phonetic
  // fuzzy stage landed. Add more as real clips are collected.
  ['What is my next turn?', 'get_next_maneuver_details', 'stt verbatim'],
  ['Enam evlo thooram?', 'get_trip_metadata', 'stt verbatim - tanglish drift'],
  ['Should I take the flyover?', 'get_next_maneuver_details', 'stt verbatim'],
  ['How far is Nungambakkam from Velachery?', 'get_trip_metadata', 'stt verbatim - vocab held'],
];

let pass = 0;
/** Cancel/confirm checks live outside the CASES table; counted separately. */
let extraPass = 0;
const extraFail = [];
const failures = [];

for (const [text, expected, note] of CASES) {
  const m = matchIntent(text);
  const ok = m && m.tool === expected && m.score >= CONFIDENCE_THRESHOLD;
  if (ok) pass++;
  else failures.push({ text, expected, got: m?.tool ?? null, score: m?.score ?? 0, note });
}

console.log(`\nLocal matcher: ${pass}/${CASES.length} (${((pass / CASES.length) * 100).toFixed(1)}%)\n`);

if (failures.length) {
  console.log('Failures:');
  for (const f of failures) {
    console.log(`  "${f.text}"  [${f.note}]`);
    console.log(`     expected ${f.expected}  got ${f.got} @ ${f.score.toFixed(2)}`);
  }
  console.log();
}

// --- escalation: these SHOULD fall through to Gemini, not false-fire -------
console.log('Should escalate to Gemini (no confident local match):');
for (const t of [
  'can you tell me something about the weather',
  'my bike is making a strange noise',
  'and the second stop',
]) {
  const m = matchIntent(t);
  const esc = !m || m.score < CONFIDENCE_THRESHOLD;
  console.log(`  ${esc ? 'OK  ' : 'FIRED'} "${t}" -> ${m ? `${m.tool} @ ${m.score.toFixed(2)}` : 'null'}`);
}

// --- cancel / confirm -----------------------------------------------------
console.log('\nCancel (FR-19) / Confirm (FR-26):');
for (const t of ['no', 'cancel', 'illa', 'nahi', 'venaam', 'beda']) {
  console.log(`  cancel  ${isCancel(t) ? 'OK  ' : 'MISS'} "${t}"`);
}
for (const t of ['yes', 'haan', 'sari', 'howdu', 'ok']) {
  console.log(`  confirm ${isConfirm(t) ? 'OK  ' : 'MISS'} "${t}"`);
}
console.log(`  cancel  ${!isCancel('no left turn is not there') ? 'OK  ' : 'FALSE+'} "no left turn is not there" (must NOT cancel)`);

// --- FR-21 script detection ----------------------------------------------
console.log('\nWrong-language detection (FR-21, by Unicode script):');
for (const [t, want] of [
  ['வீட்டுக்கு எவ்வளவு', 'ta-IN'],
  ['घर से कितना दूर', 'hi-IN'],
  ['ಮನೆಗೆ ಎಷ್ಟು', 'kn-IN'],
  ['how far is home', null],
]) {
  const d = detectScript(t);
  const ok = d.suggestedLang === want;
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${d.script ?? 'latin'} -> ${d.suggestedLang ?? 'none'}`);
}

// Native-script cancel / confirm (FR-19, FR-26). A rider dismissing the app in
// their own language is usually transcribed in native script, not romanised.
console.log('');
console.log('Native-script cancel / confirm:');
{
  const cancels = ['இல்லை', 'வேண்டாம்', 'விட்டுடு', 'ஒண்ணும் இல்ல', 'பரவாயில்லை',
    'नहीं', 'रहने दो', 'कुछ नहीं', 'कोई बात नहीं',
    'ಇಲ್ಲ', 'ಬೇಡ', 'ಬಿಟ್ಟು ಬಿಡು', 'ಏನೂ ಇಲ್ಲ'];
  const confirms = ['ஆமாம்', 'சரி', 'हाँ', 'ठीक है', 'ಹೌದು', 'ಸರಿ'];
  // Real questions that CONTAIN a dismissal word must never cancel.
  const notCancels = ['இல்லை அடுத்த திருப்பம் எங்கே', 'नहीं अगला मोड़ कहाँ है', 'never mind the flyover where do i turn'];

  for (const w of cancels) {
    const ok = isCancel(w);
    ok ? extraPass++ : extraFail.push(w);
    console.log(`  cancel  ${ok ? 'OK  ' : 'FAIL'} "${w}"`);
  }
  for (const w of confirms) {
    const ok = isConfirm(w) && !isCancel(w);
    ok ? extraPass++ : extraFail.push(w);
    console.log(`  confirm ${ok ? 'OK  ' : 'FAIL'} "${w}"`);
  }
  for (const w of notCancels) {
    const ok = !isCancel(w);
    ok ? extraPass++ : extraFail.push(w);
    console.log(`  cancel  ${ok ? 'OK  ' : 'FAIL'} "${w}" (must NOT cancel)`);
  }
}

console.log(`  ${extraPass} native-script cancel/confirm checks passed` +
  (extraFail.length ? `, ${extraFail.length} FAILED: ${extraFail.join(', ')}` : ''));

// Both buckets gate the exit code. These used to increment an undeclared
// `fail`, which meant a regression either crashed with a ReferenceError or,
// if it somehow passed, was never reflected in the exit status at all.
process.exit(failures.length || extraFail.length ? 1 : 0);

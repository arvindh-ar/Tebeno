/**
 * Yes / no / unclear classification, by the model.
 *
 * WHY THIS IS NOT A WORD LIST
 * ---------------------------
 * Confirmation used to be decided by matching the transcript against a fixed
 * list of affirmative and negative words. That cannot work here. A Chennai
 * rider confirms with "aama", "seri", "sari", "correct", "haan", "ha", "theek
 * hai", "yes yes", "right right", "aan", "ov", "houdu", "idhu dhaan", "repeat
 * panna vendam" - and refuses with "illa", "illai", "nahi", "nahin", "alla",
 * "wrong", "no no", "adhu illa", "vera", "not that". Every rider, language and
 * transcription spelling adds more. A list long enough to cover them also
 * starts swallowing questions that merely contain one of those words.
 *
 * So the words are a fast path on the client (it answers the common cases in
 * microseconds with no network), and ANYTHING the client is not sure about
 * comes here, where a model that actually understands the language decides.
 *
 * The third outcome matters as much as the first two. "unclear" is not a
 * failure to classify - it is the honest answer when the rider said something
 * that is neither, and it is what stops the app from acting on a guess.
 */
import { gemini, models, withDeadline, assertQuotaOpen, CONFIRM_MODEL_DEADLINE_MS } from './client.js';

const SYSTEM = `You decide whether a motorbike rider's short spoken reply means YES, NO, or neither.

The rider was just asked a yes/no question by a voice assistant - usually "Did you say <question>?" or "Reroute to the faster road?".

They may answer in ANY Indian language or mix of languages: English, Tamil, Hindi, Kannada, Telugu, Malayalam, Marathi, Bengali, or romanised versions of any of them ("aama", "seri", "haan", "theek hai", "illa", "nahi", "alla", "houdu", "ella"). The reply reaches you as a speech transcript, so spelling is unreliable and words may be missing.

Answer with exactly ONE word, lowercase, nothing else:

yes      - the rider agreed, confirmed, or said that is correct
no       - the rider disagreed, denied, corrected you, or told you to stop
unclear  - anything else: a new question, a place name, chatter, a reply that could be either

Examples:
"aama" -> yes
"seri seri" -> yes
"haan theek hai" -> yes
"correct" -> yes
"that's right" -> yes
"illa" -> no
"nahi nahi" -> no
"wrong" -> no
"adhu illa, vera" -> no
"never mind" -> no
"how far is the drop" -> unclear
"anna salai" -> unclear
"maybe" -> unclear
"wait" -> unclear
"one second" -> unclear

IMPORTANT: "I don't know" is NOT a refusal. A rider who does not know the
answer has not said no - they have failed to answer, which is unclear.
Reading it as no throws away the question they were being asked about:
"pata nahi" -> unclear
"nahi pata" -> unclear
"theriyala" -> unclear
"gottilla" -> unclear
"no idea" -> unclear
"not sure" -> unclear`;

/**
 * @param {string} transcript the rider's reply
 * @returns {Promise<{answer:'yes'|'no'|'unclear', latencyMs:number}>}
 */
export async function classifyYesNo(transcript) {
  // Spent quota fails here, in microseconds, with the API's own wording -
  // rather than after the full deadline with a timeout message.
  assertQuotaOpen();
  const ai = gemini();
  const started = Date.now();

  const res = await withDeadline(ai.interactions.create({
    model: models.toolModel,
    input: `${SYSTEM}\n\nRider's reply: "${String(transcript).slice(0, 200)}"\nAnswer:`,
    // Same reasoning as the tool router: this is a one-word classification,
    // and the default dynamic thinking cost ~3s per call. A rider waiting on
    // a confirmation feels every one of those seconds.
    generation_config: { thinking_level: 'minimal' },
  }), CONFIRM_MODEL_DEADLINE_MS, 'confirm');

  const raw = (res.output_text ?? res.outputText ?? '').trim().toLowerCase();
  // Substring rather than equality: a model that answers "yes." or "Answer:
  // yes" is still unambiguous, and failing those would send a clear reply
  // down the unclear path for no reason.
  let answer = 'unclear';
  if (/\byes\b/.test(raw)) answer = 'yes';
  else if (/\bno\b/.test(raw)) answer = 'no';

  return { answer, latencyMs: Date.now() - started, raw };
}

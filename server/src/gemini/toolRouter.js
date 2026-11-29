/**
 * Tool routing via gemini-3.5-flash-lite function calling.
 *
 * This runs ONLY for transcripts the client-side local matcher could not
 * resolve (FR-10). Every call here costs a network round trip against the
 * NFR-01 budget, which is exactly why the matcher answers first.
 *
 * The model picks the tool and arguments. It never writes the rider's answer.
 */
import { gemini, models, withDeadline, assertQuotaOpen, INTENT_MODEL_DEADLINE_MS } from './client.js';
import { toolDeclarations, ROUTER_SYSTEM } from '../tools/declarations.js';

let toolChoiceCasing = 'snake'; // docs show generation_config.tool_choice

/**
 * @param {string} transcript
 * @param {Array<{transcript:string, tool:string, answer:string}>} tripContext  last <=6 exchanges (FR-27)
 * @returns {{tool:string, args:object, latencyMs:number}|null}  null = no tool matched (FR-18 low confidence)
 */
export async function routeIntent(transcript, tripContext = []) {
  // See classifyYesNo: a spent daily quota is answered instantly, and the
  // local matcher carries the ride.
  assertQuotaOpen();
  const ai = gemini();
  const started = Date.now();

  // FR-27: prior exchanges let follow-ups like "And the second stop?" resolve.
  const history = tripContext
    .slice(-6)
    .map((x) => `Rider: ${x.transcript}\nTool used: ${x.tool}\nAnswer: ${x.answer}`)
    .join('\n');

  const input = [
    ROUTER_SYSTEM,
    history ? `Recent exchanges on this trip:\n${history}` : '',
    `Rider just said: "${transcript}"`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const attempt = async (casing) =>
    withDeadline(ai.interactions.create({
      model: models.toolModel,
      input,
      tools: toolDeclarations,
      // thinking_level 'minimal' is the lowest this model supports ("near-off,
      // lowest latency"). Routing a rider's question to one of six tools needs
      // no deliberation, and the default dynamic thinking was costing ~3s per
      // call - alone over the NFR-01 2.5s budget, before STT even runs.
      ...(casing === 'snake'
        ? { generation_config: { tool_choice: 'auto', thinking_level: 'minimal' } }
        : { generationConfig: { toolChoice: 'auto', thinkingLevel: 'minimal' } }),
    }), INTENT_MODEL_DEADLINE_MS, 'intent');

  let interaction;
  try {
    interaction = await attempt(toolChoiceCasing);
  } catch (e) {
    const status = e?.status ?? e?.code;

    // ONLY a 400 means "I do not understand this shape". Retrying anything
    // else with the other casing is both useless and actively misleading.
    //
    // Found by the eval suite: the free tier's daily quota ran out, the first
    // (correct) attempt came back 429, and the retry then sent the casing we
    // already know is invalid. The rider - and the eval report - were told
    // "Unknown parameter 'generationConfig'", which is a real error about a
    // request we should never have sent, while the actual cause, "rate limit
    // exceeded, retry in 12 hours", was thrown away. One is actionable and
    // the other sends you looking through the wrong file.
    //
    // It also spends a second request against a quota that has just told us
    // it has none left.
    if (typeof status !== 'number' || status !== 400) throw e;

    // Shape rejected - try the other casing once, then give up.
    const other = toolChoiceCasing === 'snake' ? 'camel' : 'snake';
    try {
      interaction = await attempt(other);
    } catch (second) {
      // Neither shape worked. Report the FIRST failure: it is the one from
      // the casing we believe in, and the second is just as likely to be
      // "that other casing is wrong", which we already knew.
      second.firstAttemptError = e;
      throw e;
    }
    toolChoiceCasing = other;
  }

  for (const step of interaction.steps || []) {
    if (step.type === 'function_call') {
      return {
        tool: step.name,
        args: step.arguments || {},
        latencyMs: Date.now() - started,
        // Proves thinking is actually minimal rather than merely requested.
        thoughtTokens: interaction.usage?.total_thought_tokens ?? null,
      };
    }
  }

  // No function_call step. With tool_choice "auto" this is the DESIGNED
  // out-of-scope outcome (see ROUTER_SYSTEM), and it is
  // exactly the low-confidence signal FR-18 acts on, since the transcriber
  // itself gives us no confidence score.
  return null;
}

/**
 * Tool routing via gemini-3.5-flash-lite function calling.
 *
 * This runs ONLY for transcripts the client-side local matcher could not
 * resolve (FR-10). Every call here costs a network round trip against the
 * NFR-01 budget, which is exactly why the matcher answers first.
 *
 * The model picks the tool and arguments. It never writes the rider's answer.
 */
import { gemini, models } from './client.js';
import { toolDeclarations, ROUTER_SYSTEM } from '../tools/declarations.js';

let toolChoiceCasing = 'snake'; // docs show generation_config.tool_choice

/**
 * @param {string} transcript
 * @param {Array<{transcript:string, tool:string, answer:string}>} tripContext  last <=6 exchanges (FR-27)
 * @returns {{tool:string, args:object, latencyMs:number}|null}  null = no tool matched (FR-18 low confidence)
 */
export async function routeIntent(transcript, tripContext = []) {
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
    ai.interactions.create({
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
    });

  let interaction;
  try {
    interaction = await attempt(toolChoiceCasing);
  } catch (e) {
    const status = e?.status ?? e?.code;
    if (typeof status === 'number' && status >= 500) throw e;
    // Shape rejected - try the other casing once, then give up.
    const other = toolChoiceCasing === 'snake' ? 'camel' : 'snake';
    interaction = await attempt(other);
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

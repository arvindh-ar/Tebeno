/**
 * Where does the tool-routing latency actually go?
 * Isolates network floor vs. model vs. tool-declaration overhead.
 */
import { gemini, models } from '../src/gemini/client.js';
import { toolDeclarations, ROUTER_SYSTEM } from '../src/tools/declarations.js';

const ai = gemini();
const time = async (label, fn, runs = 3) => {
  const ts = [];
  for (let i = 0; i < runs; i++) {
    const s = Date.now();
    try { await fn(); } catch (e) { console.log(`  ${label}: FAILED ${e.message}`); return; }
    ts.push(Date.now() - s);
  }
  ts.sort((a, b) => a - b);
  console.log(`  ${label.padEnd(40)} median ${String(ts[Math.floor(ts.length / 2)]).padStart(5)}ms   [${ts.join(', ')}]`);
};

console.log(`\nLatency breakdown for ${models.toolModel}\n`);

await time('bare call, no tools, minimal thinking', () =>
  ai.interactions.create({
    model: models.toolModel,
    input: 'Reply with the single word: ok',
    generation_config: { thinking_level: 'minimal' },
  }));

await time('with 6 tool declarations', () =>
  ai.interactions.create({
    model: models.toolModel,
    input: 'Rider said: "how much longer"',
    tools: toolDeclarations,
    generation_config: { tool_choice: 'any', thinking_level: 'minimal' },
  }));

await time('full router prompt (production path)', () =>
  ai.interactions.create({
    model: models.toolModel,
    input: `${ROUTER_SYSTEM}\n\nRider just said: "how much longer"`,
    tools: toolDeclarations,
    generation_config: { tool_choice: 'any', thinking_level: 'minimal' },
  }));

console.log();

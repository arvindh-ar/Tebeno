/**
 * End-to-end check of the path a judge actually clicks:
 *   demo chip -> local matcher -> backend tool -> spoken reply
 *
 * Needs the server running (npm run dev:server). Verifies, for every chip:
 *   - the local matcher resolves it without a network call (FR-10), and
 *   - the backend returns a reply that satisfies FR-11 (echo) and NFR-07 (<15 words).
 *
 * Run: node web/scripts/testEndToEnd.mjs
 */
import { matchIntent, CONFIDENCE_THRESHOLD, detectScript } from '../src/intent/localMatcher.js';
import { demoQueries } from '../src/demoChips.js';

const BASE = process.env.API_BASE || 'http://localhost:8787';
const HOME = { lat: 12.9815, lon: 80.2180 };
const CTX = {
  progressM: 3000, progressS: 220, home: HOME, speedKmh: 42, mode: 'city',
  // Seeded so the repeat chip is tested the way the app uses it (FR-16).
  lastSpokenText: 'Next turn: Turn left onto Usman Road in 200 meters',
};

const wordCount = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;

let pass = 0;
let fail = 0;
const slow = [];

console.log('\nEnd-to-end: chip -> matcher -> backend -> reply\n');
console.log('  ' + 'query'.padEnd(34) + 'match'.padEnd(10) + 'words  ms    reply');
console.log('  ' + '-'.repeat(104));

for (const q of demoQueries) {
  const script = detectScript(q.text);
  const m = matchIntent(q.text);
  const matched = m && m.score >= CONFIDENCE_THRESHOLD;

  // Pure-script and follow-up chips are MEANT to miss locally and escalate.
  const expectedToEscalate = script.wrongScript || q.text === 'and the second stop';

  if (!matched) {
    const ok = expectedToEscalate;
    console.log(`  ${q.text.slice(0, 32).padEnd(34)}${(ok ? 'escalate' : 'MISS').padEnd(10)}` +
      `${''.padEnd(7)}${''.padEnd(6)}${ok ? '(goes to Gemini, as designed)' : 'UNEXPECTED local miss'}`);
    ok ? pass++ : fail++;
    continue;
  }

  const t0 = Date.now();
  let r;
  try {
    const res = await fetch(`${BASE}/intent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: m.tool, args: m.args, context: CTX }),
    });
    r = await res.json();
  } catch (e) {
    console.log(`  ${q.text.slice(0, 32).padEnd(34)}${'ERROR'.padEnd(10)}${e.message}`);
    fail++;
    continue;
  }
  const ms = Date.now() - t0;

  const text = r.spokenText || '';
  const n = wordCount(text);
  // FR-11: every answer opens with a 2-3 word echo ending in a colon.
  const hasEcho = /^[A-Z][^:]{1,22}:/.test(text) || Boolean(r.needsConfirmation);
  // NFR-07: under 15 words.
  const short = n <= 15;
  const ok = Boolean(text) && hasEcho && short;

  if (ms > 2500) slow.push({ q: q.text, ms });
  ok ? pass++ : fail++;

  const flags = [!text && 'EMPTY', !hasEcho && 'NO-ECHO', !short && 'TOO-LONG'].filter(Boolean).join(' ');
  console.log(
    `  ${q.text.slice(0, 32).padEnd(34)}${m.method.padEnd(10)}${String(n).padEnd(7)}${String(ms).padEnd(6)}${text}` +
    (flags ? `   <-- ${flags}` : '')
  );
}

console.log('\n  ' + '-'.repeat(104));
console.log(`  ${pass} passed, ${fail} failed`);

if (slow.length) {
  console.log(`\n  Over the 2.5s NFR-01 median budget (backend only, excludes STT):`);
  for (const s of slow) console.log(`    ${s.ms}ms  ${s.q}`);
}
console.log();

process.exit(fail ? 1 : 0);

/**
 * Eval runner.   node evals/run.mjs [options]
 *
 *   --suite=routing,confirm   run only these (default: all)
 *   --repeat=3                run each model-backed case N times (default 1)
 *   --verbose                 print every case, not just failures
 *   --json=path               write the full result set for diffing over time
 *   --limit=5                 only the first N cases of each suite (smoke run)
 *   --base=http://host:port   backend (default $API_BASE or localhost:8787)
 *
 * WHY THIS IS SEPARATE FROM web/scripts/test*.mjs
 * -----------------------------------------------
 * Those are tests: fixed input, one correct output, boolean result. Correct
 * for code whose behaviour is decided by code.
 *
 * Nothing here has one correct output. "Does seri mean yes", "does this
 * phrasing mean the rider wants the next turn" are judgments, made partly by a
 * model that may answer differently on the same input two minutes apart. The
 * useful question is not "did it pass" but "how often is it right, how wrong
 * is it when it is wrong, and is that stable" - so every suite reports a rate
 * with a confidence interval, flags cases that disagreed with themselves
 * across repeats, and separates the errors that are dangerous from the ones
 * that are merely annoying.
 *
 * KEYLESS
 * Suites that need a Gemini key skip the cases that need it and say so, rather
 * than failing. The app itself runs without a key, so its evals must too - a
 * judge cloning this repo with no key should still see the replies suite and
 * the locally-resolved half of routing and confirm.
 */
import { writeFileSync } from 'node:fs';
import * as routing from './suites/routing.mjs';
import * as confirm from './suites/confirm.mjs';
import * as replies from './suites/replies.mjs';
import * as stt from './suites/stt.mjs';
import { verdict, note } from './lib/report.js';

const SUITES = { routing, confirm, replies, stt };

const arg = (k, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3) : d;
};
const flag = (k) => process.argv.includes(`--${k}`);

const base = arg('base', process.env.API_BASE || 'http://localhost:8787');
const repeat = Math.max(1, Number(arg('repeat', 1)) || 1);
const verbose = flag('verbose');
const jsonOut = arg('json', null);
const only = arg('suite', null)?.split(',').map((s) => s.trim()).filter(Boolean);
// Model-backed suites cost real API calls, so "is the harness still working"
// must not cost a full sweep. --limit=5 runs the first 5 cases of each suite.
const limit = Number(arg('limit', 0)) || 0;

const chosen = (only || Object.keys(SUITES)).map((n) => {
  if (!SUITES[n]) {
    console.error(`unknown suite "${n}". known: ${Object.keys(SUITES).join(', ')}`);
    process.exit(2);
  }
  return SUITES[n];
});

// --- preflight ------------------------------------------------------------
let health;
try {
  health = await (await fetch(`${base}/health`)).json();
} catch (e) {
  console.error(`\nCannot reach the backend at ${base} - ${e.message}`);
  console.error('Start it with:  npm run dev:server\n');
  process.exit(2);
}

console.log(`\nRider Co-Pilot evals`);
console.log(`backend  ${base}`);
console.log(`models   stt ${health.models?.stt ?? '?'}   tool ${health.models?.tool ?? '?'}`);
console.log(`api key  ${health.geminiKey ? 'present' : 'NOT SET - model-backed cases will be skipped'}`);
console.log(`repeats  ${repeat}${repeat === 1 ? '  (use --repeat=3 to see run-to-run variance)' : ''}`);
if (limit) console.log(`limit    first ${limit} case(s) per suite - SMOKE RUN, not a score`);

const started = Date.now();
const results = [];
for (const suite of chosen) {
  results.push(await suite.run({ base, repeat, verbose, limit }));
}

// --- gates ----------------------------------------------------------------
const gates = results.flatMap((r) => r.gates.map((g) => ({ ...g, label: `${r.name}: ${g.label}` })));
const failed = verdict(gates);

const totalSkipped = results.reduce((a, r) => a + (r.skipped || 0), 0);
if (totalSkipped) {
  note(`\n${totalSkipped} case(s) skipped. A skipped case is not a passed case - a green`);
  note('run with no key means the local paths are sound, nothing more.');
}
console.log(`\nfinished in ${((Date.now() - started) / 1000).toFixed(1)}s\n`);

if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify({
    at: new Date().toISOString(),
    base,
    repeat,
    models: health.models,
    hadKey: Boolean(health.geminiKey),
    results,
    gatesFailed: failed,
  }, null, 2));
  console.log(`wrote ${jsonOut}\n`);
}

process.exit(failed ? 1 : 0);

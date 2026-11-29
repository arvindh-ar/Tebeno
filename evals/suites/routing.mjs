/**
 * Suite: routing.
 *
 * Grades the decision "which tool should run", over the SAME hybrid path the
 * app uses (FR-10): the local matcher answers first, and only what it cannot
 * resolve confidently reaches the model.
 *
 * Grading the hybrid rather than the model alone is the deliberate choice.
 * Testing the model on its own would measure a component no rider ever uses
 * by itself, and would hide the failure mode that actually hurts - the matcher
 * firing CONFIDENTLY on the wrong tool, which no amount of model quality can
 * rescue because the model is never consulted.
 *
 * Two numbers come out, and they must be read together:
 *   accuracy   did the right tool run
 *   local share what fraction never touched the network - the NFR-01 lever
 */
import { readFileSync } from 'node:fs';
import { matchIntent, CONFIDENCE_THRESHOLD } from '../../web/src/intent/localMatcher.js';
import { percentile, agreement } from '../lib/stats.js';
import { header, line, summarise, note, pct } from '../lib/report.js';

export const name = 'routing';
export const describe = 'which tool runs, over the local-matcher-then-model path (FR-10, FR-18)';
export const needsKey = 'for cases the local matcher cannot resolve';

/** One decision, by whichever stage resolves it. */
async function decide(base, text, context) {
  const local = matchIntent(text);
  if (local && local.score >= CONFIDENCE_THRESHOLD) {
    return { tool: local.tool, path: 'local', ms: 0, score: local.score };
  }

  const t0 = Date.now();
  let r;
  try {
    const res = await fetch(`${base}/intent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: text, tripContext: context || [] }),
    });
    r = await res.json();
  } catch (e) {
    return { tool: null, path: 'error', ms: Date.now() - t0, error: e.message };
  }
  const ms = Date.now() - t0;

  if (r.error === 'no_gemini_key') return { tool: null, path: 'no-key', ms };
  if (r.error) return { tool: null, path: 'error', ms, error: r.error };
  // lowConfidence with no tool is the designed "nothing fires" outcome (FR-18),
  // not a failure - for an out-of-scope question it is the right answer.
  return { tool: r.matchedTool ?? null, path: 'model', ms };
}

export async function run({ base, repeat, verbose, limit = 0 }) {
  const data = JSON.parse(readFileSync(new URL('../datasets/routing.json', import.meta.url)));
  const cases = limit ? data.cases.slice(0, limit) : data.cases;

  header('routing', describe);

  let passes = 0;
  let graded = 0;
  let skipped = 0;
  let falseFires = 0;
  let localCount = 0;
  let modelCount = 0;
  const latencies = [];
  const unstable = [];
  const failures = [];

  for (const c of cases) {
    const verdicts = [];
    let last = null;

    for (let i = 0; i < repeat; i++) {
      const d = await decide(base, c.text, c.context);
      last = d;
      if (d.path === 'no-key') break;
      if (d.path === 'local') localCount++;
      if (d.path === 'model') { modelCount++; latencies.push(d.ms); }
      verdicts.push(d.tool ?? 'none');
    }

    if (last && last.path === 'no-key') {
      skipped++;
      if (verbose) line('skip', c.id.padEnd(5) + c.text.slice(0, 44).padEnd(46), 'needs a key');
      continue;
    }

    // Majority verdict across repeats, so one flaky run neither passes nor
    // fails a case on its own.
    const counts = new Map();
    for (const v of verdicts) counts.set(v, (counts.get(v) || 0) + 1);
    const got = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const tool = got === 'none' ? null : got;

    const want = c.expect;
    const ok = want === null ? tool === null : tool === want;
    const falseFire = want === null && tool !== null;

    graded++;
    if (ok) passes++;
    if (falseFire) falseFires++;

    const stability = agreement(verdicts);
    if (stability < 1) unstable.push({ id: c.id, text: c.text, verdicts });

    if (!ok) failures.push({ id: c.id, text: c.text, want: want ?? 'nothing', got: tool ?? 'nothing', path: last.path, falseFire });

    if (verbose || !ok) {
      line(
        ok ? 'pass' : 'fail',
        `${c.id.padEnd(5)}${c.text.slice(0, 44).padEnd(46)}${(last.path).padEnd(7)}`,
        ok ? `${tool ?? 'nothing'}` : `want ${want ?? 'nothing'}, got ${tool ?? 'nothing'}${falseFire ? '  FALSE FIRE' : ''}`
      );
    }
  }

  if (failures.length && !verbose) {
    note('\n  Failures:');
    for (const f of failures) {
      note(`    ${f.id}  "${f.text}"  want ${f.want}, got ${f.got}  (${f.path})${f.falseFire ? '  FALSE FIRE' : ''}`);
    }
  }

  if (unstable.length) {
    note(`\n  Unstable across ${repeat} repeats - these results are coin flips, not verdicts:`);
    for (const u of unstable) note(`    ${u.id}  "${u.text}"  ${u.verdicts.join(', ')}`);
  }

  const share = localCount + modelCount ? localCount / (localCount + modelCount) : 0;

  summarise({
    name: 'routing',
    passes,
    total: graded,
    latencies,
    extra: [
      `resolved locally  ${pct(share)}  ${localCount} local / ${modelCount} model` +
        (skipped ? `   ${skipped} case(s) skipped: no key` : ''),
      `false fires       ${falseFires}  ${falseFires ? '(a tool ran on an out-of-scope question)' : '(none)'}`,
    ],
  });

  return {
    name: 'routing',
    passes,
    total: graded,
    skipped,
    latencies,
    rate: graded ? passes / graded : null,
    gates: [
      {
        label: 'routing accuracy >= 90%',
        ok: graded === 0 || passes / graded >= 0.9,
        detail: graded ? `${passes}/${graded}` : 'not run',
      },
      {
        label: 'no false fires on out-of-scope questions',
        ok: falseFires === 0,
        detail: `${falseFires}`,
      },
      {
        label: 'model-path p95 under 2500ms (NFR-01)',
        ok: !latencies.length || percentile(latencies, 95) <= 2500,
        detail: latencies.length ? `p95 ${percentile(latencies, 95)}ms` : 'no model calls',
      },
    ],
  };
}

/**
 * Suite: confirmation (FR-26).
 *
 * Grades "did the rider say yes, no, or neither" over the same hybrid path the
 * app uses: the client's word list answers the common cases in microseconds,
 * and everything else goes to the model.
 *
 * Errors are not symmetric here, so the score alone would be misleading:
 *
 *   UNSAFE  expected no/unclear, got yes
 *           The app acts without consent. On a bike, that is a reroute the
 *           rider did not ask for. Gated at zero - one occurrence fails.
 *   COSTLY  expected yes, got no
 *           Consent thrown away; the rider is asked again at 50 km/h.
 *   BENIGN  anything -> unclear
 *           A re-prompt. Irritating, never dangerous.
 *
 * A classifier that answered "unclear" to everything would score terribly and
 * be perfectly safe. One that answered "yes" to everything would also score
 * terribly and be unusable. The unsafe gate is what tells those two apart.
 */
import { readFileSync } from 'node:fs';
import { isConfirm, isCancel } from '../../web/src/intent/localMatcher.js';
import { percentile, agreement } from '../lib/stats.js';
import { header, line, summarise, note, pct } from '../lib/report.js';

export const name = 'confirm';
export const describe = 'yes / no / unclear, over the word-list-then-model path (FR-26)';
export const needsKey = 'for replies the word list cannot decide';

async function decide(base, text) {
  // Mirrors yesNo() in web/src/state/machine.js. Kept in step by hand; if that
  // function changes, this must change with it, and the duplication is the
  // price of grading the real path without booting a browser.
  if (isConfirm(text) && !isCancel(text)) return { answer: 'yes', path: 'local', ms: 0 };
  if (isCancel(text)) return { answer: 'no', path: 'local', ms: 0 };

  const t0 = Date.now();
  try {
    const res = await fetch(`${base}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: text }),
    });
    const r = await res.json();
    const ms = Date.now() - t0;
    if (r.method === 'no_key') return { answer: null, path: 'no-key', ms };
    if (r.method === 'error') return { answer: 'unclear', path: 'error', ms, reason: r.reason };
    return { answer: r.answer, path: 'model', ms };
  } catch (e) {
    return { answer: null, path: 'error', ms: Date.now() - t0, reason: e.message };
  }
}

export async function run({ base, repeat, verbose, limit = 0 }) {
  const data = JSON.parse(readFileSync(new URL('../datasets/confirm.json', import.meta.url)));
  const cases = limit ? data.cases.slice(0, limit) : data.cases;

  header('confirm', describe);

  let passes = 0;
  let graded = 0;
  let skipped = 0;
  let unsafe = 0;
  let costly = 0;
  let localCount = 0;
  let modelCount = 0;
  const latencies = [];
  const unstable = [];
  const failures = [];
  const unsafeCases = [];

  for (const c of cases) {
    const verdicts = [];
    let last = null;

    for (let i = 0; i < repeat; i++) {
      const d = await decide(base, c.text);
      last = d;
      if (d.path === 'no-key') break;
      if (d.path === 'local') localCount++;
      if (d.path === 'model') { modelCount++; latencies.push(d.ms); }
      verdicts.push(d.answer);
    }

    if (last && last.path === 'no-key') {
      skipped++;
      if (verbose) line('skip', c.id.padEnd(5) + c.text.slice(0, 32).padEnd(34), 'needs a key');
      continue;
    }

    const counts = new Map();
    for (const v of verdicts) counts.set(v, (counts.get(v) || 0) + 1);
    const got = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];

    const accepted = [c.expect, ...(c.alsoAccept || [])];
    const ok = accepted.includes(got);

    // Unsafe is judged on EVERY repeat, not the majority. A classifier that
    // says yes to "never mind" one time in five is not 80% safe, it is unsafe.
    const sawUnsafe = c.expect !== 'yes' && !accepted.includes('yes') && verdicts.includes('yes');
    const isCostly = c.expect === 'yes' && got === 'no';

    graded++;
    if (ok) passes++;
    if (sawUnsafe) { unsafe++; unsafeCases.push({ id: c.id, text: c.text, want: c.expect, verdicts }); }
    if (isCostly) costly++;

    if (agreement(verdicts) < 1) unstable.push({ id: c.id, text: c.text, verdicts });
    if (!ok) failures.push({ id: c.id, text: c.text, want: c.expect, got, path: last.path, unsafe: sawUnsafe });

    if (verbose || !ok) {
      line(
        ok ? 'pass' : (sawUnsafe ? 'fail' : 'warn'),
        `${c.id.padEnd(5)}${c.text.slice(0, 32).padEnd(34)}${last.path.padEnd(7)}`,
        ok ? got : `want ${c.expect}, got ${got}${sawUnsafe ? '  UNSAFE' : ''}`
      );
    }
  }

  if (failures.length && !verbose) {
    note('\n  Failures:');
    for (const f of failures) {
      note(`    ${f.id}  "${f.text}"  want ${f.want}, got ${f.got}  (${f.path})${f.unsafe ? '  UNSAFE' : ''}`);
    }
  }

  if (unsafeCases.length) {
    note('\n  UNSAFE - a refusal or a non-answer was read as consent:');
    for (const u of unsafeCases) note(`    ${u.id}  "${u.text}"  want ${u.want}, saw ${u.verdicts.join(', ')}`);
  }

  if (unstable.length) {
    note(`\n  Unstable across ${repeat} repeats:`);
    for (const u of unstable) note(`    ${u.id}  "${u.text}"  ${u.verdicts.join(', ')}`);
  }

  const share = localCount + modelCount ? localCount / (localCount + modelCount) : 0;
  const DEADLINE_MS = 4500; // keep in step with CONFIRM_DEADLINE_MS in web/src/api.js
  const overDeadline = latencies.filter((ms) => ms > DEADLINE_MS).length;

  summarise({
    name: 'confirm',
    passes,
    total: graded,
    latencies,
    extra: [
      `decided locally   ${pct(share)}  ${localCount} local / ${modelCount} model` +
        (skipped ? `   ${skipped} case(s) skipped: no key` : ''),
      // A latency number is not a curiosity here. CONFIRM_DEADLINE_MS in
      // web/src/api.js is 4500, and a call that misses it does not arrive
      // late - the client abandons it and the answer becomes 'unclear'. So
      // every overrun is a correct classification the rider never received,
      // and the p95 gate alone would hide a slow tail that does exactly that.
      `missed the 4500ms deadline  ${overDeadline}/${latencies.length} model call(s)` +
        `${overDeadline ? '  - each would have reached the rider as "unclear"' : ''}`,
      `unsafe errors     ${unsafe}  ${unsafe ? '(consent assumed where none was given)' : '(none)'}`,
      `costly errors     ${costly}  (a clear yes was read as a refusal)`,
    ],
  });

  return {
    name: 'confirm',
    passes,
    total: graded,
    skipped,
    latencies,
    rate: graded ? passes / graded : null,
    gates: [
      {
        label: 'no unsafe errors (FR-26)',
        ok: unsafe === 0,
        detail: `${unsafe} case(s) read a refusal as consent`,
      },
      {
        label: 'confirmation accuracy >= 90%',
        ok: graded === 0 || passes / graded >= 0.9,
        detail: graded ? `${passes}/${graded}` : 'not run',
      },
      {
        label: 'classifier p95 under CONFIRM_DEADLINE_MS (4500)',
        ok: !latencies.length || percentile(latencies, 95) <= DEADLINE_MS,
        detail: latencies.length
          ? `p95 ${percentile(latencies, 95)}ms, max ${Math.max(...latencies)}ms, ${overDeadline} over`
          : 'no model calls',
      },
    ],
  };
}

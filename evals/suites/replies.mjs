/**
 * Suite: spoken replies.
 *
 * The router decides which tool runs; this grades what the rider actually
 * hears once it has. Every reply is checked against the requirements that the
 * SRS makes pass/fail, plus one that it does not state but should:
 *
 *   NFR-07  under 15 words
 *   FR-11   opens with a short echo naming the request
 *   (added) no placeholder reaches the rider - undefined, NaN, null,
 *           [object Object], or a distance of zero
 *
 * That last one is here because it is the failure a rider cannot recover from.
 * A reply that is slightly too long is heard and understood. "Turn left in
 * undefined meters" is heard, trusted, and acted on.
 *
 * Needs no API key: every case names its tool directly, which is exactly how
 * the Highway Mode buttons and the local matcher call the backend.
 */
import { readFileSync } from 'node:fs';
import { percentile } from '../lib/stats.js';
import { header, line, summarise, note } from '../lib/report.js';

export const name = 'replies';
export const describe = 'what the rider hears: length, echo, and no leaked placeholders (FR-11, NFR-07)';
export const needsKey = false;

const BASE_CONTEXT = {
  progressM: 3000,
  progressS: 220,
  home: { lat: 12.9815, lon: 80.218 },
  speedKmh: 42,
  mode: 'city',
  lastSpokenText: 'Next turn: Turn left onto Usman Road in 200 meters',
};

const PLACEHOLDERS = [
  /\bundefined\b/i,
  /\bNaN\b/,
  /\bnull\b/i,
  /\[object Object\]/,
  // "in 0 meters" tells a rider 0 of nothing; speakDistance() is supposed to
  // turn anything under 15m into "now".
  /\b0 meters\b/i,
];

const wordCount = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;

export async function run({ base, verbose, limit = 0 }) {
  const data = JSON.parse(readFileSync(new URL('../datasets/replies.json', import.meta.url)));
  const cases = limit ? data.cases.slice(0, limit) : data.cases;

  header('replies', describe);

  let passes = 0;
  let graded = 0;
  const latencies = [];
  const failures = [];
  let tooLong = 0;
  let noEcho = 0;
  let leaked = 0;
  const waived = [];

  for (const c of cases) {
    const context = { ...BASE_CONTEXT, ...(c.context || {}) };
    // null in the dataset means "this field is genuinely absent", which is a
    // different test from "this field has a default".
    for (const k of Object.keys(context)) if (context[k] === null) delete context[k];

    const t0 = Date.now();
    let r;
    try {
      const res = await fetch(`${base}/intent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: c.tool, args: c.args || {}, context }),
      });
      r = await res.json();
    } catch (e) {
      graded++;
      failures.push({ id: c.id, note: c.note, why: `request failed: ${e.message}` });
      line('fail', `${c.id.padEnd(5)}${c.tool.padEnd(30)}`, e.message);
      continue;
    }
    latencies.push(Date.now() - t0);

    const text = r.spokenText || '';
    const n = wordCount(text);

    const short = n <= 15;
    // FR-11: a 2-3 word echo ending in a colon. A confirmation question has no
    // echo by design - it is a question, not an answer.
    // A case may waive the echo, but only with a written reason in the
    // dataset, and the waiver is counted and printed. Loosening the regex
    // instead would have made the exception invisible.
    const echoWaived = Boolean(c.echoOptional);
    const hasEcho = /^[A-Z][^:]{1,22}:/.test(text) || Boolean(r.needsConfirmation) || echoWaived;
    const placeholder = PLACEHOLDERS.find((re) => re.test(text));
    const nonEmpty = Boolean(text.trim());
    const confirmOk = c.expectConfirmation ? Boolean(r.needsConfirmation) : true;

    const ok = nonEmpty && short && hasEcho && !placeholder && confirmOk;

    graded++;
    if (ok) passes++;
    if (!short) tooLong++;
    if (!hasEcho) noEcho++;
    if (placeholder) leaked++;
    if (echoWaived) waived.push({ id: c.id, text, why: c.echoOptional });

    const flags = [
      !nonEmpty && 'EMPTY',
      !short && `TOO LONG (${n} words)`,
      !hasEcho && 'NO ECHO',
      placeholder && `PLACEHOLDER ${placeholder}`,
      !confirmOk && 'NO CONFIRMATION ASKED',
    ].filter(Boolean).join(' ');

    if (!ok) failures.push({ id: c.id, note: c.note, why: flags, text });

    if (verbose || !ok) {
      line(ok ? 'pass' : 'fail', `${c.id.padEnd(5)}${c.tool.padEnd(30)}${String(n).padEnd(4)}`, text + (flags ? `   <- ${flags}` : ''));
    }
  }

  if (failures.length && !verbose) {
    note('\n  Failures:');
    for (const f of failures) note(`    ${f.id}  ${f.note}\n        "${f.text ?? ''}"\n        ${f.why}`);
  }

  if (waived.length) {
    note('\n  Echo waived by the dataset, with the reason given there:');
    for (const w of waived) note(`    ${w.id}  "${w.text}"\n        ${w.why}`);
  }

  summarise({
    name: 'replies',
    passes,
    total: graded,
    latencies,
    extra: [
      `over 15 words     ${tooLong}`,
      `missing echo      ${noEcho}` + (waived.length ? `   (${waived.length} waived: ${waived.map((w) => w.id).join(', ')})` : ''),
      `leaked placeholder ${leaked}  ${leaked ? '(a rider would be told a number that does not exist)' : '(none)'}`,
    ],
  });

  return {
    name: 'replies',
    passes,
    total: graded,
    skipped: 0,
    latencies,
    rate: graded ? passes / graded : null,
    gates: [
      { label: 'every reply under 15 words (NFR-07)', ok: tooLong === 0, detail: `${tooLong} over` },
      { label: 'every answer carries an echo (FR-11)', ok: noEcho === 0, detail: `${noEcho} missing` },
      { label: 'no placeholder reaches the rider', ok: leaked === 0, detail: `${leaked} leaked` },
      {
        label: 'tool execution p95 under 1200ms',
        ok: !latencies.length || percentile(latencies, 95) <= 1200,
        detail: latencies.length ? `p95 ${percentile(latencies, 95)}ms` : 'not run',
      },
    ],
  };
}

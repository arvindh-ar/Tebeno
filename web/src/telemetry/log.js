/**
 * Interaction logging (FR-24) with the exact field set from SRS section 8.
 *
 * Privacy rules enforced here, not left to the caller:
 *  - Riders are identified as R01/R02. No names, no phone numbers.
 *  - Trip context (FR-27) is NEVER written to the log.
 *  - Home coordinates are never logged - only the computed distance is spoken.
 *  - No real customer addresses; the demo uses the fixed Chennai route.
 */

/** Column order for the CSV export, matching SRS section 8. */
export const FIELDS = [
  'interactionId', 'timestamp',
  'trigger', 'mode',
  'speedKmh', 'noiseDb',
  'sttEngine', 'recognitionLang',
  'transcript', 'confidence',
  'matchedTool', 'matchMethod', 'correctIntent',
  'failureType', 'consecutiveFailures',
  'spokenText', 'replyLang',
  'latencyTriggerToListenMs', 'latencySpeechEndToAnswerMs', 'latencyTotalMs',
  'interruptedBy', 'riderFollowUp',
];

/** Fields that must never be written, however a caller passes them. */
const FORBIDDEN = new Set(['home', 'homeLat', 'homeLon', 'tripContext', 'riderName', 'phone', 'address']);

let records = [];
let listeners = new Set();

const newId = () => Math.random().toString(36).slice(2, 6);

/** Append one interaction record. Unknown and forbidden keys are dropped. */
export function logInteraction(rec = {}) {
  const row = { interactionId: newId(), timestamp: new Date().toISOString() };

  for (const f of FIELDS) {
    if (f in rec && !FORBIDDEN.has(f)) row[f] = rec[f];
  }
  // correctIntent is marked by a human in review, so it starts null.
  if (row.correctIntent === undefined) row.correctIntent = null;

  records.push(row);
  listeners.forEach((fn) => fn(records));
  return row;
}

/** Mark a record correct/incorrect during review (SRS section 8). */
export function markCorrect(interactionId, correct) {
  const r = records.find((x) => x.interactionId === interactionId);
  if (r) {
    r.correctIntent = correct;
    listeners.forEach((fn) => fn(records));
  }
}

export const getRecords = () => records;

export function clearRecords() {
  records = [];
  listeners.forEach((fn) => fn(records));
}

export function subscribe(fn) {
  listeners.add(fn);
  fn(records);
  return () => listeners.delete(fn);
}

const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** FR-24: export the log as CSV. */
export function toCsv() {
  const head = FIELDS.join(',');
  const body = records.map((r) => FIELDS.map((f) => csvCell(r[f])).join(','));
  return [head, ...body].join('\n');
}

export function downloadCsv(filename) {
  const name = filename || `rider-interactions-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
  const blob = new Blob([toCsv()], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Latency summary for NFR-01: median and p95 of speech-end -> answer. */
export function latencyStats() {
  const vals = records.map((r) => Number(r.latencySpeechEndToAnswerMs)).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (!vals.length) return { n: 0, medianMs: null, p95Ms: null, passes: null };
  const at = (p) => vals[Math.min(vals.length - 1, Math.floor(vals.length * p))];
  const medianMs = at(0.5);
  const p95Ms = at(0.95);
  return {
    n: vals.length,
    medianMs,
    p95Ms,
    // NFR-01: <=2.5s median, <=4s at the 95th percentile.
    passes: medianMs <= 2500 && p95Ms <= 4000,
  };
}

/** Intent accuracy for NFR-03/04, over records a human has reviewed. */
export function intentStats() {
  const reviewed = records.filter((r) => r.correctIntent !== null && r.correctIntent !== undefined);
  if (!reviewed.length) return { n: 0, accuracy: null };
  const ok = reviewed.filter((r) => r.correctIntent === true || r.correctIntent === 'true').length;
  return { n: reviewed.length, accuracy: ok / reviewed.length };
}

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
  // True when the previous failure was old enough to have decayed, so this
  // one counted as a first strike. Without it, a log showing two failures and
  // no two-strike fallback looks like a bug rather than the decay working.
  'failureCountDecayed',
  'spokenText', 'replyLang',
  'latencyTriggerToListenMs', 'latencySpeechEndToAnswerMs', 'latencyTotalMs',
  'interruptedBy', 'riderFollowUp',
];

/** Fields that must never be written, however a caller passes them. */
const FORBIDDEN = new Set(['home', 'homeLat', 'homeLon', 'tripContext', 'riderName', 'phone', 'address']);

let records = [];
let listeners = new Set();

const newId = () => Math.random().toString(36).slice(2, 6);

// --- Previous conversations ----------------------------------------------
//
// The live log is in memory and is lost on reload, which made it impossible
// to review a test run afterwards. Each page load is one session; its records
// are also saved to this browser's localStorage so earlier sessions can be
// read back in the telemetry tab. Same rows as the live log, so the FORBIDDEN
// fields above are never stored either. Local to this browser only.
const STORE_KEY = 'telemetrySessions';
const MAX_SESSIONS = 30;
const MAX_RECORDS_PER_SESSION = 300;

const session = { id: newId() + newId(), startedAt: new Date().toISOString() };
let pastListeners = new Set();

function readStore() {
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

function writeStore(list) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(list)); } catch { /* full or blocked */ }
}

function persistCurrent() {
  const others = readStore().filter((s) => s.id !== session.id);
  const list = records.length
    ? [...others, { ...session, records: records.slice(-MAX_RECORDS_PER_SESSION) }]
    : others;
  writeStore(list.slice(-MAX_SESSIONS));
}

/** Sessions from earlier page loads, newest first. */
export function getPastSessions() {
  return readStore().filter((s) => s.id !== session.id && s.records?.length).reverse();
}

export function deleteSession(id) {
  writeStore(readStore().filter((s) => s.id !== id));
  pastListeners.forEach((fn) => fn(getPastSessions()));
}

export function clearPastSessions() {
  writeStore(readStore().filter((s) => s.id === session.id));
  pastListeners.forEach((fn) => fn(getPastSessions()));
}

export function subscribePast(fn) {
  pastListeners.add(fn);
  fn(getPastSessions());
  return () => pastListeners.delete(fn);
}

const notify = () => {
  persistCurrent();
  listeners.forEach((fn) => fn(records));
};

/** Append one interaction record. Unknown and forbidden keys are dropped. */
export function logInteraction(rec = {}) {
  const row = { interactionId: newId(), timestamp: new Date().toISOString() };

  for (const f of FIELDS) {
    if (f in rec && !FORBIDDEN.has(f)) row[f] = rec[f];
  }
  // correctIntent is marked by a human in review, so it starts null.
  if (row.correctIntent === undefined) row.correctIntent = null;

  records.push(row);
  notify();
  return row;
}

/** Mark a record correct/incorrect during review (SRS section 8). */
export function markCorrect(interactionId, correct) {
  const r = records.find((x) => x.interactionId === interactionId);
  if (r) {
    r.correctIntent = correct;
    notify();
  }
}

export const getRecords = () => records;

/** Clears the CURRENT session only. Earlier sessions are kept. */
export function clearRecords() {
  records = [];
  notify();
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
export function toCsv(rows = records) {
  const head = FIELDS.join(',');
  const body = rows.map((r) => FIELDS.map((f) => csvCell(r[f])).join(','));
  return [head, ...body].join('\n');
}

export function downloadCsv(filename, rows = records) {
  const name = filename || `rider-interactions-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
  const blob = new Blob([toCsv(rows)], { type: 'text/csv;charset=utf-8' });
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

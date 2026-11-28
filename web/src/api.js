/**
 * Backend client. The browser never holds the Gemini key (NFR-11) - every
 * model call goes through these three endpoints.
 */

const BASE = import.meta.env?.VITE_API_BASE || '/api';

/**
 * Deadlines for the two Gemini-backed endpoints.
 *
 * Measured (`npm run latency`, docs/api-notes.md): routing medians land between
 * 2.5s and 3.2s and STT between 3.3s and 4.0s - but one production-path sample
 * in six came back at **11.4s**. Medians hide that; NFR-01's p95 of 4000ms does
 * not survive it, and a rider at 50 km/h waiting eleven seconds has passed the
 * turn already.
 *
 * So these are not NFR-01 enforcement - STT already exceeds that budget on a
 * good day. They exist purely to cap the catastrophic tail, and so are set
 * above the normal measured range and far below the outlier. Timing out is not
 * a dead end: the state machine treats a failed /stt as the FR-08 Web Speech
 * fallback, which is faster than the straggler would have been anyway.
 */
export const STT_DEADLINE_MS = 6000;
export const INTENT_DEADLINE_MS = 5000;

/**
 * Race a fetch against a deadline, honouring the caller's own abort signal too.
 * Returns a signal plus a cleanup that must run in a `finally`, or a cancelled
 * turn leaves a timer behind.
 */
function withDeadline(signal, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`deadline_exceeded_${ms}ms`)), ms);
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: ctrl.signal,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

async function asJson(res) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.message || res.statusText), { status: res.status, body });
  return body;
}

/** The selectable demo routes (id, label, length, what each one exercises). */
export async function fetchRoutes(signal) {
  return asJson(await fetch(`${BASE}/routes`, { signal }));
}

/**
 * The current route leg, with the place-name vocabulary for FR-09.
 * @param {string} [routeId] one of /routes; omitted means the default.
 */
export async function fetchRoute(signal, routeId) {
  const q = routeId ? `?id=${encodeURIComponent(routeId)}` : '';
  return asJson(await fetch(`${BASE}/route${q}`, { signal }));
}

/**
 * Transcribe a recorded clip.
 *
 * @param {Blob} blob
 * @param {object} opts { vocabulary:string[], languageCodes:string[], signal }
 */
export async function transcribe(blob, opts = {}) {
  const fd = new FormData();
  fd.append('audio', blob, 'clip.webm');
  if (opts.vocabulary?.length) fd.append('vocabulary', opts.vocabulary.join(','));
  // FR-21: the second pass re-reads the SAME clip with a language hint.
  if (opts.languageCodes?.length) fd.append('languageCodes', opts.languageCodes.join(','));

  const d = withDeadline(opts.signal, opts.deadlineMs ?? STT_DEADLINE_MS);
  try {
    return await asJson(await fetch(`${BASE}/stt`, { method: 'POST', body: fd, signal: d.signal }));
  } finally {
    d.done();
  }
}

/**
 * Resolve a transcript to a spoken reply.
 *
 * Pass `tool` to run a tool directly with no model call - that is what the
 * local matcher and the Highway Mode buttons both do (FR-04, FR-10).
 */
export async function resolveIntent({ transcript, tool, args, tripContext, context, signal, deadlineMs }) {
  const d = withDeadline(signal, deadlineMs ?? INTENT_DEADLINE_MS);
  try {
    return await asJson(
      await fetch(`${BASE}/intent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcript, tool, args, tripContext, context }),
        signal: d.signal,
      })
    );
  } finally {
    d.done();
  }
}

/**
 * Deadline for the yes/no classifier.
 *
 * Measured against the live endpoint, four ambiguous replies: 2516, 3144,
 * 3156 and 3620 ms. That is slower than it looks like it should be - the
 * model returns one word - but thinking_level 'minimal' is already set, so
 * this is the floor for a flash-lite round trip from here.
 *
 * It was 2500 first, which would have timed out three of those four and
 * turned correct answers into "unclear". Set above the measured spread
 * instead. The cost only lands on replies the word list could not decide,
 * which are rare: "yes", "aama", "seri", "haan", "illa" and the rest never
 * reach the network at all.
 */
export const CONFIRM_DEADLINE_MS = 4500;

/**
 * Ask the model whether a reply meant yes or no.
 *
 * Called ONLY when the client's own word list could not decide. The list
 * cannot cover every way an Indian rider says yes ("aama", "seri", "haan",
 * "houdu", "theek hai") or no ("illa", "nahi", "alla"), so anything ambiguous
 * is decided by a model that understands the language.
 *
 * Never throws for the caller's purposes beyond a network failure - the
 * endpoint answers `unclear` rather than erroring when no key is set.
 *
 * @returns {Promise<{answer:'yes'|'no'|'unclear'}>}
 */
export async function confirmYesNo(transcript, opts = {}) {
  const d = withDeadline(opts.signal, opts.deadlineMs ?? CONFIRM_DEADLINE_MS);
  try {
    return await asJson(
      await fetch(`${BASE}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcript }),
        signal: d.signal,
      })
    );
  } finally {
    d.done();
  }
}

/** Geocode an address for the saved-places setup screen (FR-29). */
export async function geocode(q, signal) {
  return asJson(await fetch(`${BASE}/geocode?q=${encodeURIComponent(q)}`, { signal }));
}

export async function health(signal) {
  return asJson(await fetch(`${BASE}/health`, { signal }));
}

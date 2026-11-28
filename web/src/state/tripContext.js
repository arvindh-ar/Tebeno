/**
 * Trip context (FR-27, FR-28).
 *
 * Holds the last 6 exchanges so follow-ups like "And the second stop?"
 * resolve. Three rules the SRS is strict about, enforced here:
 *
 *  - It lives in MEMORY ONLY. Never localStorage, never the interaction log.
 *  - It is cleared when the trip ends or is cancelled, and on New Trip.
 *    Never kept after the trip.
 *  - The local matcher and Repeat Last must not depend on it, so that a
 *    cleared context never breaks the two paths riders use most.
 */

const MAX_EXCHANGES = 6;

let exchanges = [];
let listeners = new Set();

const notify = () => listeners.forEach((fn) => fn(exchanges));

/** Record one completed exchange. */
export function addExchange({ transcript, tool, answer }) {
  exchanges = [...exchanges, { transcript, tool, answer, at: Date.now() }].slice(-MAX_EXCHANGES);
  notify();
}

/** The payload sent with each Gemini call. Never includes saved places. */
export const getContext = () => exchanges.map(({ transcript, tool, answer }) => ({ transcript, tool, answer }));

export const size = () => exchanges.length;

/** FR-28: trip ended, cancelled, or New Trip pressed. */
export function clearContext() {
  exchanges = [];
  notify();
}

export function subscribe(fn) {
  listeners.add(fn);
  fn(exchanges);
  return () => listeners.delete(fn);
}

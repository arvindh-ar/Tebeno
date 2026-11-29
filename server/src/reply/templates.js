/**
 * Every spoken reply is built here.
 *
 * FR-11: start with a 2-3 word echo naming the request ("Next turn:",
 * "Distance home:"), then the answer, UNDER 15 WORDS IN TOTAL.
 * NFR-07 makes that a pass/fail requirement, so capWords() is the last gate
 * every reply passes through - nothing reaches the rider uncapped.
 */

export const MAX_WORDS = 15;

/** The FR-11 echo prefix per tool. This is what the rider hears first. */
export const ECHOES = {
  get_next_maneuver_details: 'Next turn:',
  get_route_alternatives: 'Faster route:',
  get_trip_metadata: 'Trip:',
  compare_destination_to_home: 'Distance home:',
  get_local_time: 'Time:',
  repeat_last_utterance: 'Repeating:',
  flyover_check: 'Flyover:',
  // Same tool, same answer - but a rider who asked about an underpass should
  // hear their own question echoed back, not a different one.
  underpass_check: 'Underpass:',
};

const words = (s) => String(s).trim().split(/\s+/).filter(Boolean);

/** Hard cap. Truncates rather than letting a long answer reach the rider. */
export function capWords(text, max = MAX_WORDS) {
  const w = words(text);
  if (w.length <= max) return w.join(' ');

  const kept = w.slice(0, max);
  // A truncation that ends on a bare number is WRONG, not merely clipped:
  // "in 340." tells the rider 340 of nothing. Drop the orphaned number so the
  // sentence degrades to "...Raghaviah Road" instead of inventing a distance.
  while (kept.length && /^[\d.,]+$/.test(kept[kept.length - 1])) kept.pop();
  // Likewise drop a dangling preposition left behind by the cut.
  if (/^(in|on|at|to|onto|after|before|for)$/i.test(kept[kept.length - 1] || '')) kept.pop();

  return kept.join(' ').replace(/[,;:]$/, '') + '.';
}

/** Compose echo + answer and cap the whole thing. */
export function reply(tool, answer) {
  const echo = ECHOES[tool];
  const body = String(answer).trim();
  return capWords(echo ? `${echo} ${body}` : body);
}

/** Metres -> what a rider actually says. "200 meters", "1.4 kilometers". */
export function speakDistance(m) {
  // "0 meters" is not a short distance, it is a broken sentence - a rider
  // told to turn "in 0 meters" has no idea whether that means now or never.
  // Anything inside 15m is simply "now".
  if (m < 15) return 'now';
  if (m < 1000) return `${Math.round(m / 10) * 10} meters`;
  return `${(m / 1000).toFixed(1)} kilometers`;
}

/** Seconds -> "6 minutes" / "1 hour 10 minutes". */
export function speakDuration(s) {
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'}`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} hour ${m} minutes` : `${h} hour${h === 1 ? '' : 's'}`;
}

/**
 * FR-26: state-changing actions must ask an explicit yes/no first. Replies
 * built with this carry needsConfirmation so the client waits for a clear
 * "Yes" or a button press - silence and "No" change nothing.
 */
export function confirmation(tool, question, pendingAction) {
  return {
    spokenText: capWords(question),
    needsConfirmation: true,
    pendingAction,
    tool,
  };
}

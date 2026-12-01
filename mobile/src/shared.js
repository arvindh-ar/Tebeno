/**
 * The parts of the web app that are not web-specific.
 *
 * Every module re-exported here was checked for browser API use and has
 * none - see the table in README.md. They are shared through Metro's
 * watchFolders rather than copied, because a copy drifts and the half that
 * drifts is the half without the tests.
 *
 * Anything that touches a browser API is NOT here. It is either replaced by a
 * driver in ./voice, or listed in README.md as needing a swap.
 */

// The intent matcher: keyword, phonetic and fuzzy scoring over a four-language
// phrase table. Answers most questions with no network at all (FR-10).
export {
  matchIntent,
  isCancel,
  isConfirm,
  detectScript,
  segmentByScript,
  readbackText,
  CONFIDENCE_THRESHOLD,
} from '../../web/src/intent/localMatcher.js';

// Proactive guidance: when to speak a turn unasked, and what to say.
export { createGuide, SPEECH_LEAD_S, BANDS } from '../../web/src/sim/guidance.js';

// FR-03 hysteresis: enter Highway above 70 km/h, leave below 60.
export * as speedMode from '../../web/src/sim/speedMode.js';

// The conversation state machine - failure handling, readback, confirmation.
// Zero browser APIs: it takes its speaker and listener by injection.
export { createMachine, STATES } from '../../web/src/state/machine.js';

// The two pipelines. Policy is shared; only their DRIVERS are native.
export { createListener, ENDED } from '../../web/src/voice/listener.js';
export { createSpeaker, PRIORITY, capWords } from '../../web/src/voice/speaker.js';

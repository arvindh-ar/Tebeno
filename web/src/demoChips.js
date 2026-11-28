/**
 * The demo panel's chips (FR-23).
 *
 * The query chips deliberately span English, Tanglish, Hinglish and Kanglish,
 * and include a pure-Tamil script line so FR-21's wrong-language path can be
 * demonstrated without the judge having to speak Tamil into a laptop mic.
 *
 * SRS section 9 item 1 requires a scripted check for every FR, including all
 * four failure chips and four alert triggers - those are the lists below.
 */

export const demoQueries = [
  { text: 'what is my next turn', note: 'English - local matcher, no network' },
  { text: 'should i take the flyover', note: 'English flyover - Overpass + scripted fallback' },
  { text: 'flyover melaya keelaya', note: 'Tanglish flyover' },
  { text: 'innum evlo dooram', note: 'Tanglish - distance' },
  { text: 'kitna door hai', note: 'Hinglish - distance' },
  { text: 'agla turn kahan', note: 'Hinglish - next turn' },
  { text: 'munde elli tirugodu', note: 'Kanglish - next turn' },
  { text: 'veetukku evlo dooram', note: 'Tanglish - distance to Home (FR-30)' },
  { text: 'is there a faster way', note: 'Triggers the FR-26 yes/no confirmation' },
  { text: 'what time is it', note: 'Local time' },
  { text: 'when will i reach', note: 'Arrival clock time' },
  { text: 'say again', note: 'Repeat - must not overwrite lastSpokenText (FR-16)' },
  { text: 'and the second stop', note: 'Follow-up - needs trip context (FR-27)' },
  { text: 'வீட்டுக்கு எவ்வளவு தூரம்', note: 'Pure Tamil script - triggers FR-21 re-transcribe' },
];

export const failureChips = [
  { type: 'silence', label: '5s silence', note: 'FR-17: chime and stop' },
  { type: 'low_confidence', label: 'Low confidence', note: 'FR-18: one clarifying question, listen again' },
  { type: 'no_transcript', label: 'No transcript', note: 'FR-18 path with an empty result' },
  { type: 'quota', label: 'Gemini quota', note: 'FR-08: falls back to Web Speech' },
];

export const alertChips = [
  { key: 'speed_breaker', label: 'Speed breaker' },
  { key: 'sharp_turn', label: 'Sharp turn' },
  { key: 'accident_zone', label: 'Accident zone' },
  { key: 'police_check', label: 'Police check' },
];

/** Alert text, mirroring demoScenario.alerts on the server. */
export const ALERT_TEXT = {
  speed_breaker: 'Speed breaker ahead. Slow down.',
  sharp_turn: 'Sharp left in 100 meters.',
  accident_zone: 'Accident-prone stretch. Ride careful.',
  police_check: 'Police check ahead. Slow down.',
};

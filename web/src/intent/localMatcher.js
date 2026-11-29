/**
 * The local intent matcher - FR-10's first stage, and the reason NFR-01 is
 * reachable at all.
 *
 * Every query tries here first, on-device, in microseconds. Only transcripts
 * this cannot score confidently go on to Gemini function calling and pay a
 * network round trip.
 *
 * It also supplies the confidence number FR-18 needs: gemini-3.5-transcribe
 * returns NO confidence score, so the matcher's own score is the signal we
 * threshold on. See docs/api-notes.md.
 */
import { PHRASES, CANCEL_WORDS, CANCEL_PHRASES, CONFIRM_WORDS, DONT_KNOW } from './phrases.js';

/** Below this, treat the result as "not understood" and escalate (FR-18). */
export const CONFIDENCE_THRESHOLD = 0.55;

/**
 * Normalise a transcript for matching: lowercase, strip punctuation, fold the
 * spelling variants that Indian-language romanisation throws up ("evlo" /
 * "evalo", "kitna" / "kitnaa"), and collapse whitespace.
 */
export function normalise(text) {
  return String(text || '')
    .toLowerCase()
    // \p{M} matters: Indic scripts build words from a base letter PLUS
    // combining vowel signs and viramas, which are marks, not letters. Without
    // it Tamil "இல்லை" loses its virama and vowel sign and shatters into two
    // meaningless tokens, so no native-script word can ever match.
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Romanisation is wildly inconsistent; fold the common doublings.
    .replace(/aa+/g, 'a')
    .replace(/ee+/g, 'e')
    .replace(/oo+/g, 'o')
    .replace(/ii+/g, 'i')
    .replace(/uu+/g, 'u');
}

/** Levenshtein distance, iterative and allocation-light. */
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const cur = new Array(b.length + 1);

  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = cur.slice();
  }
  return prev[b.length];
}

/** 0..1 similarity. */
const ratio = (a, b) => {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : 1 - levenshtein(a, b) / max;
};

/**
 * A crude phonetic key that survives the substitutions a noisy helmet mic and
 * an Indian-accent transcript actually produce: v/w, b/v, th/t, d/dh, z/j,
 * and dropped trailing vowels.
 */
export function phoneticKey(word) {
  return word
    .replace(/[aeiou]+$/g, '')
    .replace(/ph/g, 'f')
    .replace(/th/g, 't')
    .replace(/dh/g, 'd')
    // Tamil/Hindi dentals romanise three ways for the same sound - Tamil
    // தூரம் is written "dooram", "thooram" AND "tooram" by different riders,
    // and Gemini picks whichever it likes. Fold them all to one.
    .replace(/d/g, 't')
    .replace(/kh/g, 'k')
    .replace(/gh/g, 'g')
    .replace(/sh/g, 's')
    .replace(/ch/g, 'c')
    .replace(/[wv]/g, 'v')
    .replace(/[bv]/g, 'v')
    .replace(/[zj]/g, 'j')
    .replace(/(.)\1+/g, '$1');
}

const tokens = (s) => s.split(' ').filter(Boolean);

/** Does any variant in `group` appear in the transcript tokens? */
function groupHit(group, toks, toksPhon) {
  if (!group.length) return true; // empty group = no constraint
  return group.some((variant) => {
    const v = normalise(variant);
    if (toks.includes(v)) return true;
    const vp = phoneticKey(v);
    if (toksPhon.includes(vp)) return true;
    // Allow one-character slop on longer words only.
    return v.length >= 5 && toks.some((t) => ratio(t, v) >= 0.8);
  });
}

/**
 * Match a transcript to a tool.
 *
 * @returns {{tool:string, args:object, score:number, method:string}|null}
 *   null when nothing scored above the floor - the caller then escalates to
 *   Gemini (FR-10) or counts a failure (FR-18).
 */
/**
 * Greetings and politeness, which carry no intent and actively cause harm.
 *
 * Reported from use: "Hello, kis taraf jaana hai?" was answered with the TIME.
 * The cause is that "hello" folds to the same phonetic key as "helu" - Kannada
 * for "tell/say" - and so scored a confident 0.78 keyword hit on
 * repeat_last_utterance. Whenever the rest of the sentence matched nothing,
 * that spurious hit won, and a polite rider got a random tool.
 *
 * Riders are polite. Stripping these first costs nothing - none of them can
 * ever be the point of a question - and removes a whole class of collisions
 * between short greetings and short command words in four languages.
 */
// NOTE: a regex LITERAL, not new RegExp('...'). In a string literal "\b" is
// the backspace character, not a word boundary - which silently matched
// nothing at all and left the bug in place.
const FILLER = /\b(hello|hallo|hullo|halo|hi|hey|yo|namaste|namaskar|namaskara|namaskaram|vanakkam|vanakam|salaam|please|thanks|thank you|bhai|boss|sir|madam)\b/gi;

export function stripFiller(text) {
  return String(text).replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
}

export function matchIntent(transcript) {
  const raw = normalise(transcript);
  // A bare greeting is not a command. Returning null escalates it, which is
  // the honest outcome - better than guessing a tool from "hello".
  const text = stripFiller(raw);
  if (!text) return null;

  const toks = tokens(text);
  const toksPhon = toks.map(phoneticKey);
  const phon = toksPhon.join(' ');

  let best = null;
  const consider = (cand) => {
    if (!best || cand.score > best.score) best = cand;
  };

  for (const entry of PHRASES) {
    // 1. Exact whole-phrase match - the strongest signal.
    for (const p of entry.patterns) {
      const np = normalise(p);
      if (text === np) {
        consider({ tool: entry.tool, args: entry.args, score: 1, method: 'exact' });
      } else if (text.includes(np) || np.includes(text)) {
        // Containment: "so what is my next turn" contains "next turn".
        const cover = Math.min(np.length, text.length) / Math.max(np.length, text.length);
        consider({
          tool: entry.tool,
          args: entry.args,
          score: 0.80 + 0.15 * cover,
          method: 'phrase',
        });
      } else {
        // 2. Fuzzy whole-phrase - catches a mistranscribed word or two.
        const r = ratio(text, np);
        if (r >= 0.72) {
          consider({ tool: entry.tool, args: entry.args, score: 0.6 + 0.3 * r, method: 'fuzzy' });
        } else {
          // 2b. Fuzzy again on the PHONETIC form. Measured need: Gemini
          // transcribed a spoken "innum evlo dooram" as "Enam evlo thooram",
          // which scores 0.688 literally - just under the floor - but matches
          // cleanly once both sides are folded. Romanisation noise is the
          // normal case for code-mixed speech, not an edge case.
          const rp = ratio(phon, tokens(np).map(phoneticKey).join(' '));
          if (rp >= 0.72) {
            // Scored just below a literal fuzzy hit of the same strength: a
            // phonetic agreement is real evidence, but weaker evidence.
            consider({ tool: entry.tool, args: entry.args, score: 0.56 + 0.28 * rp, method: 'phonetic' });
          }
        }
      }
    }

    // 3. Keyword groups - unordered, so word-order damage does not matter.
    //    Every group must hit, which keeps this from over-firing.
    if (entry.keywords?.length) {
      const allHit = entry.keywords.every((g) => groupHit(g, toks, toksPhon));
      if (allHit) {
        consider({ tool: entry.tool, args: entry.args, score: 0.78, method: 'keyword' });
      }
    }
  }

  if (!best) return null;

  // Clone before returning. `entry.args` is the object that lives in the
  // phrase table, shared by every match of that phrase - handing it out by
  // reference means one caller adding a field rewrites the table for the
  // rest of the session.
  best = { ...best, args: { ...(best.args || {}) } };

  // Which side of the flyover was the rider actually asking about? The tool
  // and the answer are the same either way, but the ECHO must name what they
  // asked: "Kahan hai underpass?" answered with "Flyover: ..." sounds like
  // the app heard a different question.
  //
  // Only when the utterance is unambiguous. "over or under" mentions both
  // and is a genuine either-way question, so it keeps the default.
  if (best.args.aspect === 'flyover' && UNDER_SIDE.test(text) && !OVER_SIDE.test(text)) {
    best.args.asked = 'under';
  }

  return best;
}

/**
 * Words that name the under side of a flyover, and the over side.
 * Bare "under" is included here deliberately - unlike in the keyword table,
 * where it would over-fire - because reaching this point already means a
 * flyover question matched.
 */
const UNDER_SIDE = /\b(underpass|under pass|subway|under|keela|keezha|keelaya|kelage|niche|neeche)\b/i;
const OVER_SIDE = /\b(flyover|bridge|over|mela|mele|melaya|upar|paalam|palam)\b/i;

/** FR-19: did the rider cancel? Checked before any tool matching. */
export function isCancel(transcript) {
  const t = normalise(transcript);
  if (!t) return false;
  // "I don't know" is neither a yes nor a no, whatever words it is built
  // from. Checked first, because several of these contain a cancel word.
  if (isDontKnow(t)) return false;
  // A multi-word dismissal must match the WHOLE utterance. "never mind" is a
  // cancellation; "never mind the flyover, where do I turn" is a question.
  if (CANCEL_PHRASES.map(normalise).includes(t)) return true;

  const toks = tokens(t);
  // Single cancel words only count as the whole utterance - "no" inside a
  // longer sentence is usually not a cancellation.
  return toks.length <= 2 && toks.some((w) => CANCEL_WORDS.map(normalise).includes(w));
}

/** Does this reply mean "I don't know"? Neither a yes nor a no. */
export function isDontKnow(transcript) {
  const t = normalise(transcript);
  return Boolean(t) && DONT_KNOW.map(normalise).includes(t);
}

/** FR-26: an explicit yes. Only this (or a button press) carries out an action. */
export function isConfirm(transcript) {
  const t = normalise(transcript);
  if (!t) return false;
  if (isDontKnow(t)) return false;
  const toks = tokens(t);
  return toks.length <= 3 && CONFIRM_WORDS.map(normalise).some((w) => t === w || toks.includes(w));
}

/**
 * The rider's words as they should be read back: trimmed, with the
 * transcriber's trailing sentence punctuation and quotes removed.
 *
 * Gemini ends transcripts with "." or "?". Kept, it produced a doubled
 * question mark on screen ("Did you say "how far?"?") and, in speech, a
 * stray "." handed to a voice on its own, which some voices read as "dot".
 */
export function readbackText(text) {
  return String(text || '')
    .trim()
    .replace(/^["'“”‘’]+/u, '')
    .replace(/[\s.?!,;:।॥…"“”‘’]+$/u, '')
    .trim();
}

/** Unicode blocks we can name a voice for. Order matters only for display. */
const SCRIPTS = [
  { script: 'tamil',       lang: 'ta-IN', re: /[஀-௿]/ },
  { script: 'devanagari',  lang: 'hi-IN', re: /[ऀ-ॿ]/ },
  { script: 'kannada',     lang: 'kn-IN', re: /[ಀ-೿]/ },
];

/** Which of the above a single character belongs to, or null for Latin etc. */
function scriptOfChar(ch) {
  for (const s of SCRIPTS) if (s.re.test(ch)) return s;
  return null;
}

/**
 * Split text into runs of the same script, so each run can be spoken by a
 * voice that can actually pronounce it.
 *
 * Code-mixing is the NORM for these riders, not an edge case - "Anna Salai
 * வழியா\" is one ordinary sentence. Handing all of it to a Tamil voice
 * mangles \"Anna Salai\"; handing all of it to an English voice silences the
 * Tamil. Neither is acceptable when the whole point is for the rider to
 * recognise their own words.
 *
 * Spaces, digits and punctuation stay with the run they are next to rather
 * than splitting it, so \"5 km\" is never cut in half.
 *
 * @returns {Array<{text:string, script:string|null, lang:string|null}>}
 */
export function segmentByScript(text) {
  const str = String(text || '');
  if (!str) return [];

  const out = [];
  let buf = '';
  let cur = null; // the SCRIPTS entry, or null for Latin/neutral

  const flush = () => {
    if (!buf.trim()) {
      // Pure whitespace/punctuation: append to the previous run, never its own.
      if (buf && out.length) out[out.length - 1].text += buf;
      buf = '';
      return;
    }
    out.push({ text: buf, script: cur ? cur.script : null, lang: cur ? cur.lang : null });
    buf = '';
  };

  for (const ch of str) {
    const sc = scriptOfChar(ch);
    // Neutral characters (space, digits, punctuation) never force a split.
    const neutral = !sc && !/\p{L}/u.test(ch);
    if (neutral) { buf += ch; continue; }
    if (buf === '' || sc === cur) { cur = sc; buf += ch; continue; }
    flush();
    cur = sc;
    buf = ch;
  }
  flush();
  return out.map((r) => ({ ...r, text: r.text.trim() })).filter((r) => r.text);
}
/**
 * FR-21: wrong-language detection WITHOUT asking the rider to repeat.
 *
 * gemini-3.5-transcribe reports no detected-language code, so we read the
 * Unicode script of the transcript instead. Confidence is deliberately NOT
 * used here - noise lowers it too, which would cause false positives.
 *
 * @returns {{wrongScript:boolean, script:string|null, suggestedLang:string|null}}
 */
export function detectScript(transcript) {
  const s = String(transcript || '');
  if (/[஀-௿]/.test(s)) return { wrongScript: true, script: 'tamil', suggestedLang: 'ta-IN' };
  if (/[ऀ-ॿ]/.test(s)) return { wrongScript: true, script: 'devanagari', suggestedLang: 'hi-IN' };
  if (/[ಀ-೿]/.test(s)) return { wrongScript: true, script: 'kannada', suggestedLang: 'kn-IN' };
  return { wrongScript: false, script: null, suggestedLang: null };
}

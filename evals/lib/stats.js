/**
 * Scoring helpers.
 *
 * The one idea worth stating: a pass rate from 43 cases is an estimate, not a
 * measurement. 40/43 and 41/43 are the same result. wilson() gives the band
 * the true rate plausibly sits in, so a run-to-run wobble inside that band is
 * read as noise rather than chased as a regression.
 */

/** Percentile by nearest rank. p(50) is the median. */
export function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const i = Math.ceil((p / 100) * s.length) - 1;
  return s[Math.min(Math.max(i, 0), s.length - 1)];
}

export const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);

/**
 * Wilson score interval, 95%. Better than the normal approximation at the
 * small n and near-1 rates this suite lives at, where the textbook interval
 * happily reports an upper bound above 100%.
 */
export function wilson(passes, n) {
  if (!n) return { lo: 0, hi: 0 };
  const z = 1.96;
  const p = passes / n;
  const d = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { lo: Math.max(0, (centre - spread) / d), hi: Math.min(1, (centre + spread) / d) };
}

/**
 * Word error rate: edit distance over word sequences, normalised by the
 * reference length. Can exceed 1 when the transcript is longer than the
 * reference, which is correct and worth seeing rather than clamping.
 */
export function wer(reference, hypothesis) {
  const r = normaliseWords(reference);
  const h = normaliseWords(hypothesis);
  if (!r.length) return h.length ? 1 : 0;

  let prev = Array.from({ length: h.length + 1 }, (_, i) => i);
  for (let i = 1; i <= r.length; i++) {
    const row = [i];
    for (let j = 1; j <= h.length; j++) {
      row[j] = Math.min(
        prev[j] + 1,
        row[j - 1] + 1,
        prev[j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1)
      );
    }
    prev = row;
  }
  return prev[h.length] / r.length;
}

/** Lowercase, strip punctuation, split. Keeps Indic script intact. */
export function normaliseWords(s) {
  return String(s)
    .toLowerCase()
    .replace(/[.,!?;:"'()\[\]]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Fraction of `keywords` present in the hypothesis, matched loosely. */
export function keywordRecall(keywords = [], hypothesis = '') {
  if (!keywords.length) return null;
  const h = normaliseWords(hypothesis).join(' ');
  const hit = keywords.filter((k) => h.includes(String(k).toLowerCase()));
  return { recall: hit.length / keywords.length, missed: keywords.filter((k) => !hit.includes(k)) };
}

/**
 * Agreement across repeats of the same case. 1.0 means the model gave the same
 * verdict every time; anything lower is a case whose result is a coin flip and
 * should not be read as a stable pass or fail.
 */
export function agreement(results) {
  if (results.length < 2) return 1;
  const counts = new Map();
  for (const r of results) counts.set(r, (counts.get(r) || 0) + 1);
  return Math.max(...counts.values()) / results.length;
}

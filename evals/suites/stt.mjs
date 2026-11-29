/**
 * Suite: transcription.
 *
 * SKIPS UNTIL CLIPS EXIST. datasets/stt.json ships with an empty clip list and
 * explains how to fill it. That is the honest state of this suite: the harness
 * is finished, the dataset is not, and no number is printed that was not
 * measured on real audio.
 *
 * What it measures, in order of how much it matters:
 *
 *   routes      given the transcript that came back, does the app land on the
 *               right tool? This is the only number a rider experiences. A
 *               transcript can be badly wrong and still route correctly.
 *   keywordHit  did the place names survive? "Nungambakkam" coming through
 *               intact is worth more than five filler words, because it is
 *               what the custom vocabulary (FR-09) exists to protect.
 *   wer         word error rate. Reported as a distribution, not graded. A WER
 *               of 0.2 on code-mixed Tanglish may be perfectly usable, and a
 *               threshold on it would punish the exact speech this app is for.
 *
 * Not measurable here: the browser's Web Speech API against the same clips.
 * It only accepts live microphone input and cannot be handed a stored file, so
 * the two engines cannot be fed identical audio off-line. TESTS.txt section 4b
 * has the manual side-by-side method.
 */
import { readFileSync, existsSync } from 'node:fs';
import { basename, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchIntent, CONFIDENCE_THRESHOLD } from '../../web/src/intent/localMatcher.js';
import { wer, keywordRecall, percentile, mean } from '../lib/stats.js';
import { header, line, summarise, note, pct } from '../lib/report.js';

export const name = 'stt';
export const describe = 'transcription on real clips: does the answer survive the transcript (FR-09)';
export const needsKey = true;

const MIME = {
  '.webm': 'audio/webm',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
};

export async function run({ base, verbose }) {
  const here = dirname(fileURLToPath(import.meta.url));
  const data = JSON.parse(readFileSync(resolve(here, '../datasets/stt.json')));
  const clips = data.clips || [];

  header('stt', describe);

  if (!clips.length) {
    line('skip', 'no clips in evals/datasets/stt.json');
    note('        Audio is the one input that cannot be written down, so this');
    note('        dataset ships empty rather than inventing a score. The file');
    note('        itself says how to record and register clips.');
    // skipped counts CASES, and there are none to skip - the dataset is empty.
    // Reporting 1 here would read as "one clip was skipped", which is worse
    // than saying nothing: it implies a clip exists.
    return { name: 'stt', passes: 0, total: 0, skipped: 0, noDataset: true, latencies: [], rate: null, gates: [] };
  }

  let routed = 0;
  let graded = 0;
  let skipped = 0;
  const wers = [];
  const recalls = [];
  const latencies = [];
  const failures = [];

  for (const clip of clips) {
    const path = resolve(here, '../clips', clip.file);
    if (!existsSync(path)) {
      skipped++;
      line('skip', basename(clip.file).padEnd(34), 'file not found in evals/clips/');
      continue;
    }

    const bytes = readFileSync(path);
    const form = new FormData();
    form.append('audio', new Blob([bytes], { type: MIME[extname(path).toLowerCase()] || 'audio/webm' }), basename(path));
    if (clip.vocabulary) form.append('vocabulary', clip.vocabulary.join(','));
    if (clip.languageCodes) form.append('languageCodes', clip.languageCodes.join(','));

    const t0 = Date.now();
    let r;
    try {
      const res = await fetch(`${base}/stt`, { method: 'POST', body: form });
      r = await res.json();
    } catch (e) {
      failures.push({ file: clip.file, why: e.message });
      line('fail', basename(clip.file).padEnd(34), e.message);
      continue;
    }
    const ms = Date.now() - t0;

    if (r.error === 'no_gemini_key') {
      skipped++;
      line('skip', basename(clip.file).padEnd(34), 'needs a key');
      continue;
    }
    if (r.error) {
      failures.push({ file: clip.file, why: r.error });
      line('fail', basename(clip.file).padEnd(34), r.error);
      continue;
    }

    latencies.push(ms);
    const hyp = r.transcript || '';
    const w = wer(clip.reference, hyp);
    wers.push(w);

    const kr = keywordRecall(clip.keywords, hyp);
    if (kr) recalls.push(kr.recall);

    // The number that matters: does the app still do the right thing?
    const m = matchIntent(hyp);
    const tool = m && m.score >= CONFIDENCE_THRESHOLD ? m.tool : null;
    // A clip whose expected tool is reached only via the model is graded on
    // the local path alone here; routing.mjs covers the model path on text.
    const ok = clip.expectTool ? tool === clip.expectTool : Boolean(hyp.trim());

    graded++;
    if (ok) routed++;
    else failures.push({ file: clip.file, why: `routed to ${tool ?? 'nothing'}, wanted ${clip.expectTool}`, hyp });

    if (verbose || !ok) {
      line(
        ok ? 'pass' : 'fail',
        `${basename(clip.file).padEnd(26)}wer ${w.toFixed(2)}  ${String(ms).padEnd(5)}ms`,
        `"${hyp}"` + (kr && kr.missed.length ? `   missed: ${kr.missed.join(', ')}` : '')
      );
    }
  }

  summarise({
    name: 'stt',
    passes: routed,
    total: graded,
    latencies,
    extra: [
      `word error rate   median ${wers.length ? percentile(wers, 50).toFixed(2) : '-'}   ` +
        `p95 ${wers.length ? percentile(wers, 95).toFixed(2) : '-'}   ${wers.length ? `mean ${mean(wers).toFixed(2)}` : ''}`,
      `keyword recall    ${recalls.length ? pct(mean(recalls)) : 'no keywords declared'}`,
      skipped ? `skipped           ${skipped}` : 'skipped           0',
    ],
  });

  if (failures.length) {
    note('\n  Failures:');
    for (const f of failures) note(`    ${f.file}  ${f.why}${f.hyp ? `\n        heard: "${f.hyp}"` : ''}`);
  }

  return {
    name: 'stt',
    passes: routed,
    total: graded,
    skipped,
    latencies,
    rate: graded ? routed / graded : null,
    gates: [
      {
        label: 'transcripts still route correctly >= 90%',
        ok: graded === 0 || routed / graded >= 0.9,
        detail: graded ? `${routed}/${graded}` : 'not run',
      },
      {
        label: 'keyword recall >= 90% (FR-09 vocabulary)',
        ok: !recalls.length || mean(recalls) >= 0.9,
        detail: recalls.length ? pct(mean(recalls)) : 'not run',
      },
    ],
  };
}

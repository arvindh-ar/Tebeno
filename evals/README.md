# Evals

```bash
npm run dev:server          # the suites talk to a live backend
npm run eval                # all suites, one pass each
```

```
node evals/run.mjs --suite=confirm --repeat=3 --verbose
node evals/run.mjs --limit=6              # cheap smoke run, not a score
node evals/run.mjs --json=runs/today.json # for diffing over time
```

Exit code is 0 only if every gate passes.

## Why these are separate from `web/scripts/test*.mjs`

Those are tests. Fixed input, one correct output, boolean result — the right
shape for behaviour that code decides. `capWords()` either truncates at 15
words or it does not.

Nothing in here has one correct output. *Does `seri` mean yes? Does "after this
how far do I have to ride back" mean the rider is asking about home or about
the trip?* Those are judgments, made partly by a model that can answer
differently on the same input two minutes apart. Scoring them boolean would
produce a suite that goes red on noise and gets ignored within a week.

So every suite reports a **rate with a confidence interval**, flags cases that
**disagreed with themselves** across repeats, and separates errors that are
**dangerous** from errors that are merely annoying. 41/43 and 42/43 are the
same result; one unsafe error is not.

## The suites

| suite | grades | needs a key |
| --- | --- | --- |
| `routing` | which tool runs, over the real local-matcher-then-model path (FR-10, FR-18) | for cases the matcher misses |
| `confirm` | yes / no / unclear, over the word-list-then-model path (FR-26) | for replies the word list misses |
| `replies` | what the rider hears: length, echo, no leaked placeholders (FR-11, NFR-07) | no |
| `stt` | transcription on real clips — **ships with an empty dataset** | yes |

Each is graded over the **hybrid path the app actually uses**, not over the
model alone. Testing the model by itself would measure a component no rider
ever meets, and would hide the worst failure mode there is: the local matcher
firing *confidently* on the wrong tool, where the model is never consulted and
cannot rescue anything.

That is why `routing` and `confirm` both print a **local share**. If a change
pushes work from the matcher to the model, accuracy can hold steady while every
answer silently gets two seconds slower and starts requiring a key. The
accuracy number alone would not show it.

## Errors are not equal

`confirm` grades three ways, because on a motorbike these have different costs:

| | | |
| --- | --- | --- |
| **unsafe** | expected no/unclear, got **yes** | the app acts without consent — a reroute the rider never asked for. **Gated at zero.** |
| **costly** | expected yes, got **no** | consent thrown away; the rider is asked again at 50 km/h |
| **benign** | anything → **unclear** | a re-prompt. Irritating, never dangerous. |

Unsafe is judged on **every repeat**, not the majority. A classifier that reads
"never mind" as consent one time in five is not 80% safe.

This is also what stops the score from being gamed. A classifier answering
`unclear` to everything would score terribly and be perfectly safe; one
answering `yes` to everything would score terribly and be unusable. Only the
unsafe gate tells those two apart.

`routing` applies the same idea with **false fires**: answering an out-of-scope
question ("my bike is making a strange noise") with an ETA is worse than
admitting ignorance, so a tool firing on a `null` case fails its own gate
regardless of the headline accuracy.

## Latency is graded, not just reported

`confirm` counts model calls that miss `CONFIRM_DEADLINE_MS` (4500 ms, in
`web/src/api.js`). A call that misses it does not arrive late — the client
abandons it and the answer becomes `unclear`. Every overrun is a correct
classification the rider never received, which a p95 gate alone would hide.

## Running without a key

The app runs keyless, so its evals must too. Model-backed cases are **skipped**
with a count, never failed. A green run with no key means the local paths are
sound and nothing more — the runner says so at the end rather than letting the
green be read as a pass.

## The empty dataset

`datasets/stt.json` ships with no clips. Audio is the one input that cannot be
written down, and inventing a transcription score would make it worthless. The
harness is finished; the dataset is not, and the file says how to record and
register clips. `stt` grades **routing survival** first (did the transcript
still reach the right tool?) and keyword recall second, with word error rate
reported but not gated — a WER of 0.2 on code-mixed Tanglish may be perfectly
usable, and a threshold on it would punish the exact speech this app is for.

The browser-vs-Gemini comparison cannot be run from here at all: the Web Speech
API only accepts live microphone input and cannot be handed a stored file, so
the two engines cannot be fed identical audio off-line. `TESTS.txt` section 4b
has the manual side-by-side method.

## Waivers are written down

A case may waive a check — `p13` waives the FR-11 echo, because "Nothing to
repeat yet" answers no question and so has no request to name. The waiver lives
in the dataset with its reason, and the report prints it. Relaxing the regex
instead would have made the exception invisible, which is how a requirement
quietly stops being one.

## Adding cases

Add to the JSON; no code changes. Favour the awkward ones — they are where the
score earns its keep:

- real transcriber output, punctuation and drift included (`Enam evlo thooram?`)
- code-mixed and native script, not just romanised
- follow-ups that are meaningless without `context` (FR-27)
- questions that *contain* a dismissal word but are not dismissals
  (`illa adhu enga irukku`) — these are where a word list breaks
- out-of-scope questions, so the false-fire gate has something to catch

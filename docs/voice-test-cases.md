# Voice test cases

What to actually say into the app, and what should come back. Covers all 25 Must FRs.

Print this, or keep it on a second screen while someone else rides.

## Before you start

```bash
npm run warm        # once - fills the OSM cache
npm run dev
```

Open <http://localhost:5173>, **tap the screen once** (browsers block audio until a
gesture — without it you will hear no chime and think the app is broken), and set the
demo panel's speed slider to ~40 km/h so you are in City Mode and the route is moving.

**Watch the Telemetry tab while you speak.** It shows the transcript, the matched tool
and the method (`exact` / `phrase` / `keyword` / `fuzzy` / `gemini`). That is how you
tell *which* layer failed:

| Symptom | Where it broke |
| --- | --- |
| Transcript is wrong | STT — not the matcher's fault |
| Transcript right, `matchMethod: gemini` on a phrase that should be local | phrase table gap |
| Transcript right, no tool at all | genuine intent miss |
| Right answer, slow | latency — check the ms column |

Mark each row ✓ or ✗ in the log as you go; that column is the NFR-03/04 accuracy number.

---

## 1. The six tools — English, City Mode

Say each one, hands off the screen.

| # | Say | Expect | FR |
| --- | --- | --- | --- |
| 1.1 | "what is my next turn" | `Next turn:` + a real Chennai road and distance | FR-14 |
| 1.2 | "should I take the flyover" | `Flyover:` + over / under / service road | FR-14 |
| 1.3 | "how far" | `Trip:` + km to the drop | FR-14 |
| 1.4 | "how long more" | `Trip:` + minutes to the drop | FR-14 |
| 1.5 | "what is my fare" | `Trip:` + rupees and surge | FR-14 |
| 1.6 | "how far is this from home" | `Distance home:` + km **by road** | FR-30 |
| 1.7 | "what time is it" | `Time:` + clock time | FR-14 |
| 1.8 | "when will I reach" | `Time:` now + arrival time | FR-14 |
| 1.9 | "say again" | repeats 1.8 **exactly** | FR-16 |

**Every answer must open with its echo word and be under 15 words** (FR-11, NFR-07).
An answer with no echo, or one that rambles, is a failure even if the content is right.

**1.9 is the one people get wrong.** Say "say again" *twice in a row* — the second must
repeat the same thing, not "Nothing to repeat yet". Repeat must never overwrite the
stored answer.

---

## 2. Code-mixed speech

This is the real test — clean English proves little about riders in Chennai.

| # | Say | Language | Expect |
| --- | --- | --- | --- |
| 2.1 | "flyover melaya keelaya" | Tanglish | `Flyover:` … |
| 2.2 | "innum evlo dooram" | Tanglish | `Trip:` + km |
| 2.3 | "veetukku evlo dooram" | Tanglish | `Distance home:` + km |
| 2.4 | "thirupu enga" | Tanglish | `Next turn:` … |
| 2.5 | "marubadiyum sollu" | Tanglish | repeats last |
| 2.6 | "kitna door hai" | Hinglish | `Trip:` + km |
| 2.7 | "agla turn kahan" | Hinglish | `Next turn:` … |
| 2.8 | "ghar se kitna door" | Hinglish | `Distance home:` + km |
| 2.9 | "phir se bolo" | Hinglish | repeats last |
| 2.10 | "dusra rasta hai kya" | Hinglish | `Faster route:` … Reroute? |
| 2.11 | "munde elli tirugodu" | Kanglish | `Next turn:` … |
| 2.12 | "manege estu doora" | Kanglish | `Distance home:` + km |
| 2.13 | "matte helu" | Kanglish | repeats last |

If one of these fails, **check the transcript first**. Usually Gemini mis-hears the
word rather than the matcher missing it — those are different bugs with different fixes.

This is not hypothetical. 2.2 spoken aloud came back from `/stt` as **"Enam evlo
thooram?"** — not the "innum evlo dooram" in the phrase table — and that missed, even
though the written phrase passes the bench. It is fixed (phonetic fuzzy matching), and
all four of those verbatim transcripts are now permanent cases in `testMatcher.mjs`.
Expect more of this: **when a row here fails, the right fix is usually to add what the
transcriber actually returned to the phrase table, not to re-record yourself saying it
more clearly.** A rider will not say it more clearly.

---

## 3. Deliberate escalation to Gemini

These are *meant* to miss the phrase table and go to the model. Expect ~3s, and
`matchMethod: gemini` in the log.

| # | Say | Expect |
| --- | --- | --- |
| 3.1 | "my drop is far away how much longer will this take" | `Trip:` + minutes |
| 3.2 | "is it worth taking this trip or should I head back" | `Distance home:` … |
| 3.3 | "will I make it before nine" | `Time:` … |
| 3.4 | "what road am I turning onto next" | `Next turn:` … |

**3.5 — follow-up context (FR-27).** Ask 1.1, *then* say "and the second stop". The
second answer should make sense as a continuation. Then press **New Trip** and ask the
follow-up again — it must no longer resolve, because context is cleared (FR-28).

**3.6 — out of scope.** Say "my bike is making a strange noise". It should NOT fire a
navigation tool. A wrong confident answer here is worse than no answer.

---

## 4. Failure paths

| # | Do this | Expect | FR |
| --- | --- | --- | --- |
| 4.1 | Tap to Speak, say nothing for 5s | chime, stops quietly. **No error spoken** | FR-17 |
| 4.2 | Mumble something unintelligible | "Say that again?" then listens again | FR-18 |
| 4.3 | Mumble twice in a row | **Second time it stops asking** and speaks the next turn instead: "Didn't catch that. Next turn: …" — with no tap from you | FR-20 |
| 4.4 | Mid-answer, say "no" | stops instantly, "Okay, ask again", reopens | FR-19 |
| 4.5 | Mid-answer, say "illa" / "nahi" | same as 4.4 | FR-19 |
| 4.6 | Say "no left turn is not there" | must **not** cancel — "no" inside a sentence is not a cancellation | FR-19 |

**4.3 is the headline safety behaviour.** A rider at 50 km/h must never be stuck in a
"repeat that" loop. Watch `consecutiveFailures` in the panel: it should go 1 → 2 → 0.

---

## 4b. Readback confirmation

On by default (`confirm before answering`, demo panel → Voice). The app repeats
your question back and waits for a yes before answering anything.

| # | Say | Expect |
| --- | --- | --- |
| 4b.1 | "what is my next turn" | "Did you say: what is my next turn?" — and **no answer yet** |
| 4b.2 | …then "yes" | now the answer: `Next turn:` … |
| 4b.3 | Repeat 4b.1, then "correct" / "right" / "sari" / "haan" / "theek hai" | same — all confirm |
| 4b.4 | Repeat 4b.1, then say something unrelated | **does not answer**; "Okay, ask again", reopens |
| 4b.5 | Repeat 4b.1, then "say again" | must **not** repeat the readback — it is not a stored answer (FR-16) |
| 4b.6 | Confirm one question, then ask a different one | a **fresh** readback, not swallowed as a yes/no |
| 4b.7 | Untick the flag, ask anything | answers immediately, no readback |
| 4b.8 | Ask, then **stay silent** | "Yes or no?" once, then it **answers anyway** — never makes you re-ask |
| 4b.9 | Ask, then tap the on-screen **Yes** | same as saying yes |
| 4b.10 | Click a demo chip, then tap **Yes** | works — this is the only way to confirm a chip |

**What you should see and hear when it wants confirmation:**

- a **three-tone rising chime** (different from the listening chime: that one means
  "ask me something", this one means "answer me")
- the spoken **"Did you say: …?"**
- a **blue pulsing panel** repeating the question in large type, with
  "Waiting for your answer"
- the status badge changes from *Listening* to **Say yes or no**
- big **Yes / No** buttons replacing Tap to Speak

If you cannot tell it is waiting on you, that is a bug — report it.

4b.4 is the point of the whole feature: an unconfirmed question must never reach a
tool. Answering confidently from a misheard transcript is the failure this prevents.

**It roughly triples time-to-answer** — ask, hear the readback, confirm, hear the
answer. That is the trade. Untick the flag to demo the fast path; the implicit echo
("Next turn: …") still confirms what was understood.

## 5. Confirmation before acting (FR-26)

| # | Say | Expect |
| --- | --- | --- |
| 5.1 | "is there a faster way" | "Faster route: via Anna Salai saves 6 minutes. **Reroute?**" then it listens |
| 5.2 | …then say "yes" | "Rerouted via Anna Salai" |
| 5.3 | Repeat 5.1, then say "no" | "Okay, no change" |
| 5.4 | Repeat 5.1, then **stay silent** | nothing changes |
| 5.5 | Repeat 5.1, then say "sari" / "haan" | confirms (Tamil / Hindi yes) |

Information questions (section 1) must **never** ask a yes/no question — they confirm
implicitly through the echo. If "how far" asks you to confirm anything, that's a bug.

---

## 6. Highway Safety Mode

| # | Do this | Expect | FR |
| --- | --- | --- | --- |
| 6.1 | Slide speed to 75 | badge flips to **Highway Safety**, voice button disappears, three big buttons appear | FR-03/04 |
| 6.2 | Tap **Next Turn?** | answers in well under a second — no mic, no model | FR-04 |
| 6.3 | Tap **Flyover / Under?** | answers immediately | FR-04 |
| 6.4 | Try to talk to it | nothing happens — speech is disabled above 70 | FR-04 |
| 6.5 | Slide to 65 | **stays** in Highway Mode | FR-03 |
| 6.6 | Slide to 55 | drops back to City Mode | FR-03 |
| 6.7 | Wobble 55 → 75 → 62 → 68 → 58 repeatedly | mode must **not** flicker | test plan 5 |

6.7 is the hysteresis test. Flickering buttons at speed are a hazard in themselves.

---

## 7. Safety alerts interrupt (FR-22, NFR-02)

| # | Do this | Expect |
| --- | --- | --- |
| 7.1 | Ask 1.1, then hit **Speed breaker** mid-answer | answer stops **instantly**, alert plays within 500 ms |
| 7.2 | Then say "say again" | repeats **the alert**, not the turn |
| 7.3 | Repeat with Sharp turn / Accident zone / Police check | same |

Time 7.1 with a stopwatch or the log's ms column. "Sounds fast" is not a measurement.

---

## 8. Saved places and privacy

| # | Do this | Expect | FR |
| --- | --- | --- | --- |
| 8.1 | Places tab at 40 km/h | editing **blocked** | FR-29 |
| 8.2 | Set speed 0, set Home from GPS or an address | saves | FR-29 |
| 8.3 | Ask "how far is this from home" | `Distance home:` + km **by road** | FR-30 |
| 8.4 | Add 3 extra places, try a 4th | 4th refused | FR-29 |
| 8.5 | Export CSV, open it | **no** Home coordinates, **no** trip context anywhere | §8 |

---

## 9. Fallbacks

| # | Do this | Expect | FR |
| --- | --- | --- | --- |
| 9.1 | Stop the backend, then ask anything | still answers via Web Speech — **no spoken error** | FR-08 |
| 9.2 | Turn Wi-Fi off mid-ride for 30s | degrades quietly | NFR-08 |
| 9.3 | Blank `GEMINI_API_KEY`, restart, ask anything | local matcher still answers everything in section 1 | FR-08 |
| 9.4 | Ask a section-3 question ~20 times in a row | **no answer ever takes longer than ~6s** | NFR-01 p95 |

9.4 is looking for the tail, not the median. One production-path call in six measured
**11.4 seconds** — medians hide that completely, and NFR-01's 4000 ms p95 does not
survive it. `api.js` now caps `/stt` at 6s and `/intent` at 5s, after which the turn
falls back to Web Speech rather than leaving the rider waiting. If you ever hear a
pause longer than that, the deadline is not working.

9.1 and 9.3 are the demo-day insurance. **Rehearse them** — if Gemini rate-limits you
during judging, this is what saves the demo.

---

## 10. With the helmet on

Nothing above is a substitute for this.

| # | Do this | Watch for |
| --- | --- | --- |
| 10.1 | Pair the Bluetooth headset, ask 1.1 | chime arrives **after** the audio switch, first word not clipped (FR-07) |
| 10.2 | Ask at standstill, ~30 km/h, ~60 km/h | accuracy drop with speed (NFR-04 wants ≥85% at 60) |
| 10.3 | Press the handlebar BLE button | starts listening, same as a tap (FR-05) |
| 10.4 | Have a pillion talk while you don't | must **not** trigger — push-to-talk only (§8) |
| 10.5 | Ride the route with a phone mount instead | count screen glances; target is fewer with the co-pilot (test plan 7) |

After each ride, rate 1–5 for clarity, distraction and usefulness, then **Export CSV**.

---

## What to record

Every interaction is logged automatically. The numbers that matter:

- **Latency (NFR-01)** — Telemetry tab shows median and p95 live, with PASS/FAIL.
  Target ≤2500 ms median, ≤4000 ms p95.
- **Intent accuracy (NFR-03/04)** — the ✓/✗ you mark per row. ≥95% stationary,
  ≥85% at 60 km/h.
- **Noise** — logged per interaction as `noiseDb`, for the accuracy-vs-noise analysis.

> Measured 2026-11-27: `/stt` is verified working end to end (inline bytes, snake_case
> config) and custom vocabulary holds Chennai place names — "Nungambakkam" and
> "Velachery" both came back spelled right. But STT alone measured **3.3–4.0s**, which
> is the whole NFR-01 budget before routing even starts.
>
> Known issue before you start: Gemini calls measured **~3s from a non-Indian network**,
> which alone exceeds the NFR-01 median. Run `npm run latency` on
> your demo network first. If it is still ~3s there, sections 1 and 2 will still pass
> fast (the local matcher answers in under 100 ms) but section 3 will not — and that is
> the argument for making Web Speech primary. See `docs/api-notes.md`.

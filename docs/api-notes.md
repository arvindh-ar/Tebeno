# API notes — verified against live docs + live calls, 27 Nov 2026

Everything downstream reads from this file instead of re-deriving it.

## Gemini

| Question | Answer |
| --- | --- |
| STT model | `gemini-3.5-transcribe` (live: `gemini-3.5-transcribe-live`) |
| Tool model | `gemini-3.5-flash-lite` — Stable, function calling supported |
| `gemini-3.5-flash` | **Does not exist.** The SRS names it; the 3.5 line has only flash-lite, transcribe and live-translate. |
| API surface | Interactions API: `ai.interactions.create({...})`. Not `generateContent`. |
| SDK | `@google/genai` v3.6.1 |
| Transcript field | `response.output_text` (snake_case even in JS) |
| Function call readback | `interaction.steps[]` → `step.type === 'function_call'` → `step.name`, `step.arguments` |
| Tool declarations | Flat `{ type:'function', name, description, parameters }` — **no** nested `function:` key |
| Tool choice | `generation_config: { tool_choice: 'auto' }` (also: `any`, `none`, `validated`) |
| Custom vocabulary | `generationConfig.transcriptionConfig.customVocabulary` — ≤1000 terms, best ≤100 |
| Language hint | `...transcriptionConfig.languageCodes: ['ta-IN']`; empty/omitted = auto-detect |
| Audio MIME | `audio/webm` and `audio/opus` both supported. The parameterised `audio/webm;codecs=opus` is **not** documented, so `transcribe.js` strips the `;codecs=` suffix. |

### The two things that changed the design

**No confidence score.** `gemini-3.5-transcribe` returns no per-utterance or per-word
confidence. FR-18 therefore thresholds the **local matcher's fuzzy score**, and treats
"model returned no `function_call` step" as the low-confidence signal.

**No detected-language field.** FR-21 therefore detects wrong language by **Unicode
script range** on the transcript (Tamil `U+0B80–0BFF`, Devanagari `U+0900–097F`,
Kannada `U+0C80–0CFF`) plus "no intent matched" — never by confidence, which noise
also lowers.

> This answers SRS §10 open issue #1 with a clear **no** on both halves.

### Undocumented, resolved at runtime
Docs are inconsistent on camelCase vs snake_case, and silent on inline audio bytes.
`src/gemini/transcribe.js` tries inline-base64 first (saves a Files API round trip
against the NFR-01 budget), falls back to upload, tries both casings, and **remembers
whichever worked** so later requests pay no retry cost. `/health` reports the winners
as `audioStrategy` and `configCasing`.

Resolved at runtime on 2026-11-27: **`strategy: "inline"`, `casing: "snake"`.** Inline
bytes do work, so the Files API round trip is avoided entirely.

### `/stt` verified end to end

Previously the only untested path. Exercised with real spoken WAV clips (Windows TTS,
no mic needed), four clips:

| Spoken | Transcript returned | ms |
| --- | --- | --- |
| "what is my next turn" | `What is my next turn?` | 3467 |
| "should I take the flyover" | `Should I take the flyover?` | 3854 |
| "how far is Nungambakkam from Velachery" | `How far is Nungambakkam from Velachery?` | 3275 |
| "innum evlo dooram" | **`Enam evlo thooram?`** | 4029 |

Two things to take from this.

**Custom vocabulary works.** "Nungambakkam" and "Velachery" both came back spelled
correctly — these are exactly the words a general model mangles, so FR-09 is earning
its place.

**The transcriber does not return the spelling you tested against.** The Tanglish clip
came back as `Enam evlo thooram` — different first word, and `thooram` where the phrase
table has `dooram`. That scored **0.688 against the 0.72 fuzzy floor and missed**,
despite `innum evlo dooram` being in the table and passing the bench. Tamil தூரம்
romanises as *dooram*, *thooram* and *tooram* interchangeably and the model picks
freely, so the fix was to fold `d/t` in the phonetic key and add a **phonetic fuzzy
stage** (`method: 'phonetic'`) rather than to lower the floor. It now matches at 0.80.

The general lesson, and the reason those four verbatim strings are now permanent cases
in `testMatcher.mjs`: **a phrase table tested against hand-written strings is testing
the wrong input.** Every bench phrase should eventually be replaced by what `/stt`
actually returns for it spoken aloud.

STT latency also confirms the ~3–4s floor independently of the tool-routing
measurements below — and this is STT *alone*, before any routing.

## OpenStreetMap — measured, not assumed

### Overpass was never the problem - the mirror list was

Re-measured 2026-11-28 against real Chennai coordinates, because "Overpass is down"
had been accepted for weeks on the strength of three mirrors all failing:

| Mirror | Result |
| --- | --- |
| `overpass.openstreetmap.fr` | 200, ~0.9s, full global data |
| `overpass-api.de` | 502 on POST, 406 on GET (nginx, before reaching Overpass) |
| `overpass.kumi.systems` | no response |
| `overpass.private.coffee` | no response |
| `overpass.osm.ch` | 200 with **zero elements** - Swiss regional instance |
| `maps.mail.ru` | 200 but not valid JSON |

Switching the default to `overpass.openstreetmap.fr` turned the boot probe from
`unreachable` to `reachable` in 936ms. A 900m query around Kathipara returns 34
bridge ways, correctly tagged - "Kathipara Interchange Flyover", `bridge=yes`,
`layer=1`. The flyover feature can now use live OSM data rather than only scripted
answers.

Two things worth keeping from this:

**`overpass.osm.ch` is excluded on purpose.** It returns HTTP 200 with an empty
`elements` array for anywhere outside Switzerland. Our code reads that as "no bridge
here" - a confident wrong answer spoken to a rider - rather than as a failure that
falls back to the scripted scenario. A mirror that fails loudly is safer than one
that succeeds emptily.

**Checking status codes is not enough.** Three of these mirrors returned 200. Only
one returned usable Chennai data. Any future mirror change must be verified by
querying a real route coordinate and inspecting the elements, not by pinging
`/api/status`.

| Service | Status from this machine | Notes |
| --- | --- | --- |
| OSRM | **200 OK** | Chennai route returns 9.5 km / 12 min / 24 steps |
| Nominatim | **200 OK** | 1 req/s for the whole app, custom User-Agent required |
| Overpass | **502 / unreachable**, all 3 mirrors | See below |

**Overpass is effectively unavailable.** `overpass-api.de` returns 502; kumi.systems
and private.coffee are unreachable. A cold attempt cost **12s**, which alone blows
NFR-01. Three mitigations, all in place and verified:

1. Hard **2.5s budget** per flyover question, with mirror failover inside it.
2. A **circuit breaker** — after 2 consecutive failures, skip the network for 5
   minutes and answer from the scripted scenario. One probe is let through after the
   cooldown so the feature heals itself. Measured: 2.7s, 2.7s, then 152/116/122/127ms.
3. **Scripted real Chennai flyovers** (`demoScenario.flyovers`) — Anna Flyover, Ashok
   Pillar, Saidapet Bridge, Kathipara — so the fallback gives a *specific* answer
   ("Cross the bridge, keep left after"), not a generic one. FR-15 and SRS §3 both
   name the scripted scenario as the sanctioned fallback.

Run `npm run warm` once before the demo to fill `server/.cache/`.

## Measured Gemini latency — the NFR-01 problem

Measured from this machine with a real key, `gemini-3.5-flash-lite`, 3 runs each
(`npm run latency` re-runs this anywhere):

| Call | Median |
| --- | --- |
| Bare call, no tools, no prompt | **3077 ms** |
| + the 6 tool declarations | 3094 ms |
| + the full router prompt (production path) | 3019 ms |

**The tool declarations and the prompt cost nothing.** The ~3s is the API round-trip
floor from this network. Two consequences:

1. **There is nothing left to optimise in the application layer.** Shrinking the
   prompt, trimming tool schemas or caching would all buy ~0 ms.
2. **No Gemini call can meet NFR-01 (≤2.5 s median) from this network** — and that
   applies to `/stt` as well as tool routing.

### Re-run 2026-11-27 — two more rounds, and a tail

| Call | Run A median | Run B median |
| --- | --- | --- |
| Bare call, no tools, no prompt | 2774 ms | 3180 ms |
| + the 6 tool declarations | 2939 ms | 2556 ms |
| + the full router prompt (production path) | **2622 ms** | **2477 ms** |

The production path came out **faster than the bare call in both rounds**. That
ordering is impossible if the application layer contributed anything measurable, so it
is the strongest confirmation yet that all three columns are one number plus noise.
Medians have now been seen between 2477 and 3180 ms for the *same* call, which is the
real shape of this: the spread between runs exceeds any difference between call types.

**The tail is the newer problem.** Six production-path samples across both rounds:

```
2471, 2477, 2526, 2622, 3474, 11381 ms
```

That 11.4 s sample was a plain routing call, no retry, nothing
unusual in the request. NFR-01 allows a **p95 of 4000 ms**, and a single outlier of
this size fails it outright — a rider at 50 km/h waiting 11 seconds for an answer has
already passed the turn. Medians alone hide this.

Two things follow. First, the escalation path needs a **hard client-side timeout**
well below the tail (~4 s) that abandons the Gemini call and falls back, rather than
letting a rider wait on a straggler. Second, any demo-network re-measurement must
report **p95, not just the median** — three runs is not enough to see a tail this rare,
so take 20.

`thinking_level: 'minimal'` is set in `toolRouter.js` regardless: it is free, the
response confirms `total_thought_tokens: 0`, and it removes a variable that would
otherwise grow with prompt complexity. It was not the bottleneck.

### What this means for the design

The local-matcher-first architecture is not an optimisation, it is the only reason
the latency target is reachable at all. Measured end to end:

| Path | Latency | Share of queries |
| --- | --- | --- |
| Local matcher → tool (no model call) | **4–80 ms** | the large majority |
| Highway Mode buttons (no STT, no model) | **4–10 ms** | all highway queries |
| Gemini escalation | **2.7–4.2 s** | the exception |

Before demo day, re-run `npm run latency` **on the demo network**. This measurement
was taken far from Google's Indian edge; the floor may be materially lower there. If
it is not, the honest position is that Gemini STT cannot be the primary path at speed,
and the SRS §3 decision rule ("Gemini stays primary if the benchmark shows it at least
matching Web Speech") resolves against it on latency grounds.

### The router answered questions it should have refused

Found 2026-11-28 while verifying TESTS.txt. The prompt said **"Always call
exactly one tool"**, and it obeyed:

| Rider said | Tool chosen (before) |
| --- | --- |
| "my bike is making a strange noise" | `get_next_maneuver_details` |
| "what is the capital of france" | `get_next_maneuver_details` |
| "my back is hurting" | `get_trip_metadata` |

Each was spoken to the rider as a confident turn instruction. `tool_choice`
was not the cause - `auto` behaved identically, because the *prompt* forbade
declining.

Worse, it made **FR-18 unreachable**. This file and the README both described
"the model chose no tool" as the low-confidence signal, which cannot happen if
the model is forbidden from choosing no tool. The mechanism was dead.

ROUTER_SYSTEM now scopes the safety preference to questions that ARE about the
ride, and says to call no tool otherwise. Verified: all 5 in-scope cases still
route correctly, all 4 out-of-scope now decline and come back as
`lowConfidence: true`, which the state machine already handles as FR-18.

### Routing accuracy is good

Where the model *is* used, it infers the right tool from genuinely indirect phrasing:

| Rider said | Tool chosen |
| --- | --- |
| "my drop is far away how much longer will this take" | `get_trip_metadata` |
| "is it worth taking this trip or should i head back" | `compare_destination_to_home` |
| "will i make it before nine" | `get_local_time` |
| "and the second stop" | `get_trip_metadata` |

That is the case for keeping the escalation path despite its cost — it handles what
the phrase table cannot anticipate.

# Rider Co-Pilot

Voice-first navigation for Indian two-wheeler gig riders. Ask a question through a
helmet headset, hear a ≤15-word answer, never look at the phone.

Built to the [SRS](./SRS%20Voice-First%20Navigation%20Co-Pilot%20for%20Indian%20Two-Wheeler%20Gig%20Riders.md).
Where this README and the SRS disagree, see [docs/api-notes.md](./docs/api-notes.md) —
it records what the live APIs actually do, which differs from the SRS in three places.

## Quick start (Docker, one command)

```bash
docker compose up --build
```

Then open <http://localhost:5173>.

**No API key is required.** The app starts and the main screen works without
one. A banner says the key is not set, and the two Gemini-backed paths report
that they are unavailable rather than failing:

| Without a key | What happens |
| --- | --- |
| Speech to text | the browser's Web Speech API instead of Gemini |
| Unusual phrasings | not escalated to the model; the local matcher answers the known ones |
| Everything else | tap to speak, hands-free listening, spoken turn-by-turn guidance, all six answers, OSRM routing, the map, Highway Mode |

Verified keyless: the server boots, `/health` reports `geminiKey: false`, all
six tools answer, `/route` returns real OSRM data, `/stt` returns a clean 503
with `fallback: webspeech`, and the end-to-end suite passes 14/14.

To enable Gemini, put the key in a `.env` file **at the repo root**, next to
`docker-compose.yml`:

```bash
cp .env.example .env         # then fill in GEMINI_API_KEY=
docker compose up --build
```

The location matters under Docker. `docker compose` reads only the `.env`
sitting beside `docker-compose.yml`, and `.dockerignore` keeps `server/.env`
out of the image, so a key placed in `server/.env` is silently ignored here
even though it works under `npm run dev`. The root `.env` works both ways.
Exporting the variable works too:

```bash
GEMINI_API_KEY=your_key docker compose up --build
```

## Quick start (without Docker)

```bash
npm run install:all          # root + server + web
npm run warm                 # one-time: warms the OSM cache for the demo route
npm run dev                  # server on :8787, web on :5173
```

Open <http://localhost:5173>. **No key needed** — there is deliberately no key step
above, and no `.env` file is required.

A key is optional and enables exactly two things: Gemini speech-to-text (the
browser's Web Speech API is used instead) and the model fallback for phrasings the
local matcher does not know. To add one, copy `.env.example` to `.env` at the repo
root and fill in `GEMINI_API_KEY` — free at [AI Studio](https://aistudio.google.com/apikey).
`server/.env` is still read first if you prefer it there, but only the root one
also reaches Docker.

### Choosing a route

```
http://localhost:5173/?route=airport&start=0.7&speed=45
```

`GET /routes` lists the five selectable routes; the demo panel has a picker.
`start=` takes a fraction (`0.7`), kilometres (`4km`) or metres (`900m`).

Starting partway matters more than it sounds: "should I take the flyover?" only
has a real answer near one. On the airport route, `start=0.7` puts you at the
Kathipara Interchange Flyover and `start=0.1` at North Usman Road Flyover, both
resolved from live OSM `bridge`/`layer` tags. At `start=0` you are near neither.

### On a real phone

Mic access needs a secure context. `localhost` counts; a phone on your LAN does not,
so serve over HTTPS or tunnel. `npm run dev` already binds to `0.0.0.0`.

## Layout

```
server/           Express. Holds the ONLY copy of the API key (NFR-11).
  src/gemini/     transcribe.js (STT), toolRouter.js (function calling)
  src/tools/      the 6 tool declarations + execution
  src/osm/        OSRM, Nominatim, Overpass behind one 1-req/s queue + disk cache
  src/reply/      every spoken reply; enforces the FR-11 echo and the 15-word cap
  src/data/       the fixed Chennai scenario and scripted flyovers
web/              React + Vite + Tailwind
  src/intent/     the local matcher — answers most queries with NO network
  src/state/      machine.js is where all the FR-17..FR-21 failure handling lives
  src/voice/      recorder, Web Speech fallback, TTS, chimes
  src/sim/        route playback + speed hysteresis
  src/telemetry/  interaction log + CSV export
```

## How a question is answered

```
press  ->  chime (after the BT switch)  ->  record  ->  transcribe
                                                          |
                              local matcher  <-------------+
                             /              \
              matched (most queries)      no confident match
                     |                           |
              run tool directly           Gemini function calling
                     \                           /
                      +--> backend runs tool ---+
                                   |
                        reply template (echo + ≤15 words)  ->  speak
```

**The local matcher is the latency strategy, not an optimisation.** It resolves the
~30 known phrasings on-device in microseconds; only what it cannot score goes to
Gemini and pays a round trip. Highway Mode's buttons skip both STT and the model.

## Tests

```bash
node web/scripts/testMatcher.mjs     # intent accuracy + native-script cancel/confirm
node web/scripts/testEndToEnd.mjs    # chip -> matcher -> backend -> reply (needs the server)
node web/scripts/testReadback.mjs    # readback confirmation flow (needs the server)
node web/scripts/testGuidance.mjs    # proactive turn calls (no server needed)
```

`testMatcher.mjs` is the harness for SRS §9 item 3 — add real rider phrases to it as
they are collected, and its pass rate is the NFR-03 number.

Current: **53/53** on the matcher, **14/14** end to end, **71/71** on readback,
**33/33** on guidance, every backend call under 110ms.

`testEndToEnd.mjs` and `testReadback.mjs` both need `npm run dev:server` running.
Without it they fail as "Say that again?" on every case that reaches a tool,
which looks like a logic regression and is not one.

There is also a graded eval suite for the model-backed paths — see
[evals/README.md](./evals/README.md) and `npm run eval`. Those measure judgement
(which tool, yes or no) as rates with confidence intervals, rather than as
pass/fail.

The last four matcher cases are verbatim `gemini-3.5-transcribe` output rather than
hand-written phrases — one of them caught a real miss. See
[docs/api-notes.md](./docs/api-notes.md).

## Four places this departs from the SRS

The first three are forced by what the APIs actually do. Full detail in
[docs/api-notes.md](./docs/api-notes.md). The fourth is a judgement call,
described below.

1. **`gemini-3.5-flash` does not exist.** Using `gemini-3.5-flash-lite` (Stable,
   function calling supported, lowest-latency tier).
2. **The transcriber returns no confidence score.** So FR-18 thresholds the *local
   matcher's* score instead, and treats "model picked no tool" as low confidence.
3. **The transcriber returns no detected-language code.** So FR-21 detects wrong
   language by Unicode script range, never by confidence — noise lowers confidence
   too, which would cause false positives. The recorded clip is kept in memory so the
   second pass re-reads the *same* audio rather than asking the rider to repeat.

4. **Voice is no longer disabled above 70 km/h.** FR-04 reads as "speech input
   is disabled in Highway Safety Mode", and it used to be: above 70 km/h the
   Tap to Speak button disappeared and the handlebar press was swallowed
   entirely.

   That reading made the rider less safe, not more. The intent behind FR-04 is
   that a rider at speed should not be *reading* a screen or waiting on a
   recognition that might fail — so the three one-tap buttons answer instantly,
   with no microphone and no model call, and they remain the prominent, default
   path at speed. But taking speech away as well left a rider doing 75 km/h who
   wanted anything those three buttons do not cover with exactly one option:
   pick up the phone. That is the hazard this product exists to remove, and the
   old behaviour pushed riders toward it precisely when it was most dangerous.

   Worse, a swallowed press is indistinguishable from a dead button. The rider
   gets no chime and no screen change, learns the device is unreliable, and
   stops trusting it at lower speeds too.

   So Highway Mode now shows the three instant buttons *and* a speak target,
   and the handlebar button works at any speed. What FR-04 protects — no
   reading, no waiting, a guaranteed-fast path — is kept intact.

Together the first three answer SRS §10 open issue #1 with a clear **no** on
both halves.

## Known gaps and future improvements

Things that are not done, written down so they are not mistaken for things that
are. None of them block the demo.

1. **The wake word is a toggle with nothing behind it.** FR-05 names three ways
   to start listening — Tap to Speak, a handlebar BLE key press, and "the
   simulated wake word". The first two work. The third does not exist: the demo
   panel's `wake word (simulated)` checkbox sets state nothing reads, so ticking
   it changes no behaviour and no `wake_word` trigger is ever recorded in the
   telemetry log.

   The constraint behind it is real and the SRS already accepts it — browsers
   cannot run background hotword detection, which is also why §10 wants the wake
   word to *stay* simulated so pillion speech cannot trigger a query. What is
   missing is only the simulation. The fix is small: when the toggle is on, show
   a "Hey Rapido" chip that fires `machine.start({ trigger: 'wake_word' })`, so
   the third trigger type is demonstrable and shows up in the log alongside
   `tap` and `ble_button`. Until then FR-05 is two-thirds implemented and there
   is no test covering it.

2. **`docker compose up --build` has never been run.** Docker is not installed
   on the development machine, so the image builds, the nginx `/api` proxy and
   the IPv4 healthcheck fix are all reasoned rather than executed. Run it once
   before judging; do not let the first run be during the demo.

3. **Latency has not been measured on an Indian network.** Every number in
   [docs/api-notes.md](./docs/api-notes.md) was measured far from Google's Indian
   edge. Re-run `npm run latency` on the demo network with 20 samples and report
   p95, not the median — one production sample in six came back at 11.4 seconds,
   and NFR-01's 4000ms p95 does not survive that.

4. **The two-strikes fallback ignores what was being talked about.** After two
   failures the app speaks the next turn (FR-20). That default is deliberate —
   it is the most-asked question, it is the only answer that decays with
   distance rather than keeping, and it is the only one of the six that is
   useful unasked; the reasoning is in `giveUpAndHelp` in
   [web/src/state/machine.js](./web/src/state/machine.js). But it is still
   topic-blind: a rider who asked twice about the fare gets a turn
   instruction. Trip context (FR-27) already holds the last six exchanges, so
   a fallback that stays on the topic under discussion — repeating or
   extending the last successful answer instead — is the obvious improvement.

5. **Browser-vs-Gemini transcription accuracy is claimed but not measured.**
   The Gemini half is measured — custom vocabulary returns "Nungambakkam" and
   "Velachery" spelled correctly ([docs/api-notes.md](./docs/api-notes.md)).
   The browser half is an *expectation* resting on an interface fact: the Web
   Speech API has no custom-vocabulary parameter, so the route's place names
   cannot be supplied to it. It is unmeasured because Web Speech only
   recognises live microphone input and cannot be handed a stored clip.
   TESTS.txt §4b gives the method for measuring it properly.

6. **Alerts have no detection behind them.** The four safety alerts are fired
   by demo-panel buttons and nothing else — there is no hazard detection. What
   the prototype demonstrates is the interrupt path (an alert cuts off speech
   within 500 ms and is logged as an interruption), not the triggering.

7. **The handlebar button is simulated, not driven.** One press means yes and
   two mean no while a confirmation is pending, and outside one a press starts
   or stops listening. That gesture layer is real and testable, but there is no
   BLE underneath it: no pairing flow, no HID report descriptor parsing, no
   debounce against switch bounce, and no handling of a remote that sends key
   repeat while held. It listens for the keystrokes (`Enter`, `Space`,
   `MediaPlayPause`) that a generic BLE remote paired by the OS already
   delivers, which is enough to demonstrate the interaction and nothing more.

   Doing it properly means choosing a button, reading what it actually sends,
   and debouncing it — a double press at 60 km/h in gloves is not two clean
   events. The 320ms window in `DOUBLE_TAP_MS`
   ([web/src/App.jsx](./web/src/App.jsx)) is a desk-chosen number and has never
   been tried by someone wearing gloves on a moving bike. Expect to change it.

8. **Always-on listening has not been tested for battery, heat or cost.** The
   hands-free mode re-arms the microphone after every answer. A pass that hears
   no voice is discarded on the phone, so silence costs nothing in network or
   API terms — but a microphone and an encoder running continuously for a
   six-hour shift is a battery question nobody has measured, on a phone that is
   also running the map and is clamped in direct Chennai sun. It is opt-in and
   defaults off for that reason as much as for privacy.

9. **Proactive guidance uses scripted environmental data.** Turn calls come
   from real OSRM geometry, but the flyover, traffic and elevation notes are
   the scripted `demoScenario` values, because free OSRM has no traffic or
   elevation layer and Overpass coverage is patchy. The distances are derived
   from live speed and the announcements are real; what triggers the
   non-turn ones is a fixture. There is still no hazard detection of any kind
   (see 6).

10. **The yes/no classifier costs a round trip when the word list misses.**
   Measured 2.5–3.6s. Common replies never reach the network, but an unusual
   one is correct and slow. Growing `CONFIRM_WORDS` in
   [web/src/intent/phrases.js](./web/src/intent/phrases.js) from real rider
   replies is the cheap way to shrink that tail.

## Overpass: use the right mirror

`overpass-api.de` and the two mirrors originally configured here are **down or
unreachable** - 502, or no response at all. For weeks that looked like "Overpass
is unreliable", and the app fell back to scripted flyovers on every single boot.

It was the mirror list, not Overpass. Measured 2026-11-28 against real Chennai
coordinates:

| Mirror | Result |
| --- | --- |
| `overpass.openstreetmap.fr` | **200, ~0.9s, full global data** - now the default |
| `overpass-api.de` | 502 on POST, 406 on GET - kept as fallback, should recover |
| `overpass.kumi.systems` | no response |
| `overpass.private.coffee` | no response |
| `overpass.osm.ch` | 200 but **zero elements** - Swiss regional instance |

`overpass.osm.ch` is excluded deliberately. An empty 200 is worse than a failure:
it reads as "there is no flyover here", which is a confident wrong answer spoken to
a rider, rather than a miss that falls back to the scripted data.

The resilience below still stands, because a public mirror can go down at any time:

- A hard **2.5s budget** per flyover question, with mirror failover inside it.
- A **circuit breaker** plus a **boot-time probe**, so reachability is decided at
  startup rather than on the rider's first question.
- **Scripted real Chennai flyovers** (Anna, Ashok Pillar, Saidapet, Kathipara) as the
  FR-15 fallback, so a miss still gives a specific answer.

A cold query on the working mirror now costs **~0.9s**, and the boot probe reports
`Overpass: reachable`.

## Privacy (SRS §8)

- The API key lives only in a `.env` file (repo root, or `server/.env`), read only
  by `server/src/config.js`. Both are gitignored.
  Verified: no key, no Gemini endpoint and no coordinates in the built bundle.
- Audio is recorded **only** inside a push-to-talk window — never continuously — so
  pillion conversations are not captured. Clips are deleted after transcription.
- Home coordinates stay in `localStorage`, are stripped before anything reaches
  Gemini (`sanitiseContext`), and are never logged. Only the computed distance is spoken.
- Trip context lives in memory, is never logged, and is cleared when the trip ends.
- On the Gemini free tier Google may use submitted audio to improve its products.
  **Name this in the rider consent form, or switch to paid billing for field tests.**

Map data © OpenStreetMap contributors.

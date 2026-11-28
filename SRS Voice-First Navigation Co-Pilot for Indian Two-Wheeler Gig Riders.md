# SRS: Voice-First Navigation Co-Pilot for Indian Two-Wheeler Gig Riders

Nov 27, 2026 ·&#32;

## 1. Introduction

This SRS defines what the hackathon prototype of the rider voice co-pilot must do, using only free speech services.

**Purpose.** Give the team one agreed list of requirements to build, test and demo against.

**Scope.** A mobile-first web app (React + Vite + Tailwind) that simulates a native Android background co-pilot, a thin backend for speech and routing calls, and an off-the-shelf Bluetooth helmet headset as the voice device. A native Android app is out of scope for this version.

**Definitions.**

| Term | Meaning |
| --- | --- |
| STT | Speech-to-text: turning the rider's voice into a transcript |
| TTS | Text-to-speech: speaking the answer back to the rider |
| PTT | Push-to-talk: a button press starts listening |
| HFP | Bluetooth Hands-Free Profile, which carries the helmet mic audio |
| OSRM | Open Source Routing Machine, the free routing service |
| WER | Word error rate: share of words the recognizer gets wrong |
| Code-mixed | Speech mixing English with Hindi, Tamil or Kannada in one sentence |

**References.** The original prototype brief (7-step voice pipeline, 6 tools, fixed Chennai route) is the baseline. Where this SRS differs, this SRS wins.

## 2. Overall description

The product answers short navigation questions by voice for bike-taxi and delivery riders who cannot look at or touch a screen.

**Users.** Rapido, Uber Moto and Ola Bike riders on 8–12 hour urban shifts. Both hands stay on the controls. Many carry a pillion passenger. They speak Indian-accented English or code-mixed Hinglish, Tanglish or Kanglish.

**Operating environment.**

- Android phone (Chrome) in the rider's pocket or a handlebar mount, on mobile data.
- Bluetooth helmet headset with boom or flat mic and open helmet speakers, worn in 75–95 dB traffic and wind noise.
- A Bluetooth push-to-talk button on the left handlebar.
- A laptop running the demo panel for judges.

**Constraints.**

- Only free services and free tiers may be used.
- Browsers cannot run background hotword detection, so the wake word is simulated.
- Free OSRM gives distance, ETA and turns but no traffic or elevation, so those come from a scripted demo scenario.
- The page must be served over HTTPS for mic access.

**Assumptions.**

- Riders accept wearing a ₹2,000–3,000 helmet headset; many already use one for calls.
- Mobile data is available for cloud speech, with on-device fallback when it is not.
- The demo uses the fixed Chennai route: Nungambakkam → T. Nagar → Guindy, home pin Velachery.

## 3. Speech, tool-calling and map APIs

Use Gemini 3.5 Transcribe for speech-to-text and a Gemini Flash-class model in Google AI Studio for tool calls; the tools themselves call OpenStreetMap services from the backend. All of it runs on free tiers at hackathon scale.

| Component | Choice | Free allowance | Notes |
| --- | --- | --- | --- |
| Speech-to-text | [Gemini 3.5 Transcribe](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-transcribe) (`gemini-3.5-transcribe`; `gemini-3.5-transcribe-live` for streaming) | Gemini API free tier with an AI Studio key | 85+ languages, mid-sentence code-switching, custom vocabulary for place names. Its smart formatting removes fillers: test that it does not reword Tanglish |
| Tool calling | Gemini Flash-class model with function calling | Gemini API free tier | The model only picks the tool and its arguments; the backend runs the tool |
| Routing | OSRM (OpenStreetMap data) | Free public demo server | Distance, ETA, turn steps |
| Geocoding | [Nominatim](https://wiki.openstreetmap.org/wiki/Nominatim) | Free; max 1 request/s for the whole app, custom User-Agent, OSM attribution | Place name to coordinates; cache every result |
| Road attributes | Overpass API (OpenStreetMap) | Free public servers | Flyover answers from `bridge` and `layer` tags; coverage varies, so the scripted scenario stays as fallback |
| Backup STT | Web Speech API (Chrome) | Free, no key | Used when Gemini is unreachable or over quota |
| Offline fallback | [Vosk](https://alphacephei.com/vosk/models) small Indian English model | Free, open source | Fixed list of \~30 command phrases only |
| Replies (TTS) | Browser speechSynthesis | Free | en-IN voice; Indian-language voices vary by phone |
| Benchmark only | [Sarvam AI Saaras](https://docs.sarvam.ai/api/getting-started/pricing) | ₹100 free credits | Comparison point for Indian-language accuracy |

**Free-tier caveat.** On the Gemini API free tier, Google may use submitted content to improve its products; paid-tier content is not used. Rider audio sent on the free tier must be named in the consent form (section 8), or field tests switch to paid billing.

**Hybrid intent routing.** The local keyword and phonetic matcher answers first; Gemini function calling handles only transcripts it cannot match, since each model call adds a network round trip. Highway Mode buttons call their tools directly with no model call.

**Decision rule.** Gemini 3.5 Transcribe stays primary if the section 9 benchmark shows it at least matching Web Speech API and Sarvam on rider audio.

## 4. System architecture

The phone records and speaks; the backend holds the API keys and calls Gemini and the OpenStreetMap services.

&#91;embedded content: system architecture · helmet to phone to backend to free services\]

If the backend or Gemini is unreachable, the Listen step switches to the browser's Web Speech API, and to Vosk command mode when the phone is offline.

## 5. Functional requirements

The system must deliver 30 functions across seven areas; 25 are Must for the hackathon demo.

| ID | Requirement | Priority |
| --- | --- | --- |
| **Riding modes** |  |  |
| FR-01 | Show a dark Riding Mode screen with only giant buttons and a speed/mode badge; no logs or text blocks. | Must |
| FR-02 | City Mode (default) shows **Tap to Speak** and **Repeat Last**. | Must |
| FR-03 | Enter Highway Safety Mode above 70 km/h and exit below 60 km/h. | Must |
| FR-04 | Highway mode disables speech input and shows three one-tap buttons: **Next Turn?**, **Flyover / Under?**, **Repeat Last**. | Must |
| **Voice input** |  |  |
| FR-05 | Start listening on Tap to Speak, a handlebar BLE key press, or the simulated wake word (City Mode only). | Must |
| FR-06 | Capture audio from the Bluetooth helmet mic with MediaRecorder and send it to the backend STT proxy. | Must |
| FR-07 | Play a short chime when listening starts, after the Bluetooth audio switch completes. | Must |
| FR-08 | Fall back to Web Speech API when the backend or Gemini is unreachable, and to Vosk command mode when offline. | Should |
| FR-09 | Pass the current route's place names as custom vocabulary in the Gemini 3.5 Transcribe request. | Should |
| **Intent and answers** |  |  |
| FR-10 | Map each transcript to one of the 6 tools using keyword, phonetic and fuzzy matching first, then Gemini function calling for transcripts the matcher cannot resolve. | Must |
| FR-11 | Confirm what was understood: start every answer with a 2–3 word echo naming the request ("Next turn:", "Distance home:"), then the answer, under 15 words in total. If the echo is wrong, the rider says "No" or presses the button to cancel (FR-19). | Must |
| FR-12 | Reply in English for English or code-mixed input; in Hindi, Tamil or Kannada only for single-language input, else fall back to en-IN. | Must |
| FR-13 | Store each successful answer in `lastSpokenText` and reset `consecutiveFailures` to 0. | Must |
| **Tools** |  |  |
| FR-14 | Implement the 6 tools from the brief: next maneuver, route alternatives, trip metadata, distance to home, local time, repeat last. | Must |
| FR-15 | Get distance, ETA and turns from OSRM, coordinates from Nominatim and flyover tags from Overpass; take traffic, elevation and ride status from the scripted `demoScenario`. | Must |
| FR-16 | `repeat_last_utterance()` never overwrites `lastSpokenText`. | Must |
| **Failure handling** |  |  |
| FR-17 | 5 s silence: play a chime and stop. | Must |
| FR-18 | Low confidence (transcriber or intent-match score below a threshold tuned in the section 9 benchmark): increment failures, ask one clarifying question, listen once more. | Must |
| FR-19 | "No" or "Cancel": stop speech at once, say "Okay, ask again", reopen listening. | Must |
| FR-20 | After 2 consecutive failures, stop asking the rider to repeat. Automatically speak the next turn instead, e.g. "Didn't catch that. Next: left turn in 200 meters", then reset consecutiveFailures to 0. The rider needs no screen tap or extra action; pressing the handlebar button again starts a new query. | Must |
| FR-21 | Wrong language is detected on the recorded clip, without asking the rider to repeat. Triggers: Gemini 3.5 Transcribe reports a language other than en-IN or the saved second language; the transcript is in an unexpected script; or no intent matches. Then re-transcribe the same stored clip once with the second language as the language hint, and count a failure only if that also fails. In Web Speech fallback mode, which cannot re-process audio, listen once more in the second language. Confidence alone is not used to detect language, because noise lowers it too. | Should |
| **Alerts and demo panel** |  |  |
| FR-22 | Safety alerts and cancellations interrupt any answer immediately and update `lastSpokenText`. | Must |
| FR-23 | Collapsible demo panel with speed slider, language selector, wake-word toggle, query and failure chips, alert triggers and live telemetry log. | Must |
| FR-24 | Log one structured record per interaction (see section 8) and export it as CSV. | Should |
| **Confirmation, trip context and saved places** |  |  |
| FR-25 | Information requests use implicit confirmation through the FR-11 echo, with no extra question, to stay within the 4 s answer budget. | Must |
| FR-26 | Actions that change something (rerouting, clearing trip context) ask an explicit yes/no question first, e.g. "Faster route saves 6 minutes. Reroute?". Only a clear "Yes" or a button press carries it out; silence or "No" changes nothing. | Must |
| FR-27 | Keep trip context: the last 6 exchanges (transcript, tool called, answer) on the phone, sent with each Gemini call so follow-ups resolve, e.g. "And the second stop?". The local matcher and Repeat Last do not depend on it. | Should |
| FR-28 | Clear trip context automatically when a trip ends or is cancelled, and on a New Trip control in the demo panel. Never keep it after the trip. | Must |
| FR-29 | Saved places: the rider sets Home (plus up to 3 more, e.g. their usual stand) on a setup screen, only while stationary, from the current GPS position or a typed address geocoded once with Nominatim. Coordinates are stored on the phone only. | Must |
| FR-30 | compare\_destination\_to\_home() gives the road distance from the current drop point to Home via OSRM, e.g. "Distance home: 4.2 km by road from the drop", falling back to straight-line (Haversine) distance if OSRM is unavailable. | Must |

## 6. Non-functional requirements

The headline targets are an answer within 4 seconds and correct intent on at least 85% of queries at 60 km/h.

| ID | Area | Requirement | Target |
| --- | --- | --- | --- |
| NFR-01 | Latency | End of rider speech to start of spoken answer | ≤ 2.5 s median, ≤ 4 s at 95th percentile |
| NFR-02 | Latency | Safety alert from trigger to first audio | ≤ 500 ms |
| NFR-03 | Accuracy | Correct intent, stationary | ≥ 95% |
| NFR-04 | Accuracy | Correct intent at \~60 km/h through the helmet mic | ≥ 85% |
| NFR-05 | Accuracy | False wake-word or false trigger rate | ≤ 1 per hour of riding |
| NFR-06 | Safety | No Riding Mode action needs more than one tap; buttons at least 25% of screen width | Pass/fail |
| NFR-07 | Safety | Spoken answers under 15 words; no answer longer than 4 s of audio | Pass/fail |
| NFR-08 | Reliability | App keeps working with STT fallback when mobile data drops for 30 s | Pass/fail |
| NFR-09 | Reliability | OSRM failure falls back to cached route data without a spoken error | Pass/fail |
| NFR-10 | Cost | Total paid spend for development and demo | ₹0 (free credits and tiers only) |
| NFR-11 | Security | No API key in the front-end bundle; all paid APIs called through the backend | Pass/fail |
| NFR-12 | Battery | Phone battery drain from the app over 1 hour of riding | ≤ 10% |
| NFR-13 | Compatibility | Works on Chrome for Android 10+ with any HFP Bluetooth headset | Pass/fail |

## 7. External interfaces

The app talks to three hardware devices and four software services, all through standard browser APIs or the backend.

**Hardware**

| Device | Connection | What the app needs |
| --- | --- | --- |
| Bluetooth helmet headset | HFP (mic) and A2DP/HFP (speakers) | Wideband speech (mSBC) preferred; boom or flat mic with windscreen |
| Handlebar push-to-talk button | BLE keyboard (HID) | Sends a normal key event the page receives as `keydown`; not a camera-shutter remote |
| Android phone | Host | Chrome, GPS, mic permission, mobile data |

**Software services**

| Service | Called from | Interface |
| --- | --- | --- |
| Backend (Node/Express or FastAPI) | Front-end | `POST /stt` (audio in, transcript out), `POST /intent` (transcript + trip context in, spoken reply out), `GET /route` |
| Gemini 3.5 Transcribe | Backend only | Gemini API with the AI Studio key in server environment variables; custom vocabulary from the current route |
| Gemini Flash-class model | Backend only | Function calling with the 6 tool declarations; the model returns a function call, the backend runs it and builds a ≤15-word reply from a template |
| OSRM (`router.project-osrm.org`) | Backend | `/route/v1/driving` with `steps=true` for turns, distance and ETA |
| Nominatim | Backend | `/search` and `/reverse`; ≤1 request/s for the whole app, custom User-Agent, results cached |
| Overpass API | Backend | Ways near the next turn, read for `bridge` and `layer` tags |
| Browser APIs | Front-end | MediaRecorder, Web Speech API, speechSynthesis, Web Audio (chime), Geolocation, keydown |

**User interface**

- **Riding Mode (top half):** dark background, 2–3 buttons, speed and mode badge; nothing else.
- **Demo panel (bottom half):** collapsible, clearly labelled "Developer & Hackathon Demo Panel", holds all simulation controls and the telemetry log.

The public OSRM demo server is for light use only, so the backend caches each route leg and makes at most one request per second.

## 8. Data, logging and privacy

The app logs one record per interaction and records audio only inside push-to-talk windows, with written consent from every test rider.

**Interaction log fields**

| Field | Example | Used for |
| --- | --- | --- |
| `interactionId`, `timestamp` | a1b2, 2026-11-27T10:42:05+05:30 | Joining records |
| `trigger`, `mode` | button, city | Mode and trigger analysis |
| `speedKmh`, `noiseDb` | 42, 84 | Accuracy vs speed and noise |
| `sttEngine`, `recognitionLang` | gemini, ta-IN | Engine comparison |
| `transcript`, `confidence` | flyover melayaa illa keezhayaa, 0.71 | Confidence threshold tuning |
| `matchedTool`, `matchMethod`, `correctIntent` | get\_next\_maneuver\_details, phonetic, true | Intent accuracy (correctIntent marked in review) |
| `failureType`, `consecutiveFailures` | null, 0 | Failure path checks |
| `spokenText`, `replyLang` | Take the flyover on the right in 200 meters, en-IN | Answer length and language |
| `latencyMs` (trigger→listen, speech end→answer, total) | 650, 900, 3650 | NFR-01 |
| `interruptedBy`, `riderFollowUp` | null, repeat | Alert priority and usability |

**Privacy rules**

- Get written consent from each test rider stating what is recorded and why, in line with India's Digital Personal Data Protection Act, 2023.
- Record only during push-to-talk; never continuous audio, so pillion conversations are not captured.
- Identify riders as R01, R02; no names or phone numbers in logs.
- Never log real customer pickup or drop addresses; the demo uses the fixed Chennai route.
- Delete raw audio after transcription and evaluation unless the rider agreed to keep it.
- On the Gemini API free tier, Google may use submitted audio to improve its products; name this in the consent form or use paid billing for field tests. Show OpenStreetMap attribution wherever map data appears.
- Trip context (FR-27) lives in memory on the phone and is deleted when the trip ends or is cancelled; it is never written to the interaction log.
- Saved places (FR-29) stay on the phone; Home coordinates are never logged or sent to Gemini. Only the computed distance is spoken.

## 9. Acceptance criteria and test plan

The prototype is accepted when all Must requirements pass and the field benchmark meets NFR-01, NFR-03 and NFR-04.

1. **Unit and bench tests.** Each of the 30 FRs has a scripted check using the demo panel chips, including all four failure chips and four alert triggers.
2. **Phrase set.** Collect 50–100 real rider phrases across English, Hinglish, Tanglish and pure Tamil; record each through the helmet mic.
3. **STT benchmark.** Run the same clips through Gemini 3.5 Transcribe, Web Speech API and Sarvam. Record word error rate, correct intent and latency per engine and language mix. The winner becomes primary STT.
4. **Field rides.** Ride the fixed Chennai route at stationary, \~30 km/h and \~60 km/h. Log every interaction (section 8) and noise level.
5. **Mode hysteresis test.** Ride stop-start traffic around 60–70 km/h; check the mode does not flicker.
6. **Interrupt test.** Trigger each alert mid-answer; check the answer stops and the alert plays within 500 ms.
7. **Baseline comparison.** Same route with a phone mount; count glances at the screen from a helmet or chest camera. Target: fewer glances with the co-pilot.
8. **Rider feedback.** After each ride, a 1–5 rating for clarity, distraction and usefulness.
9. **Wrong-language test. **Play pure Tamil, Hindi and Kannada clips with English as the active language; check the stored clip is re-transcribed once without the rider repeating, and a failure is counted only when both passes fail.
10. **Confirmation and context test. **Check every answer opens with the correct echo, a reroute waits for "Yes", a follow-up like "And the second stop?" resolves, and trip context is empty after the trip ends.

**Demo-day check:** all Must FRs pass on the demo phone, with Web Speech fallback verified and the OSRM cache warm.

## 10. Risks and open issues

The biggest risk is recognition accuracy in wind noise; every other risk has a cheap fallback.

| Risk | Impact | Fallback |
| --- | --- | --- |
| STT accuracy drops sharply above 50 km/h | Core feature fails at speed | Lower the highway threshold; rely on one-tap buttons |
| Bluetooth audio switch adds \~1 s delay | Misses NFR-01; first word clipped | Chime after switch; keep the mic session open during rides in a later native app |
| Gemini free-tier rate limit hit during the demo | STT and tool routing fail | Automatic switch to Web Speech API and the local matcher |
| Public OSRM server slow or rate-limited | No turn data | Cached route legs for the fixed Chennai route |
| Phone lacks Tamil or Kannada TTS voice | Wrong-language or silent replies | en-IN voice, or Sarvam Bulbul TTS |
| Pillion speech triggers queries | Wrong answers, distraction | Push-to-talk by default; wake word stays simulated |
| Handlebar button not received by the browser | No hands-free trigger | Use a BLE keyboard-type button; on-screen tap as backup |

**Open issues**

- [ ] Confirm whether Gemini 3.5 Transcribe returns a confidence score usable for FR-18 and a detected language code usable for FR-21, or derive one.
- [ ] Decide backend host (free tier) and how the team shares the API key.
- [ ] Confirm which helmet headset the team will buy and whether it supports wideband speech.
- [ ] Decide whether Vosk offline mode is in scope for the hackathon or deferred.

## Sources

- [Gemini 3.5 Transcribe model page](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-transcribe)
- [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing)
- [Nominatim (OpenStreetMap Wiki), usage policy summary](https://wiki.openstreetmap.org/wiki/Nominatim)
- [Sarvam AI: Pricing, Credits & Rate Limits](https://docs.sarvam.ai/api/getting-started/pricing)
- [Google Cloud Speech-to-Text pricing](https://cloud.google.com/speech-to-text/pricing)
- [Vosk model list](https://alphacephei.com/vosk/models)

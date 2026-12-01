# Rider Co-Pilot — mobile

The same app as `web/`, as a real Android app. This folder is a **scaffold**:
the decision record, the shared-code wiring, and the four native drivers the
existing pipelines expect. It has never been built or run — see
"Unverified", at the bottom, before trusting any of it.

## Why React Native

The decision turns on one measurement, not on taste. Counting browser API use
(`window`, `document`, `navigator`, `localStorage`, `import.meta`) across the
web app's logic:

| module | browser APIs |
| --- | --- |
| `intent/localMatcher.js` | 0 |
| `intent/phrases.js` | 0 |
| `sim/guidance.js` | 0 |
| `sim/speedMode.js` | 0 |
| `state/machine.js` | **0** (all 13 textual matches are the word "window" in comments) |
| `state/tripContext.js` | 1 |
| `telemetry/log.js` | 4 |

That is not an accident. The voice rewrite moved every browser call behind two
modules — `voice/listener.js` and `voice/speaker.js` — and both already take
their drivers by injection, because that is how they are tested:

```js
createListener({ recordUtterance, listenOnce, transcribe, speaker, ... })
```

So the port is **write four drivers**, not rewrite the app. The conversation
policy, the whole intent matcher with its four-language phrase table, the
proactive-guidance engine and roughly 300 passing checks all come across
untouched.

### The alternatives, and why not

**Flutter** is the better framework in the abstract — faster, tighter control
of the audio stack. It is Dart, so everything in that table is rewritten from
scratch, along with the tests that make it trustworthy. The thing being
discarded is precisely the part that took the longest to get right.

**Capacitor** (wrap the existing web app) is the least work by a wide margin,
and it keeps the JS. It also keeps the WebView, which means keeping every
problem this project has already fought: `SpeechRecognition` that streams audio
to Google and fails with `network` when it cannot, no reliable background
execution, and Bluetooth HFP routing the WebView does not control. Those are
the bugs the native drivers below exist to delete. Choosing Capacitor is
choosing to keep them.

**Native Kotlin** has the best possible audio and BLE story, and is the right
answer if HFP reliability on cheap handsets turns out to be the whole game. It
discards the JS and is the slowest route to something demonstrable.

Expo is specified as a **dev build** (`expo prebuild` + `expo run:android`),
not Expo Go: every driver below needs a native module, and Expo Go ships a
fixed set that does not include them.

## What the mobile app gets that the web app cannot have

These are the reasons to do this at all — each one is a limitation the web
version cannot fix, not a nicety:

1. **On-device speech recognition.** Android's recogniser works offline. That
   removes the Gemini STT round trip (measured 3.3–4.0 s), the daily free-tier
   quota, and the `network` failure that makes the browser transcriber deaf.
2. **Real Bluetooth HFP control.** `setCommunicationDevice` / audio focus, so
   the helmet mic is selected deliberately rather than hoped for.
3. **The handlebar button.** FR-05 names a BLE key press. A WebView cannot
   reach BLE HID; `react-native-ble-plx` can.
4. **Background operation.** A foreground service keeps the turn loop alive
   with the screen off and the phone in a pocket — which is how a rider
   actually carries it.
5. **Audio focus and ducking**, so an answer interrupts music properly rather
   than fighting it.

## Shared code

`metro.config.js` adds `../web/src` to Metro's `watchFolders`, and
`src/shared.js` re-exports the portable modules from there. One copy, edited
in one place; a fix to the matcher or the guidance engine lands in both apps.

The two modules with browser calls need swaps:

- `telemetry/log.js` — `localStorage` → `expo-sqlite/kv-store` or
  `@react-native-async-storage/async-storage`; the CSV export's
  `document.createElement('a')` → `expo-sharing`.
- `state/tripContext.js` — one reference, trivial.

## The four drivers

Each implements the contract its web counterpart does, so `listener.js` and
`speaker.js` are used unchanged. The contracts:

| driver | contract |
| --- | --- |
| `src/voice/recorder.js` | `recordUtterance(opts) -> {clip, heardVoice, peakDb, stoppedBy}` |
| `src/voice/speech.js` | `listenOnce({lang, signal, continuous, onStart, onPartial}) -> {transcript, ...}` |
| `src/voice/tts.js` | `speak(text, {lang, rate, onEnd})`, `stopSpeaking()`, `canSpeakLang(lang)` |
| `src/voice/chime.js` | `chimeListening/Stopped/Confirm/Alert`, `BT_SWITCH_DELAY_MS` |

**One contract change is required and is flagged in `recorder.js`:** the web
recorder returns a `Blob`, and `api.transcribe` posts it as `FormData`. React
Native has no `Blob` for file uploads — it posts `{ uri, name, type }`
instead. `api.js` needs to accept either shape.

## Running it

```bash
cd mobile
npm install
npx expo prebuild --platform android   # generates android/, needs the Android SDK
npx expo run:android                   # device or emulator
```

Point it at a backend with `EXPO_PUBLIC_API_BASE` (defaults to the Render
deployment or `http://10.0.2.2:8787` for an emulator talking to a server on
the host).

## Unverified

Nothing here has been built or run. There is no Android SDK, no emulator and
no device on the machine this was written on, so:

- the dependency versions in `package.json` are plausible, not resolved
- every native call in the drivers is written from the library's documented
  API, not from a successful run
- the Metro `watchFolders` sharing is the standard arrangement but is
  untested against this repo's layout

Treat the drivers as a specification with code attached. The contracts they
implement *are* verified — they are the ones 78 passing pipeline tests already
exercise against fakes, which is why a driver that satisfies them should drop
straight in.

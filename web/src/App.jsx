/**
 * App shell: Riding Mode on top, demo panel below (SRS section 7).
 *
 * This wires the pieces together - route playback drives position and speed,
 * speed drives the mode hysteresis, and the state machine owns the voice turn.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import RidingMode from './components/RidingMode.jsx';
import RouteMap from './components/RouteMap.jsx';
import DemoPanel from './components/DemoPanel.jsx';
import { createMachine, STATES } from './state/machine.js';
import { MODES, nextMode } from './sim/speedMode.js';
import { startPlayback } from './sim/routePlayback.js';
import { unlockAudio } from './voice/chime.js';
import * as trip from './state/tripContext.js';
import { getHome } from './state/savedPlaces.js';
import { ALERT_TEXT } from './demoChips.js';
import * as api from './api.js';

/**
 * Did this page load come from a route change in the dropdown?
 *
 * Read at MODULE level, which runs exactly once per page load, before React
 * renders anything. That matters because <React.StrictMode> double-invokes
 * render bodies and state initialisers in dev: a read placed in either would
 * find the flag on the first invocation, delete it, and find nothing on the
 * second. Reading it here is immune to how many times the tree renders.
 *
 * The flag is cleared as it is read, so a manual reload afterwards does not
 * inherit a stale intent to scroll.
 */
const WANTED_SCROLL_TO_MAP = (() => {
  try {
    if (sessionStorage.getItem('scrollToMap') === '1') {
      sessionStorage.removeItem('scrollToMap');
      return true;
    }
  } catch { /* storage blocked - no scroll, no crash */ }
  return false;
})();

/**
 * Start-up parameters from the URL, so a demo can be launched straight into
 * the route and position it needs:
 *
 *   ?route=omr            which route (ids come from GET /routes)
 *   ?start=0.6            start 60% along it
 *   ?start=4km            start 4 km along it
 *   ?speed=45             initial speed, so Highway Mode can be the opening shot
 *
 * Unparseable values are ignored rather than throwing - a typo in a URL
 * should not leave a judge looking at a blank screen.
 */
function urlParams() {
  try {
    const q = new URLSearchParams(window.location.search);
    const startRaw = q.get('start');
    let startFrac = null;
    let startM = null;
    if (startRaw) {
      const km = /^([\d.]+)\s*km$/i.exec(startRaw);
      const m = /^([\d.]+)\s*m$/i.exec(startRaw);
      if (km) startM = Number(km[1]) * 1000;
      else if (m) startM = Number(m[1]);
      else if (Number.isFinite(Number(startRaw))) {
        const n = Number(startRaw);
        // A bare number under 1 is a fraction; 1 or more is metres.
        if (n > 0 && n < 1) startFrac = n;
        else startM = n;
      }
    }
    const speed = Number(q.get('speed'));
    return {
      route: q.get('route') || undefined,
      startFrac,
      startM,
      speed: Number.isFinite(speed) && speed > 0 ? Math.min(120, speed) : null,
    };
  } catch {
    return { route: undefined, startFrac: null, startM: null, speed: null };
  }
}
export default function App() {
  const [speedKmh, setSpeedKmh] = useState(() => urlParams().speed ?? 0);
  const [mode, setMode] = useState(MODES.CITY);
  const [state, setState] = useState(STATES.IDLE);
  const [level, setLevel] = useState(0);
  const [transcript, setTranscript] = useState('');
  const [sttEngine, setSttEngine] = useState(null);
  // Test aid, not a rider-facing feature: shows the transcript panel above
  // 70 km/h so STT accuracy can be checked at speed. Persisted so a reload
  // mid-demo does not silently change what the screen shows.
  // Readback confirmation: speak the transcript back and wait for a "yes"
  // before answering. ON by default, as asked.
  //
  /**
   * When to read a question back before answering: 'off', 'unsure' or
   * 'always'. See the confirmMode comment in state/machine.js.
   *
   * 'unsure' is the default and the only setting a rider should be on. The
   * readback adds a full speak-listen round trip, so doing it on EVERY
   * question - which is what 'always' does, and what this used to do - made
   * every turn roughly three times longer and asked for a yes/no even when
   * the match was unambiguous. On 'unsure' it fires only where the local
   * matcher is genuinely in doubt, which is where it buys something: a
   * misheard Tanglish question never gets answered confidently and wrongly.
   *
   * 'always' is kept for demos. The flow cannot otherwise be shown on
   * purpose - you would have to find a phrase the matcher happens to miss.
   */
  const [confirmTranscript, setConfirmTranscript] = useState(() => {
    try {
      const v = localStorage.getItem('confirmTranscript');
      if (v === 'off' || v === 'unsure' || v === 'always') return v;
      // Migrate the old boolean. 'true' meant confirm everything, but that is
      // the behaviour being fixed, so it lands on the new default instead.
      return v === 'false' ? 'off' : 'unsure';
    } catch {
      return 'unsure';
    }
  });
  // Plain-language key to the chimes, colours and badges, shown while each
  // indicator is live. On by default: nobody meeting this for the first time
  // can read a three-tone chime.
  const [explainIndicators, setExplainIndicators] = useState(() => {
    try {
      return localStorage.getItem('explainIndicators') !== 'false';
    } catch {
      return true;
    }
  });
  const [showTranscriptInHighway, setShowTranscriptInHighway] = useState(() => {
    try {
      return localStorage.getItem('showTranscriptInHighway') !== 'false';
    } catch {
      return true; // private mode / blocked storage - default to the demo setting
    }
  });
  const [lastSpokenText, setLastSpokenText] = useState('');
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);
  const [pendingReadback, setPendingReadback] = useState(null);
  const [micBlocked, setMicBlocked] = useState(false);
  // The most recent thing that silently degraded because no key is set, so
  // the UI can explain it AT THE MOMENT IT HAPPENS rather than only in a
  // banner the judge read ten minutes ago.
  const [degraded, setDegraded] = useState(null);
  const [route, setRoute] = useState(null);
  const [routeId, setRouteId] = useState(() => urlParams().route);
  const [routeList, setRouteList] = useState([]);
  // Mirrored from playback for the map and the scrubber. The ref alone is not
  // enough - React has to re-render for the marker to move.
  const [tick, setTick] = useState({ progressM: 0, position: null });
  const [showMap, setShowMap] = useState(() => {
    try { return localStorage.getItem('showMap') !== 'false'; } catch { return true; }
  });
  // Destination-up rather than north-up. Every Chennai demo route runs north
  // to south, so north-up shows the drop below the start. OFF by default: the
  // rotation also turns the street names in the tiles upside down. Stored
  // under a new key so a browser that saved the old "on" default starts
  // north-up too.
  const [flipMap, setFlipMap] = useState(() => {
    try { return localStorage.getItem('mapFlipped') === 'true'; } catch { return false; }
  });
  const mapRef = useRef(null);
  const pbRef = useRef(null);
  const [health, setHealth] = useState(null);
  const [wakeWord, setWakeWord] = useState(false);
  const [languages, setLanguages] = useState({ primary: 'en-IN', secondary: 'ta-IN' });

  // Live values the machine reads fresh each turn. Refs, not state, so the
  // machine never closes over a stale render.
  const progress = useRef({ progressM: 0, progressS: 0, position: null });
  const speedRef = useRef(0);
  const modeRef = useRef(MODES.CITY);
  const langRef = useRef(languages);
  const confirmRef = useRef('unsure');
  const routeIdRef = useRef(undefined);
  const routeRef = useRef(null);
  /**
   * Whether the backend reports a Gemini key. The machine reads this BEFORE
   * opening the microphone, so that a keyless session goes straight to the
   * browser transcriber instead of recording a clip it cannot upload and then
   * quietly listening a second time. null (health not loaded yet) is treated
   * as "available" so the first turn is not downgraded by a slow /health.
   */
  const geminiRef = useRef(true);

  useEffect(() => { speedRef.current = speedKmh; }, [speedKmh]);
  useEffect(() => { modeRef.current = mode; }, [mode]);
  useEffect(() => { langRef.current = languages; }, [languages]);
  useEffect(() => { confirmRef.current = confirmTranscript; }, [confirmTranscript]);
  useEffect(() => { routeIdRef.current = route?.routeId || routeId; }, [route, routeId]);
  useEffect(() => { routeRef.current = route; }, [route]);
  useEffect(() => { geminiRef.current = health ? health.geminiKey !== false : true; }, [health]);

  // --- the route list and backend health, once ----------------------------
  useEffect(() => {
    const ac = new AbortController();
    api.fetchRoutes(ac.signal).then((r) => setRouteList(r.routes || [])).catch(() => setRouteList([]));
    api.health(ac.signal).then(setHealth).catch(() => setHealth(null));
    return () => ac.abort();
  }, []);

  // --- the route itself, refetched whenever the chosen route changes ------
  useEffect(() => {
    const ac = new AbortController();
    setRoute(null); // drop the old geometry so playback cannot run on it
    api.fetchRoute(ac.signal, routeId).then(setRoute).catch(() => setRoute(null));
    return () => ac.abort();
  }, [routeId]);

  // --- FR-03 hysteresis ---------------------------------------------------
  useEffect(() => {
    setMode((m) => nextMode(m, speedKmh));
  }, [speedKmh]);

  // --- scripted playback along the cached route ---------------------------
  useEffect(() => {
    if (!route?.geometry?.length) return undefined;
    // ?start= puts the rider partway along the route. Without this, testing a
    // flyover 8 km in means watching the simulation drive there first, and a
    // judge asking "should I take the flyover" at the start gets an answer
    // about a junction nowhere near one.
    const { startFrac, startM } = urlParams();
    const offsetM = Math.max(0, Math.min(
      route.distanceM,
      startM ?? (startFrac ? startFrac * route.distanceM : 0)
    ));

    const pb = startPlayback({
      geometry: route.geometry,
      totalM: route.distanceM,
      startM: offsetM,
      getSpeedKmh: () => speedRef.current,
      onTick: (t) => {
        progress.current = t;
        setTick({ progressM: t.progressM, position: t.position });
      },
    });
    pbRef.current = pb;
    return () => { pb.stop(); pbRef.current = null; };
  }, [route]);

  // --- the machine --------------------------------------------------------
  const machine = useMemo(
    () =>
      createMachine({
        getContext: () => ({
          position: progress.current.position,
          progressM: progress.current.progressM,
          progressS: progress.current.progressS,
          routeCoords: undefined, // server uses the fixed demo route
          drop: routeRef.current?.scenario?.drop,
          home: getHome(), // never logged, never sent to Gemini
          // Which route the rider is actually on. Without it the backend
          // answers about the default route while the map shows another.
          routeId: routeIdRef.current,
          speedKmh: Math.round(speedRef.current),
          mode: modeRef.current,
        }),
        getVocabulary: () => routeRef.current?.vocabulary || [],
        getLanguages: () => langRef.current,
        getConfirmTranscript: () => confirmRef.current,
        getGeminiAvailable: () => geminiRef.current,
        onState: setState,
        onLevel: setLevel,
        onTranscript: (t, meta) => {
          setTranscript(t);
          setSttEngine(meta?.engine || null);
        },
        onError: (m) => { if (/permission|allowed|denied/i.test(m)) setMicBlocked(true); },
        onDegraded: (d) => setDegraded(d),
      }),
    []
  );

  // Mirror machine internals into the panel after every state settle.
  useEffect(() => {
    setLastSpokenText(machine.lastSpokenText);
    setConsecutiveFailures(machine.consecutiveFailures);
    setPendingReadback(machine.pendingReadback);
  }, [state, machine]);

  useEffect(() => {
    try {
      localStorage.setItem('showTranscriptInHighway', String(showTranscriptInHighway));
    } catch { /* storage blocked - the toggle still works for this session */ }
  }, [showTranscriptInHighway]);

  useEffect(() => {
    try {
      localStorage.setItem('confirmTranscript', String(confirmTranscript));
    } catch { /* storage blocked - the toggle still works for this session */ }
  }, [confirmTranscript]);

  useEffect(() => {
    try {
      localStorage.setItem('explainIndicators', String(explainIndicators));
    } catch { /* storage blocked - the toggle still works for this session */ }
  }, [explainIndicators]);

  useEffect(() => {
    try { localStorage.setItem('showMap', String(showMap)); } catch { /* blocked */ }
  }, [showMap]);

  useEffect(() => {
    try { localStorage.setItem('mapFlipped', String(flipMap)); } catch { /* blocked */ }
  }, [flipMap]);

  // Changing route reloads the page, which would otherwise dump the presenter
  // back at the top mid-demo. Remember that a route change caused the reload
  // and scroll back to the map once it is on screen.
  //
  // The intent is held in a ref, NOT re-read from sessionStorage on every run.
  // This effect depends on `route`, so it runs twice: once at mount with route
  // still null, and again when the fetch resolves. Reading and deleting the
  // flag inside the effect meant the first run consumed it and armed a timer,
  // and the second run's cleanup then cancelled that timer and found no flag
  // left to re-arm from. The scroll therefore only happened when the route
  // fetch took longer than the timer - which it never does against a warm
  // cache, so in `npm run dev` it never happened at all.
  // WANTED_SCROLL_TO_MAP is defined at module scope, above the component, and
  // is read once per page load. See the comment there for why.
  const scrolledRef = useRef(false);

  useEffect(() => {
    // Wait for the route: until it arrives the map is a "Loading route..."
    // placeholder, and scrolling to it lands on nothing worth seeing.
    if (!WANTED_SCROLL_TO_MAP || scrolledRef.current || !showMap || !route) return undefined;
    const t = setTimeout(() => {
      mapRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      // Mark it done only once the scroll has actually been issued, so the
      // StrictMode remount in dev re-arms it rather than swallowing it.
      scrolledRef.current = true;
    }, 120);
    return () => clearTimeout(t);
  }, [route, showMap]);

  // Clear the previous turn's transcript the moment a new one opens, so the
  // rider never reads a stale question under a live Listening label.
  useEffect(() => {
    // ...but NOT while a readback is live. Listening then means "waiting for
    // your yes", and blanking the question at that moment removes the one
    // thing the rider is being asked to check.
    if (state === STATES.LISTENING && !machine.pendingReadback) {
      setDegraded(null);
      setTranscript('');
      setSttEngine(null);
    }
  }, [state, machine]);

  // --- FR-05: handlebar BLE button arrives as a plain keydown -------------
  useEffect(() => {
    const onKey = (e) => {
      // A BLE HID button typically sends Enter, Space or a media key.
      if (['Enter', ' ', 'Space', 'MediaPlayPause'].includes(e.key)) {
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
        e.preventDefault();
        if (modeRef.current === MODES.CITY) machine.start({ trigger: 'ble_button' });
      }
      if (e.key === 'Escape') machine.cancel(); // FR-19
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [machine]);

  // --- handlers -----------------------------------------------------------
  const handleSpeak = useCallback(() => {
    unlockAudio(); // first gesture: make the chime audible later
    setMicBlocked(false);
    machine.start({ trigger: 'tap' });
  }, [machine]);

  const handleRepeat = useCallback(() => {
    unlockAudio();
    machine.runTool('repeat_last_utterance', {}, { matchMethod: 'button' });
  }, [machine]);

  // FR-04: Highway buttons call their tools directly - no STT, no model call.
  const handleNextTurn = useCallback(() => {
    unlockAudio();
    machine.runTool('get_next_maneuver_details', { aspect: 'turn' }, { matchMethod: 'button' });
  }, [machine]);

  const handleFlyover = useCallback(() => {
    unlockAudio();
    machine.runTool('get_next_maneuver_details', { aspect: 'flyover' }, { matchMethod: 'button' });
  }, [machine]);

  /** A demo chip plays the role of a transcript that already came back. */
  const handleQuery = useCallback((text) => {
    unlockAudio();
    setTranscript(text);
    machine.resolveText(text);
  }, [machine]);

  const handleAlert = useCallback((key) => {
    unlockAudio();
    machine.interrupt(ALERT_TEXT[key] || 'Careful.');
  }, [machine]);

  const handleNewTrip = useCallback(() => {
    machine.endTrip();
    trip.clearContext();
    setTranscript('');
    setLastSpokenText('');
  }, [machine]);

  const handleGeocode = useCallback((address) => api.geocode(address), []);

  // The next maneuver ahead of the rider, for the map marker. Walking the
  // steps each render is cheap (24-28 of them) and always correct, which a
  // cached index would not be after a seek.
  const nextStep = useMemo(() => {
    if (!route?.steps?.length) return null;
    let acc = 0;
    for (const st of route.steps) {
      acc += st.distanceM || 0;
      if (acc > tick.progressM) return st;
    }
    return route.steps[route.steps.length - 1];
  }, [route, tick.progressM]);

  return (
    <main className="mx-auto flex min-h-full max-w-xl flex-col">
      {/* The app is designed to run with no API key at all, so say so plainly
          rather than letting a judge wonder why speech is behaving oddly.
          Only shown once health has actually loaded and reported false - an
          unreachable backend is a different problem with a different fix. */}
      {health && health.geminiKey === false ? (
        <div className="mx-4 mt-3 rounded-xl border border-amber-700 bg-amber-950/50 px-3 py-2">
          <p className="text-sm font-semibold text-amber-200">
            Gemini API key not set &mdash; running in fallback mode
          </p>
          <p className="mt-0.5 text-xs leading-snug text-amber-200/80">
            Speech recognition uses the browser instead of Gemini, and unusual phrasings
            are not escalated to the model. Everything else works: tap to speak, all six
            answers, routing, the map and the Highway Mode buttons. Add
            <code className="mx-1 text-amber-100">GEMINI_API_KEY</code> to
            <code className="mx-1 text-amber-100">server/.env</code> to enable both.
          </p>
        </div>
      ) : null}
      <RidingMode
        mode={mode}
        speedKmh={speedKmh}
        state={state}
        level={level}
        micBlocked={micBlocked}
        transcript={transcript}
        lastSpokenText={lastSpokenText}
        sttEngine={sttEngine}
        showTranscriptInHighway={showTranscriptInHighway}
        explainIndicators={explainIndicators}
        degraded={degraded}
        pendingReadback={pendingReadback}
        onConfirmReadback={() => machine.answerReadback(true)}
        onRejectReadback={() => machine.answerReadback(false)}
        onSpeak={handleSpeak}
        onRepeat={handleRepeat}
        onNextTurn={handleNextTurn}
        onFlyover={handleFlyover}
      />

      {showMap ? (
        <div className="px-4 pb-2" ref={mapRef}>
          <RouteMap
            flip={flipMap}
            route={route}
            position={tick.position}
            progressM={tick.progressM}
            nextStep={nextStep}
            speaking={state === STATES.ANSWERING}
          />
          <p className="mt-1 text-[11px] text-zinc-500">
            For the audience, not the rider. The blue marker is the next turn; it
            pulses while the app speaks about it.
          </p>
        </div>
      ) : null}

      <div className="flex-1" />

      <DemoPanel
        speedKmh={speedKmh}
        onSpeed={setSpeedKmh}
        languages={languages}
        onLanguages={setLanguages}
        progressM={tick.progressM}
        onSeek={(m) => {
          pbRef.current?.seek(m);
          // Reflect it immediately; the next tick is up to 500ms away and a
          // scrubber that lags its own drag feels broken.
          setTick((t) => ({ ...t, progressM: m }));
        }}
        showMap={showMap}
        onShowMap={setShowMap}
        flipMap={flipMap}
        onFlipMap={setFlipMap}
        routeList={routeList}
        routeId={routeId || routeList[0]?.id}
        route={route}
        onRouteId={(id) => {
          // Reload rather than swap in place: ?start= is read at playback
          // start, and the machine, trip context and telemetry are all keyed
          // to the current route. A clean reload is honest about that.
          try { sessionStorage.setItem('scrollToMap', '1'); } catch { /* blocked */ }
          const q = new URLSearchParams(window.location.search);
          q.set('route', id);
          window.location.search = q.toString();
        }}
        wakeWord={wakeWord}
        showTranscriptInHighway={showTranscriptInHighway}
        onShowTranscriptInHighway={setShowTranscriptInHighway}
        confirmTranscript={confirmTranscript}
        onConfirmTranscript={setConfirmTranscript}
        explainIndicators={explainIndicators}
        onExplainIndicators={setExplainIndicators}
        onWakeWord={setWakeWord}
        onQuery={handleQuery}
        onForceFailure={(t) => machine._forceFailure(t)}
        onAlert={handleAlert}
        onNewTrip={handleNewTrip}
        onGeocode={handleGeocode}
        state={state}
        lastSpokenText={lastSpokenText}
        consecutiveFailures={consecutiveFailures}
        transcript={transcript}
        health={health}
      />
    </main>
  );
}

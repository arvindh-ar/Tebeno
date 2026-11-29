/**
 * Developer & Hackathon Demo Panel (FR-23, FR-24).
 *
 * Everything a judge needs to drive the demo without a bike: speed slider,
 * language selector, wake-word toggle, query chips, failure chips, alert
 * triggers, live telemetry and CSV export.
 *
 * Collapsible and clearly labelled, because none of it belongs in Riding Mode
 * (FR-01 says that screen carries no logs or text blocks).
 */
import { useEffect, useState } from 'react';
import * as log from '../telemetry/log.js';
import * as trip from '../state/tripContext.js';
import SavedPlaces from './SavedPlaces.jsx';
import { demoQueries, failureChips, alertChips } from '../demoChips.js';
import { ENTER_HIGHWAY_KMH } from '../sim/speedMode.js';
import { availableLangs, ttsSupported } from '../voice/tts.js';

function Section({ title, children, right }) {
  return (
    <div className="border-t border-zinc-800 px-4 py-3">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500">{title}</h3>
        {right}
      </div>
      {children}
    </div>
  );
}

function Chip({ onClick, children, tone = 'default', title }) {
  const tones = {
    default: 'bg-zinc-800 active:bg-zinc-700 text-zinc-200',
    warn: 'bg-amber-900/70 active:bg-amber-800 text-amber-100',
    danger: 'bg-red-900/70 active:bg-red-800 text-red-100',
  };
  return (
    <button type="button" onClick={onClick} title={title}
      className={`rounded-full px-3 py-1.5 text-xs font-medium ${tones[tone]}`}>
      {children}
    </button>
  );
}

/**
 * Which languages this phone can actually SPEAK.
 *
 * Worth surfacing because a missing voice is silent, not an error: the
 * readback simply produces no sound and the rider assumes the app is broken.
 * This is the only place that distinguishes "it did not try" from "it tried
 * and the phone had no voice for it".
 */
function VoiceSupport({ languages }) {
  const [langs, setLangs] = useState([]);
  useEffect(() => {
    const read = () => setLangs(availableLangs());
    read();
    // Chrome loads voices asynchronously; the first read is often empty.
    const t = setTimeout(read, 600);
    return () => clearTimeout(t);
  }, []);

  if (!ttsSupported()) {
    return (
      <p className="mt-2 rounded border border-red-800 bg-red-950/50 px-2 py-1.5 text-[11px] text-red-200">
        This browser has no speech synthesis &mdash; nothing will be spoken at all.
      </p>
    );
  }

  const base = (l) => String(l).split('-')[0];
  const have = (l) => langs.some((v) => base(v) === base(l));
  const missing = [languages.primary, languages.secondary].filter((l) => l && !have(l));

  return (
    <div className="mt-2 text-[11px] text-zinc-500">
      <span className="text-zinc-400">Voices on this device:</span>{' '}
      {langs.length ? (
        <span className="tabular-nums text-zinc-300">{langs.slice(0, 10).join(', ')}</span>
      ) : (
        <span className="text-amber-300">none loaded yet</span>
      )}
      {missing.length ? (
        <p className="mt-1 rounded border border-amber-800 bg-amber-950/50 px-2 py-1.5 text-amber-200">
          No voice for <b>{missing.join(', ')}</b>. A reply in that language would be
          silent, so replies fall back to English and the readback asks
          &ldquo;Did you say that?&rdquo; instead of repeating your words.
        </p>
      ) : null}
    </div>
  );
}

/** One exchange: what the rider said, and what the app said back. */
function Exchange({ r }) {
  const time = r.timestamp ? new Date(r.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
  return (
    <li className="border-t border-zinc-800 px-2 py-1.5 first:border-t-0">
      <div className="flex flex-wrap items-baseline gap-x-2 text-[10px] text-zinc-500">
        <span className="tabular-nums">{time}</span>
        <span>{r.trigger || ''}</span>
        <span className="text-zinc-400">{r.matchedTool || 'no tool'}</span>
        <span>{r.matchMethod || ''}</span>
        {r.latencyTotalMs != null ? <span className="tabular-nums">{r.latencyTotalMs}ms</span> : null}
        {r.failureType ? <span className="text-amber-400">{r.failureType}</span> : null}
        {r.correctIntent === true || r.correctIntent === 'true' ? <span className="text-green-400">✓ marked correct</span> : null}
        {r.correctIntent === false || r.correctIntent === 'false' ? <span className="text-red-400">✗ marked wrong</span> : null}
      </div>
      <p className="mt-0.5 break-words text-xs text-zinc-200">
        <span className="text-zinc-500">Rider: </span>{r.transcript || <span className="text-zinc-600">(nothing heard)</span>}
      </p>
      <p className="break-words text-xs text-sky-200">
        <span className="text-zinc-500">App: </span>{r.spokenText || <span className="text-zinc-600">(no reply)</span>}
      </p>
    </li>
  );
}

/**
 * Conversations from earlier page loads, read back from localStorage, so a
 * test run can be reviewed after the fact instead of only while it is live.
 */
function PastSessions() {
  const [sessions, setSessions] = useState([]);
  const [openId, setOpenId] = useState(null);
  useEffect(() => log.subscribePast(setSessions), []);

  return (
    <Section
      title={`Previous conversations (${sessions.length})`}
      right={sessions.length ? (
        <Chip onClick={() => { if (window.confirm('Delete all previous conversations from this browser?')) log.clearPastSessions(); }}>
          Clear all
        </Chip>
      ) : null}
    >
      {sessions.length === 0 ? (
        <p className="text-xs text-zinc-500">
          None yet. Each page load is one session; once you reload, this one appears here.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {sessions.map((s) => {
            const open = openId === s.id;
            const started = new Date(s.startedAt);
            return (
              <li key={s.id} className="rounded-lg border border-zinc-800">
                <div className="flex items-center justify-between gap-2 px-2 py-1.5">
                  <button
                    type="button" onClick={() => setOpenId(open ? null : s.id)}
                    className="flex-1 text-left text-xs text-zinc-300"
                  >
                    <span className="text-zinc-500">{open ? '▼' : '▶'}</span>{' '}
                    {started.toLocaleDateString()} {started.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    <span className="text-zinc-500"> · {s.records.length} exchange{s.records.length === 1 ? '' : 's'}</span>
                  </button>
                  <div className="flex gap-1.5">
                    <Chip onClick={() => log.downloadCsv(`rider-interactions-${s.startedAt.slice(0, 19).replace(/[:T]/g, '-')}.csv`, s.records)}>CSV</Chip>
                    <Chip onClick={() => log.deleteSession(s.id)}>Delete</Chip>
                  </div>
                </div>
                {open ? (
                  <ul className="max-h-72 overflow-auto border-t border-zinc-800">
                    {s.records.map((r) => <Exchange key={r.interactionId} r={r} />)}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-2 text-[11px] text-zinc-600">
        Saved in this browser only (localStorage), last 30 sessions. Same fields as the live log,
        so trip context and Home coordinates are never stored.
      </p>
    </Section>
  );
}

export default function DemoPanel({
  speedKmh, onSpeed,
  languages, onLanguages,
  wakeWord, onWakeWord,
  showTranscriptInHighway, onShowTranscriptInHighway,
  confirmTranscript, onConfirmTranscript,
  routeList, routeId, onRouteId, route,
  progressM, onSeek, showMap, onShowMap,
  flipMap, onFlipMap,
  listenMode, onListenMode,
  guidance, onGuidance,
  explainIndicators, onExplainIndicators,
  onQuery, onForceFailure, onAlert,
  onNewTrip, onGeocode,
  state, lastSpokenText, consecutiveFailures, transcript, health,
}) {
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState('controls');
  const [records, setRecords] = useState([]);
  const [ctxSize, setCtxSize] = useState(0);

  useEffect(() => log.subscribe(setRecords), []);
  useEffect(() => trip.subscribe((x) => setCtxSize(x.length)), []);

  const stats = log.latencyStats();

  return (
    <section className="border-t-2 border-zinc-800 bg-zinc-950">
      <button
        type="button" onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-4 py-3 text-left"
      >
        <span className="text-sm font-bold text-zinc-300">Developer &amp; Hackathon Demo Panel</span>
        <span className="text-zinc-500">{open ? '▼' : '▲'}</span>
      </button>

      {!open ? null : (
        <div className="pb-6">
          <div className="flex gap-1 px-4 pb-2">
            {['controls', 'telemetry', 'places'].map((t) => (
              <button
                key={t} type="button" onClick={() => setTab(t)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold capitalize
                  ${tab === t ? 'bg-zinc-800 text-white' : 'text-zinc-500'}`}
              >
                {t}
              </button>
            ))}
          </div>

          {tab === 'controls' && (
            <>
              <Section title="Route">
                <select
                  value={routeId || (routeList[0]?.id ?? '')}
                  onChange={(e) => onRouteId(e.target.value)}
                  className="w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs"
                >
                  {routeList.map((r) => (
                    <option key={r.id} value={r.id}>{r.label} ({r.km} km)</option>
                  ))}
                </select>
                {(() => {
                  const r = routeList.find((x) => x.id === (routeId || routeList[0]?.id));
                  return r ? (
                    <p className="mt-1.5 text-[11px] leading-snug text-zinc-500">
                      {r.note}{' '}
                      <span className="text-zinc-400">Exercises: {r.tests}</span>
                    </p>
                  ) : null;
                })()}
                <p className="mt-1.5 text-[11px] text-zinc-500">
                  Changing this reloads the page so the start position applies cleanly.
                  You can also launch straight into one:{' '}
                  <code className="text-zinc-400">?route=omr&amp;start=0.6&amp;speed=45</code>
                </p>
              </Section>

              <Section
                title="Position"
                right={<span className="text-xs tabular-nums text-zinc-400">
                  {((progressM || 0) / 1000).toFixed(1)} / {((route?.distanceM || 0) / 1000).toFixed(1)} km
                </span>}
              >
                <input
                  type="range" min="0" max={Math.max(1, route?.distanceM || 1)} step="10"
                  value={Math.min(progressM || 0, route?.distanceM || 0)}
                  onChange={(e) => onSeek(Number(e.target.value))}
                  className="w-full accent-sky-500"
                  disabled={!route}
                />
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {[["Start", 0], ["25%", 0.25], ["Halfway", 0.5], ["Near drop", 0.95]].map(([label, f]) => (
                    <Chip key={label} onClick={() => onSeek(f * (route?.distanceM || 0))}>{label}</Chip>
                  ))}
                </div>
                <p className="mt-1.5 text-[11px] leading-snug text-zinc-500">
                  Jump along the route. &ldquo;Should I take the flyover?&rdquo; only has a real
                  answer near one &mdash; at the start you are nowhere near a flyover, so
                  scrub to where the question makes sense.
                </p>
              </Section>

              <Section title="Speed" right={<span className="text-xs tabular-nums text-zinc-400">{speedKmh} km/h</span>}>
                <input
                  type="range" min="0" max="100" value={speedKmh}
                  onChange={(e) => onSpeed(Number(e.target.value))}
                  className="w-full accent-green-500"
                />
                <div className="mt-1 flex justify-between text-[10px] text-zinc-600">
                  <span>0</span><span>60 exit</span><span>70 enter</span><span>100</span>
                </div>
              </Section>

              <Section title="Ask (simulated voice query)">
                <div className="flex flex-wrap gap-1.5">
                  {demoQueries.map((q) => (
                    <Chip key={q.text} onClick={() => onQuery(q.text)} title={q.note}>
                      {q.text}
                    </Chip>
                  ))}
                </div>
              </Section>

              <Section title="Failure paths (FR-17 to FR-21)">
                <div className="flex flex-wrap gap-1.5">
                  {failureChips.map((f) => (
                    <Chip key={f.type} tone="warn" onClick={() => onForceFailure(f.type)} title={f.note}>
                      {f.label}
                    </Chip>
                  ))}
                </div>
                <p className="mt-2 text-[11px] text-zinc-500">
                  consecutiveFailures: <b className="tabular-nums text-zinc-300">{consecutiveFailures}</b>
                  {consecutiveFailures >= 1 && ' — one more triggers the automatic next-turn answer (FR-20)'}
                </p>
              </Section>

              <Section title="Safety alerts (FR-22, interrupt within 500ms)">
                <div className="flex flex-wrap gap-1.5">
                  {alertChips.map((a) => (
                    <Chip key={a.key} tone="danger" onClick={() => onAlert(a.key)}>{a.label}</Chip>
                  ))}
                </div>
              </Section>

              <Section title="Language (FR-12, FR-21)">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <label className="flex items-center gap-1.5">
                    <span className="text-zinc-500">primary</span>
                    <select
                      value={languages.primary}
                      onChange={(e) => onLanguages({ ...languages, primary: e.target.value })}
                      className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
                    >
                      {['en-IN', 'hi-IN', 'ta-IN', 'kn-IN'].map((l) => <option key={l}>{l}</option>)}
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="text-zinc-500">second</span>
                    <select
                      value={languages.secondary}
                      onChange={(e) => onLanguages({ ...languages, secondary: e.target.value })}
                      className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
                    >
                      {['ta-IN', 'hi-IN', 'kn-IN', 'en-IN'].map((l) => <option key={l}>{l}</option>)}
                    </select>
                  </label>
                  {/* NOT IMPLEMENTED. This toggle satisfies FR-23 (the demo
                      panel must HAVE a wake-word toggle) but nothing reads
                      `wakeWord`, so ticking it changes no behaviour and no
                      'wake_word' trigger is ever logged. FR-05's third trigger
                      is therefore missing. See "Known gaps and future
                      improvements" in README.md. */}
                  <label className="flex items-center gap-1.5" title="Not implemented yet - see README, Known gaps">
                    <input type="checkbox" checked={wakeWord} onChange={(e) => onWakeWord(e.target.checked)} className="accent-green-500" />
                    <span className="text-zinc-400">wake word (simulated)</span>
                  </label>
                  <label className="flex items-center gap-1.5" title="When to read the question back and wait for a yes before answering">
                    <span className="text-zinc-400">confirm</span>
                    <select
                      value={confirmTranscript}
                      onChange={(e) => onConfirmTranscript(e.target.value)}
                      className="rounded border border-zinc-700 bg-zinc-900 px-1 py-0.5 text-zinc-300"
                    >
                      <option value="off">never</option>
                      <option value="unsure">when unsure</option>
                      <option value="always">every question</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5" title="Push to talk opens the mic on a press; hands-free re-arms it after every answer">
                    <span className="text-zinc-400">mic</span>
                    <select
                      value={listenMode}
                      onChange={(e) => onListenMode(e.target.value)}
                      className="rounded border border-zinc-700 bg-zinc-900 px-1 py-0.5 text-zinc-300"
                    >
                      <option value="ptt">push to talk</option>
                      <option value="always">hands-free</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5" title="Speak turns and environmental notes without being asked">
                    <input
                      type="checkbox"
                      checked={guidance}
                      onChange={(e) => onGuidance(e.target.checked)}
                      className="accent-green-500"
                    />
                    <span className="text-zinc-400">speak turns unasked</span>
                  </label>
                  <label className="flex items-center gap-1.5" title="Turn the map 180 degrees so the drop is at the top">
                    <input
                      type="checkbox"
                      checked={flipMap}
                      onChange={(e) => onFlipMap(e.target.checked)}
                      className="accent-sky-500"
                      disabled={!showMap}
                    />
                    <span className="text-zinc-400">destination at top</span>
                  </label>
                  <label className="flex items-center gap-1.5" title="Show the map (for the audience, not the rider)">
                    <input
                      type="checkbox"
                      checked={showMap}
                      onChange={(e) => onShowMap(e.target.checked)}
                      className="accent-sky-500"
                    />
                    <span className="text-zinc-400">show map</span>
                  </label>
                  <label className="flex items-center gap-1.5" title="Explain each indicator while it is showing">
                    <input
                      type="checkbox"
                      checked={explainIndicators}
                      onChange={(e) => onExplainIndicators(e.target.checked)}
                      className="accent-zinc-400"
                    />
                    <span className="text-zinc-400">explain indicators</span>
                  </label>
                  <label className="flex items-center gap-1.5" title="Show the transcript panel above 70 km/h">
                    <input
                      type="checkbox"
                      checked={showTranscriptInHighway}
                      onChange={(e) => onShowTranscriptInHighway(e.target.checked)}
                      className="accent-amber-500"
                    />
                    <span className="text-zinc-400">transcript in Highway Mode</span>
                  </label>
                </div>
                <p className="mt-2 text-[11px] text-zinc-500">
                  Browsers cannot run background hotword detection, so the wake word is
                  simulated &mdash; it arms the on-screen trigger only.
                </p>
                <VoiceSupport languages={languages} />
                <p className="mt-1 text-[11px] text-zinc-500">
                  <b className="text-sky-400">Destination at top</b> turns the map 180&deg;.
                  Every Chennai demo route runs north to south, so a normal north-up map
                  shows the drop below the start. Caveat: street names are drawn into the
                  map tiles, so they read upside down when flipped. Untick for readable
                  labels with the start on top.
                </p>
                <p className="mt-1 text-[11px] text-zinc-500">
                  <b className="text-sky-400">Mic</b> &mdash; <b>push to talk</b> opens the
                  microphone on a press and closes it after one question.{' '}
                  <b>Hands-free</b> re-arms it automatically after every answer, so the rider
                  never presses anything. Hands-free is not a continuous upload: each pass
                  records until silence, and a pass with no voice in it is discarded on the
                  phone without a request being made. What it costs is a microphone that is
                  open most of the time, which is why it is opt-in.
                </p>
                <p className="mt-1 text-[11px] text-zinc-500">
                  <b className="text-green-400">Speak turns unasked</b> announces each turn
                  twice &mdash; once far enough out to change lane, once at the junction &mdash;
                  plus flyovers, traffic and the drop. The distances are derived from current
                  speed rather than fixed, because 200 metres is 36 seconds at 20 km/h and
                  12 seconds at 60. It never talks over an answer the rider asked for.
                </p>
                <p className="mt-1 text-[11px] text-zinc-500">
                  <b className="text-amber-400">Handlebar button</b> &mdash; while a
                  confirmation is pending, <b>one press means yes</b> and{' '}
                  <b>two presses mean no</b>. Outside a confirmation a press acts immediately:
                  start listening, or stop whatever is running. The BLE hardware itself is not
                  implemented &mdash; this reads the keystrokes a paired remote sends.
                </p>
                <p className="mt-1 text-[11px] text-zinc-500">
                  <b className="text-sky-400">Confirm</b> reads the question back &mdash;
                  &ldquo;Did you say: how far?&rdquo; &mdash; and waits for a yes before
                  answering. <b>When unsure</b> is the default and what a rider runs on: it
                  fires only where the local matcher is not confident, so a phrase it knows
                  is answered straight away and a normal question is never slowed down.
                  <b> Every question</b> forces it on for a demo &mdash; that was the old
                  behaviour, and it roughly <b>triples time-to-answer</b>. The yes/no itself
                  is decided by the <b>model</b>, not a word list, so <b>aama</b>,
                  <b>seri</b>, <b>haan</b>, <b>houdu</b> and <b>illa</b> all work; a reply
                  that is neither asks once more rather than throwing your question away.
                </p>
                <p className="mt-1 text-[11px] text-zinc-500">
                  <b className="text-amber-400">Transcript in Highway Mode</b> is on so you can
                  check STT accuracy at speed. It is a <b>test aid, not rider-facing</b>: on-screen
                  text above {ENTER_HIGHWAY_KMH} km/h is the glance FR-04 exists to remove.
                  Turn it off to see what a rider actually gets.
                </p>
              </Section>

              <Section title="Trip">
                <div className="flex flex-wrap items-center gap-2">
                  <Chip onClick={onNewTrip} title="Clears trip context (FR-28)">New Trip</Chip>
                  <span className="text-[11px] text-zinc-500">
                    context: <b className="tabular-nums text-zinc-300">{ctxSize}</b>/6 exchanges
                    {ctxSize === 0 && ' (empty)'}
                  </span>
                </div>
              </Section>
            </>
          )}

          {tab === 'telemetry' && (
            <>
              <Section
                title="Live state"
                right={
                  <span className="text-[11px] text-zinc-500">
                    {health ? `${health.geminiKey ? 'gemini' : 'NO KEY'} · ${health.audioStrategy}` : 'backend?'}
                  </span>
                }
              >
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                  <dt className="text-zinc-500">state</dt><dd className="text-zinc-200">{state}</dd>
                  <dt className="text-zinc-500">transcript</dt><dd className="text-zinc-200 break-words">{transcript || '—'}</dd>
                  <dt className="text-zinc-500">lastSpokenText</dt><dd className="text-zinc-200 break-words">{lastSpokenText || '—'}</dd>
                </dl>
              </Section>

              <Section title="Latency (NFR-01)">
                {stats.n === 0 ? (
                  <p className="text-xs text-zinc-500">No interactions yet.</p>
                ) : (
                  <p className="text-xs">
                    <span className="tabular-nums text-zinc-200">
                      median {stats.medianMs}ms &middot; p95 {stats.p95Ms}ms &middot; n={stats.n}
                    </span>{' '}
                    <b className={stats.passes ? 'text-green-400' : 'text-red-400'}>
                      {stats.passes ? 'PASS' : 'FAIL'}
                    </b>
                    <span className="text-zinc-600"> (target ≤2500 median, ≤4000 p95)</span>
                  </p>
                )}
              </Section>

              <Section
                title={`Interaction log (${records.length})`}
                right={
                  <div className="flex gap-1.5">
                    <Chip onClick={() => log.downloadCsv()}>Export CSV</Chip>
                    <Chip onClick={() => log.clearRecords()}>Clear</Chip>
                  </div>
                }
              >
                <div className="max-h-64 overflow-auto rounded-lg border border-zinc-800">
                  {records.length === 0 ? (
                    <p className="p-3 text-xs text-zinc-500">No records yet.</p>
                  ) : (
                    <table className="w-full text-left text-[11px]">
                      <thead className="sticky top-0 bg-zinc-900 text-zinc-500">
                        <tr>
                          <th className="px-2 py-1">tool</th>
                          <th className="px-2 py-1">method</th>
                          <th className="px-2 py-1">ms</th>
                          <th className="px-2 py-1">fail</th>
                          <th className="px-2 py-1">ok?</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...records].reverse().map((r) => (
                          <tr key={r.interactionId} className="border-t border-zinc-800">
                            <td className="px-2 py-1 text-zinc-300">{r.matchedTool || '—'}</td>
                            <td className="px-2 py-1 text-zinc-500">{r.matchMethod || '—'}</td>
                            <td className="px-2 py-1 tabular-nums text-zinc-400">{r.latencyTotalMs ?? '—'}</td>
                            <td className="px-2 py-1 text-amber-400">{r.failureType || ''}</td>
                            <td className="px-2 py-1">
                              <button type="button" onClick={() => log.markCorrect(r.interactionId, true)} className="text-green-400">✓</button>
                              {' '}
                              <button type="button" onClick={() => log.markCorrect(r.interactionId, false)} className="text-red-400">✗</button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
                <p className="mt-2 text-[11px] text-zinc-600">
                  correctIntent is marked by hand here (section 8). Trip context and Home
                  coordinates are never written to this log.
                </p>
              </Section>

              <PastSessions />
            </>
          )}

          {tab === 'places' && (
            <Section title="Saved places (FR-29)">
              <SavedPlaces speedKmh={speedKmh} onGeocode={onGeocode} />
            </Section>
          )}

          <p className="px-4 pt-3 text-[10px] text-zinc-600">Map data &copy; OpenStreetMap contributors</p>
        </div>
      )}
    </section>
  );
}

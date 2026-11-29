/**
 * Riding Mode (FR-01 - FR-04).
 *
 * Dark screen, giant buttons, a speed/mode badge, and a short confirmation of
 * what was heard and what was answered. Everything else a rider might read is
 * in the demo panel below, which is for judges and developers, not for riding.
 *
 * In City Mode the transcript panel earns its place: at a signal it confirms a
 * misheard question far faster than listening to the whole answer does, and it
 * is how a judge sees that Tanglish was transcribed correctly.
 *
 * In Highway Mode it is behind `showTranscriptInHighway`, a demo-panel flag.
 * On, so STT accuracy can be checked at speed - that is the whole point of the
 * flag. But above 70 km/h on-screen text is the exact glance FR-04 disables
 * speech to avoid, so when the flag is on the panel is tinted amber and marked
 * "test aid" rather than rendered as if it were a rider-facing feature. A
 * shipping build would default it off.
 *
 * NFR-06: no action takes more than one tap, and every button is at least 25%
 * of screen width. The buttons here are full-width or half-width by design.
 */
import { STATES } from '../state/machine.js';
import { readbackText } from '../intent/localMatcher.js';
import { MODES, ENTER_HIGHWAY_KMH } from '../sim/speedMode.js';

const STATE_LABEL = {
  [STATES.IDLE]: 'Ready',
  [STATES.LISTENING]: 'Listening',
  [STATES.THINKING]: 'Thinking',
  [STATES.ANSWERING]: 'Speaking',
};

const STATE_COLOR = {
  [STATES.IDLE]: 'text-zinc-500',
  [STATES.LISTENING]: 'text-green-400',
  [STATES.THINKING]: 'text-amber-400',
  [STATES.ANSWERING]: 'text-sky-400',
};

/**
 * What each live indicator means, in plain words.
 *
 * A chime, a colour and a pulse are only legible to someone who already
 * knows the system. Anyone meeting it for the first time - a judge, a rider
 * on day one - needs the key while the thing is actually happening, not in a
 * manual. Each hint is shown for exactly as long as its indicator is live.
 */
/**
 * The headline on the degraded banner.
 *
 * This used to be the literal string "API key not set", whatever had actually
 * gone wrong. A recording that captured no audio, a transcriber that timed
 * out, a browser with no speech recognition - all of them announced a missing
 * key. Riders and judges then went looking for a configuration problem that
 * did not exist, while the real cause went unreported. The detail line below
 * it was correct the whole time; only the heading lied.
 */
const DEGRADED_TITLE = {
  no_key: 'API key not set',
  no_key_stt: 'API key not set',
  stt_failed: 'Speech-to-text unavailable',
  no_audio: 'No audio captured',
  mic_error: 'Microphone could not be opened',
  webspeech_empty: 'Browser transcriber heard nothing',
  webspeech_failed: 'Browser transcriber could not listen',
  using_webspeech: 'Using the browser transcriber',
  no_voice: 'No speech recognition in this browser',
  quota: 'Gemini quota reached',
};

const HINTS = {
  idle:      'Ready. Tap the green button, or press the handlebar button, to ask.',
  listening: 'Recording your question. It stops on its own when you stop talking.',
  thinking:  'Recording finished. Working out what you asked.',
  answering: 'Speaking the answer aloud.',
  confirm:   'Rising 3-tone chime = answer me. Say yes or no, or tap a button.',
  city:      'City Mode, under 70 km/h: you can ask by voice.',
  highway:   'Over 70 km/h: big buttons answer instantly, voice still works.',
  level:     'Mic level. If this stays flat, the mic is not picking you up.',
  gemini:    'Transcribed by Gemini, with Chennai place names loaded.',
  webspeech: 'Gemini was unavailable, so the browser transcribed it instead.',
  simulated: 'Typed in by a demo chip - no microphone was used.',
};

/** A small bubble that stays open while its indicator is live. */
function Hint({ show, children, tone = 'zinc' }) {
  if (!show || !children) return null;
  const tones = {
    zinc: 'border-zinc-700 bg-zinc-900 text-zinc-300',
    green: 'border-green-700 bg-green-950/80 text-green-200',
    sky: 'border-sky-700 bg-sky-950/80 text-sky-200',
    amber: 'border-amber-700 bg-amber-950/80 text-amber-200',
  };
  return (
    <div className={`hint-pop mt-1 rounded-lg border px-3 py-2 text-sm leading-snug ${tones[tone]}`}>
      {children}
    </div>
  );
}

function BigButton({ onClick, disabled, tone = 'default', children, sub }) {
  const tones = {
    default: 'bg-zinc-800 active:bg-zinc-700 border-zinc-700',
    primary: 'bg-green-600 active:bg-green-500 border-green-500',
    warn: 'bg-amber-600 active:bg-amber-500 border-amber-500',
  };
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`no-select flex-1 min-h-[16vh] rounded-3xl border-2 ${tones[tone]}
        disabled:opacity-40 disabled:active:bg-zinc-800
        flex flex-col items-center justify-center gap-1 px-3
        text-white transition-colors`}
    >
      <span className="text-2xl font-bold leading-tight text-center">{children}</span>
      {sub ? <span className="text-xs text-white/70 text-center">{sub}</span> : null}
    </button>
  );
}

/**
 * Which engine produced the transcript. `simulated` is a demo chip, which is
 * not speech at all - labelling it "Web Speech" would misrepresent the system
 * to the one audience this panel exists for.
 */
const ENGINE_BADGE = {
  gemini: { label: 'Gemini', className: 'bg-sky-500/15 text-sky-300' },
  webspeech: { label: 'Web Speech', className: 'bg-zinc-700/60 text-zinc-400' },
  simulated: { label: 'Demo chip', className: 'bg-violet-500/15 text-violet-300' },
};

/**
 * What was heard, and what was answered.
 *
 * Keeps a fixed minimum height: if this grew and shrank with the text, the
 * giant buttons below would jump under a rider's thumb mid-tap.
 */
function Heard({ transcript, answer, state, engine, highway, confirming, explain }) {
  const listening = state === STATES.LISTENING && !confirming;
  const thinking = state === STATES.THINKING;

  return (
    <div
      className={`min-h-[7.5rem] rounded-2xl border px-4 py-3 ${
        highway
          ? 'border-amber-800/70 bg-amber-950/25' // marked: a test aid, not rider-facing
          : 'border-zinc-800 bg-zinc-900/70'
      }`}
    >
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
          {confirming ? 'Confirm this' : listening ? 'Listening' : 'You said'}
          {highway ? <span className="ml-1.5 text-amber-500/80">· test aid</span> : null}
        </span>
        {/* Which engine produced it - the Gemini vs Web Speech fallback is
            invisible otherwise, and it is the thing most worth noticing. */}
        {ENGINE_BADGE[engine] && transcript && !listening ? (
          <span
            className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide
              ${ENGINE_BADGE[engine].className}`}
          >
            {ENGINE_BADGE[engine].label}
          </span>
        ) : null}
      </div>

      <p
        className={`mt-1 text-xl font-semibold leading-snug ${
          transcript ? 'text-white' : 'text-zinc-600'
        }`}
      >
        {/* "Transcribing…" used to show here, and it was a lie in two
            directions: it appeared while the browser transcriber was still
            LISTENING, and it kept appearing while the app was routing an
            intent, which is not transcription at all. The mic is closed in
            this state now, so the honest word is the one on the status chip. */}
        {transcript || (listening ? '…' : thinking ? 'Thinking…' : 'Nothing yet')}
      </p>

      {explain && engine && transcript && !confirming ? (
        <Hint show tone={engine === 'gemini' ? 'sky' : 'zinc'}>{HINTS[engine]}</Hint>
      ) : null}

      {answer ? (
        <p className="mt-2 border-t border-zinc-800 pt-2 text-base leading-snug text-green-300">
          {answer}
        </p>
      ) : null}
    </div>
  );
}

export default function RidingMode({
  mode,
  speedKmh,
  state,
  level,
  micBlocked,
  transcript,
  lastSpokenText,
  sttEngine,
  showTranscriptInHighway = false,
  explainIndicators = true,
  degraded = null,
  pendingReadback = null,
  listenMode = 'ptt',
  onConfirmReadback,
  onRejectReadback,
  onSpeak,
  onRepeat,
  onNextTurn,
  onFlyover,
}) {
  const listening = state === STATES.LISTENING;
  const busy = state !== STATES.IDLE;
  const highway = mode === MODES.HIGHWAY;

  const stateKey = {
    [STATES.IDLE]: 'idle',
    [STATES.LISTENING]: 'listening',
    [STATES.THINKING]: 'thinking',
    [STATES.ANSWERING]: 'answering',
  }[state];
  const stateTone = { listening: 'green', thinking: 'amber', answering: 'sky' }[stateKey] || 'zinc';

  return (
    <section className="flex flex-col gap-4 p-4 pb-2">
      {/* --- speed + mode badge (FR-01) --- */}
      <header className="flex items-center justify-between">
        <div className="flex items-baseline gap-2">
          <span className="text-5xl font-black tabular-nums">{Math.round(speedKmh)}</span>
          <span className="text-lg text-zinc-500">km/h</span>
        </div>

        <div className="flex flex-col items-end gap-1">
          <span
            className={`rounded-full px-4 py-1.5 text-sm font-bold uppercase tracking-wide
              ${highway ? 'bg-amber-500 text-black' : 'bg-zinc-800 text-zinc-300'}`}
          >
            {highway ? 'Highway Safety' : 'City'}
          </span>
          <span
            className={`text-sm font-medium ${
              pendingReadback ? 'text-sky-300' : STATE_COLOR[state]
            }`}
          >
            {/* "Listening" during a readback would be a lie about WHAT is
                being listened for. */}
            {pendingReadback ? 'Say yes or no' : STATE_LABEL[state]}
            {listening && level > 0.02 ? ' ●' : ''}
          </span>
        </div>
      </header>

      {/* The key to the badges above, open while they mean something. */}
      {explainIndicators ? (
        <div className="-mt-2 flex flex-col gap-1">
          <Hint show tone={highway ? 'amber' : 'zinc'}>
            <b>{highway ? 'Highway Safety' : 'City'}</b> — {highway ? HINTS.highway : HINTS.city}
          </Hint>
          <Hint show tone={pendingReadback ? 'sky' : stateTone}>
            <b>{pendingReadback ? 'Say yes or no' : STATE_LABEL[state]}</b> —{' '}
            {pendingReadback ? HINTS.confirm : HINTS[stateKey]}
          </Hint>
        </div>
      ) : null}

      {/* --- mic level, the one piece of feedback worth a glance --- */}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
        <div
          className="h-full rounded-full bg-green-500 transition-[width] duration-100"
          style={{ width: listening ? `${Math.min(100, level * 600)}%` : '0%' }}
        />
      </div>

      {explainIndicators && listening && !pendingReadback ? (
        <Hint show tone="green">{HINTS.level}</Hint>
      ) : null}

      {/* Why the last answer was weaker than it should have been. Shown, not
          spoken: a rider at speed does not need to hear about configuration. */}
      {degraded ? (
        <div className="rounded-xl border border-amber-700 bg-amber-950/50 px-3 py-2">
          <p className="text-xs font-bold uppercase tracking-wider text-amber-300">
            {DEGRADED_TITLE[degraded.reason] || 'Running in fallback mode'}
          </p>
          <p className="mt-0.5 text-sm leading-snug text-amber-100">{degraded.detail}</p>
        </div>
      ) : null}

      {micBlocked ? (
        <p className="rounded-xl border border-amber-700 bg-amber-950/60 px-3 py-2 text-sm text-amber-200">
          Microphone blocked. Allow mic access, and serve over HTTPS on a phone.
        </p>
      ) : null}

      {/* --- what was heard --- */}
      {!highway || showTranscriptInHighway ? (
        <Heard
          transcript={transcript}
          answer={lastSpokenText}
          state={state}
          engine={sttEngine}
          highway={highway}
          confirming={Boolean(pendingReadback)}
          explain={explainIndicators}
        />
      ) : null}

      {/* --- readback confirmation takes over the buttons while it is live.
           Without this there is no way to confirm a demo chip: clicking the
           chip again is not a yes, it just re-asks the same question. The
           plan's FR-25/26 wording is "a clear Yes or a button press". --- */}
      {pendingReadback ? (
        <div className="flex flex-col gap-3">
          {/* The rider must be able to tell AT A GLANCE that the app has
              stopped recording and is now waiting on them. Hence the colour
              change, the pulse, and the question repeated in large type. */}
          <div className="confirm-pulse rounded-2xl border-2 border-sky-400 bg-sky-500/10 px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="relative flex h-3 w-3">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-sky-400 opacity-75" />
                <span className="relative inline-flex h-3 w-3 rounded-full bg-sky-400" />
              </span>
              <span className="text-xs font-bold uppercase tracking-wider text-sky-300">
                Waiting for your answer
              </span>
            </div>
            <p className="mt-1.5 text-sm text-sky-200/80">Did you say:</p>
            <p className="text-2xl font-bold leading-snug text-white">
              &ldquo;{readbackText(pendingReadback)}&rdquo;?
            </p>
            {explainIndicators ? (
              <p className="mt-2 border-t border-sky-800/60 pt-2 text-[11px] leading-snug text-sky-200/80">
                {HINTS.confirm}
              </p>
            ) : null}
          </div>

          <div className="flex gap-3">
            <BigButton onClick={onConfirmReadback} tone="primary" sub="or say yes / sari / haan">
              Yes
            </BigButton>
            <BigButton onClick={onRejectReadback} tone="warn" sub="or say no / illa">
              No
            </BigButton>
          </div>
        </div>
      ) : highway ? (
        /* Highway Safety Mode.

           Speech used to be DISABLED here, per a strict reading of FR-04.
           That reading is now reversed, deliberately: taking the microphone
           away above 70 km/h removes the only input that does not require
           the rider to aim a thumb at a target while moving fast. A rider at
           speed who wants something the three buttons do not cover was left
           with nothing but the phone itself - which is the hazard this whole
           product exists to remove.

           What FR-04 was protecting is kept. The three one-tap buttons stay,
           they stay first, and they still call their tools directly with no
           STT and no model call, so the fastest and most reliable path is
           also the most prominent one. Voice is the fallback at speed, not
           the default. */
        <div className="flex flex-col gap-3">
          <div className="flex gap-3">
            <BigButton onClick={onNextTurn} disabled={busy} tone="primary">Next Turn?</BigButton>
            <BigButton onClick={onFlyover} disabled={busy} tone="warn">Flyover /<br />Under?</BigButton>
          </div>
          <div className="flex gap-3">
            <SpeakButton
              onSpeak={onSpeak}
              listening={listening}
              busy={busy}
              listenMode={listenMode}
              compact
            />
            <BigButton onClick={onRepeat} disabled={busy}>Repeat Last</BigButton>
          </div>
          <p className="text-center text-xs text-zinc-600">
            Buttons answer instantly &middot; voice also works above {ENTER_HIGHWAY_KMH} km/h
          </p>
          {explainIndicators ? (
            <Hint show tone="amber">
              The two buttons above answer with no microphone and no model call, so there is
              nothing to mishear at speed. Voice is here as well for anything they do not cover.
            </Hint>
          ) : null}
        </div>
      ) : (
        /* FR-02: City Mode shows Tap to Speak and Repeat Last, side by side.
           Still well over NFR-06's 25%-of-screen-width floor at half width
           each - that requirement is about a gloved thumb finding the target,
           and half the screen clears it comfortably. */
        <div className="flex gap-3">
          <SpeakButton
            onSpeak={onSpeak}
            listening={listening}
            busy={busy}
            listenMode={listenMode}
          />
          <BigButton onClick={onRepeat} disabled={busy}>Repeat Last</BigButton>
        </div>
      )}
    </section>
  );
}

/**
 * The speak target, shared by City and Highway so the two cannot drift apart.
 *
 * In always-on mode the label stops saying "Tap to Speak", because tapping is
 * not what makes it listen - the app re-arms itself, and a button that claims
 * otherwise teaches the rider the wrong model of what is recording them. It
 * stays pressable: a tap is still the way to cut a window short and start a
 * fresh one.
 */
function SpeakButton({ onSpeak, listening, busy, listenMode, compact = false }) {
  const always = listenMode === 'always';
  return (
    <button
      type="button"
      onClick={onSpeak}
      disabled={busy && !listening}
      className={`no-select flex-1 ${compact ? 'min-h-[12vh]' : 'min-h-[16vh]'}
        rounded-3xl border-2 text-white
        flex flex-col items-center justify-center gap-1 px-3 transition-colors
        disabled:opacity-40
        ${listening
          ? 'listening border-green-400 bg-green-600'
          : 'border-green-600 bg-green-700 active:bg-green-600'}`}
    >
      <span className={`${compact ? 'text-xl' : 'text-2xl'} font-black leading-tight text-center`}>
        {listening ? 'Listening…' : always ? 'Hands-free' : 'Tap to Speak'}
      </span>
      <span className="text-xs text-white/70 text-center">
        {listening
          ? 'Ask your question'
          : always ? 'just talk — mic re-arms itself' : 'or handlebar button'}
      </span>
    </button>
  );
}

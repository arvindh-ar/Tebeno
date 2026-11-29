/**
 * Proactive guidance: the app speaking BEFORE it is asked.
 *
 * Everything else in this product is reactive - the rider presses, asks, and
 * hears an answer. That covers the question a rider thinks to ask. It does not
 * cover the turn they did not know was coming, which is the one that actually
 * puts them in the wrong lane at 45 km/h.
 *
 * WHY DISTANCE BANDS ARE DERIVED FROM SPEED
 * -----------------------------------------
 * A fixed "announce at 200 metres" is wrong at both ends of the range. At
 * 20 km/h it fires 36 seconds early, long enough for the rider to forget it.
 * At 60 km/h the same 200 metres is 12 seconds, and a rider who needs to cross
 * two lanes of Chennai traffic to make a right turn does not have 12 seconds.
 *
 * So the bands are TIMES, converted to distance against current speed and then
 * clamped. The clamps matter as much as the times: without a floor, a rider
 * stopped at a signal has a band of zero metres and is told nothing; without a
 * ceiling, a highway speed pushes the first call out past the previous turn.
 *
 * THE MODULE IS PURE
 * It holds which announcements have already been made, and nothing else. No
 * timers, no speech, no React. Feeding it a sequence of progress values is
 * enough to test every rule in it, which web/scripts/testGuidance.mjs does.
 */

/** Seconds before a maneuver at which each call is made. */
export const BANDS = [
  { key: 'early', seconds: 40, minM: 150, maxM: 600 },
  { key: 'near', seconds: 12, minM: 50, maxM: 200 },
  // The last call is a fixed short distance, not a time: "now" means now at
  // any speed, and a time-derived band here would land after the junction.
  { key: 'now', seconds: 0, minM: 25, maxM: 25 },
];

/** Below this the rider is stopped, and narrating a turn they cannot take yet
 *  is noise. FR-29 uses the same threshold for "stationary". */
export const MIN_SPEAK_KMH = 3;

/** Nothing is said within this long of the previous announcement. A rider who
 *  is spoken to every two seconds stops listening to any of it. */
export const MIN_GAP_MS = 6000;

/**
 * ...except a call that expires. The final "turn now" and the arrival are the
 * only announcements that are useless one second later, so they wait out a
 * much shorter gap - just long enough not to talk over the previous line.
 *
 * Without this, the bench showed the last turn of the route being swallowed:
 * the arrival call fired 23 metres earlier, and the turn call sat blocked
 * behind the 6-second gap until the rider was already past the junction.
 */
export const URGENT_GAP_MS = 1500;
export const URGENT_PRIORITY = 90;

/**
 * A maneuver closer than this to the one before it is a continuation of the
 * same junction, not a separate instruction, and gets the final call only.
 */
export const SHORT_LEG_M = 150;

/** Announce the drop this far out. */
const ARRIVAL_M = 150;

const KMH_TO_MS = 1000 / 3600;

/** Hard cap, same rule as the backend's reply templates (NFR-07). */
export function capWords(text, max = 15) {
  const w = String(text).trim().split(/\s+/).filter(Boolean);
  return w.length <= max ? w.join(' ') : `${w.slice(0, max).join(' ')}.`;
}

/** Metres between two lat/lon points. */
export function metresBetween(a, b) {
  if (!a || !b) return Infinity;
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Metres -> what a rider actually says. Mirrors speakDistance() on the server. */
export function speakDistance(m) {
  if (m < 15) return 'now';
  if (m < 1000) return `${Math.round(m / 10) * 10} meters`;
  return `${(m / 1000).toFixed(1)} kilometers`;
}

/** The band distance for a given speed, clamped at both ends. */
export function bandMetres(band, speedKmh) {
  const raw = band.seconds * speedKmh * KMH_TO_MS;
  return Math.min(band.maxM, Math.max(band.minM, raw));
}

/**
 * Cumulative distance at which each step's maneuver happens.
 *
 * OSRM gives each step the length of the leg LEADING TO its maneuver, so the
 * maneuver sits at the running total - not at the start of the step. Getting
 * this backwards shifts every announcement by one whole leg, which reads as
 * the app calling turns that are not there.
 */
export function maneuverPoints(steps = []) {
  const out = [];
  let acc = 0;
  let prevAt = 0;
  steps.forEach((s, i) => {
    acc += s.distanceM || 0;
    // 'depart' is where the rider already is; 'arrive' is handled as arrival,
    // with its own wording.
    if (s.type === 'depart' || s.type === 'arrive') return;
    // 'new name' is OSRM telling us the ROAD CHANGED NAME. The rider does
    // nothing: they keep going straight and the street sign says something
    // else. On the Chennai demo route there are four of these - "Continue
    // onto South Usman Road", "Continue onto 4th Main Road" - and announcing
    // each of them up to three times was a third of all the chatter, none of
    // it actionable. ('continue' is kept: on this route it carries the U-turn
    // and a slight left, both of which the rider has to actually do.)
    if (s.type === 'new name') return;
    out.push({
      index: i,
      at: acc,
      // How far the rider travels between the previous maneuver and this one.
      // Real OSRM output is full of 50-80 metre legs where one junction is
      // described as two maneuvers, and those must not each get a full set of
      // calls - see SHORT_LEG_M.
      legM: acc - prevAt,
      instruction: s.instruction || 'Turn ahead',
      location: s.location,
    });
    prevAt = acc;
  });
  return out;
}

/**
 * @param {object} opts
 *   steps     route steps from /route
 *   totalM    route length
 *   scenario  { flyovers?, traffic? } - scripted, since free OSRM has neither
 */
export function createGuide({ steps = [], totalM = 0, scenario = {} } = {}) {
  const points = maneuverPoints(steps);
  // Keyed "<stepIndex>:<band>" / "flyover:<name>" / "arrival" / "traffic".
  const said = new Set();
  let lastAt = 0;

  function reset() {
    said.clear();
    lastAt = 0;
  }

  /**
   * What should be said at this moment, or null.
   *
   * @param {object} s
   *   progressM, speedKmh, position, now (ms, injectable for tests)
   * @returns {{text:string, kind:string, key:string}|null}
   */
  function due({ progressM = 0, speedKmh = 0, position = null, now = Date.now() } = {}) {
    if (speedKmh < MIN_SPEAK_KMH) return null;
    // The gap is applied per candidate, below, not here: an urgent call must
    // be able to jump a gap that a routine one has to wait out.
    const sinceLast = now - lastAt;
    if (sinceLast < URGENT_GAP_MS) return null;

    const candidates = [];

    // --- maneuvers ---------------------------------------------------------
    // ONLY THE NEXT MANEUVER.
    //
    // Announcing every maneuver within range sounds reasonable and is not.
    // Replayed against the real 24-step Chennai route it produced 63
    // announcements in 13 minutes - one every 12 seconds - because OSRM
    // describes a single junction as two or three maneuvers 60 metres apart
    // and each one claimed its own full set of calls. A rider cannot act on
    // the turn after next while still approaching this one, so only the
    // nearest one ahead is ever spoken.
    const next = points.find((p) => p.at - progressM >= 0);
    for (const p of next ? [next] : []) {
      const remaining = p.at - progressM;
      // Too far to be any band's business.
      if (remaining > 600) break;

      // A maneuver that arrives hard on the heels of the previous one gets
      // the final call only. Warning about it 300 metres out would mean
      // warning about it before the rider has made the turn in front of it,
      // which is how a rider ends up taking the second instruction at the
      // first junction.
      const bands = p.legM < SHORT_LEG_M ? BANDS.filter((b) => b.key === 'now') : BANDS;

      // Tightest band first. A rider who joins the route 30 metres from a turn
      // must hear "turn now", not "turn in 30 meters" phrased as an early
      // warning - so the closest satisfied band wins, and the looser ones for
      // that step are retired with it rather than firing on the next tick.
      for (let i = bands.length - 1; i >= 0; i--) {
        const band = bands[i];
        const key = `${p.index}:${band.key}`;
        if (said.has(key)) continue;
        if (remaining > bandMetres(band, speedKmh)) continue;

        const text = band.key === 'now'
          ? capWords(p.instruction)
          : capWords(`${p.instruction} in ${speakDistance(remaining)}`);
        candidates.push({
          text,
          kind: band.key === 'now' ? 'maneuver_now' : 'maneuver',
          key,
          // Retired together with `key` on commit: once the rider has been
          // told about this turn at this range, every looser band for it is
          // moot - the turn is only getting closer.
          // LOOSER bands only (those earlier in the list, with the larger
          // thresholds). Retiring the tighter ones here would cancel the
          // final "turn now" call the moment the early warning was given.
          supersedes: bands.slice(0, i).map((b) => `${p.index}:${b.key}`),
          // 'now' outranks everything except arrival: it is the only call that
          // becomes useless one second later.
          priority: band.key === 'now' ? 90 : 40,
        });
        break; // at most one band per step per sample
      }
    }

    // --- arrival -----------------------------------------------------------
    const toDrop = totalM - progressM;
    if (totalM && toDrop <= ARRIVAL_M && toDrop >= -5 && !said.has('arrival')) {
      candidates.push({
        text: capWords(`Drop ahead, ${speakDistance(Math.max(0, toDrop))}.`),
        kind: 'arrival',
        key: 'arrival',
        priority: 95,
      });
    }

    // --- flyovers ----------------------------------------------------------
    // Scripted: Overpass coverage is patchy and its public servers are often
    // rate-limited, so the same scripted answers the backend falls back to are
    // what drive the proactive call.
    for (const f of scenario.flyovers || []) {
      const key = `flyover:${f.name}`;
      if (said.has(key)) continue;
      // Half the radius: the backend's radius decides "is this the flyover the
      // rider means", a looser question than "is the rider at it right now".
      if (metresBetween(position, f) > (f.radiusM || 500) / 2) continue;
      candidates.push({ text: capWords(f.say), kind: 'flyover', key, priority: 70 });
    }

    // --- traffic -----------------------------------------------------------
    // One call per trip, at the point where acting on it is still possible.
    if (
      scenario.traffic && scenario.traffic.level && scenario.traffic.level !== 'light' &&
      !said.has('traffic') && totalM && progressM > totalM * 0.25 && progressM < totalM * 0.6
    ) {
      const d = scenario.traffic.description || scenario.traffic.level;
      candidates.push({ text: capWords(`Heads up: ${d}.`), kind: 'traffic', key: 'traffic', priority: 20 });
    }

    // A routine announcement waits the full gap; an expiring one needs only
    // enough room not to overlap the previous line.
    const allowed = candidates.filter(
      (c) => sinceLast >= (c.priority >= URGENT_PRIORITY ? URGENT_GAP_MS : MIN_GAP_MS)
    );
    if (!allowed.length) return null;
    allowed.sort((a, b) => b.priority - a.priority);
    return allowed[0];
  }

  /**
   * Call once the announcement has actually been spoken, never before.
   *
   * This split is the reason `due()` has no side effects at all. An earlier
   * version advanced its own crossing state inside due(), so an announcement
   * the machine REFUSED - because the rider was mid-question - was consumed
   * anyway and never spoken. Silently dropping a turn call is the one failure
   * this module must not have.
   */
  function commit(a, now = Date.now()) {
    if (!a) return;
    said.add(a.key);
    for (const k of a.supersedes || []) said.add(k);
    lastAt = now;
  }

  return { due, commit, reset, get spoken() { return [...said]; } };
}

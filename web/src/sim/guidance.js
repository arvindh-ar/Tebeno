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

/**
 * Speaking a line is not instant, and acting on it is not instant either.
 *
 * This allowance is added to every band BEFORE it is converted to a distance,
 * so a call finishes with time left to act rather than starting with time
 * left. Roughly 2.5s to say a turn instruction plus a second to react.
 *
 * Reported from use: "after the map passes the u-turn, the voice asks to take
 * a u-turn". The final call used to fire at a fixed 25 metres, which at
 * 45 km/h is two seconds - so the sentence ENDED after the junction. A fixed
 * distance cannot work here: 25m is a reasonable warning on foot and useless
 * at road speed.
 */
export const SPEECH_LEAD_S = 3.5;

/**
 * Seconds before a maneuver at which each call is made, converted to distance
 * against current speed and then clamped at both ends.
 *
 * The clamps matter as much as the times. Without a floor, a rider stopped at
 * a signal has a band of zero metres and is told nothing; without a ceiling, a
 * highway speed pushes the first call out past the previous turn.
 */
export const BANDS = [
  { key: 'early', seconds: 55, minM: 250, maxM: 900 },
  { key: 'near', seconds: 22, minM: 120, maxM: 500 },
  // Still called "now", but it is a time now, not a fixed distance - it has to
  // leave room for the sentence itself.
  { key: 'now', seconds: 8, minM: 50, maxM: 260 },
];

/**
 * Below this a maneuver is no longer actionable: the rider is on top of it or
 * past it, and naming it is worse than silence because it reads as an
 * instruction for the NEXT junction.
 */
export const MIN_ACTIONABLE_M = 15;

/**
 * How often progress is sampled, mirroring routePlayback's tick. Needed to
 * know whether a follow-up has ANY sample at which it could fire: a gap
 * shorter than one tick plus MIN_ACTIONABLE_M is never seen in time.
 */
export const SAMPLE_S = 0.5;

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
export const SHORT_LEG_M = 250;

/** Announce the drop this far out. */
const ARRIVAL_M = 150;

const KMH_TO_MS = 1000 / 3600;

/** Hard cap, same rule as the backend's reply templates (NFR-07). */
export const wordCount = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;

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
  const raw = (band.seconds + SPEECH_LEAD_S) * speedKmh * KMH_TO_MS;
  return Math.min(band.maxM, Math.max(band.minM, raw));
}

/**
 * Cumulative distance at which each step's maneuver happens.
 *
 * WHERE A MANEUVER ACTUALLY IS
 * OSRM gives each step the distance from ITS OWN maneuver to the NEXT one -
 * not the distance leading up to it. So a maneuver sits at the running total
 * BEFORE that step's distance is added, and adding first places every turn
 * one whole leg too far ahead.
 *
 * Measured against the route geometry on the Chennai demo route, that error
 * ran from 62m to over 1000m. The rider marker moves along real geometry, so
 * it passed junctions while the app still believed the turn was hundreds of
 * metres away - the voice lagging the map "by a huge margin".
 */
export function maneuverPoints(steps = []) {
  const out = [];
  let acc = 0;
  let prevAt = 0;
  steps.forEach((s, i) => {
    // THIS maneuver is here; s.distanceM is the leg that follows it.
    const at = acc;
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
      at,
      // How far the rider travels between the previous maneuver and this one.
      // Real OSRM output is full of 50-80 metre legs where one junction is
      // described as two maneuvers, and those must not each get a full set of
      // calls - see SHORT_LEG_M.
      legM: at - prevAt,
      instruction: s.instruction || 'Turn ahead',
      location: s.location,
    });
    prevAt = at;
  });
  return chainCloseManeuvers(out);
}

/**
 * Shorten an instruction to its action, dropping the road name.
 *
 *   "Turn sharp left onto Dr MGR Salai"      -> "sharp left"
 *   "Make a U-turn onto Dr MGR Salai"        -> "u-turn"
 *   "Continue slight left onto North Usman"  -> "slight left"
 *   "Keep left at the fork"                  -> "keep left"
 *
 * Used for the SECOND half of a chained call, where the road name is both
 * unnecessary - the rider is already committed to the pair - and unaffordable
 * against the 15-word cap.
 */
export function briefInstruction(text) {
  const core = String(text || '')
    .replace(/\s+onto\s+.*$/i, '')
    .replace(/\s+at the fork$/i, ' at the fork')
    .trim();
  const t = core
    .replace(/^turn\s+/i, '')
    .replace(/^make\s+a\s+/i, '')
    .replace(/^continue\s+/i, '');
  return t ? t.charAt(0).toLowerCase() + t.slice(1) : 'continue';
}

/**
 * Join two maneuvers into one spoken instruction, keeping it under the cap.
 *
 * Prefers to keep the first road name, because that is the one the rider is
 * looking for on a sign. Only if the pair will not fit does it drop that too.
 */
/**
 * Does this maneuver need the rider to shed speed before it?
 *
 * A sharp turn or a U-turn taken at road speed is not a navigation problem,
 * it is a traction problem - and on two wheels, on Chennai road surfaces, it
 * is the one instruction where being told WHAT to do is not enough. "Sharp
 * left" tells a rider where to go; "slow down, sharp left" tells them how to
 * arrive able to do it.
 */
export function isSharp(instruction) {
  return /\bsharp\b|\bu-?turn\b/i.test(String(instruction || ''));
}

/**
 * The line spoken the moment the first half of a junction is behind the rider.
 *
 * Built once, when the route is parsed, and held in memory - so when it fires
 * there is no matcher, no model and no network between the rider passing the
 * first turn and hearing the second. That is the whole point of storing it:
 * at 60 metres there is no time to go and ask anyone anything.
 */
export function followUpText(instruction) {
  const brief = briefInstruction(instruction);
  return isSharp(instruction)
    ? capWords(`Slow down, ${brief}.`)
    : capWords(`Then ${brief}.`);
}

/**
 * Merge maneuvers that are really one junction into a single call.
 *
 * OSRM routinely describes one junction as two maneuvers 60-80 metres apart:
 * "Turn left onto Lake Area 1st Main Road" then "Turn sharp left onto Dr MGR
 * Salai". Announced separately, the second one CANNOT be given useful notice -
 * a 62 metre leg is 5 seconds at 45 km/h, so no amount of lead time helps. The
 * rider hears the second instruction as they are already committing to it.
 *
 * Chaining fixes that by moving the second instruction INTO the first call,
 * which is made against the first maneuver's distance and therefore has the
 * full lead time. The rider is told about both while there is still room to
 * act on either.
 *
 * Only pairs are chained, never longer runs. Three instructions in one
 * sentence exceeds what a rider can hold at speed, and would not fit the
 * 15-word cap without dropping the road names that make it actionable.
 */
export function chainCloseManeuvers(points) {
  const out = [];
  for (let i = 0; i < points.length; i++) {
    const cur = points[i];
    const next = points[i + 1];
    if (next && next.legM < SHORT_LEG_M) {
      out.push({
        ...cur,
        chained: true,
        // The second instruction is STORED, not spoken with the first.
        //
        // Merging them into one sentence - "turn left onto Lake Area 1st Main
        // Road in 500 meters, then sharp left" - gave the rider two actions
        // to hold at once, 500 metres before either was due. That is harder
        // to act on than it looks: the second half is easy to hear as a
        // correction of the first, and a rider who mishears it takes the
        // sharp left at the wrong junction.
        //
        // So the first call stays a single instruction, and this fires the
        // moment the first turn is behind them - from memory, with no
        // network call, because at 60 metres there is no time for one.
        // The raw second instruction, kept for the undeliverable case where it
        // has to be merged into the first call instead of spoken after it.
        followUpInstruction: next.instruction,
        followUp: {
          text: followUpText(next.instruction),
          sharp: isSharp(next.instruction),
          at: next.at,
        },
        // The PAIR ends at the second maneuver, so the leg to whatever comes
        // after is measured from there, not from the first.
        endsAt: next.at,
      });
      i += 1; // the second maneuver is now part of this call
    } else {
      out.push({ ...cur });
    }
  }
  // Leg lengths are recomputed over the merged list: a chain consumed two
  // maneuvers, so the gap to the next one changed.
  let prevEnd = 0;
  for (const p of out) {
    p.legM = p.at - prevEnd;
    prevEnd = p.endsAt ?? p.at;
  }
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
      // Too far to be any band's business. Must not be tighter than the
      // widest band, or the early call is computed and then discarded.
      if (remaining > BANDS[0].maxM) break;
      // Already on top of it, or past it. Saying "turn left" here points at
      // the wrong junction.
      if (remaining < MIN_ACTIONABLE_M) break;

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

        const d = speakDistance(remaining);

        // How the second half of a junction is handled depends on whether
        // there is room to deliver it separately at THIS speed. The gap is
        // fixed by the road; the time it buys is not.
        const v = speedKmh * KMH_TO_MS;
        const gapM = p.followUp ? p.followUp.at - p.at : Infinity;
        // No sample will ever catch it: by the first tick after the first
        // turn, the second is already inside MIN_ACTIONABLE_M.
        const undeliverable = p.followUp && gapM < MIN_ACTIONABLE_M + v * SAMPLE_S;
        // Deliverable, but with no room to act on afterwards.
        const tight = p.followUp && !undeliverable && gapM < SPEECH_LEAD_S * v;
        // A sharp maneuver gets a speed warning on the FINAL call only -
        // about 11 seconds out. Earlier than that it is either ignored or
        // obeyed far too soon, and repeating it on every band turns the one
        // instruction that should carry weight into background noise.
        // Warn when this maneuver is itself sharp, or when a sharp one follows
        // so closely that the follow-up will arrive with no room to act. In
        // the second case the useful instruction is to arrive slow, which has
        // to be said BEFORE the first turn.
        // Note `undeliverable` as well as `tight`. The tightest gap of all is
        // where arriving slow matters MOST, and an earlier version dropped
        // the warning exactly there because the merge branch handled it.
        const warn = band.key === 'now'
          && (isSharp(p.instruction) || ((tight || undeliverable) && p.followUp.sharp));

        let body = band.key === 'now' ? p.instruction : `${p.instruction} in ${d}`;

        // Last resort. The follow-up cannot be delivered separately at all, so
        // merge it rather than let the rider ride into an unannounced turn.
        // This is the compound sentence that was deliberately removed - two
        // actions at once is confusing, and the second half can be misheard as
        // a correction of the first - but silence here is worse, and only this
        // case brings it back.
        if (undeliverable && band.key === 'now') {
          const tail = briefInstruction(p.followUpInstruction || '');
          if (tail) {
            const merged = `${p.instruction}, then ${tail}`;
            const b = briefInstruction(p.instruction);
            body = wordCount(merged) <= 15
              ? merged
              : `${b.charAt(0).toUpperCase()}${b.slice(1)}, then ${tail}`;
          }
        }

        const text = capWords(warn ? `Slow down. ${body}` : body);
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
          // A merged final call has already said the follow-up; retire it so
          // it is not repeated into thin air after the turn.
          ...(undeliverable && band.key === 'now'
            ? { supersedes: [...BANDS.slice(0, i).map((b) => `${p.index}:${b.key}`), `${p.index}:followup`] }
            : {}),
        });
        break; // at most one band per step per sample
      }
    }

    // --- the stored second half of a junction ------------------------------
    // Fires as soon as the first turn is behind the rider and the second is
    // still far enough ahead to act on. Nothing is looked up: the line was
    // built when the route was parsed.
    for (const p of points) {
      if (!p.followUp) continue;
      const key = `${p.index}:followup`;
      if (said.has(key)) continue;
      if (progressM < p.at) continue;                              // first turn not done
      if (p.followUp.at - progressM < MIN_ACTIONABLE_M) continue;  // too late to be useful
      candidates.push({
        text: p.followUp.text,
        kind: p.followUp.sharp ? 'followup_sharp' : 'followup',
        key,
        // Above URGENT_PRIORITY: this one expires in metres, and it must not
        // queue behind a routine call for the turn after it.
        priority: 92,
      });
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

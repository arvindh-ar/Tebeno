/**
 * Overpass: read OSM `bridge` and `layer` tags on ways near the next turn to
 * answer "flyover mela-a, keela-a?" (over or under?).
 *
 * Coverage varies across Chennai, so a miss is normal and the caller falls
 * back to the scripted demoScenario (FR-15, section 3).
 */
import { osmFetch } from './queue.js';
import { config } from '../config.js';

/**
 * Circuit breaker.
 *
 * The public Overpass servers are often 502 or unreachable. Without this,
 * every flyover question pays the full 2.5s budget to learn nothing - which
 * alone blows NFR-01 (<=2.5s median to the start of the spoken answer).
 *
 * After OPEN_AFTER consecutive failures we stop calling Overpass for
 * COOLDOWN_MS and answer from the scripted scenario immediately (FR-15
 * already names that as the fallback). One probe is allowed through after the
 * cooldown, so the feature heals by itself if the servers come back.
 */
const OPEN_AFTER = 2;
const COOLDOWN_MS = 5 * 60 * 1000;
let consecutiveFailures = 0;
let openedAt = 0;

const breakerOpen = () =>
  consecutiveFailures >= OPEN_AFTER && Date.now() - openedAt < COOLDOWN_MS;

export const overpassHealth = () => ({
  open: breakerOpen(),
  consecutiveFailures,
  cooldownRemainingMs: breakerOpen() ? COOLDOWN_MS - (Date.now() - openedAt) : 0,
});

/**
 * @returns {{ known:boolean, isFlyover:boolean, isUnderpass:boolean, roadName:string|null }}
 */
export async function flyoverNear(lat, lon, radiusM = 60, { budgetMs = 2500 } = {}) {
  // NFR-01 gives the whole answer <=4s at p95. A cold Overpass query can take
  // 10s+, so it gets a hard 2.5s budget and we fall back to the scripted
  // scenario rather than leaving the rider waiting at speed. Warm cache
  // entries (npm run warm) return instantly and never hit this path.
  const q = `[out:json][timeout:5];way(around:${radiusM},${lat},${lon})["highway"];out tags;`;

  // Breaker open: skip the network entirely and let the caller use the
  // scripted scenario. This keeps flyover answers inside the latency budget
  // on a venue network where Overpass is unreachable.
  if (breakerOpen()) {
    return { known: false, isFlyover: false, isUnderpass: false, roadName: null, skipped: true };
  }

  // The public Overpass servers are frequently 502 or rate-limited, so try
  // each configured mirror in turn. The cache key is shared across mirrors:
  // whichever one answers first warms the cache for all of them.
  const cacheKey = `overpass_${lat.toFixed(4)}_${lon.toFixed(4)}_${radiusM}`;
  const deadline = Date.now() + budgetMs;

  let res = null;
  for (const base of config.osm.overpassBases) {
    const left = deadline - Date.now();
    if (left <= 250) break; // no time left in the budget for another try
    try {
      res = await osmFetch(cacheKey, base, {
        method: 'POST',
        body: new URLSearchParams({ data: q }),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeoutMs: left,
      });
      break;
    } catch {
      /* try the next mirror */
    }
  }

  // Timeout, rate limit or every mirror down - all mean "we do not know",
  // and the caller falls back to the scripted scenario.
  if (!res) {
    consecutiveFailures += 1;
    if (consecutiveFailures === OPEN_AFTER) openedAt = Date.now();
    return { known: false, isFlyover: false, isUnderpass: false, roadName: null, timedOut: true };
  }
  consecutiveFailures = 0; // a success closes the breaker

  const ways = res.elements || [];
  if (!ways.length) return { known: false, isFlyover: false, isUnderpass: false, roadName: null };

  // layer > 0 with a bridge tag means the road goes OVER; layer < 0 (or a
  // tunnel) means it goes UNDER.
  let bridge = null;
  let tunnel = null;
  for (const w of ways) {
    const t = w.tags || {};
    const layer = Number(t.layer || 0);
    if (t.bridge && t.bridge !== 'no' && layer >= 0) bridge = bridge || t;
    if ((t.tunnel && t.tunnel !== 'no') || layer < 0) tunnel = tunnel || t;
  }

  if (bridge) return { known: true, isFlyover: true, isUnderpass: false, roadName: bridge.name || null };
  if (tunnel) return { known: true, isFlyover: false, isUnderpass: true, roadName: tunnel.name || null };

  // Roads found, none elevated: that IS an answer - stay at road level.
  return { known: true, isFlyover: false, isUnderpass: false, roadName: ways[0]?.tags?.name || null };
}

/**
 * Probe Overpass once at boot.
 *
 * Without this, the FIRST flyover question of a demo pays the full 2.5s
 * budget twice before the breaker opens - and the first question is exactly
 * the one a judge asks. Probing at startup means the breaker is already in
 * the right state before any rider speaks.
 *
 * A failed probe opens the breaker outright rather than counting as one
 * failure: if Overpass is unreachable at boot it is not the rider's job to
 * discover that at 60 km/h.
 */
export async function probeOverpass() {
  // A trivial query over central Chennai - cheap, and representative.
  const r = await flyoverNear(13.0418, 80.2341, 30, { budgetMs: 4000 });
  if (!r.known) {
    consecutiveFailures = OPEN_AFTER;
    openedAt = Date.now();
    return { reachable: false };
  }
  consecutiveFailures = 0;
  return { reachable: true };
}

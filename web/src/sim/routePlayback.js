/**
 * Scripted route playback.
 *
 * Advances a position marker along the cached Chennai route at whatever speed
 * the demo panel's slider is set to. This is what makes the demo work on a
 * laptop with no GPS and no moving bike, and it drives everything that depends
 * on "where am I": the next-turn answer, the ETA, and the Highway Mode
 * hysteresis test.
 *
 * Real GPS is not used: SRS section 2 fixes the demo to the Chennai route, and
 * a scripted position is deterministic enough to rehearse against.
 */

/** Metres travelled in one tick at a given speed. */
const metresPerTick = (kmh, tickMs) => (kmh * 1000 / 3600) * (tickMs / 1000);

/**
 * Interpolate a lat/lon along the route geometry at `progressM` metres.
 * Returns the last point once the route is exhausted.
 */
export function positionAt(geometry, progressM) {
  if (!geometry?.length) return null;
  if (progressM <= 0) return geometry[0];

  let acc = 0;
  for (let i = 1; i < geometry.length; i++) {
    const a = geometry[i - 1];
    const b = geometry[i];
    const seg = segmentMetres(a, b);
    if (acc + seg >= progressM) {
      const t = seg === 0 ? 0 : (progressM - acc) / seg;
      return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
    }
    acc += seg;
  }
  return geometry[geometry.length - 1];
}

function segmentMetres(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/**
 * Start playback.
 *
 * @param {object} opts
 *   getSpeedKmh()   read the current slider value each tick
 *   onTick({progressM, progressS, position})
 *   totalM          route length, so playback stops at the drop
 *   tickMs          default 500
 * @returns {{stop:Function, reset:Function, seek:Function}}
 */
export function startPlayback(opts) {
  const tickMs = opts.tickMs ?? 500;
  let progressM = opts.startM ?? 0;
  let progressS = 0;
  let timer = null;

  const tick = () => {
    const kmh = opts.getSpeedKmh?.() ?? 0;
    progressM = Math.min(opts.totalM ?? Infinity, progressM + metresPerTick(kmh, tickMs));
    progressS += tickMs / 1000;
    opts.onTick?.({
      progressM,
      progressS,
      position: positionAt(opts.geometry, progressM),
      arrived: opts.totalM ? progressM >= opts.totalM - 1 : false,
    });
  };

  timer = setInterval(tick, tickMs);
  tick();

  return {
    stop() { if (timer) clearInterval(timer); timer = null; },
    reset() { progressM = 0; progressS = 0; },
    seek(m) { progressM = Math.max(0, Math.min(opts.totalM ?? Infinity, m)); },
    get progressM() { return progressM; },
  };
}

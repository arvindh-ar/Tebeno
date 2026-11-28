/**
 * OSRM routing on the free public demo server: distance, ETA and turn steps.
 * No traffic and no elevation - those come from data/demoScenario.js (FR-15).
 */
import { osmFetch } from './queue.js';
import { config } from '../config.js';

const fmt = (c) => `${c.lon.toFixed(5)},${c.lat.toFixed(5)}`;

/**
 * @param {Array<{lat:number,lon:number}>} coords  2+ waypoints
 * @returns {{distanceM:number, durationS:number, steps:Array, geometry:Array, fromCache:boolean}}
 */
export async function route(coords, { cacheOnly = false } = {}) {
  if (!coords || coords.length < 2) throw new Error('route() needs at least 2 coordinates');

  const path = coords.map(fmt).join(';');
  const url =
    `${config.osm.osrmBase}/route/v1/driving/${path}?` +
    new URLSearchParams({
      steps: 'true',
      overview: 'full',
      geometries: 'geojson',
      annotations: 'false',
    });

  const res = await osmFetch(`route_${path}`, url, { cacheOnly, timeoutMs: 10000 });
  const r = res.routes?.[0];
  if (!r) throw Object.assign(new Error('OSRM returned no route'), { code: 'NO_ROUTE' });

  // Flatten every leg's steps into one maneuver list the tools can walk.
  const steps = (r.legs || []).flatMap((leg) =>
    (leg.steps || []).map((s) => ({
      instruction: buildInstruction(s),
      type: s.maneuver?.type,
      modifier: s.maneuver?.modifier,
      distanceM: Math.round(s.distance),
      durationS: Math.round(s.duration),
      name: s.name || '',
      location: s.maneuver?.location
        ? { lon: s.maneuver.location[0], lat: s.maneuver.location[1] }
        : null,
    }))
  );

  return {
    distanceM: Math.round(r.distance),
    durationS: Math.round(r.duration),
    steps,
    geometry: (r.geometry?.coordinates || []).map(([lon, lat]) => ({ lat, lon })),
    fromCache: res.fromCache,
  };
}

/** OSRM gives structured maneuvers, not sentences. Build a short rider phrase. */
function buildInstruction(step) {
  const m = step.maneuver || {};
  const road = step.name ? ` onto ${step.name}` : '';
  const mod = m.modifier || '';
  switch (m.type) {
    case 'depart':   return `Start${road}`;
    case 'arrive':   return 'Arrive at destination';
    case 'turn':     return mod === 'uturn' ? `Make a U-turn${road}` : `Turn ${mod}${road}`;
    case 'new name': return `Continue${road}`;
    case 'merge':    return `Merge ${mod}${road}`;
    case 'on ramp':  return `Take the ramp ${mod}`.trim();
    case 'off ramp': return `Take the exit ${mod}`.trim();
    case 'fork':     return `Keep ${mod}${road}`;
    case 'roundabout':
    case 'rotary':   return `Take the roundabout exit ${m.exit || ''}`.trim();
    case 'continue':
      // OSRM uses modifier "uturn" here; "Continue uturn" is not English and
      // this text is SPOKEN to the rider, so special-case it.
      if (mod === 'uturn') return `Make a U-turn${road}`;
      return mod ? `Continue ${mod}${road}` : `Continue${road}`;
    case 'end of road': return `Turn ${mod}${road}`;
    default:         return `Continue${road}`;
  }
}

/** Straight-line distance in metres. FR-30 fallback when OSRM is unavailable. */
export function haversineM(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}

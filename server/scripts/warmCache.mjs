/**
 * Warm the on-disk OSM cache for the fixed Chennai demo route.
 *
 * Run this ONCE before the demo (`npm run warm` from the repo root). It makes
 * every OSRM / Overpass call the demo will need, so on the day they all come
 * back from disk in ~0ms instead of paying a cold public-server round trip.
 * This is what NFR-09 ("OSRM failure falls back to cached route data") and the
 * NFR-01 latency budget both rely on.
 */
import { route } from '../src/osm/osrm.js';
import { flyoverNear } from '../src/osm/overpass.js';
import { DEMO_ROUTE, WAYPOINTS, demoScenario } from '../src/data/demoScenario.js';

const log = (...a) => console.log('  ', ...a);

console.log('\nWarming OSM cache for the Chennai demo route...\n');

// 1. The main route leg.
const r = await route(DEMO_ROUTE);
log(`route: ${(r.distanceM / 1000).toFixed(1)} km, ${Math.round(r.durationS / 60)} min, ${r.steps.length} steps`);

// 2. Drop -> Home, for compare_destination_to_home (FR-30).
const h = await route([demoScenario.drop, WAYPOINTS.velachery]);
log(`drop -> home: ${(h.distanceM / 1000).toFixed(1)} km`);

// 3. Flyover tags at every turn on the route. This is the slow one: a cold
//    Overpass query can take 10s+, and there is a mandatory 1.1s gap between
//    OSM calls, so expect this to take a while. It only has to run once.
const turns = r.steps.filter((s) => s.location && s.type !== 'depart');
log(`querying flyover tags at ${turns.length} turns (slow, one time only)...`);

let known = 0;
for (const [i, s] of turns.entries()) {
  const f = await flyoverNear(s.location.lat, s.location.lon, 60, { budgetMs: 15000 });
  if (f.known) known++;
  process.stdout.write(`\r   ${i + 1}/${turns.length} warmed`);
}
console.log(`\n   ${known}/${turns.length} turns have usable bridge/layer tags`);

console.log('\nCache warm. Demo-day calls now served from server/.cache/\n');

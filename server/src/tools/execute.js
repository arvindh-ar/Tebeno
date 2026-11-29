/**
 * Tool execution. The model picks the tool; THIS runs it (FR-14) and hands
 * back a spoken reply already capped under 15 words.
 *
 * Privacy (section 8): `ctx.home` arrives from the phone and is used only to
 * compute a distance here. It is never logged and never sent to Gemini - see
 * sanitiseContext() in routes/intent.js.
 */
import { route, haversineM } from '../osm/osrm.js';
import { flyoverNear } from '../osm/overpass.js';
import { demoScenario, DEMO_ROUTE, WAYPOINTS, routeById } from '../data/demoScenario.js';
import { reply, speakDistance, speakDuration, confirmation } from '../reply/templates.js';

/** Current route, preferring live OSRM and falling back to cache (NFR-09). */
async function currentRoute(ctx) {
  // The rider's CHOSEN route, not the default one. Without this every answer
  // was computed against the 9.5km demo route regardless of what the map
  // showed: on a 10.6km route at 10.1km the backend thought you were past the
  // end and said "Arrive at destination in 0 meters". The maps API was right;
  // we were asking it about the wrong route.
  const coords = ctx.routeCoords?.length >= 2
    ? ctx.routeCoords
    : ctx.routeId
      ? routeById(String(ctx.routeId)).coords
      : DEMO_ROUTE;
  try {
    return await route(coords);
  } catch {
    // NFR-09: an OSRM failure must never produce a spoken error.
    return await route(coords, { cacheOnly: true });
  }
}

/** The maneuver the rider is approaching, based on how far along they are. */
function nextStep(r, progressM = 0) {
  // OSRM's step.distance is the leg FROM this maneuver to the next, so the
  // maneuver itself is at the running total before that distance is added.
  // Adding first reported every turn one whole leg further away than it was -
  // on the Chennai route, by 62m to over 1000m.
  let acc = 0;
  for (const s of r.steps) {
    const at = acc;
    acc += s.distanceM;
    if (at > progressM && s.type !== 'depart') {
      return { step: s, distanceToIt: Math.max(0, at - progressM) };
    }
  }
  const last = r.steps[r.steps.length - 1];
  return { step: last, distanceToIt: Math.max(0, r.distanceM - progressM) };
}

/**
 * Nearest scripted flyover to a point, used when Overpass cannot answer.
 * Returns a ready-to-speak phrase, or null if no flyover is close enough.
 */
function scriptedFlyover(at) {
  let best = null;
  for (const f of demoScenario.flyovers || []) {
    const d = haversineM(at, f);
    if (d <= f.radiusM && (!best || d < best.d)) best = { d, f };
  }
  return best ? best.f.say : null;
}

const handlers = {
  async get_next_maneuver_details(args, ctx) {
    const r = await currentRoute(ctx);
    const { step, distanceToIt } = nextStep(r, ctx.progressM || 0);

    if (args?.aspect === 'flyover') {
      const at = step.location || ctx.position || WAYPOINTS.tnagar;
      const f = await flyoverNear(at.lat, at.lon);
      // "in 570 meters" after a negative reads as "there is none AT a point
      // 570m ahead", which invites the question "so is there one after that?".
      // The fact being reported is simpler: the next turn is that far away,
      // and it is at road level.
      const near = speakDistance(distanceToIt);
      const where = near === 'now' ? 'now' : `${near} ahead`;
      let answer;
      if (!f.known) {
        // Overpass coverage varies and the public servers are often 502 or
        // rate-limited, so fall back to the scripted flyovers for this route
        // rather than leaving the rider with silence (FR-15).
        answer = scriptedFlyover(at) || 'Stay on the service road, do not take the flyover';
      } else if (f.isFlyover) {
        answer = `Take the flyover, ${where}`;
      } else if (f.isUnderpass) {
        answer = `Go under, ${where}`;
      } else {
        answer = `Next turn is at road level, ${where}`;
      }
      // The rider asked about the underpass; echo the underpass back.
      const echoAs = args?.asked === 'under' ? 'underpass_check' : 'flyover_check';
      return { tool: 'flyover_check', spokenText: reply(echoAs, answer) };
    }

    // "in now" and "Arrive at destination in 0 meters" are both nonsense.
    // Arrival is a state, not a maneuver at a distance.
    const near = speakDistance(distanceToIt);
    const text = step.type === 'arrive'
      ? (near === 'now' ? 'Arriving at the drop' : `Arriving at the drop in ${near}`)
      : near === 'now'
        ? `${step.instruction} now`
        : `${step.instruction} in ${near}`;

    return {
      tool: 'get_next_maneuver_details',
      spokenText: reply('get_next_maneuver_details', text),
    };
  },

  async get_route_alternatives(_args, _ctx) {
    const best = demoScenario.alternatives[0];
    // FR-26: rerouting changes state, so ask first and change nothing yet.
    return {
      tool: 'get_route_alternatives',
      ...confirmation(
        'get_route_alternatives',
        `Faster route: ${best.label} saves ${best.savesMin} minutes. Reroute?`,
        { action: 'reroute', to: best.label }
      ),
    };
  },

  async get_trip_metadata(args, ctx) {
    const r = await currentRoute(ctx);
    const remainingM = Math.max(0, r.distanceM - (ctx.progressM || 0));
    const remainingS = Math.max(0, r.durationS - (ctx.progressS || 0)) + demoScenario.traffic.delayMin * 60;
    const field = args?.field || 'all';

    const answers = {
      eta: `${speakDuration(remainingS)} to the drop`,
      distance: `${speakDistance(remainingM)} to the drop`,
      traffic: `${demoScenario.traffic.level}, ${demoScenario.traffic.delayMin} minutes extra`,
      fare: `${demoScenario.earnings.tripFare} rupees, ${demoScenario.earnings.surgeMultiplier}x surge`,
      status: 'heading to the drop at Guindy',
      all: `${speakDistance(remainingM)}, ${speakDuration(remainingS)} to the drop`,
    };
    return { tool: 'get_trip_metadata', spokenText: reply('get_trip_metadata', answers[field] || answers.all) };
  },

  async compare_destination_to_home(_args, ctx) {
    const home = ctx.home;
    if (!home?.lat) {
      return {
        tool: 'compare_destination_to_home',
        spokenText: reply('compare_destination_to_home', 'no home saved yet, set it in setup'),
      };
    }
    const drop = ctx.drop || demoScenario.drop;

    let text;
    try {
      // FR-30: road distance via OSRM...
      const r = await route([drop, home]);
      text = `${speakDistance(r.distanceM)} by road from the drop`;
    } catch {
      // ...falling back to straight-line Haversine if OSRM is unavailable.
      text = `about ${speakDistance(haversineM(drop, home))} straight line`;
    }
    // Only the computed distance is ever spoken; coordinates never leave here.
    return { tool: 'compare_destination_to_home', spokenText: reply('compare_destination_to_home', text) };
  },

  async get_local_time(args, ctx) {
    const now = new Date();
    const inIndia = (d) =>
      d.toLocaleTimeString('en-IN', {
        hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
      });

    if (args?.includeArrival) {
      const r = await currentRoute(ctx);
      const remainingS = Math.max(0, r.durationS - (ctx.progressS || 0));
      const eta = new Date(now.getTime() + remainingS * 1000);
      return { tool: 'get_local_time', spokenText: reply('get_local_time', `${inIndia(now)}, reaching by ${inIndia(eta)}`) };
    }
    return { tool: 'get_local_time', spokenText: reply('get_local_time', inIndia(now)) };
  },

  async repeat_last_utterance(_args, ctx) {
    const last = ctx.lastSpokenText;
    return {
      tool: 'repeat_last_utterance',
      // FR-16: repeating NEVER overwrites lastSpokenText.
      doNotStore: true,
      spokenText: last ? String(last) : 'Nothing to repeat yet',
    };
  },
};

/**
 * @param {string} name  tool name chosen by the matcher or the model
 * @param {object} args  tool arguments
 * @param {object} ctx   { position, progressM, progressS, routeCoords, drop, home, lastSpokenText }
 */
export async function executeTool(name, args = {}, ctx = {}) {
  const fn = handlers[name];
  if (!fn) {
    const err = new Error(`unknown tool: ${name}`);
    err.code = 'UNKNOWN_TOOL';
    throw err;
  }
  const started = Date.now();
  const out = await fn(args, ctx);
  return { ...out, toolLatencyMs: Date.now() - started };
}

export const availableTools = Object.keys(handlers);

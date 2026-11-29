/**
 * GET /route - the current route leg. Serves the warm cache first so the demo
 * survives a slow or rate-limited public OSRM server (NFR-09).
 */
import { Router } from 'express';
import { route } from '../osm/osrm.js';
import { geocode } from '../osm/nominatim.js';
import { DEMO_ROUTE, ROUTE_VOCABULARY, demoScenario, OSM_ATTRIBUTION_TEXT, ROUTES, routeById } from '../data/demoScenario.js';

export const routeRouter = Router();

/**
 * GET /routes - the selectable demo routes, for the picker and for `?id=`.
 * Listed before /route so the picker can populate without guessing ids.
 */
routeRouter.get('/routes', (_req, res) => {
  res.json({
    routes: ROUTES.map(({ id, label, note, tests, km, waypoints }) =>
      ({ id, label, note, tests, km, stops: waypoints.length })),
    default: ROUTES[0].id,
  });
});

routeRouter.get('/route', async (req, res) => {
  // Three ways to say which route, most explicit first:
  //   ?coords=lon,lat;lon,lat   arbitrary, for one-off testing
  //   ?id=omr                   a named route from /routes
  //   (neither)                 the SRS demo route
  const picked = req.query.id ? routeById(String(req.query.id)) : null;
  const coords = req.query.coords
    ? String(req.query.coords).split(';').map((p) => {
        const [lon, lat] = p.split(',').map(Number);
        return { lat, lon };
      })
    : picked
      ? picked.coords
      : DEMO_ROUTE;

  try {
    const r = await route(coords);
    res.json({
      ...r,
      routeId: picked?.id || (req.query.coords ? 'custom' : ROUTES[0].id),
      routeLabel: picked?.label || (req.query.coords ? 'Custom coordinates' : ROUTES[0].label),
      // FR-09: the front-end sends these back as Gemini custom vocabulary.
      // Place names from the chosen route are added so its own landmarks
      // survive transcription, not just the default route's.
      vocabulary: [...new Set([
        ...ROUTE_VOCABULARY,
        ...(picked?.coords || []).map((c) => c.name),
      ])],
      scenario: {
        traffic: demoScenario.traffic,
        rideStatus: demoScenario.rideStatus,
        drop: demoScenario.drop,
        // Sent so the client can announce a flyover BEFORE being asked. The
        // rider needs "stay on the service road" while there is still time to
        // move left, not after they have committed to the ramp, and a round
        // trip to decide that is a round trip too many. These are public
        // landmarks with no rider data in them.
        flyovers: demoScenario.flyovers,
      },
      attribution: OSM_ATTRIBUTION_TEXT,
    });
  } catch (e) {
    res.status(502).json({ error: 'route_unavailable', message: e.message });
  }
});

/**
 * GET /geocode?q=... - address to coordinates for the saved-places setup
 * screen (FR-29). Nominatim is capped at 1 req/s for the whole app and every
 * result is cached, both handled by osm/queue.js.
 */
routeRouter.get('/geocode', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'missing_query' });
  try {
    res.json(await geocode(q));
  } catch (e) {
    res.status(e.code === 'NO_GEOCODE' ? 404 : 502).json({ error: e.code || 'geocode_failed', message: e.message });
  }
});

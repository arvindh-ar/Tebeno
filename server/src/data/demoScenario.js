/**
 * The fixed Chennai demo scenario: Nungambakkam -> T. Nagar -> Guindy, with
 * Velachery as the home pin (SRS section 2).
 *
 * Free OSRM gives distance, ETA and turns but NO traffic and NO elevation, so
 * everything the live services cannot supply is scripted here (FR-15).
 */

export const WAYPOINTS = {
  nungambakkam: { lat: 13.0569, lon: 80.2425, name: 'Nungambakkam' },
  tnagar:       { lat: 13.0418, lon: 80.2341, name: 'T. Nagar' },
  guindy:       { lat: 13.0067, lon: 80.2206, name: 'Guindy' },
  velachery:    { lat: 12.9815, lon: 80.2180, name: 'Velachery' },
};

/** Extra waypoints, used by the selectable routes below. Every coordinate
  * here was resolved through Nominatim and the route verified through OSRM -
  * none are guessed. */
export const PLACES = {
  airport:      { lat: 12.9934, lon: 80.1726, name: 'Chennai Airport' },
  koyambedu:    { lat: 13.0715, lon: 80.1998, name: 'Koyambedu' },
  mylapore:     { lat: 13.0316, lon: 80.2700, name: 'Mylapore' },
  marina:       { lat: 13.0534, lon: 80.2833, name: 'Marina Beach' },
  siruseri:     { lat: 12.8368, lon: 80.2034, name: 'Siruseri' },
  thoraipakkam: { lat: 12.9502, lon: 80.2407, name: 'Thoraipakkam' },
  tambaram:     { lat: 12.9258, lon: 80.1179, name: 'Tambaram' },
  porur:        { lat: 13.0325, lon: 80.1583, name: 'Porur' },
};

/**
 * Selectable demo routes.
 *
 * One route is not enough to rehearse against. Each of these exercises
 * something the others cannot - see `tests` on each entry. Measured lengths
 * are from OSRM on 2026-11-28, so a wildly different number means the route
 * changed, not that the test is wrong.
 */
export const ROUTES = [
  {
    id: 'demo',
    label: 'Nungambakkam -> T. Nagar -> Guindy',
    note: 'The SRS scenario. Scripted flyovers, traffic and fare all apply here.',
    tests: 'the default demo; FR-27 follow-up ("and the second stop") needs its mid-route stop',
    km: 9.5,
    waypoints: ['nungambakkam', 'tnagar', 'guindy'],
  },
  {
    id: 'airport',
    label: 'T. Nagar -> Guindy -> Chennai Airport',
    note: 'GST Road and the Kathipara interchange.',
    tests: 'flyovers with LIVE Overpass data, and highway speeds that are plausible rather than simulated',
    km: 13.7,
    waypoints: ['tnagar', 'guindy', 'airport'],
  },
  {
    id: 'omr',
    label: 'Velachery -> Thoraipakkam -> Siruseri',
    note: 'The OMR tech corridor - the longest and most common real gig run.',
    tests: 'long-distance phrasing, ETA over 30 minutes, and Velachery Lower Flyover',
    km: 25.6,
    waypoints: ['velachery', 'thoraipakkam', 'siruseri'],
  },
  {
    id: 'citydense',
    label: 'Mylapore -> Marina -> Nungambakkam',
    note: 'Narrow older streets, turns every few hundred metres.',
    tests: 'short-distance phrasing (metres, not kilometres) and rapid-fire turn answers',
    km: 10.6,
    waypoints: ['mylapore', 'marina', 'nungambakkam'],
  },
  {
    id: 'west',
    label: 'Koyambedu -> Porur',
    note: 'Inner ring road, few turns.',
    tests: 'long gaps between maneuvers - what the app says when nothing is coming up',
    km: 9.2,
    waypoints: ['koyambedu', 'porur'],
  },
];

const ALL_PLACES = { ...WAYPOINTS, ...PLACES };

/** Resolve a route id to coordinates. Unknown ids fall back to the default. */
export function routeById(id) {
  const r = ROUTES.find((x) => x.id === id) || ROUTES[0];
  return { ...r, coords: r.waypoints.map((w) => ALL_PLACES[w]).filter(Boolean) };
}

/** The demo ride: pickup at Nungambakkam, stop in T. Nagar, drop at Guindy. */
export const DEMO_ROUTE = [WAYPOINTS.nungambakkam, WAYPOINTS.tnagar, WAYPOINTS.guindy];

/** Place names fed to Gemini as custom vocabulary so Tanglish survives (FR-09). */
export const ROUTE_VOCABULARY = [
  'Nungambakkam', 'T. Nagar', 'Thyagaraya Nagar', 'Guindy', 'Velachery',
  'Anna Salai', 'Mount Road', 'Usman Road', 'GST Road', 'Kathipara',
  'Saidapet', 'Ashok Pillar', 'Panagal Park', 'Sterling Road', 'Nelson Manickam',
  'Rapido', 'Ola', 'Uber Moto', 'flyover', 'service road',
];

export const demoScenario = {
  tripId: 'demo-chennai-001',
  rideStatus: 'en_route_to_drop',
  pickup: WAYPOINTS.nungambakkam,
  stop: WAYPOINTS.tnagar,
  drop: WAYPOINTS.guindy,

  // Scripted because free OSRM has no traffic layer.
  traffic: {
    level: 'moderate',
    delayMin: 6,
    description: 'slow near Saidapet bridge',
  },

  // Scripted because free OSRM has no elevation layer.
  elevation: { gainM: 12, description: 'flat' },

  // Offered when the rider asks for alternatives (FR-14 tool 2). A reroute is
  // a state change, so it needs explicit yes/no confirmation (FR-26).
  alternatives: [
    { label: 'via Anna Salai', savesMin: 6,  distanceKm: 9.4, note: 'main road, more signals' },
    { label: 'via Velachery Road', savesMin: 2, distanceKm: 8.9, note: 'narrow, fewer signals' },
  ],

  earnings: { tripFare: 86, surgeMultiplier: 1.2 },

  /**
   * Scripted flyover answers for the real flyovers on this route.
   *
   * FR-15 sources flyover tags from Overpass, but the SRS already anticipates
   * that "coverage varies, so the scripted scenario stays as fallback" - and
   * the public Overpass servers are frequently 502 or rate-limited. These are
   * the real Chennai flyovers along Nungambakkam -> T. Nagar -> Guindy, used
   * whenever Overpass cannot answer inside its 2.5s budget.
   *
   * action: 'over' take the flyover | 'under' go beneath | 'service' stay on
   * the service road (the answer that most often keeps a two-wheeler legal -
   * several Chennai flyovers bar two-wheelers or make them inadvisable).
   */
  flyovers: [
    { name: 'Anna Flyover',      lat: 13.0556, lon: 80.2500, radiusM: 700, action: 'over',
      say: 'Take the flyover, stay right' },
    { name: 'Ashok Pillar',      lat: 13.0190, lon: 80.2110, radiusM: 600, action: 'service',
      say: 'Stay on the service road, do not take the flyover' },
    { name: 'Saidapet Bridge',   lat: 13.0213, lon: 80.2231, radiusM: 700, action: 'over',
      say: 'Cross the bridge, keep left after' },
    { name: 'Kathipara Flyover', lat: 12.9899, lon: 80.2007, radiusM: 900, action: 'under',
      say: 'Go under the flyover, keep left' },
  ],

  // Safety alerts the demo panel can fire mid-answer to test FR-22 / NFR-02.
  alerts: {
    speed_breaker:  'Speed breaker ahead. Slow down.',
    sharp_turn:     'Sharp left in 100 meters.',
    accident_zone:  'Accident-prone stretch. Ride careful.',
    police_check:   'Police check ahead. Slow down.',
  },
};

export const OSM_ATTRIBUTION_TEXT = 'Map data © OpenStreetMap contributors';

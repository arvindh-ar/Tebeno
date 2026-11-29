/**
 * Proactive guidance bench. Run: node web/scripts/testGuidance.mjs
 *
 * Drives createGuide() with a simulated ride rather than asserting on single
 * calls: the rules that matter are about SEQUENCES - announce once, announce
 * in the right order, never announce a turn already passed - and none of those
 * can be seen one sample at a time.
 */
import {
  createGuide, maneuverPoints, bandMetres, speakDistance, capWords, BANDS, MIN_GAP_MS,
} from '../src/sim/guidance.js';

let pass = 0;
const failures = [];
const ok = (cond, label, detail = '') => {
  if (cond) pass++;
  else failures.push(`${label}${detail ? `  (${detail})` : ''}`);
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${detail && !cond ? `  <- ${detail}` : ''}`);
};

// A route shaped like the Chennai demo: depart, three turns, arrive.
const STEPS = [
  { type: 'depart', distanceM: 0, instruction: 'Head south', location: { lat: 13.06, lon: 80.25 } },
  { type: 'turn', distanceM: 1200, instruction: 'Turn left onto Usman Road', location: { lat: 13.05, lon: 80.24 } },
  { type: 'turn', distanceM: 900, instruction: 'Turn right onto Anna Salai', location: { lat: 13.04, lon: 80.23 } },
  { type: 'turn', distanceM: 800, instruction: 'Keep left at the fork', location: { lat: 13.03, lon: 80.22 } },
  { type: 'arrive', distanceM: 100, instruction: 'Arrive at destination', location: { lat: 13.02, lon: 80.21 } },
];
const TOTAL_M = STEPS.reduce((a, s) => a + s.distanceM, 0);

const SCENARIO = {
  traffic: { level: 'moderate', description: 'slow near Saidapet bridge' },
  flyovers: [
    { name: 'Saidapet Bridge', lat: 13.045, lon: 80.235, radiusM: 700, say: 'Cross the bridge, keep left after' },
  ],
};

console.log('\nGuidance: maneuver points\n');
{
  const pts = maneuverPoints(STEPS);
  ok(pts.length === 3, 'depart and arrive are excluded', `got ${pts.length}`);
  // OSRM gives each step the leg LEADING TO its maneuver, so the first turn is
  // at the running total 1200, not at 0.
  ok(pts[0].at === 1200, 'first maneuver sits at the cumulative distance', `got ${pts[0].at}`);
  ok(pts[1].at === 2100, 'second maneuver accumulates', `got ${pts[1].at}`);
  ok(pts[2].at === 2900, 'third maneuver accumulates', `got ${pts[2].at}`);
}

console.log('\nGuidance: speed-derived bands\n');
{
  const early = BANDS[0];
  ok(bandMetres(early, 0) === early.minM, 'stopped: band falls back to its floor');
  ok(bandMetres(early, 100) === early.maxM, 'very fast: band is capped');
  const at40 = bandMetres(early, 40);
  ok(at40 > early.minM && at40 < early.maxM, '40 km/h lands between the clamps', `${Math.round(at40)}m`);
  // The whole reason the bands are not fixed distances.
  ok(bandMetres(early, 50) > bandMetres(early, 20), 'faster rider is warned further out');
}

console.log('\nGuidance: a full ride at 40 km/h\n');
{
  const g = createGuide({ steps: STEPS, totalM: TOTAL_M, scenario: SCENARIO });
  const said = [];
  let now = 0;
  // 0.5s ticks, matching routePlayback, at 40 km/h = 5.56 m/tick.
  for (let progressM = 0; progressM <= TOTAL_M; progressM += 5.56) {
    now += 500;
    const a = g.due({ progressM, speedKmh: 40, position: { lat: 13.045, lon: 80.235 }, now });
    if (a) { g.commit(a, now); said.push({ ...a, progressM: Math.round(progressM) }); }
  }

  for (const s of said) console.log(`      ${String(s.progressM).padStart(5)}m  ${s.kind.padEnd(13)} ${s.text}`);

  const keys = said.map((s) => s.key);
  ok(new Set(keys).size === keys.length, 'nothing is announced twice', keys.length ? '' : 'nothing announced at all');
  ok(said.some((s) => s.kind === 'maneuver'), 'turns are announced early');
  ok(said.some((s) => s.kind === 'maneuver_now'), 'turns get a final call');
  ok(said.some((s) => s.kind === 'arrival'), 'the drop is announced');
  // Every turn on the route must get its final call. The bench caught this
  // being starved: the arrival announcement fired first and the 6s gap held
  // the last turn back until the rider was past it.
  const nowCalls = said.filter((s) => s.kind === 'maneuver_now').length;
  ok(nowCalls === 3, 'every turn gets a final call, none starved by the gap', `got ${nowCalls} of 3`);
  ok(said.some((s) => s.kind === 'flyover'), 'the scripted flyover fires');
  ok(said.some((s) => s.kind === 'traffic'), 'traffic is mentioned once');
  ok(said.every((s) => s.text.trim().split(/\s+/).length <= 15), 'every line is under 15 words (NFR-07)');

  // Order: for a given turn, early must precede now.
  const firstTurn = said.filter((s) => s.key.startsWith('1:'));
  const earlyIdx = firstTurn.findIndex((s) => s.key.endsWith(':early'));
  const nowIdx = firstTurn.findIndex((s) => s.key.endsWith(':now'));
  ok(earlyIdx !== -1 && nowIdx !== -1 && earlyIdx < nowIdx, 'early call precedes the final call');

  // Gap: the rider is not talked at continuously.
  let minGap = Infinity;
  for (let i = 1; i < said.length; i++) minGap = Math.min(minGap, said[i].progressM - said[i - 1].progressM);
  ok(said.length < 2 || minGap > 0, 'announcements are spread out', `closest ${minGap}m apart`);
}

console.log('\nGuidance: the rules that keep it quiet\n');
{
  const g = createGuide({ steps: STEPS, totalM: TOTAL_M, scenario: SCENARIO });
  ok(g.due({ progressM: 1150, speedKmh: 0, now: 100000 }) === null, 'stopped rider is told nothing');
  ok(g.due({ progressM: 1150, speedKmh: 2, now: 100000 }) === null, 'crawling rider is told nothing');

  const g2 = createGuide({ steps: STEPS, totalM: TOTAL_M, scenario: {} });
  const first = g2.due({ progressM: 1000, speedKmh: 40, now: 100000 });
  ok(Boolean(first), 'an announcement is due approaching the first turn');
  g2.commit(first, 100000);
  ok(g2.due({ progressM: 1010, speedKmh: 40, now: 100000 + MIN_GAP_MS - 500 }) === null,
    'nothing else is said inside the minimum gap');

  // An announcement the machine REFUSED (because it was mid-answer) must stay
  // due. Committing on offer rather than on delivery would silently drop it.
  const g3 = createGuide({ steps: STEPS, totalM: TOTAL_M, scenario: {} });
  const offered = g3.due({ progressM: 1000, speedKmh: 40, now: 100000 });
  const again = g3.due({ progressM: 1002, speedKmh: 40, now: 100000 });
  ok(Boolean(offered) && Boolean(again) && offered.key === again.key,
    'an uncommitted announcement stays due');

  // Already past the turn.
  const g4 = createGuide({ steps: STEPS, totalM: TOTAL_M, scenario: {} });
  g4.due({ progressM: 1300, speedKmh: 40, now: 100000 });
  const after = g4.due({ progressM: 1400, speedKmh: 40, now: 200000 });
  ok(!after || !after.key.startsWith('1:'), 'a passed turn is not announced');
}

// --- the shape real OSRM output actually has -------------------------------
// Replaying against the live Chennai route is what found both of these. The
// synthetic route above has none of it: wide legs, no renames, one maneuver
// per junction. Real output gave 63 announcements in 13 minutes, a third of
// them telling the rider that a road had changed name.
console.log('\nGuidance: real OSRM output shapes\n');
{
  const REAL = [
    { type: 'depart', distanceM: 0, instruction: 'Head south' },
    { type: 'turn', distanceM: 600, instruction: 'Turn left onto Lake Area 1st Main Road' },
    // 62 metres later: the same junction, described as a second maneuver.
    { type: 'turn', distanceM: 62, instruction: 'Turn sharp left onto Dr MGR Salai' },
    // The road changes name. The rider does nothing at all.
    { type: 'new name', distanceM: 700, instruction: 'Continue onto South Usman Road' },
    { type: 'turn', distanceM: 800, instruction: 'Turn right onto Anna Salai' },
    { type: 'arrive', distanceM: 100, instruction: 'Arrive' },
  ];
  const total = REAL.reduce((a, x) => a + x.distanceM, 0);
  const pts = maneuverPoints(REAL);

  ok(!pts.some((x) => /South Usman/.test(x.instruction)),
    'a road renaming is never a maneuver', pts.map((x) => x.instruction).join(' | '));

  const short = pts.find((x) => /Dr MGR/.test(x.instruction));
  ok(short && short.legM === 62, 'a short leg is measured from the previous maneuver',
    `legM ${short?.legM}`);

  const g = createGuide({ steps: REAL, totalM: total, scenario: {} });
  const said = [];
  let now = 0;
  for (let m = 0; m <= total; m += 6.25) {
    now += 500;
    const a = g.due({ progressM: m, speedKmh: 45, position: null, now });
    if (a) { g.commit(a, now); said.push(a); }
  }
  for (const a of said) console.log(`      ${a.kind.padEnd(13)} ${a.text}`);

  ok(!said.some((a) => /South Usman/.test(a.text)), 'the renaming is never spoken');

  const mgr = said.filter((a) => /Dr MGR/.test(a.text));
  ok(mgr.length === 1 && mgr[0].kind === 'maneuver_now',
    'a junction continuation gets the final call only',
    mgr.map((a) => a.kind).join(', ') || 'nothing');

  // The rider must not be warned about the turn AFTER the one they are
  // approaching: that is how a rider takes the second instruction at the
  // first junction.
  const firstNow = said.findIndex((a) => /Lake Area/.test(a.text) && a.kind === 'maneuver_now');
  const mgrIdx = said.findIndex((a) => /Dr MGR/.test(a.text));
  ok(firstNow !== -1 && mgrIdx > firstNow, 'the next-but-one turn is not announced early');
}

console.log('\nGuidance: wording\n');
{
  ok(speakDistance(5) === 'now', '"now" under 15 metres');
  ok(speakDistance(196) === '200 meters', 'rounded to the nearest ten');
  ok(speakDistance(1420) === '1.4 kilometers', 'kilometres past 1000');
  ok(capWords('a b c d e f g h i j k l m n o p q').split(/\s+/).length === 15,
    'cap truncates to 15 words');
}

console.log(`\n  ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  ${f}`);
}
console.log();
process.exit(failures.length ? 1 : 0);

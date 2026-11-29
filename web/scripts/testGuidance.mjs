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
  SPEECH_LEAD_S, MIN_ACTIONABLE_M, briefInstruction, followUpText, isSharp, SHORT_LEG_M,
} from '../src/sim/guidance.js';

let pass = 0;
const failures = [];
const ok = (cond, label, detail = '') => {
  if (cond) pass++;
  else failures.push(`${label}${detail ? `  (${detail})` : ''}`);
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${detail && !cond ? `  <- ${detail}` : ''}`);
};

// A route shaped like the Chennai demo: depart, three turns, arrive.
// NOTE ON SHAPE: each step carries the distance from ITS OWN maneuver to the
// NEXT one, which is what OSRM actually returns. So 'depart' holds the leg up
// to the first turn, and the first turn holds the leg to the second. These
// fixtures originally had it the other way round, which is the same mistake
// the code had - and a wrong fixture made the wrong code look correct.
const STEPS = [
  { type: 'depart', distanceM: 1200, instruction: 'Head south', location: { lat: 13.06, lon: 80.25 } },
  { type: 'turn', distanceM: 900, instruction: 'Turn left onto Usman Road', location: { lat: 13.05, lon: 80.24 } },
  { type: 'turn', distanceM: 800, instruction: 'Turn right onto Anna Salai', location: { lat: 13.04, lon: 80.23 } },
  { type: 'turn', distanceM: 100, instruction: 'Keep left at the fork', location: { lat: 13.03, lon: 80.22 } },
  { type: 'arrive', distanceM: 0, instruction: 'Arrive at destination', location: { lat: 13.02, lon: 80.21 } },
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
  ok(pts[0].at === 1200, 'the first maneuver is where the depart leg ends', `got ${pts[0].at}`);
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
    { type: 'depart', distanceM: 600, instruction: 'Head south' },
    { type: 'turn', distanceM: 62, instruction: 'Turn left onto Lake Area 1st Main Road' },
    // 62 metres later: the same junction, described as a second maneuver.
    { type: 'turn', distanceM: 700, instruction: 'Turn sharp left onto Dr MGR Salai' },
    // The road changes name. The rider does nothing at all.
    { type: 'new name', distanceM: 800, instruction: 'Continue onto South Usman Road' },
    { type: 'turn', distanceM: 100, instruction: 'Turn right onto Anna Salai' },
    { type: 'arrive', distanceM: 0, instruction: 'Arrive' },
  ];
  const total = REAL.reduce((a, x) => a + x.distanceM, 0);
  const pts = maneuverPoints(REAL);

  ok(!pts.some((x) => /South Usman/.test(x.instruction)),
    'a road renaming is never a maneuver', pts.map((x) => x.instruction).join(' | '));

  // The 62m leg no longer produces a point of its own - it is chained into
  // the maneuver before it. What must stay true is that the PAIR knows where
  // it ends, so the leg to whatever follows is measured from the second half
  // rather than the first.
  const chained = pts.find((x) => x.chained);
  ok(chained && chained.at === 600 && chained.endsAt === 662,
    'a chained pair starts at the first maneuver and ends at the second',
    `at ${chained?.at}, endsAt ${chained?.endsAt}`);
  const after = pts.find((x) => /Anna Salai/.test(x.instruction));
  ok(after && after.legM === 1500,
    'the following leg is measured from the END of the pair',
    `legM ${after?.legM}`);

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

  // Superseded deliberately. This used to assert that a junction
  // continuation got the FINAL call only - the best that could be done while
  // it was still announced separately, and still too late to act on (62m is
  // 5 seconds at 45 km/h). It is now folded into the previous call instead,
  // so its road name never appears on its own at all.
  const mgr = said.filter((a) => /Dr MGR/.test(a.text));
  ok(mgr.length === 0,
    'a junction continuation is never announced in its own right',
    mgr.map((a) => a.text).join(' | ') || 'none');
  ok(said.some((a) => a.kind === 'followup_sharp'),
    'it arrives as a stored follow-up once the first turn is behind the rider');

  // The rider must not be warned about the turn AFTER the one they are
  // approaching: that is how a rider takes the second instruction at the
  // first junction.
  // Rewritten for chaining. This used to check that the 62m continuation was
  // not announced before the turn in front of it - but that pair is now
  // deliberately spoken together, because separately the second half can
  // never be given notice. The rule it was really protecting still holds for
  // maneuvers that are genuinely separate, so it is tested against one.
  const firstNow = said.findIndex((a) => /Lake Area/.test(a.text) && a.kind === 'maneuver_now');
  const annaIdx = said.findIndex((a) => /Anna Salai/.test(a.text));
  ok(firstNow !== -1 && annaIdx > firstNow,
    'a separate turn further ahead is not announced before the current one',
    `now at ${firstNow}, next mentioned at ${annaIdx}`);
}

// --- lead time: the number a rider actually feels ------------------------
// Reported from use: "after the map passes the u-turn, the voice asks to take
// a u-turn". The final call used to fire at a FIXED 25 metres - two seconds at
// 45 km/h - and the sentence itself takes about 2.5s to speak, so it ended
// after the junction. Bands are now times with a speech allowance added
// before conversion, so a call FINISHES with room to act.
console.log('\nGuidance: lead time before the maneuver\n');
{
  const leadFor = (kmh) => {
    const v = kmh * 1000 / 3600;
    const pts = maneuverPoints(STEPS);
    const g = createGuide({ steps: STEPS, totalM: TOTAL_M, scenario: {} });
    const leads = [];
    let now = 0;
    for (let m = 0; m <= TOTAL_M; m += v * 0.5) {
      now += 500;
      const a = g.due({ progressM: m, speedKmh: kmh, position: null, now });
      if (!a) continue;
      g.commit(a, now);
      if (a.kind !== 'maneuver_now') continue;
      const pt = pts.find((x) => x.index === Number(a.key.split(':')[0]));
      if (pt) leads.push((pt.at - m) / v);
    }
    return leads;
  };

  for (const kmh of [25, 45, 70]) {
    const leads = leadFor(kmh);
    const worst = Math.min(...leads);
    console.log(`      ${kmh} km/h: final calls at ${leads.map((x) => x.toFixed(1) + 's').join(', ')}`);
    // The sentence takes ~2.5s to say. Anything under that FINISHES after the
    // junction, which is the bug this guards.
    // 8s, not merely "longer than the sentence". Before chaining, the worst
    // case on the real Chennai route was 4.8s at 45 km/h - the second half of
    // a 62m junction, which no lead time can rescue while it is announced
    // separately. Chaining lifted that to 11.1s.
    ok(leads.length > 0 && worst >= 8,
      `${kmh} km/h: every final call leaves room to speak AND act`,
      `worst ${worst.toFixed(1)}s`);
  }

  // A fixed distance cannot satisfy that at every speed, which is why the
  // bands are times. Same band, different metres.
  ok(bandMetres(BANDS[2], 70) > bandMetres(BANDS[2], 25),
    'the final call is further out at higher speed');
  ok(MIN_ACTIONABLE_M > 0, 'a maneuver already underneath the rider is skipped');
}

// --- chaining junctions that are really one -------------------------------
// OSRM describes one junction as two maneuvers 60-80m apart. Announced
// separately, the second CANNOT be given notice: 62m is 5 seconds at 45 km/h,
// so the rider hears it while already committing. Chaining moves it into the
// first call, which is made against the first maneuver's distance and has the
// full lead.
console.log('\nGuidance: chained junctions\n');
{
  ok(briefInstruction('Turn sharp left onto Dr MGR Salai') === 'sharp left',
    'brief: drops the verb and the road name', briefInstruction('Turn sharp left onto Dr MGR Salai'));
  ok(briefInstruction('Make a U-turn onto Dr MGR Salai') === 'U-turn'.toLowerCase(),
    'brief: a U-turn survives', briefInstruction('Make a U-turn onto Dr MGR Salai'));
  ok(briefInstruction('Continue slight left onto North Usman Road') === 'slight left',
    'brief: continue becomes the direction', briefInstruction('Continue slight left onto North Usman Road'));

  ok(isSharp('Turn sharp left onto X') && isSharp('Make a U-turn onto X'),
    'sharp turns and U-turns are recognised as sharp');
  ok(!isSharp('Turn left onto X') && !isSharp('Continue slight left onto X'),
    'ordinary turns are not');

  // The follow-up is a SINGLE action, not a restatement of both. Giving the
  // rider two instructions 500m before either is due was the thing that
  // confused: the second half is easy to hear as a correction of the first.
  ok(followUpText('Turn left onto Anna Salai') === 'Then left.',
    'a plain follow-up is one short action', followUpText('Turn left onto Anna Salai'));
  ok(followUpText('Turn sharp left onto Dr MGR Salai') === 'Slow down, sharp left.',
    'a sharp follow-up leads with the speed warning',
    followUpText('Turn sharp left onto Dr MGR Salai'));
  ok(followUpText('Make a U-turn onto X') === 'Slow down, u-turn.',
    'so does a U-turn', followUpText('Make a U-turn onto X'));

  // Same shape note as above: each step holds the leg AFTER its maneuver.
  const REAL = [
    { type: 'depart', distanceM: 600, instruction: 'Head south' },
    { type: 'turn', distanceM: 62, instruction: 'Turn left onto Lake Area 1st Main Road' },
    { type: 'turn', distanceM: 800, instruction: 'Turn sharp left onto Dr MGR Salai' },
    { type: 'turn', distanceM: 100, instruction: 'Turn right onto Anna Salai' },
    { type: 'arrive', distanceM: 0, instruction: 'Arrive' },
  ];
  const total = REAL.reduce((a, x) => a + x.distanceM, 0);
  const pts = maneuverPoints(REAL);
  ok(pts.length === 2, 'the pair becomes ONE announced maneuver', `${pts.length} calls`);
  ok(pts[0].chained === true && pts[0].at === 600,
    'announced at the FIRST maneuver, so it keeps the lead', String(pts[0].at));
  // Stored at parse time. When it fires there is no matcher, no model and no
  // network between passing the first turn and hearing the second.
  ok(pts[0].followUp && pts[0].followUp.text === 'Slow down, sharp left.',
    'the second instruction is STORED, ready to speak', JSON.stringify(pts[0].followUp));
  ok(pts[0].followUp && pts[0].followUp.at === 662,
    'the stored follow-up knows where its maneuver is', String(pts[0].followUp?.at));

  const g = createGuide({ steps: REAL, totalM: total, scenario: {} });
  const said = [];
  let now = 0;
  for (let m = 0; m <= total; m += 6.25) {
    now += 500;
    const a = g.due({ progressM: m, speedKmh: 45, position: null, now });
    if (a) { g.commit(a, now); said.push(a); }
  }
  for (const a of said) console.log(`      ${a.kind.padEnd(13)} ${a.text}`);
  const firstNowIdx = said.findIndex((a) => a.kind === 'maneuver_now' && /Lake Area/.test(a.text));
  const followIdx = said.findIndex((a) => a.kind === 'followup_sharp');

  ok(!said.some((a) => /Dr MGR/.test(a.text)),
    'the second road name is never spoken - the rider is already committed');
  ok(!said.some((a) => /Lake Area.*then/i.test(a.text)),
    'the first call carries ONE instruction, not two');
  ok(followIdx !== -1 && followIdx > firstNowIdx,
    'the stored follow-up is spoken AFTER the first turn, not with it',
    `first at ${firstNowIdx}, follow-up at ${followIdx}`);
  ok(followIdx !== -1 && /slow down/i.test(said[followIdx].text),
    'and it tells the rider to slow down, because the turn is sharp',
    said[followIdx]?.text);
}

// --- when the gap is too short to deliver the follow-up -------------------
// The follow-up buys time only if the gap gives it room. The gap is fixed by
// the road; the time it buys depends on speed. Measured before this existed:
// a 25m gap at 70 km/h fired with 1.1s left - still being spoken as the rider
// entered the turn - and a 12m gap was dropped silently, so a sharp left went
// completely unannounced.
console.log('\nGuidance: short gaps between a pair of maneuvers\n');
{
  const run = (gapM, kmh) => {
    const STEPS = [
      { type: 'depart', distanceM: 600, instruction: 'Head south' },
      { type: 'turn', distanceM: gapM, instruction: 'Turn left onto Lake Area 1st Main Road' },
      { type: 'turn', distanceM: 800, instruction: 'Turn sharp left onto Dr MGR Salai' },
      { type: 'turn', distanceM: 100, instruction: 'Turn right onto Anna Salai' },
      { type: 'arrive', distanceM: 0, instruction: 'Arrive' },
    ];
    const total = STEPS.reduce((a, x) => a + x.distanceM, 0);
    const v = kmh * 1000 / 3600;
    const g = createGuide({ steps: STEPS, totalM: total, scenario: {} });
    let now = 0; let firstNow = null; let follow = null;
    for (let m = 0; m <= total; m += v * 0.5) {
      now += 500;
      const a = g.due({ progressM: m, speedKmh: kmh, position: null, now });
      if (!a) continue;
      g.commit(a, now);
      if (a.kind === 'maneuver_now' && /Lake Area/.test(a.text)) firstNow = a.text;
      if (a.kind.startsWith('followup')) follow = { text: a.text, secs: (600 + gapM - m) / v };
    }
    return { firstNow, follow };
  };

  // Roomy: the first call stays a single instruction, as designed.
  const roomy = run(62, 45);
  console.log(`      62m @45: "${roomy.firstNow}" + "${roomy.follow?.text}"`);
  ok(!/then/.test(roomy.firstNow || ''), 'roomy gap: first call carries one instruction', roomy.firstNow);
  ok(roomy.follow && roomy.follow.secs >= 3, 'roomy gap: follow-up has room to act on',
    `${roomy.follow?.secs.toFixed(1)}s`);

  // Tight: deliverable, but with no room afterwards - so the rider is told to
  // arrive slow BEFORE the first turn.
  for (const [gap, kmh] of [[25, 45], [25, 70], [62, 70]]) {
    const r = run(gap, kmh);
    ok(/slow down/i.test(r.firstNow || ''),
      `${gap}m @${kmh}: the speed warning moves to the first call`, r.firstNow);
    ok(Boolean(r.follow), `${gap}m @${kmh}: the follow-up still arrives`, r.follow?.text);
  }

  // Undeliverable: no sample can catch it, so it is merged rather than lost.
  for (const kmh of [45, 70]) {
    const r = run(12, kmh);
    console.log(`      12m @${kmh}: "${r.firstNow}"`);
    ok(/then sharp left/.test(r.firstNow || ''),
      `12m @${kmh}: an undeliverable follow-up is merged, never dropped`, r.firstNow);
    ok(/slow down/i.test(r.firstNow || ''),
      `12m @${kmh}: the tightest gap still gets the speed warning`, r.firstNow);
    ok(!r.follow, `12m @${kmh}: and it is not also spoken afterwards into thin air`,
      r.follow?.text);
    ok((r.firstNow || '').split(/\s+/).filter(Boolean).length <= 15,
      `12m @${kmh}: the merged line is still under 15 words`, r.firstNow);
  }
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

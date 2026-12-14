// node test/router.test.mjs test/out/graph.json
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Graph, RULES, PROFILES, F, DEFAULTS } from '../site/router.js';

const g = new Graph(JSON.parse(readFileSync(process.argv[2], 'utf8')));
const node = (lon, lat) => g.nearest(lon, lat);
// most tests exercise dismounting; the app default (no walking) is tested separately
const route = (s, t, o = {}) => g.route(s, t, { allowWalk: true, ...o });
const LON0 = 30.30, LAT0 = 59.93, DLON = 0.0027, DLAT = 0.00135;
const at = (i, j) => node(LON0 + j * DLON, LAT0 + i * DLAT);

function ridingLefts(res) {
  let n = 0;
  for (let i = 1; i < res.legs.length; i++) {
    const p = res.legs[i - 1], c = res.legs[i];
    if (p.mode === 0 && c.mode === 0 && g.rideDeg[g.tail(c.de)] >= 3) {
      const a = g.turnAngle(p.de, c.de);
      if (a < -40 || Math.abs(a) > 150) n++;
    }
  }
  return n;
}
const fmt = (r) => `${r.stats.distM.toFixed(0)} m, infra ${r.stats.infraM.toFixed(0)} m, pavement ${r.stats.pavementM.toFixed(0)} m, ${(r.stats.timeS / 60).toFixed(1)} min, walk ${r.stats.walkM.toFixed(0)} m, dismounts ${r.stats.dismounts}, L${r.stats.lefts}/R${r.stats.rights}`;

let pass = 0;
const test = (name, fn) => { fn(); pass++; console.log('ok -', name); };

console.log(`graph: ${g.N} nodes, ${g.M} edges`);

// Riding east along Row 0 then north up Col 3 = a left turn at (0,3).
const A = at(0, 1), B = at(3, 3);

test('no-rule route takes the left turn', () => {
  const r = route(A, B, { rules: RULES.none, turnPenalty: { right: 3000 } });
  console.log('   none :', fmt(r));
  assert.ok(r.stats.lefts >= 1);
  assert.equal(r.stats.dismounts, 0);
});

test('2027 rules: never a riding left or U-turn at a junction', () => {
  const r = route(A, B, { rules: RULES.y2027, turnPenalty: { right: 3000 } });
  console.log('   2027 :', fmt(r));
  assert.equal(ridingLefts(r), 0);
  assert.equal(r.stats.lefts, 0);
});

test('2027 rules hold for every pair of grid nodes', () => {
  let routes = 0;
  for (let i1 = 0; i1 < 5; i1++) for (let j1 = 0; j1 < 5; j1++)
    for (let i2 = 0; i2 < 5; i2++) for (let j2 = 0; j2 < 5; j2++) {
      const r = route(at(i1, j1), at(i2, j2), { rules: RULES.y2027 });
      assert.ok(r, `no route ${i1},${j1} -> ${i2},${j2}`);
      assert.equal(ridingLefts(r), 0);
      routes++;
    }
  console.log(`   ${routes} routes checked`);
});

test('2027 + no walking: it circles the block with right turns', () => {
  // west on Row 1 then north on Col 1 would be a right; force the east-then-north case
  const r = route(at(1, 0), at(3, 3), { rules: RULES.y2027, dismountPenalty: 5000, remountPenalty: 5000 });
  console.log('   2027 no-walk:', fmt(r));
  assert.equal(r.stats.dismounts, 0);
  assert.equal(ridingLefts(r), 0);
  assert.ok(r.stats.rights >= 1);
});

test('legacy rule: left off a residential street allowed, off the 4-lane tram avenue not', () => {
  // ride east on Row 0, turn left into Col 3: allowed under legacy
  const r1 = route(A, B, { rules: RULES.legacy, turnPenalty: { right: 3000 } });
  console.log('   legacy:', fmt(r1));
  assert.ok(r1.stats.lefts >= 1);
  // east on Tram avenue (row 2) from (2,0) to (4,2): needs a left off the avenue
  const r2 = route(at(2, 0), at(4, 2), { rules: RULES.legacy, dismountPenalty: 5000, remountPenalty: 5000 });
  for (let i = 1; i < r2.legs.length; i++) {
    const p = r2.legs[i - 1], c = r2.legs[i];
    if (g.names[g.nm[p.de >> 1]] === 'Tram avenue' && p.mode === 0 && c.mode === 0)
      assert.ok(g.turnAngle(p.de, c.de) >= -40, 'left turn off tram avenue');
  }
});

test('tram detected on the avenue', () => {
  let tram = 0;
  for (let e = 0; e < g.M; e++) if (g.names[g.nm[e]] === 'Tram avenue' && (g.fl[e] & 16)) tram++;
  assert.ok(tram >= 3, `tram edges: ${tram}`);
});

test('one-way street is walked or avoided against traffic', () => {
  const r = route(at(4, 4), at(0, 4), { rules: RULES.none });
  for (const l of r.legs) if (g.names[g.nm[l.de >> 1]] === 'Col 4' && l.mode === 0) assert.ok(g.canRide(l.de));
});

test('avoid movable bridges', () => {
  const far = node(LON0, LAT0 + 6 * DLAT);
  assert.ok(route(at(0, 0), far, {}));
  assert.equal(route(at(0, 0), far, { avoidMovableBridges: true }), null);
});

test('GeoJSON output alternates ride/walk features', () => {
  const r = route(A, B, { rules: RULES.y2027 });
  const fc = g.toGeoJSON(r);
  assert.ok(fc.features.length >= 1);
  for (let i = 1; i < fc.features.length; i++) assert.notEqual(fc.features[i].properties.mode, fc.features[i - 1].properties.mode);
});

const nameOf = (de) => g.names[g.nm[de >> 1]];

test('bike lane is detected per direction', () => {
  let east = 0, west = 0;
  for (let e = 0; e < g.M; e++) if (g.names[g.nm[e]] === 'Lane street') {
    const eastward = g.lon[g.b[e]] > g.lon[g.a[e]];
    if (g.hasInfra(eastward ? 2 * e : 2 * e + 1)) east++;
    if (g.hasInfra(eastward ? 2 * e + 1 : 2 * e)) west++;
  }
  assert.ok(east >= 4, `east ${east}`);
  assert.equal(west, 0);
});

test('preferring bike lanes pulls the route onto Lane street', () => {
  const opts = { rules: RULES.none, profile: PROFILES.bike };
  const plain = route(at(0, 0), at(2, 4), { ...opts, infraPreference: 1 });
  const keen = route(at(0, 0), at(2, 4), { ...opts, infraPreference: 3 });
  console.log('   pref 1:', fmt(plain));
  console.log('   pref 3:', fmt(keen));
  assert.ok(keen.stats.infraM >= 400, 'should ride most of Lane street');
  assert.ok(keen.stats.infraM > plain.stats.infraM);
  assert.equal(keen.stats.walkM, 0, 'a lane preference must not make walking attractive');
  assert.ok(keen.stats.infraM >= plain.stats.infraM);
});

for (const profile of [PROFILES.bike, PROFILES.ebike]) {
  test(`2027 rules hold for every grid pair (${profile})`, () => {
    for (let i1 = 0; i1 < 5; i1++) for (let j1 = 0; j1 < 5; j1++)
      for (let i2 = 0; i2 < 5; i2++) for (let j2 = 0; j2 < 5; j2++) {
        const r = route(at(i1, j1), at(i2, j2), { rules: RULES.y2027, profile });
        assert.ok(r);
        assert.equal(ridingLefts(r), 0);
      }
  });
}

test('e-bike (СИМ) rides the park footway, a bike has to walk or detour', () => {
  const e = route(at(3, 0), at(3, 4), { rules: RULES.none, profile: PROFILES.ebike });
  const b = route(at(3, 0), at(3, 4), { rules: RULES.none, profile: PROFILES.bike });
  console.log('   ebike:', fmt(e));
  console.log('   bike :', fmt(b));
  assert.ok(e.stats.pavementM > 500);
  assert.equal(e.stats.walkM, 0);
  for (const l of b.legs) if (l.mode === 0) assert.notEqual(nameOf(l.de), 'Park alley');
  assert.ok(e.stats.timeS < b.stats.timeS);
});

test('e-bike may not ride a carriageway with a limit above 60 km/h', () => {
  const r = route(at(0, 0), at(4, 0), { rules: RULES.none, profile: PROFILES.ebike });
  for (const l of r.legs) if (l.mode === 0) assert.notEqual(nameOf(l.de), 'Fast road');
  const b = route(at(0, 0), at(4, 0), { rules: RULES.none, profile: PROFILES.bike });
  for (let e = 0; e < g.M; e++) if (g.names[g.nm[e]] === 'Fast road') { g.setProfile(PROFILES.bike); assert.ok(g.canRide(2 * e)); }
  assert.ok(b.legs.some((l) => l.mode === 0 && nameOf(l.de) === 'Fast road') || b.stats.walkM === 0);
});

test('e-bike is faster than a bike on the same streets', () => {
  const e = route(at(0, 1), at(0, 3), { rules: RULES.none, profile: PROFILES.ebike });
  const b = route(at(0, 1), at(0, 3), { rules: RULES.none, profile: PROFILES.bike });
  assert.ok(e.stats.timeS < b.stats.timeS * 0.8);
});

test('infrastructure layer lists the lane', () => {
  const fc = g.infraGeoJSON();
  assert.ok(fc.features.some((f) => f.properties.kind === 'lane'));
});

test('walking can be switched off entirely', () => {
  const r = route(A, B, { rules: RULES.y2027, allowWalk: false, turnPenalty: { right: 3000 } });
  console.log('   no-walk:', fmt(r));
  assert.ok(r);
  assert.ok(r.legs.every((l) => l.mode === 0));
  assert.equal(ridingLefts(r), 0);
  for (let i1 = 0; i1 < 5; i1++) for (let j1 = 0; j1 < 5; j1++)
    for (let i2 = 0; i2 < 5; i2++) for (let j2 = 0; j2 < 5; j2++) {
      for (const profile of Object.values(PROFILES)) {
        const q = route(at(i1, j1), at(i2, j2), { rules: RULES.y2027, allowWalk: false, profile });
        if (!q) continue; // some pairs need walking for some vehicles; that's allowed to fail
        assert.ok(q.legs.every((l) => l.mode === 0));
        assert.equal(ridingLefts(q), 0);
      }
    }
});

test('a footway dead end: bike without walking fails, e-bike rides, cargo fails', () => {
  const garden = node(LON0 + 5 * DLON, LAT0);
  const start = at(0, 2);
  assert.equal(route(start, garden, { profile: PROFILES.bike, allowWalk: false }), null);
  assert.ok(route(start, garden, { profile: PROFILES.bike }));
  assert.ok(route(start, garden, { profile: PROFILES.ebike, allowWalk: false }));
  assert.equal(route(start, garden, { profile: PROFILES.cargo, allowWalk: false }), null);
  assert.equal(route(start, garden, { profile: PROFILES.trike, allowWalk: false }), null);
});

test('cargo bikes stay off pavements and are slower than an e-bike', () => {
  for (const profile of [PROFILES.cargo, PROFILES.trike]) {
    const r = route(at(3, 0), at(3, 4), { rules: RULES.none, profile });
    assert.equal(r.stats.pavementM, 0);
    for (const l of r.legs) if (l.mode === 0) assert.notEqual(nameOf(l.de), 'Park alley');
  }
  const t = (profile) => route(at(0, 1), at(0, 3), { rules: RULES.none, profile }).stats.timeS;
  assert.ok(t(PROFILES.ebike) < t(PROFILES.cargo) && t(PROFILES.cargo) < t(PROFILES.trike));
});

test('walking is weighted: a short walk does not beat riding a busy road', () => {
  // ride north on the Fast road (primary) vs walk it: with zero dismount cost it must still ride
  const r = route(at(0, 0), at(2, 0), { profile: PROFILES.bike, dismountPenalty: 0, remountPenalty: 0 });
  assert.equal(r.stats.walkM, 0);
});

test('snapping: a click next to a footway snaps to the street for a bike', () => {
  // halfway along Garden path (footway) but 25 m north of Row 0's last block
  g.setProfile(PROFILES.bike);
  const s = g.snap(LON0 + 3.5 * DLON, LAT0 + 0.0002);
  assert.ok(g.canRide(2 * s.e) || g.canRide(2 * s.e + 1), 'snapped to a rideable street');
  assert.ok(s.t > 0.3 && s.t < 0.7, `mid-street, t=${s.t}`);
});

test('snapped endpoints: route starts and ends mid-street, no walking needed', () => {
  g.setProfile(PROFILES.bike);
  const s = g.snap(LON0 + 1.5 * DLON, LAT0);          // middle of Row 0, block 2
  const t = g.snap(LON0 + 3 * DLON, LAT0 + 3.5 * DLAT); // middle of Col 3, between rows 3 and 4
  for (const rules of [RULES.none, RULES.y2027]) {
    const r = route(s, t, { rules, allowWalk: false });
    assert.ok(r, rules);
    const fc = g.toGeoJSON(r);
    const first = fc.features[0].geometry.coordinates[0];
    const lastF = fc.features.at(-1).geometry.coordinates;
    const last = lastF[lastF.length - 1];
    assert.ok(Math.abs(first[0] - s.lon) < 1e-6 && Math.abs(first[1] - s.lat) < 1e-6, 'starts at the snapped point');
    assert.ok(Math.abs(last[0] - t.lon) < 1e-6 && Math.abs(last[1] - t.lat) < 1e-6, 'ends at the snapped point');
    if (rules === RULES.y2027) assert.equal(ridingLefts(r), 0);
    console.log(`   ${rules}:`, fmt(r));
  }
});

test('snapped endpoints on the same street', () => {
  g.setProfile(PROFILES.bike);
  const s = g.snap(LON0 + 1.2 * DLON, LAT0), t = g.snap(LON0 + 1.8 * DLON, LAT0);
  assert.equal(s.e, t.e);
  const r = route(s, t, { rules: RULES.y2027 });
  assert.equal(r.legs.length, 1);
  assert.ok(Math.abs(r.stats.distM - 0.6 * 150) < 10, `dist ${r.stats.distM}`);
});

test('by default the router never dismounts', () => {
  let routed = 0;
  for (let i1 = 0; i1 < 5; i1++) for (let j1 = 0; j1 < 5; j1++)
    for (let i2 = 0; i2 < 5; i2++) for (let j2 = 0; j2 < 5; j2++) {
      const r = g.route(at(i1, j1), at(i2, j2), { rules: RULES.y2027 });
      if (!r) continue;
      routed++;
      assert.ok(r.legs.every((l) => l.mode === 0));
      assert.equal(ridingLefts(r), 0);
    }
  assert.ok(routed > 300, `routed ${routed}`);
});

// ---- tiny hand-built graphs for turn edge cases (metres from an origin, two-way unless oneway)
function mini(nodes, edges) {
  const lon0 = 30.3, lat0 = 59.95, kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 110540;
  const ll = (p) => [lon0 + p[0] / kx, lat0 + p[1] / ky];
  const names = [''], E = { a: [], b: [], len: [], tb: [], te: [], sb: [], se: [], wt: [], cls: [], fl: [], lf: [], lb: [], bs: [], be: [], nm: [], geo: [] };
  const keys = Object.keys(nodes), id = Object.fromEntries(keys.map((k, i) => [k, i]));
  for (const [from, to, name, oneway, flags] of edges) {
    const [x1, y1] = nodes[from], [x2, y2] = nodes[to], L = Math.hypot(x2 - x1, y2 - y1);
    const brg = Math.round((Math.atan2(x2 - x1, y2 - y1) * 180 / Math.PI + 360) % 360);
    if (!names.includes(name)) names.push(name);
    const fl = flags ?? (F.ROAD | F.WALK | F.RIDE_FWD | F.EBIKE_FWD | (oneway ? 0 : F.RIDE_BWD | F.EBIKE_BWD));
    E.a.push(id[from]); E.b.push(id[to]); E.len.push(Math.round(L * 10));
    E.tb.push(Math.round(L / 4 * 10)); E.te.push(Math.round(L / 6 * 10)); E.sb.push(100); E.se.push(100);
    E.wt.push(Math.round(L / 1.25 * 10)); E.cls.push(4); E.fl.push(fl); E.lf.push(1); E.lb.push(1);
    E.bs.push(brg); E.be.push(brg); E.nm.push(names.indexOf(name)); E.geo.push([]);
  }
  const pts = keys.map((k) => ll(nodes[k]));
  return { graph: new Graph({ names, nodes: { lon: pts.map((p) => Math.round(p[0] * 1e6)), lat: pts.map((p) => Math.round(p[1] * 1e6)), zone: keys.map(() => 0) }, edges: E }), id, ll };
}
const legsUse = (r, G, a, b) => r && r.legs.some((l, i) => i > 0 && r.legs[i - 1].de >> 1 === a && l.de >> 1 === b);

test('end of a divided road: doubling back onto the other carriageway is a U-turn', () => {
  // westbound and eastbound carriageways (same name) meet at T; a two-way road continues west
  const { graph: G, id } = mini(
    { E1: [300, 6], T: [0, 0], E2: [300, -6], W: [-200, 0] },
    [['E1', 'T', 'Embankment', true], ['T', 'E2', 'Embankment', true], ['T', 'W', 'West road']]);
  G.setProfile(PROFILES.bike);
  const o = { ...DEFAULTS, rules: RULES.y2027 };
  assert.equal(G.turnCost(0, 2, id.T, o), -1, 'hairpin banned');                 // edge0 fwd -> edge1 fwd
  assert.ok(G.turnCost(0, 4, id.T, o) >= 0, 'continuing west is fine');
  assert.ok(G.turnCost(0, 2, id.T, { ...o, rules: RULES.none }) >= 0);
  const r = G.route(G.snap(...mini({ p: [150, 6] }, []).ll([150, 6])), G.snap(...mini({ p: [150, -6] }, []).ll([150, -6])), { rules: RULES.y2027 });
  assert.ok(!legsUse(r, G, 0, 1));
});

test('a left turn split over a short connector (-38° then -39°) is still a left turn', () => {
  // main road eastbound through J1; a 20 m connector bears 38° left to J2; street S2 leaves J2 39° further left
  const rad = (d) => d * Math.PI / 180;
  const J2 = [20 * Math.sin(rad(52)), 20 * Math.cos(rad(52))];
  const S2 = [J2[0] + 150 * Math.sin(rad(13)), J2[1] + 150 * Math.cos(rad(13))];
  const S3 = [J2[0] + 150 * Math.sin(rad(100)), J2[1] + 150 * Math.cos(rad(100))];
  const { graph: G, id, ll } = mini(
    { P0: [-200, 0], J1: [0, 0], P1: [200, 0], J2, S2, S3 },
    [['P0', 'J1', 'Main', true], ['J1', 'P1', 'Main', true], ['J1', 'J2', '', true], ['J2', 'S2', 'North street', true], ['J2', 'S3', 'East street', true]]);
  G.setProfile(PROFILES.bike);
  // exercise the multi-step logic with a single 40° threshold (by default the first 38° bend
  // off a road that carries straight on is already a left turn on its own)
  const o = { ...DEFAULTS, rules: RULES.y2027, leftAngleTurn: 40 };
  // (entering the connector is not a left turn by itself: it also leads to East street, bearing right)
  assert.ok(G.turnCost(0, 4, id.J1, o) >= 0 && G.turnCost(4, 6, id.J2, o) >= 0, 'each step alone looks allowed');
  assert.equal(G.comboCost(0, 4, 6, o), -1, 'but together they are a left turn');
  const from = G.snap(...ll([-100, 0])), to = G.snap(...ll([J2[0] + 75 * Math.sin(rad(13)), J2[1] + 75 * Math.cos(rad(13))]));
  assert.equal(G.route(from, to, { rules: RULES.y2027, leftAngleTurn: 40 }), null, 'no legal way in without dismounting');
  assert.equal(G.route(from, to, { rules: RULES.y2027 }), null, 'nor with default settings');
  const free = G.route(from, to, { rules: RULES.none });
  assert.ok(free && legsUse(free, G, 2, 3), 'without the rule it goes through the connector');
  assert.ok(G.route(from, G.snap(...ll([J2[0] + 75 * Math.sin(rad(100)), J2[1] + 75 * Math.cos(rad(100))])), { rules: RULES.y2027, leftAngleTurn: 40 }), 'the gentle path east stays open');
});

test('a bike path joined by a short footway is reachable without dismounting; a long footway is not a link', () => {
  g.setProfile(PROFILES.bike);
  const south = g.snap(LON0 + 1.3 * DLON, LAT0 - 0.000135), far = g.snap(LON0 + 4 * DLON, LAT0 - 0.0015);
  assert.equal(g.names[g.nm[south.e]], 'South bike path');
  const r = g.route(at(2, 2), south, { rules: RULES.none });
  assert.ok(r, 'reachable by riding');
  assert.ok(r.legs.every((l) => l.mode === 0));
  assert.ok(r.legs.some((l) => g.fl[l.de >> 1] & F.LINK), 'uses the access link');
  assert.equal(g.names[g.nm[far.e]], 'Far bike path');
  assert.equal(g.route(at(2, 2), far, { rules: RULES.none }), null, '90 m footway stays walk-only');
  assert.ok(g.route(at(2, 2), far, { rules: RULES.none, allowWalk: true }));
});

test('walking across pedestrian crossings only (24.6.1) opens a bike path across the street', () => {
  const path = F.WALK | F.RIDE_FWD | F.RIDE_BWD | F.EBIKE_FWD | F.EBIKE_BWD | F.INFRA_FWD | F.INFRA_BWD;
  const { graph: G, ll } = mini(
    { R0: [0, 0], R1: [200, 0], X: [200, 12], P1: [400, 12], Q: [200, -12], S: [200, -60] },
    [['R0', 'R1', 'Street'], ['R1', 'X', 'zebra', false, F.WALK | F.CROSSING], ['X', 'P1', 'Bike path', false, path],
     ['R1', 'Q', 'pavement', false, F.WALK], ['Q', 'S', 'Other path', false, path]]);
  G.setProfile(PROFILES.bike);
  const from = G.snap(...ll([100, 0])), toPath = G.snap(...ll([300, 12])), toOther = G.snap(...ll([200, -40]));
  assert.equal(G.route(from, toPath, { rules: RULES.y2027 }), null, 'no dismounting: unreachable');
  const r = G.route(from, toPath, { rules: RULES.y2027, walkCrossings: true });
  assert.ok(r && r.stats.dismounts === 1 && Math.round(r.stats.walkM) === 12, 'walks just the zebra');
  assert.equal(G.route(from, toOther, { rules: RULES.y2027, walkCrossings: true }), null, 'a plain pavement is not a crossing');
  assert.ok(G.route(from, toOther, { rules: RULES.y2027, allowWalk: true }));
});

test('doubling back through a tiny loop (two rights round an 8 m piece) is a U-turn', () => {
  // eastbound street S; at X an 8 m piece goes right to Y (a plain bend, not a junction),
  // then westbound street W runs back parallel, 8 m away
  const { graph: G, ll } = mini(
    { S0: [0, 0], X: [200, 0], S1: [300, 0], Y: [200, -8], W0: [0, -8] },
    [['S0', 'X', 'S', true], ['X', 'S1', 'S', true], ['X', 'Y', 'tiny'], ['Y', 'W0', 'S', true]]); // W0: the other carriageway of S
  for (const profile of [PROFILES.bike, PROFILES.ebike]) {
    G.setProfile(profile);
    const from = G.snap(...ll([100, 0])), to = G.snap(...ll([100, -8]));
    const free = G.route(from, to, { rules: RULES.none, profile });
    assert.ok(free && free.legs.some((l) => G.names[G.nm[l.de >> 1]] === 'tiny'), 'without the rule it loops');
    assert.equal(G.route(from, to, { rules: RULES.y2027, profile }), null, 'with the rule it may not');
  }
});

test('two right turns onto a different street a short block away are allowed', () => {
  const { graph: G, ll } = mini(
    { S0: [0, 0], X: [200, 0], S1: [300, 0], Y: [200, -25], W0: [0, -25], Y1: [200, -100] },
    [['S0', 'X', 'Lane', true], ['X', 'S1', 'Lane', true], ['X', 'Y', 'Cross street', true], ['Y', 'Y1', 'Cross street', true], ['Y', 'W0', 'Other avenue', true]]);
  G.setProfile(PROFILES.bike);
  const r = G.route(G.snap(...ll([100, 0])), G.snap(...ll([100, -25])), { rules: RULES.y2027 });
  assert.ok(r, 'right, then right again onto another street');
  assert.equal(r.stats.lefts, 0);
});

test('bearing off a road that carries straight on, 35° to the left, is a left turn (Заслонова → Боровая)', () => {
  // A street heading 54° meets a road; the road's other branch leaves at 18° (36° left of us)
  const rad = (d) => d * Math.PI / 180;
  const at = (b, d) => [d * Math.sin(rad(b)), d * Math.cos(rad(b))];
  const { graph: G, ll } = mini(
    { A: at(234, 150), J: [0, 0], C: at(54, 150), N: at(18, 150), S: at(198, 150) },
    [['A', 'J', 'Zaslonova'], ['J', 'C', 'Zaslonova'], ['S', 'J', 'Borovaya'], ['J', 'N', 'Borovaya']]);
  G.setProfile(PROFILES.bike);
  const from = G.snap(...ll(at(234, 75))), to = G.snap(...ll(at(18, 75)));
  const r = G.route(from, to, { rules: RULES.y2027 });
  assert.ok(!r || !r.legs.some((l, i) => i && G.names[G.nm[r.legs[i - 1].de >> 1]] === 'Zaslonova' && G.names[G.nm[l.de >> 1]] === 'Borovaya'),
    'may not bear left from Zaslonova onto Borovaya');
  assert.ok(G.route(from, to, { rules: RULES.none }), 'fine without the rule');
  // but where the road itself bends 35° and nothing goes straight on, it is not a turn
  const bend = mini({ A: at(234, 150), J: [0, 0], N: at(18, 150), E: at(110, 150) },
    [['A', 'J', 'Road'], ['J', 'N', 'Road'], ['J', 'E', 'Side street']]);
  bend.graph.setProfile(PROFILES.bike);
  assert.ok(bend.graph.route(bend.graph.snap(...bend.ll(at(234, 75))), bend.graph.snap(...bend.ll(at(18, 75))), { rules: RULES.y2027 }),
    'following a road round its own 36° bend is allowed');
});

test('divided road: the finish may be on either carriageway (no loop to reach the far one)', () => {
  // Avenue: southbound carriageway at x=0, northbound at x=20. Mira comes from the west
  // and crosses both. The click is 8 m from the northbound and 12 m from the southbound one.
  const { graph: G, ll } = mini(
    { M0: [-200, 0], W: [0, 0], E: [20, 0], M1: [220, 0],
      SN: [0, 300], SS: [0, -300], NS: [20, -300], NN: [20, 300] },
    [['M0', 'W', 'Mira', true], ['W', 'E', 'Mira', true], ['E', 'M1', 'Mira', true],
     ['SN', 'W', 'Avenue', true], ['W', 'SS', 'Avenue', true],
     ['NS', 'E', 'Avenue', true], ['E', 'NN', 'Avenue', true]]);
  G.setProfile(PROFILES.bike);
  const from = G.snap(...ll([-100, 0]));
  const click = ll([12, -60]);
  const one = G.snap(...click), all = G.snapAll(...click);
  assert.equal(G.startBearing(2 * one.e) < 90 || G.startBearing(2 * one.e) > 270, true, 'nearest is the northbound carriageway');
  assert.ok(all.length >= 2, 'both carriageways are candidates');
  for (const rules of [RULES.legacy, RULES.y2027]) {
    const single = G.route(from, one, { rules });
    const multi = G.route(from, all, { rules });
    assert.ok(multi, rules);
    assert.ok(multi.stats.distM < 300, `${rules}: turn right onto the near side, ${multi.stats.distM.toFixed(0)} m`);
    assert.ok(!single || single.stats.distM > multi.stats.distM, `${rules}: single snap is worse or impossible`);
    assert.equal(multi.stats.lefts, 0);
  }
});

test('no-electric zone (park rules): e-bikes may not ride or push through, bicycles may', () => {
  const park = F.WALK | F.RIDE_FWD | F.RIDE_BWD | F.NO_ELECTRIC;      // EBIKE flags cleared by the build
  const { graph: G, ll } = mini(
    { A: [0, 0], P: [200, 0], B: [400, 0], D1: [0, -300], D2: [400, -300] },
    [['A', 'P', 'Park path', false, park], ['P', 'B', 'Park path', false, park],
     ['A', 'D1', 'Detour'], ['D1', 'D2', 'Detour'], ['D2', 'B', 'Detour']]);
  const from = ll([0, -10]), to = ll([400, -10]);
  G.setProfile(PROFILES.bike);
  const b = G.route(G.snapAll(...from), G.snapAll(...to), { rules: RULES.none });
  assert.ok(b.legs.some((l) => G.names[G.nm[l.de >> 1]] === 'Park path'), 'bicycle goes through the park');
  for (const profile of [PROFILES.ebike, PROFILES.cargo]) {
    G.setProfile(profile);
    for (const extra of [{}, { allowWalk: true }]) {
      const r = G.route(G.snapAll(...from), G.snapAll(...to), { rules: RULES.none, profile, ...extra });
      assert.ok(r && !r.legs.some((l) => G.names[G.nm[l.de >> 1]] === 'Park path'), `${profile} ${JSON.stringify(extra)} keeps out`);
    }
  }
});

test('current rules: left allowed from a multi-lane road when the right lane may turn left (turn:lanes)', () => {
  const road = F.ROAD | F.WALK | F.RIDE_FWD | F.EBIKE_FWD;
  const mk = (rl) => mini({ A: [-200, 0], J: [0, 0], C: [200, 0], N: [0, 200] },
    [['A', 'J', 'Wide', true, road | (rl ? F.RLANE_LEFT_FWD : 0)], ['J', 'C', 'Wide', true, road], ['J', 'N', 'North']]);
  for (const [rl, want] of [[false, true], [true, false]]) {
    const { graph: G } = mk(rl);
    G.lf[0] = 3; // three lanes our way
    G.setProfile(PROFILES.bike);
    const banned = G.turnCost(0, 4, 1, { ...DEFAULTS, rules: RULES.legacy }) < 0;
    assert.equal(banned, want, rl ? 'right lane may turn left: allowed' : 'no such lane: banned');
    assert.ok(G.turnCost(0, 4, 1, { ...DEFAULTS, rules: RULES.y2027 }) < 0, '2027: banned regardless');
  }
});

test('a square is not a street to follow round a bend (Благовещенский мост → площадь Трезини → embankment)', () => {
  const rad = (d) => d * Math.PI / 180, at = (b, d, o = [0, 0]) => [o[0] + d * Math.sin(rad(b)), o[1] + d * Math.cos(rad(b))];
  // bridge heading north into J1 on the square; the square bends 37° left to J2, then the embankment 25° further left;
  // a straighter street also leaves J1 (so the bend is a turn), and a side street keeps J2 a junction
  const J2 = at(323, 41);
  const { graph: G, ll } = mini(
    { S: at(180, 200), J1: [0, 0], N: at(0, 150), J2, W: at(298, 200, J2), X: at(200, 120, J2) },
    [['S', 'J1', 'Bridge', true], ['J1', 'J2', 'площадь Трезини', true], ['J1', 'N', 'Line street'],
     ['J2', 'W', 'Embankment', true], ['J2', 'X', 'площадь Трезини']]);
  G.setProfile(PROFILES.bike);
  const r = G.route(G.snapAll(...ll(at(180, 100))), G.snapAll(...ll(at(298, 100, J2))), { rules: RULES.y2027 });
  assert.equal(r, null, 'a 62° left turn split over a square is still a left turn');
});

test('no-vehicles zone: no profile may ride or push a bike through', () => {
  const park = F.WALK | F.NO_VEHICLES | F.NO_ELECTRIC;                // RIDE/EBIKE flags cleared by the build
  const { graph: G, ll } = mini(
    { A: [0, 0], P: [200, 0], B: [400, 0], D1: [0, -300], D2: [400, -300] },
    [['A', 'P', 'Park path', false, park], ['P', 'B', 'Park path', false, park],
     ['A', 'D1', 'Detour'], ['D1', 'D2', 'Detour'], ['D2', 'B', 'Detour']]);
  for (const profile of Object.values(PROFILES)) {
    G.setProfile(profile);
    for (const extra of [{}, { allowWalk: true }]) {
      const r = G.route(G.snapAll(...ll([0, -10])), G.snapAll(...ll([400, -10])), { rules: RULES.none, profile, ...extra });
      assert.ok(r && !r.legs.some((l) => G.names[G.nm[l.de >> 1]] === 'Park path'), `${profile} ${JSON.stringify(extra)} keeps out`);
    }
  }
});

test('a branch that starts gently and then bends hard left is a left turn (Стрелка)', () => {
  const rad = (d) => d * Math.PI / 180, at = (b, d, o = [0, 0]) => [o[0] + d * Math.sin(rad(b)), o[1] + d * Math.cos(rad(b))];
  // embankment heading 45°; at J a bridge goes off right (150°); the square leaves at 30° for 20 m (K, a plain bend), then 340°
  const K = at(30, 20);
  const { graph: G, ll } = mini(
    { A: at(225, 150), J: [0, 0], BR: at(150, 200), K, N: at(340, 150, K) },
    [['A', 'J', 'Embankment', true], ['J', 'BR', 'Bridge', true], ['J', 'K', 'Square', true], ['K', 'N', 'Square', true]]);
  G.setProfile(PROFILES.bike);
  assert.ok(G.turnAngle(0, 4) < -40, `measured ${G.turnAngle(0, 4)}° (the first 20 m alone look like -15°)`);
  assert.equal(G.route(G.snapAll(...ll(at(225, 75))), G.snapAll(...ll(at(340, 75, K))), { rules: RULES.y2027 }), null);
  assert.ok(G.route(G.snapAll(...ll(at(225, 75))), G.snapAll(...ll(at(340, 75, K))), { rules: RULES.none }));
});

test('a left fork whose road bends away 50 m on is a left turn (Биржевой мост → Зоологический переулок)', () => {
  const rad = (d) => d * Math.PI / 180, at = (b, d, o = [0, 0]) => [o[0] + d * Math.sin(rad(b)), o[1] + d * Math.cos(rad(b))];
  // from the bridge heading 46°: Зоологический leaves at 38° for 51 m, then bends to 357° at a node where
  // two pavements also meet; Мытнинская leaves at 64°
  const Zb = at(38, 51);
  const pave = F.WALK | F.EBIKE_FWD | F.EBIKE_BWD | F.PAVEMENT;
  const { graph: G, ll } = mini(
    { A: at(226, 150), J: [0, 0], Zb, Z: at(357, 120, Zb), M: at(64, 150), P1: at(90, 30, Zb), P2: at(270, 30, Zb) },
    [['A', 'J', 'Bridge', true], ['J', 'Zb', 'Zoo lane', true], ['Zb', 'Z', 'Zoo lane', true], ['J', 'M', 'Embankment', true],
     ['Zb', 'P1', '', false, pave], ['Zb', 'P2', '', false, pave]]);
  G.setProfile(PROFILES.bike);
  assert.ok(G.turnAngle(0, 2) <= -25, `measured ${G.turnAngle(0, 2)}°`);
  assert.equal(G.route(G.snapAll(...ll(at(226, 75))), G.snapAll(...ll(at(357, 80, Zb))), { rules: RULES.y2027 }), null);
  assert.ok(G.route(G.snapAll(...ll(at(226, 75))), G.snapAll(...ll(at(64, 100))), { rules: RULES.y2027 }), 'the right fork stays open');
});

test('traffic lights are counted along the route, one per intersection', () => {
  g.setProfile(PROFILES.bike);
  const r0 = g.route(g.snapAll(LON0 + 0.5 * DLON, LAT0), g.snapAll(LON0 + 3.5 * DLON, LAT0), { rules: RULES.none });
  assert.equal(r0.stats.lights, 2, 'Row 0: lights at columns 2 and 3');
  // Row 4: lights at (4,1) and 20 m further on — one intersection
  const r4 = g.route(g.snapAll(LON0 + 0.5 * DLON, LAT0 + 4 * DLAT), g.snapAll(LON0 + 1.8 * DLON, LAT0 + 4 * DLAT), { rules: RULES.none });
  assert.equal(r4.stats.lights, 1, 'two signal nodes 20 m apart count once');
  const none = g.route(g.snapAll(LON0 + 0.5 * DLON, LAT0 + 1 * DLAT), g.snapAll(LON0 + 3.5 * DLON, LAT0 + 1 * DLAT), { rules: RULES.none });
  assert.equal(none.stats.lights, 0);
});

console.log(`\n${pass} tests passed`);

test('a right-only right lane before a slip road: carrying straight on is not allowed (Макарова → Тучков мост)', () => {
  // approach tagged through|through|right; at F a slip road peels off 8° right, the main road 3° right
  const rad = (d) => d * Math.PI / 180;
  const dir = (p, deg, L) => [p[0] + L * Math.sin(rad(deg)), p[1] + L * Math.cos(rad(deg))];
  const F0 = [0, 0];
  const { graph: G, id } = mini(
    { A: [0, -150], F: F0, S: dir(F0, 8, 120), M: dir(F0, 3, 120) },
    [['A', 'F', 'Embankment', true, F.ROAD | F.WALK | F.RIDE_FWD | F.EBIKE_FWD | F.RLANE_RIGHT_ONLY_FWD],
     ['F', 'S', 'Embankment', true], ['F', 'M', 'Embankment', true]]);
  G.setProfile(PROFILES.bike);
  const o = { ...DEFAULTS, rules: RULES.y2027 };
  assert.ok(G.turnCost(0, 2, id.F, o) >= 0, 'the slip road is the right lane');
  assert.equal(G.turnCost(0, 4, id.F, o), -1, 'straight on means leaving the right lane');
  assert.ok(G.turnCost(0, 4, id.F, { ...o, laneArrows: false }) >= 0, 'without lane arrows it is fine');
});

test('reachability map: no detours without rules; with the 2027 rules some streets cost more or are out of reach', () => {
  g.setProfile(PROFILES.bike);
  const src = g.snapAll(LON0 + 2 * DLON, LAT0 + 2 * DLAT + 0.00003, { allowWalk: false });
  const free = g.reachMap(src, { ...DEFAULTS, rules: RULES.none }, 5000);
  assert.ok(free.totalM > 0);
  assert.ok(free.share[0] > 0.99, `no detours without rules: ${free.share}`);
  const ruled = g.reachMap(src, { ...DEFAULTS, rules: RULES.y2027 }, 5000);
  assert.ok(Math.abs(ruled.share.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(ruled.share[0] < 0.99, `the rules make some trips longer: ${ruled.share}`);
  assert.equal(ruled.geojson.features.length, 5);
  // every street reached on the map is also reachable by an ordinary route
  const e = g.route(src, null, { ...DEFAULTS, rules: RULES.y2027, explore: true });
  assert.ok(e.edm.some((d) => d < Infinity));
});

test('a road curving gently past several short pieces is not a U-turn (набережная Карповки)', () => {
  // an embankment bending 66° in total over four short pieces between courtyard entrances
  const rad = (d) => d * Math.PI / 180;
  const pts = [[0, 0]], heads = [90, 100, 120, 140, 156];
  const lens = [60, 22, 23, 20, 80];
  for (let i = 0; i < heads.length; i++) { const [x, y] = pts[i]; pts.push([x + lens[i] * Math.sin(rad(heads[i])), y + lens[i] * Math.cos(rad(heads[i]))]); }
  const nodes = Object.fromEntries(pts.map((p, i) => [`N${i}`, p]));
  const edges = pts.slice(1).map((_, i) => [`N${i}`, `N${i + 1}`, 'Embankment']);
  // a courtyard lane at every inner node, so the short pieces are junction connectors
  for (let i = 1; i < pts.length - 1; i++) { nodes[`C${i}`] = [pts[i][0] + 30, pts[i][1] + 30]; edges.push([`N${i}`, `C${i}`, '']); }
  const { graph: G, ll } = mini(nodes, edges);
  G.setProfile(PROFILES.bike);
  const from = G.snap(...ll([20, 0])), to = G.snap(...ll(pts[5].map((v, j) => (v + pts[4][j]) / 2)));
  const r = G.route(from, to, { rules: RULES.y2027, allowWalk: false });
  assert.ok(r, 'reachable by riding straight along');
  assert.ok(r.stats.distM < 230, `no detour: ${r.stats.distM}`);
});

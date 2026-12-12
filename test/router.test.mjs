// node test/router.test.mjs test/out/graph.json
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Graph, RULES, PROFILES, F } from '../site/router.js';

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

console.log(`\n${pass} tests passed`);

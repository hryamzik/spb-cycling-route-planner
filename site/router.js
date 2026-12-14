// Turn-aware bicycle router.
//
// The search runs over (directed edge, mode) states instead of plain nodes,
// so it knows which way the rider arrived at every junction and can refuse
// left turns. Mode 0 = riding, mode 1 = walking beside the bike (dismounted).
// Switching modes costs time, which is how "dismount and cross at the
// pedestrian crossing" is priced against "go around the block".

export const F = {
  RIDE_FWD: 1, RIDE_BWD: 2, WALK: 4, ROAD: 8, TRAM: 16, MOVABLE: 32, STEPS: 64,
  INFRA_FWD: 128, INFRA_BWD: 256, EBIKE_FWD: 512, EBIKE_BWD: 1024, SIDEPATH: 2048, PAVEMENT: 4096,
  LINK: 8192, // short footway piece joining a bike path, ridden slowly
  CROSSING: 16384, // pedestrian crossing of a carriageway
  NO_ELECTRIC: 32768, // zone where electric vehicles are banned (e.g. Елагин остров park)
  RLANE_LEFT_FWD: 65536, RLANE_LEFT_BWD: 131072, // turn:lanes: the rightmost lane may turn left
  NO_VEHICLES: 262144, // zone no bicycle of any kind may enter, not even pushed (e.g. Елагин остров park)
  RLANE_RIGHT_ONLY_FWD: 524288, RLANE_RIGHT_ONLY_BWD: 1048576, // approach whose right lane turns right only
};

// Vehicle profiles. The graph stores permissions and times for two base
// classes (bicycle, СИМ); cargo profiles are derived from the СИМ class.
//   bike  - two-wheeled pedal bicycle (п. 1.2 "велосипед", 2027 wording)
//   ebike - pedal-assist up to 0.25 kW / 25 km/h: a СИМ under the 2027 rules,
//           may ride pavements where there is no bike path (24.21)
//   cargo - two-wheeled cargo e-bike: a СИМ, but over 35 kg, so no pavements
//           (24.21 exception), slower
//   trike - three-wheeled cargo bike: no longer a "велосипед" from 2027 (two
//           wheels only). Routed as a heavy СИМ assuming e-assist; legally
//           grey, see the UI note (п. 1.7)
export const PROFILES = { bike: 'bike', ebike: 'ebike', cargo: 'cargo', trike: 'trike' };
export const PROFILE_SPEC = {
  bike: { base: 'bike', pavements: false, timeFactor: 1, restricted: false },
  ebike: { base: 'ebike', pavements: true, timeFactor: 1, restricted: false },
  cargo: { base: 'ebike', pavements: false, timeFactor: 1.2, restricted: true },
  trike: { base: 'ebike', pavements: false, timeFactor: 1.4, restricted: true },
};

export const RULES = {
  // ПДД п. 24.8 in force from 1 March 2027 (Government decree No. 1622 of 28.11.2026):
  // no left turns or U-turns on any road, except inside bicycle zones.
  y2027: 'y2027',
  // ПДД п. 24.8 before March 2027: no left/U-turn on roads with trams or with
  // more than one lane in the direction of travel.
  legacy: 'legacy',
  // No restriction, for comparison.
  none: 'none',
};

export const DEFAULTS = {
  rules: RULES.y2027,
  profile: PROFILES.bike,
  infraPreference: 1.5, // extra weight on riding in traffic without a bike lane (1 = indifferent)
  avoidMovableBridges: false,
  pathsExempt: false,   // treat separate cycle paths as not being "roads"
  leftAngle: 40,        // degrees; a turn sharper than this to the left is a left turn
  leftAngleTurn: 25,    // ...or sharper than this, when a straighter way on exists (you leave your road)
  uturnAngle: 150,      // degrees
  laneArrows: true,     // where the right lane may only turn right (turn:lanes), only go right
  allowWalk: false,     // true: may dismount and push the bike (left turns, footways)
  walkCrossings: false, // true: may dismount just to walk across pedestrian crossings (24.6.1)
  walkFactor: 1.6,      // pushing a bike is less pleasant than riding: weight on walking time
  dismountPenalty: 150, // deciseconds
  remountPenalty: 100,
  turnPenalty: { straight: 10, right: 30, left: 80 },
};

const RIDE = 0, WALK = 1;
const SAME_STREET_MAX_BEND = 30; // degrees
const LIGHT_CLUSTER_M = 40;      // traffic lights closer than this along the route count as one
// a square's name wraps round its corners: following it is not following a street
// a right-only lane whose right-most way on bends less than this is a fork: only that way is allowed
const LANE_FORK_MAX_DEG = 30;
// detour classes for the reachability map (ratio of the distance with the rules to the distance without)
export const REACH_CLASSES = [
  { max: 1.25, label: 'почти без крюка' },
  { max: 2, label: 'до ×2' },
  { max: 3, label: '×2–3' },
  { max: 1e9, label: 'больше ×3' },
  { max: Infinity, label: 'не доехать' },
];
const SQUARE_RE = /(^|\s)(площадь|пл\.)(\s|$)/i;
const BEARING_FROM_M = 25, BEARING_REACH_M = 80; // a road's direction at a junction: between these distances along it
const CONNECTOR_MAX_M = 60;      // edges shorter than this between junctions are connectors
const SHORT_MAX_M = 30;          // edges shorter than this can make up a tiny loop (reversal check)
const CHAIN_MAX = 6, CHAIN_MAX_M = 100; // a run of connectors is judged as one manoeuvre up to this
const REVERSAL_MAX_M = 60;       // doubling back within this distance (through short pieces) is a U-turn

export class Graph {
  constructor(data) {
    const n = data.nodes, e = data.edges;
    this.names = data.names;
    this.built = data.built;
    this.N = n.lon.length;
    this.M = e.a.length;
    this.lon = Float64Array.from(n.lon, (v) => v / 1e6);
    this.lat = Float64Array.from(n.lat, (v) => v / 1e6);
    this.zone = Uint8Array.from(n.zone || new Array(this.N).fill(0));
    // traffic lights: on graph nodes, and inside edges (‰ of the edge length from a to b)
    this.nodeSig = Uint8Array.from(n.sig || new Array(this.N).fill(0));
    this.edgeSig = new Map();
    this.hasSignals = !!data.signals; // graphs built before lights were added have none
    if (data.signals) data.signals.e.forEach((e, i) => this.edgeSig.set(e, data.signals.f[i].map((x) => x / 1000)));
    this.a = Int32Array.from(e.a);
    this.b = Int32Array.from(e.b);
    this.len = Float64Array.from(e.len, (v) => v / 10);
    this.tb = Int32Array.from(e.tb);
    this.te = Int32Array.from(e.te);
    this.sb = Int16Array.from(e.sb);
    this.se = Int16Array.from(e.se);
    this.wt = Int32Array.from(e.wt);
    this.fl = Int32Array.from(e.fl);
    this.lf = Int8Array.from(e.lf);
    this.lb = Int8Array.from(e.lb);
    this.bs = Int16Array.from(e.bs);
    this.be = Int16Array.from(e.be);
    this.nm = Int32Array.from(e.nm);
    this.cls = e.cls ? Uint8Array.from(e.cls) : null; // road class (1 primary … 5 service, 7 cycleway, 9 footway)
    this.geo = e.geo;

    // CSR adjacency of directed edges leaving each node (de = 2*edge + dir)
    const deg = new Int32Array(this.N + 1);
    for (let i = 0; i < this.M; i++) { deg[this.a[i] + 1]++; deg[this.b[i] + 1]++; }
    for (let i = 0; i < this.N; i++) deg[i + 1] += deg[i];
    this.outStart = deg;
    this.out = new Int32Array(2 * this.M);
    const fill = deg.slice(0, this.N);
    for (let i = 0; i < this.M; i++) {
      this.out[fill[this.a[i]]++] = 2 * i;
      this.out[fill[this.b[i]]++] = 2 * i + 1;
    }
    // number of rideable edges at each node, per profile: a junction has three or more
    const degOf = (mask, noPavement = false) => {
      const d = new Uint8Array(this.N);
      for (let i = 0; i < this.M; i++) {
        if (!(this.fl[i] & mask) || (noPavement && (this.fl[i] & F.PAVEMENT)) || (this.fl[i] & F.CROSSING)) continue;
        if (d[this.a[i]] < 255) d[this.a[i]]++;
        if (this.a[i] !== this.b[i] && d[this.b[i]] < 255) d[this.b[i]]++;
      }
      return d;
    };
    this.degBike = degOf(F.RIDE_FWD | F.RIDE_BWD);
    this.degEbike = degOf(F.EBIKE_FWD | F.EBIKE_BWD);
    this.degCargo = degOf(F.EBIKE_FWD | F.EBIKE_BWD, true);
    this.setProfile(PROFILES.bike);
    this._costKey = null;
    this._buildIndex();
  }

  tail(de) { return de & 1 ? this.b[de >> 1] : this.a[de >> 1]; }
  head(de) { return de & 1 ? this.a[de >> 1] : this.b[de >> 1]; }
  setProfile(p) {
    const spec = PROFILE_SPEC[p] || PROFILE_SPEC.bike;
    this.profile = PROFILE_SPEC[p] ? p : PROFILES.bike;
    this.spec = spec;
    const sim = spec.base === 'ebike';
    this.rideDeg = !sim ? this.degBike : spec.pavements ? this.degEbike : this.degCargo;
    this._fwd = sim ? F.EBIKE_FWD : F.RIDE_FWD;
    this._bwd = sim ? F.EBIKE_BWD : F.RIDE_BWD;
    this._noPave = sim && !spec.pavements;
  }
  canRide(de) {
    const f = this.fl[de >> 1];
    if ((f & (de & 1 ? this._bwd : this._fwd)) === 0) return false;
    if (f & F.NO_VEHICLES) return false;
    if (this._noPave && (f & F.PAVEMENT)) return false;
    // 24.6.1 (2027) applies to СИМ too: a carriageway is crossed on a bike crossing, otherwise on foot
    if (f & F.CROSSING) return false;
    return true;
  }
  hasInfra(de) { return (this.fl[de >> 1] & (de & 1 ? F.INFRA_BWD : F.INFRA_FWD)) !== 0; }
  rideTime(e) { return this.spec.base === 'ebike' ? this.te[e] * this.spec.timeFactor : this.tb[e]; }

  /** Riding cost (deciseconds, weighted) of every directed edge, or -1 if not rideable. */
  _rideCosts(o) {
    const key = `${this.profile}|${o.infraPreference}`;
    if (this._costKey === key) return this._cost;
    const D = 2 * this.M, cost = this._cost && this._cost.length === D ? this._cost : new Float32Array(D);
    const eb = this.spec.base === 'ebike';
    for (let de = 0; de < D; de++) {
      if (!this.canRide(de)) { cost[de] = -1; continue; }
      const e = de >> 1, infra = this.hasInfra(de);
      const road = (this.fl[e] & F.ROAD) !== 0;
      let stress = (eb ? this.se[e] : this.sb[e]) / 100;
      let factor = 1;
      if (road && infra) stress = 1.0; // a bike lane makes the avenue calm
      else if (road) {
        // riding in traffic: the busier the road, the more the preference bites
        const busy = Math.min(1, Math.max(0.2, (stress - 0.9) / 0.55));
        factor = 1 + (o.infraPreference - 1) * busy;
      }
      cost[de] = this.rideTime(e) * stress * factor;
    }
    this._cost = cost; this._costKey = key;
    return cost;
  }
  canWalk(de) {
    const f = this.fl[de >> 1];
    // an electric vehicle may not be taken into a no-electric zone at all, not even pushed
    if (f & F.NO_VEHICLES) return false; // you may not even push a bike through
    return (f & F.WALK) !== 0 && !(this.spec && this.spec.base === 'ebike' && (f & F.NO_ELECTRIC));
  }
  startBearing(de) { const e = de >> 1; return de & 1 ? (this.be[e] + 180) % 360 : this.bs[e]; }
  endBearing(de) { const e = de >> 1; return de & 1 ? (this.bs[e] + 180) % 360 : this.be[e]; }
  lanesInDir(de) { const e = de >> 1; return de & 1 ? this.lb[e] : this.lf[e]; }

  /** Signed turn angle in degrees: negative = left, positive = right. */
  turnAngle(din, dout) {
    return ((this.farStart(dout) - this.farEnd(din) + 540) % 360) - 180;
  }

  /**
   * Direction of travel leaving the tail of de, measured to a point BEARING_REACH_M along
   * the road (continuing through plain bends if de is shorter). Roads often curve in the
   * last few metres before a junction; measuring further away gives the angle a rider
   * actually turns through. Cached per directed edge.
   */
  farStart(de) { return this._farDir(de, true); }

  /** Turn angle from the pieces' own directions (no look-ahead past short stubs): for adding up
   *  the bends along a run of short pieces, where each piece must count for what it is. */
  turnAngleLocal(din, dout) {
    return ((this._farDir(dout, false) - this.farEnd(din) + 540) % 360) - 180;
  }

  /** Direction of travel arriving at the head of de, measured from BEARING_REACH_M back. */
  farEnd(de) { return (this._farDir(de ^ 1, false) + 180) % 360; }

  // ahead = true: the road we turn onto (may look past short stubs to where the branch really
  // leads). ahead = false: looking back along the road we came from, where guessing a
  // continuation could pick a road we did not come along, so only obvious continuations.
  _farDir(de, ahead) {
    const cache = ahead ? '_farA' : '_farB';
    if (!this[cache]) this[cache] = new Int16Array(2 * this.M).fill(-1);
    let b = this[cache][de];
    if (b >= 0) return b;
    // Walk along the road from the tail of de (continuing through plain bends, and through
    // junctions along the same non-square street) and take the direction between the points
    // BEARING_FROM_M and BEARING_REACH_M along: where the road has settled after the junction.
    // A branch that starts gently and then bends hard (e.g. Биржевая площадь curving round the
    // Стрелка) is judged by where it really takes you.
    const x0 = this.lon[this.tail(de)], y0 = this.lat[this.tail(de)];
    const kx = Math.cos((y0 * Math.PI) / 180);
    const pts = [[x0, y0, 0]];
    let cur = de, dist = 0;
    for (let hop = 0; hop < 6 && dist < BEARING_REACH_M; hop++) {
      const c = this.coords(cur);
      for (let i = 1; i < c.length && dist < BEARING_REACH_M; i++) {
        const [px, py] = pts[pts.length - 1];
        dist += Math.hypot((c[i][0] - px) * kx, c[i][1] - py) * 111200;
        pts.push([c[i][0], c[i][1], dist]);
      }
      if (dist >= BEARING_REACH_M) break;
      const v = this.head(cur);
      let nxt = -1;
      if (this.outStart[v + 1] - this.outStart[v] === 2) {
        nxt = this.out[this.outStart[v]] === (cur ^ 1) ? this.out[this.outStart[v] + 1] : this.out[this.outStart[v]];
      } else {
        // only one way on for the same kind of way (road → road, path → path): follow it,
        // whatever pavements join here; otherwise follow the same (non-square) street
        const isRoad = (this.fl[cur >> 1] & F.ROAD) !== 0;
        let only = -1, count = 0;
        for (let k = this.outStart[v]; k < this.outStart[v + 1]; k++) {
          const d = this.out[k];
          if (d === (cur ^ 1) || ((this.fl[d >> 1] & F.ROAD) !== 0) !== isRoad) continue;
          count++; only = d;
        }
        if (count === 1) nxt = only;
        else {
          // follow the same (non-square) street if it carries on; otherwise the straightest way
          // of the same kind, if it bends no more than 45° (where this branch really leads)
          const nmCur = this.names[this.nm[cur >> 1]];
          let best = 999, right = -1, rightA = -999;
          for (let k = this.outStart[v]; k < this.outStart[v + 1]; k++) {
            const d = this.out[k];
            if (d === (cur ^ 1) || ((this.fl[d >> 1] & F.ROAD) !== 0) !== isRoad || !this.canRide(d)) continue;
            const sa = ((this.startBearing(d) - this.endBearing(cur) + 540) % 360) - 180, a = Math.abs(sa);
            if (nmCur && !SQUARE_RE.test(nmCur) && this.nm[d >> 1] === this.nm[cur >> 1] && a < 30 && a < best) { best = a; nxt = d; }
            if (a <= 60 && sa > rightA) { rightA = sa; right = d; }
          }
          // looking ahead past a short stub (e.g. 15 m + 11 m pieces before the real road):
          // follow its least-left way on (within 60° of straight). That never invents a left
          // turn; if every way on goes left, the branch does too.
          if (nxt < 0 && ahead && this.len[cur >> 1] < SHORT_MAX_M && right >= 0) nxt = right;
        }
      }
      if (nxt < 0) break;
      cur = nxt;
    }
    const at = (m) => {                      // point m metres along the walked polyline
      for (let i = 1; i < pts.length; i++) if (pts[i][2] >= m) {
        const [ax, ay, ad] = pts[i - 1], [bx, by, bd] = pts[i], u = bd > ad ? (m - ad) / (bd - ad) : 0;
        return [ax + u * (bx - ax), ay + u * (by - ay)];
      }
      return [pts[pts.length - 1][0], pts[pts.length - 1][1]];
    };
    const total = pts[pts.length - 1][2];
    let p, q;
    if (total >= BEARING_REACH_M) { p = at(BEARING_FROM_M); q = at(BEARING_REACH_M); }
    else if (total > 3) { p = [x0, y0]; q = at(total); }
    if (!p || (p[0] === q[0] && p[1] === q[1])) b = this.startBearing(de);
    else b = Math.round((Math.atan2((q[0] - p[0]) * kx, q[1] - p[1]) * 180 / Math.PI + 360) % 360) % 360;
    this[cache][de] = b;
    return b;
  }



  /** Coordinates [[lon,lat],...] of a directed edge, optionally only the part from f0 to f1. */
  coords(de, f0 = 0, f1 = 1) {
    const e = de >> 1, g = this.geo[e];
    const pts = [[this.lon[this.a[e]], this.lat[this.a[e]]]];
    let x = Math.round(this.lon[this.a[e]] * 1e6), y = Math.round(this.lat[this.a[e]] * 1e6);
    for (let i = 0; i < g.length; i += 2) { x += g[i]; y += g[i + 1]; pts.push([x / 1e6, y / 1e6]); }
    pts.push([this.lon[this.b[e]], this.lat[this.b[e]]]);
    if (de & 1) pts.reverse();
    if (f0 <= 0 && f1 >= 1) return pts;
    return cutLine(pts, f0, f1);
  }

  /**
   * Nearest point on a street, as { e, t, lon, lat, dist }: edge e, fraction t from a to b.
   * Prefers streets the current profile can ride; falls back to footways only when nothing
   * rideable is near (or when only walking is possible there).
   */
  snap(lon, lat, { allowWalk = true, radius = 400 } = {}) {
    if (!this._eidx) this._buildEdgeIndex();
    const { cellX, cellY, map } = this._eidx;
    const cx = Math.floor(lon / cellX), cy = Math.floor(lat / cellY);
    const kx = Math.cos((lat * Math.PI) / 180) * 111320, ky = 110540;
    const rings = Math.ceil(radius / 150);
    let ride = null, walk = null;
    const seen = new Set();
    for (let dx = -rings; dx <= rings; dx++) for (let dy = -rings; dy <= rings; dy++) {
      const list = map.get((cx + dx) * 1000003 + (cy + dy));
      if (!list) continue;
      for (const e of list) {
        if (seen.has(e)) continue;
        seen.add(e);
        const rideable = this.canRide(2 * e) || this.canRide(2 * e + 1);
        const walkable = allowWalk && this.canWalk(2 * e);
        if (!rideable && !walkable) continue;
        const p = projectOnto(this.coords(2 * e), lon, lat, kx, ky);
        if (p.dist > radius) continue;
        const cand = { e, t: p.t, lon: p.lon, lat: p.lat, dist: p.dist };
        if (rideable && (!ride || p.dist < ride.dist)) ride = cand;
        if (walkable && (!walk || p.dist < walk.dist)) walk = cand;
      }
    }
    // a rideable street within reasonable distance always wins over a pavement
    if (ride && (!walk || ride.dist <= 120 || ride.dist <= walk.dist + 60)) return ride;
    return walk || ride;
  }

  /**
   * All reasonable start/finish points for a click: the nearest rideable point, plus the
   * nearest point on every other rideable street within `extra` metres of it (the other
   * carriageway of a divided road, a parallel bike path). Each gets `pen` = its extra
   * distance in deciseconds so the nearer one wins when all else is equal.
   */
  snapAll(lon, lat, { allowWalk = true, radius = 400, extra = 25, perMetre = 5 } = {}) {
    const first = this.snap(lon, lat, { allowWalk, radius });
    if (!first) return [];
    if (!(this.canRide(2 * first.e) || this.canRide(2 * first.e + 1))) return [first];
    const { cellX, cellY, map } = this._eidx;
    const kx = Math.cos((lat * Math.PI) / 180) * 111320, ky = 110540;
    const cx = Math.floor(lon / cellX), cy = Math.floor(lat / cellY), out = [{ ...first, pen: 0 }];
    const seen = new Set([first.e]);
    const reach = first.dist + extra;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const e of map.get((cx + dx) * 1000003 + (cy + dy)) || []) {
        if (seen.has(e) || !(this.canRide(2 * e) || this.canRide(2 * e + 1))) continue;
        seen.add(e);
        const p = projectOnto(this.coords(2 * e), lon, lat, kx, ky);
        if (p.dist > reach) continue;
        out.push({ e, t: p.t, lon: p.lon, lat: p.lat, dist: p.dist, pen: Math.round((p.dist - first.dist) * perMetre) });
      }
    }
    // keep the nearest few, one per street name + direction would be ideal; nearest 8 is plenty
    return out.sort((a, b) => a.dist - b.dist).slice(0, 8);
  }

  _buildEdgeIndex() {
    const cellX = 0.0025, cellY = 0.00125; // ~140 m at St Petersburg's latitude
    const map = new Map();
    for (let e = 0; e < this.M; e++) {
      const c = this.coords(2 * e);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of c) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      for (let gx = Math.floor(x0 / cellX); gx <= Math.floor(x1 / cellX); gx++)
        for (let gy = Math.floor(y0 / cellY); gy <= Math.floor(y1 / cellY); gy++) {
          const k = gx * 1000003 + gy;
          let arr = map.get(k);
          if (!arr) map.set(k, (arr = []));
          arr.push(e);
        }
    }
    this._eidx = { cellX, cellY, map };
  }

  _buildIndex() {
    this.cell = 0.004;
    this.grid = new Map();
    for (let i = 0; i < this.N; i++) {
      if (this.outStart[i + 1] === this.outStart[i]) continue;
      const k = this._key(this.lon[i], this.lat[i]);
      let arr = this.grid.get(k);
      if (!arr) this.grid.set(k, (arr = []));
      arr.push(i);
    }
  }
  _key(lon, lat) { return Math.floor(lon / this.cell) * 100000 + Math.floor(lat / (this.cell / 2)); }

  /** Nearest graph node, preferring nodes that can be ridden from. */
  nearest(lon, lat, maxRings = 6) {
    const cx = Math.floor(lon / this.cell), cy = Math.floor(lat / (this.cell / 2));
    let best = -1, bestD = Infinity;
    for (let r = 0; r <= maxRings; r++) {
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const arr = this.grid.get((cx + dx) * 100000 + (cy + dy));
        if (!arr) continue;
        for (const i of arr) {
          let d = haversine(lon, lat, this.lon[i], this.lat[i]);
          if (this.rideDeg[i] === 0) d += 60; // prefer a place you can ride from
          if (d < bestD) { bestD = d; best = i; }
        }
      }
      if (best >= 0 && r >= 1) break;
    }
    return best;
  }

  /**
   * Decide whether riding from din onto dout at node v is allowed.
   * Returns a time penalty in deciseconds, or -1 if the turn is forbidden.
   */
  turnCost(din, dout, v, o) {
    let ang = this.turnAngle(din, dout);
    const junction = this.rideDeg[v] >= 3;
    const isU = Math.abs(ang) > o.uturnAngle;
    // Not a junction: just a bend in the road, unless the road doubles back on itself
    // (e.g. the two carriageways of a divided road meeting at its end).
    if (!junction && !isU) return 0;
    // Following the same street round a gentle bend is not "turning". Only gentle:
    // at the end of a divided road the "same street" continues on the opposite
    // carriageway, and that is a U-turn.
    const nIn = this.nm[din >> 1];
    if (junction && !isU && Math.abs(ang) <= SAME_STREET_MAX_BEND && this.names[nIn] && !SQUARE_RE.test(this.names[nIn]) &&
        this.nm[dout >> 1] === nIn && this._straightestSameName(din, v) === dout) ang = 0;
    // Leaving the straight-ahead road at an angle is a turn even if gentle: if a straighter
    // way on exists, a bend of leftAngleTurn or more to the left counts as a left turn.
    if (junction && ang < -o.leftAngleTurn && ang >= -o.leftAngle && this._straightestAt(din, v) !== dout)
      ang = -o.leftAngle - 1;
    // Lane arrows: where the right-hand lane of this approach may only turn right, a cyclist at
    // the right edge can only go the way it goes: the right-most way on. Anything else means
    // crossing lanes to the left. At a real right turn (≥ 30°) a way within 20° of it counts too;
    // at a fork (a slip road peeling off at a shallow angle) the right lane is the slip road, so
    // carrying straight on is not allowed.
    if (junction && o.laneArrows && o.rules !== RULES.none && !this.zone[v] &&
        (this.fl[din >> 1] & (din & 1 ? F.RLANE_RIGHT_ONLY_BWD : F.RLANE_RIGHT_ONLY_FWD))) {
      const rm = this._rightmostAt(din, v, o);
      if (rm.d >= 0 && dout !== rm.d && ((rm.a > 0 && rm.a < LANE_FORK_MAX_DEG) || this.turnAngle(din, dout) < rm.a - 20)) return -1;
    }
    return this._judge(ang, din, dout, v, o);
  }

  /** The right-most way on from din at v and its angle (roads and rideable ways, no U-turns). */
  _rightmostAt(din, v, o) {
    let best = -999, bestD = -1;
    for (let k = this.outStart[v]; k < this.outStart[v + 1]; k++) {
      const d = this.out[k];
      if (d === (din ^ 1) || !this.canRide(d) || !(this.fl[d >> 1] & F.ROAD)) continue;
      const a = this.turnAngle(din, d);
      if (Math.abs(a) <= o.uturnAngle && a > best) { best = a; bestD = d; }
    }
    return { d: bestD, a: best };
  }

  /** The straightest way on from din at v, over all roads and rideable ways (any vehicle). */
  _straightestAt(din, v) {
    if (!this._straight) this._straight = new Int32Array(2 * this.M).fill(-2);
    let best = this._straight[din];
    if (best !== -2) return best;
    let bestA = 999; best = -1;
    for (let k = this.outStart[v]; k < this.outStart[v + 1]; k++) {
      const d = this.out[k];
      if (d === (din ^ 1) || !(this.fl[d >> 1] & (F.ROAD | F.RIDE_FWD | F.RIDE_BWD | F.EBIKE_FWD | F.EBIKE_BWD))) continue;
      const a = Math.abs(this.turnAngle(din, d));
      if (a < bestA) { bestA = a; best = d; }
    }
    this._straight[din] = best;
    return best;
  }

  /**
   * A turn made through a short connector (across a median, a slip road) is one
   * manoeuvre: two small left bends of 35° each are still a left turn.
   * Returns the combined penalty or -1. Each single step must also be allowed.
   */
  comboCost(din, dmid, dout, o) {
    const ang = ((this.turnAngleLocal(din, dmid) + this.turnAngleLocal(dmid, dout) + 540) % 360) - 180;
    return this._judge(ang, din, dout, this.head(dmid), o);
  }

  /** Apply the rules to a turn of angle ang (negative = left). Penalty or -1. */
  _judge(ang, din, dout, v, o) {
    const isU = Math.abs(ang) > o.uturnAngle;
    const isLeft = ang < -o.leftAngle;
    const tp = o.turnPenalty;
    if (!isLeft && !isU) return ang > o.leftAngle ? tp.right : tp.straight;

    if (o.rules === RULES.none || this.zone[v]) return tp.left;
    if (o.rules === RULES.y2027) {
      if (o.pathsExempt && !(this.fl[din >> 1] & F.ROAD) && !(this.fl[dout >> 1] & F.ROAD)) return tp.left;
      return -1;
    }
    // legacy rule: only on the road you are leaving, if it has trams or 2+ lanes your way,
    // except where left turns are allowed from the right-hand lane (turn:lanes)
    const e = din >> 1;
    const rightLaneLeft = (this.fl[e] & (din & 1 ? F.RLANE_LEFT_BWD : F.RLANE_LEFT_FWD)) !== 0;
    if ((this.fl[e] & F.ROAD) && ((this.fl[e] & F.TRAM) || this.lanesInDir(din) > 1) && !(rightLaneLeft && !isU)) return -1;
    return tp.left;
  }

  /**
   * Reversing direction through a few short pieces is a U-turn when you end up going back
   * along the same road: same street name, or nameless pieces (pavements, loops, the other
   * carriageway). Two right turns onto a different named street are just two right turns.
   */
  _isUturnOnto(din0, dout) {
    const a = this.names[this.nm[din0 >> 1]], b = this.names[this.nm[dout >> 1]];
    if (a && b) return a === b;                  // named streets: same street = U-turn
    if (!a && !b) return true;                   // nameless loop, pavement to pavement
    // one named, one nameless: a nameless pavement/path is part of the street it runs along;
    // a nameless carriageway (side lane, service road) is a different road
    const unnamed = a ? dout : din0;
    return (this.fl[unnamed >> 1] & F.ROAD) === 0;
  }

  /** Angle between two pieces exactly where they meet (bearings over their end 15 m). */
  _vtx(din, dout) { return ((this.startBearing(dout) - this.endBearing(din) + 540) % 360) - 180; }
  /** How much a piece bends between its start and its end. */
  _bend(de) { return ((this.endBearing(de) - this.startBearing(de) + 540) % 360) - 180; }

  /** Any short edge: a reversal made through a run of these may be a U-turn. */
  _isShort(de) { return this.len[de >> 1] < SHORT_MAX_M; }

  /** A short rideable edge between two junctions: turns through it are judged together. */
  _isConnector(de) {
    return this.len[de >> 1] < CONNECTOR_MAX_M && this.rideDeg[this.head(de)] >= 3 && this.rideDeg[this.tail(de)] >= 3;
  }



  _straightestSameName(din, v) {
    const nIn = this.nm[din >> 1];
    let best = -1, bestA = 999;
    for (let k = this.outStart[v]; k < this.outStart[v + 1]; k++) {
      const d = this.out[k];
      if (d === (din ^ 1) || this.nm[d >> 1] !== nIn || !this.canRide(d)) continue;
      const a = Math.abs(this.turnAngle(din, d));
      if (a < bestA) { bestA = a; best = d; }
    }
    return best;
  }

  /**
   * Find the cheapest route.
   * src/dst are node indices, snapped points from snap() ({ e, t, ... }), or arrays of
   * snapped points (from snapAll): the route may start/finish at any of them, e.g. either
   * carriageway of a divided road. A snapped point's `pen` (deciseconds) is added to the cost.
   * Returns { legs: [{ de, mode, f0, f1 }], stats } or null.
   * f0/f1 are the fractions of the directed edge that the leg covers.
   */
  route(src, dst, options = {}) {
    const o = { ...DEFAULTS, ...options, turnPenalty: { ...DEFAULTS.turnPenalty, ...(options.turnPenalty || {}) } };
    const asList = (x) => (Array.isArray(x) ? (x.length ? x : null) : typeof x === 'object' && x !== null ? [x] : null);
    const srcList = asList(src), dstList = asList(dst);
    const srcSnap = srcList ? srcList[0] : null, dstSnap = dstList ? dstList[0] : null;
    const dstOn = new Map(); // edge -> snapped finish points on it
    if (dstList) for (const t of dstList) { if (!dstOn.has(t.e)) dstOn.set(t.e, []); dstOn.get(t.e).push(t); }
    const startSnap = new Map(); // start state -> the snapped start point it came from
    const explore = !!o.explore; // no target: reach everything, return distances per state
    if ((!srcSnap && !(src >= 0)) || (!explore && !dstSnap && !(dst >= 0))) return null;
    this.setProfile(o.profile);
    if (!srcSnap && !dstSnap && src === dst) return { legs: [], stats: emptyStats() };
    const rideCost = this._rideCosts(o);
    const vmax = this.spec.base === 'ebike' ? 22 / 3.6 / 0.95 : 17 / 3.6 / 0.95;
    const walkOk = (de) => this.canWalk(de) && (o.allowWalk || (o.walkCrossings && (this.fl[de >> 1] & F.CROSSING) !== 0));
    const blocked = (de) => o.avoidMovableBridges && (this.fl[de >> 1] & F.MOVABLE);
    const walkCost = (de) => this.wt[de >> 1] * o.walkFactor;

    const S = 4 * this.M;
    const g = new Float64Array(S).fill(Infinity);
    const prev = new Int32Array(S).fill(-1);
    const via = new Map(); // state -> connector edges ridden just before it (judged as one manoeuvre)
    const done = new Uint8Array(S);
    const heap = new Heap();
    const tl = explore ? 0 : dstSnap ? dstSnap.lon : this.lon[dst], ta = explore ? 0 : dstSnap ? dstSnap.lat : this.lat[dst];
    const h = explore ? () => 0 : (node) => (haversine(this.lon[node], this.lat[node], tl, ta) / vmax) * 10; // ds
    const dm = explore ? new Float32Array(S).fill(Infinity) : null; // metres ridden/walked to the end of each state's edge
    const edm = explore ? new Float32Array(this.M).fill(Infinity) : null; // shortest distance to the end of each edge
    const far = explore && o.exploreLimitM && srcSnap ? o.exploreLimitM : 0; // explore only this far from the start
    const push = (s, cost, from, chain = null) => {
      if (far) { const v = this.head(s >> 1); if (haversine(this.lon[v], this.lat[v], srcSnap.lon, srcSnap.lat) > far) return; }
      if (cost < g[s]) {
        g[s] = cost; prev[s] = from; heap.push(cost + h(this.head(s >> 1)), s);
        if (dm) {
          // every way found here is a legal one, so each edge keeps the shortest distance seen,
          // including short pieces and connectors that are ridden as part of a chain
          let L = from >= 0 ? dm[from] : 0;
          if (chain) for (const d of chain) { L += this.len[d >> 1]; if (L < edm[d >> 1]) edm[d >> 1] = L; }
          L += this.len[s >> 2];
          if (L < edm[s >> 2]) edm[s >> 2] = L;
          dm[s] = L;
        }
        if (chain) via.set(s, chain); else via.delete(s);
      }
    };

    // where along a directed edge a snapped point lies (0 = tail, 1 = head)
    const posOn = (snap, de) => (de & 1 ? 1 - snap.t : snap.t);

    // best way found so far to finish part-way along the target edge
    let best = Infinity, bestFrom = -1, bestDe = -1, bestMode = 0, bestVia = null, bestT = null, bestS0 = null;
    const offer = (cost, from, de, mode, chain = null, t = dstSnap, s0 = null) => {
      cost += t && t.pen ? t.pen : 0;
      if (cost < best) { best = cost; bestFrom = from; bestDe = de; bestMode = mode; bestVia = chain; bestT = t; bestS0 = s0; }
    };
    // offer every finish point on the edge of directed edge de: cost0 + cost of the part ridden
    const offerOn = (de, cost0, edgeCost, from, mode, chain = null) => {
      const ts = dstOn.get(de >> 1);
      if (ts) for (const t of ts) offer(cost0 + edgeCost * posOn(t, de), from, de, mode, chain, t);
    };
    // Ride on through a run of short pieces (< CONNECTOR_MAX_M), judging the manoeuvre as a
    // whole: a reversal of more than uturnAngle made through short pieces is a U-turn (tiny
    // loops of right turns round a bit of pavement, a jog round a median end), and between
    // junctions the accumulated angle must also pass the left-turn rule (two 35° bends = left).
    // hist: for the edge before the run and each piece so far, [edge, heading change since
    // the run started, distance travelled at the end of that edge]. Doubling back relative to
    // ANY of them within REVERSAL_MAX_M is a U-turn (not just relative to the start, since
    // earlier turns can cancel out). connSum/connDin: turn accumulated over the current run of
    // junction connectors and the edge before it (null when dcur is not a connector).
    const throughConnectors = (s, dcur, cost, chain, hist, lenSum, connSum, connDin) => {
      const w = this.head(dcur), hCur = hist[hist.length - 1][1];
      for (let i = this.outStart[w]; i < this.outStart[w + 1]; i++) {
        const d2 = this.out[i];
        if (d2 === (dcur ^ 1) || blocked(d2) || rideCost[d2] < 0) continue;
        const t2 = this.turnCost(dcur, d2, w, o);
        if (t2 < 0) continue;
        // heading change summed from the real geometry: the angle at each node plus the bend
        // inside each piece. (Far bearings look 25–80 m ahead and behind, so on a curving road
        // made of short pieces they count the same curve again at every node.)
        const a2 = this._vtx(dcur, d2), h2 = hCur + a2;
        let reversed = false;
        for (const [dk, hk, ek] of hist) {
          if (lenSum - ek > REVERSAL_MAX_M || Math.abs(h2 - hk) <= o.uturnAngle) continue;
          if (this._isUturnOnto(dk, d2) && this._judge(h2 > hk ? 180 : -180, dk, d2, w, o) < 0) { reversed = true; break; }
        }
        if (reversed) continue; // doubled back: a U-turn
        if (connSum !== null) {
          // left bends accumulated over junction connectors (two 35° bends = a left turn);
          // reversals are judged above, rights are never banned
          const acc = connSum + a2;
          if (acc < -o.leftAngle && acc >= -o.uturnAngle && this._judge(acc, connDin, d2, w, o) < 0) continue;
        }
        const c = cost + t2 + rideCost[d2];
        if (dstList) offerOn(d2, cost + t2, rideCost[d2], s, RIDE, chain);
        const L = lenSum + this.len[d2 >> 1];
        if ((this._isShort(d2) || this._isConnector(d2)) && chain.length < CHAIN_MAX && L <= CHAIN_MAX_M) {
          const isConn = this._isConnector(d2), b2 = this._bend(d2);
          throughConnectors(s, d2, c, [...chain, d2], [...hist, [d2, h2 + b2, L]], L,
            isConn ? (connSum !== null ? connSum + a2 + b2 : a2 + b2) : null, isConn ? (connSum !== null ? connDin : dcur) : -1);
        } else push(d2 * 2 + RIDE, c, s, chain);
      }
      if (!dstSnap && w === dst) push(dcur * 2 + RIDE, cost, s, chain.length > 1 ? chain.slice(0, -1) : null);
    };

    // ---- start states
    if (srcList) {
      for (const s0 of srcList) {
        const pen = s0.pen || 0;
        for (const de of [2 * s0.e, 2 * s0.e + 1]) {
          if (blocked(de)) continue;
          const rest = 1 - posOn(s0, de);
          const pr = (st, c) => { const before = g[st]; push(st, c, -1); if (g[st] < before) startSnap.set(st, s0); };
          if (rideCost[de] >= 0) pr(de * 2 + RIDE, pen + rideCost[de] * rest);
          if (walkOk(de)) pr(de * 2 + WALK, pen + walkCost(de) * rest + o.remountPenalty);
          // start and finish on the same street, finish ahead of us
          for (const t of dstOn.get(s0.e) || []) {
            const span = posOn(t, de) - posOn(s0, de);
            if (span < 0) continue;
            if (rideCost[de] >= 0) offer(pen + rideCost[de] * span, -2, de, RIDE, null, t, s0);
            else if (walkOk(de)) offer(pen + walkCost(de) * span, -2, de, WALK, null, t, s0);
          }
        }
      }
    } else {
      for (let k = this.outStart[src]; k < this.outStart[src + 1]; k++) {
        const de = this.out[k];
        if (blocked(de)) continue;
        if (rideCost[de] >= 0) push(de * 2 + RIDE, rideCost[de], -1);
        if (walkOk(de)) push(de * 2 + WALK, walkCost(de) + o.remountPenalty, -1);
        if (dstList) {
          if (rideCost[de] >= 0) offerOn(de, 0, rideCost[de], -1, RIDE);
          else if (walkOk(de)) offerOn(de, o.remountPenalty, walkCost(de), -1, WALK);
        }
      }
    }

    // ---- search
    let found = -1, popped = 0;
    while (heap.size) {
      if (heap.minKey() >= best) break; // nothing left can beat the finish we have
      const s = heap.pop();
      if (done[s]) continue;
      done[s] = 1; popped++;
      const din = s >> 1, m = s & 1, v = this.head(din);
      if (!dstSnap && v === dst) { found = s; break; }
      const base = g[s];
      for (let k = this.outStart[v]; k < this.outStart[v + 1]; k++) {
        const dout = this.out[k];
        if (dout === (din ^ 1) || blocked(dout)) continue;
        const onTarget = dstList !== null && dstOn.has(dout >> 1);
        const rc = rideCost[dout];
        if (rc >= 0) {
          let extra = -1;
          if (m === RIDE) extra = this.turnCost(din, dout, v, o);
          else extra = o.remountPenalty;
          if (extra >= 0) {
            if (onTarget) offerOn(dout, base + extra, rc, s, RIDE);
            if (m === RIDE && (this._isShort(dout) || this._isConnector(dout))) {
              const a1 = this._vtx(din, dout) + this._bend(dout), conn = this._isConnector(dout);
              const L1 = this.len[dout >> 1];
              throughConnectors(s, dout, base + extra + rc, [dout], [[din, 0, 0], [dout, a1, L1]], L1, conn ? a1 : null, conn ? din : -1);
            } else {
              push(dout * 2 + RIDE, base + extra + rc, s);
            }
          }
        }
        if (walkOk(dout)) {
          const c0 = base + (m === RIDE ? o.dismountPenalty : 0);
          push(dout * 2 + WALK, c0 + walkCost(dout), s);
          if (onTarget) offerOn(dout, c0, walkCost(dout), s, WALK);
        }
      }
    }

    if (explore) return { g, dm, edm, popped };

    // ---- reconstruct
    let legs;
    if (dstSnap) {
      if (best === Infinity) return null;
      const states = [];
      if (bestFrom >= 0) for (let s = bestFrom; s >= 0; s = prev[s]) states.push(s);
      states.reverse();
      legs = this._expand(states, via);
      if (bestVia) for (const d of bestVia) legs.push({ de: d, mode: RIDE, f0: 0, f1: 1 });
      const last = { de: bestDe, mode: bestMode, f0: 0, f1: posOn(bestT, bestDe) };
      if (bestFrom === -2) last.f0 = posOn(bestS0, bestDe); // same street
      legs.push(last);
    } else {
      if (found < 0) return null;
      const states = [];
      for (let s = found; s >= 0; s = prev[s]) states.push(s);
      states.reverse();
      legs = this._expand(states, via);
    }
    // where the route really starts / ends (which of the candidate points)
    let s0 = bestFrom === -2 ? bestS0 : null;
    if (!s0 && srcList) {
      let first = bestFrom >= 0 ? bestFrom : -1;
      if (first >= 0) while (prev[first] >= 0) first = prev[first];
      s0 = first >= 0 ? startSnap.get(first) : null;
    }
    if (s0 && legs.length && legs[0].de >> 1 === s0.e && bestFrom !== -2) legs[0].f0 = posOn(s0, legs[0].de);
    if (!dstList && srcSnap && legs.length && legs[0].de >> 1 === srcSnap.e) legs[0].f0 = posOn(srcSnap, legs[0].de);
    legs = legs.filter((l) => l.f1 - l.f0 > 1e-9 || legs.length === 1);
    const res = { legs, stats: this._stats(legs, o, popped) };
    res.from = s0 || srcSnap; res.to = bestT || dstSnap;
    return res;
  }

  /**
   * How much longer the rules make every trip from one place: searches all streets once with the
   * given rules and once with none, and compares the distance to each street. Returns lines
   * grouped by class (detour ratio, or unreachable) within radiusM of the start, and totals.
   */
  reachMap(srcList, options = {}, radiusM = 5000) {
    const lim = radiusM + 4000; // room for detours beyond the area shown
    const ruled = this.route(srcList, null, { ...options, explore: true, exploreLimitM: lim });
    const free = this.route(srcList, null, { ...options, rules: RULES.none, laneArrows: false, explore: true, exploreLimitM: lim });
    if (!ruled || !free) return null;
    const s0 = srcList[0];
    const lines = REACH_CLASSES.map(() => []);
    const tally = REACH_CLASSES.map(() => 0);
    let total = 0;
    for (let e = 0; e < this.M; e++) {
      const f = free.edm[e];
      if (!(f < Infinity) || !this._isStreet(e)) continue;
      const a = this.a[e];
      if (haversine(this.lon[a], this.lat[a], s0.lon, s0.lat) > radiusM) continue;
      const r = ruled.edm[e];
      const ratio = r < Infinity ? r / Math.max(f, 1) : Infinity;
      let c = REACH_CLASSES.findIndex((x) => ratio <= x.max);
      if (f < 150 && c > 0 && r < Infinity) c = Math.min(c, 1); // right next to the start ratios mean little
      lines[c].push(this.coords(2 * e).map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]));
      tally[c] += this.len[e]; total += this.len[e];
    }
    return {
      geojson: { type: 'FeatureCollection', features: lines.map((l, c) => ({ type: 'Feature', properties: { c }, geometry: { type: 'MultiLineString', coordinates: l } })) },
      share: tally.map((t) => (total ? t / total : 0)),
      totalM: total,
    };
  }

  /** A street worth showing on the reachability map: not a driveway, courtyard or footpath. */
  _isStreet(e) {
    const c = this.cls ? this.cls[e] : (this.fl[e] & F.ROAD ? 4 : 9);
    return c <= 4 || c === 7 || (c === 5 && this.names[this.nm[e]] !== '' && !!this.names[this.nm[e]]);
  }

  _expand(states, via) {
    const legs = [];
    for (const s of states) {
      const chain = via.get(s);
      if (chain) for (const d of chain) legs.push({ de: d, mode: RIDE, f0: 0, f1: 1 });
      legs.push({ de: s >> 1, mode: s & 1, f0: 0, f1: 1 });
    }
    return legs;
  }

  _stats(legs, o, popped) {
    const st = emptyStats();
    st.explored = popped;
    for (let i = 0; i < legs.length; i++) {
      const { de, mode } = legs[i], e = de >> 1;
      const k = (legs[i].f1 ?? 1) - (legs[i].f0 ?? 0);
      if (mode === RIDE) {
        st.rideM += this.len[e] * k; st.timeS += (this.rideTime(e) / 10) * k;
        if (this.hasInfra(de)) st.infraM += this.len[e] * k;
        else if (this.fl[e] & F.PAVEMENT) st.pavementM += this.len[e] * k;
      }
      else { st.walkM += this.len[e] * k; st.timeS += (this.wt[e] / 10) * k; }
      if (i > 0) {
        const p = legs[i - 1], v = this.tail(de);
        if (p.mode === RIDE && mode === WALK) { st.dismounts++; st.timeS += o.dismountPenalty / 10; st.points.push({ node: v, type: 'dismount' }); }
        if (p.mode === WALK && mode === RIDE) { st.timeS += o.remountPenalty / 10; st.points.push({ node: v, type: 'remount' }); }
        const a = this.turnAngle(p.de, de);
        if (p.mode === RIDE && mode === RIDE && Math.abs(a) > o.uturnAngle) st.lefts++;
        else if (p.mode === RIDE && mode === RIDE && this.rideDeg[v] >= 3) {
          if (a < -o.leftAngle) st.lefts++;
          else if (a > o.leftAngle) st.rights++;
        }
      }
    }
    st.distM = st.rideM + st.walkM;
    st.lights = this.hasSignals ? this._countLights(legs) : null;
    return st;
  }

  /**
   * Traffic lights along the legs. Signal nodes within LIGHT_CLUSTER_M of each other count once
   * (one intersection is often mapped with a light on every approach or crossing).
   */
  _countLights(legs) {
    const at = [];
    let pos = 0;
    for (let i = 0; i < legs.length; i++) {
      const { de, f0 = 0, f1 = 1 } = legs[i], e = de >> 1, L = this.len[e];
      if (i === 0 && f0 === 0 && this.nodeSig[this.tail(de)]) at.push(pos);
      for (const t of this.edgeSig.get(e) || []) {
        const u = de & 1 ? 1 - t : t;
        if (u >= f0 && u < f1) at.push(pos + (u - f0) * L);
      }
      pos += (f1 - f0) * L;
      if (f1 >= 1 && this.nodeSig[this.head(de)]) at.push(pos);
    }
    at.sort((a, b) => a - b);
    let n = 0, last = -Infinity;
    for (const p of at) if (p - last > LIGHT_CLUSTER_M) { n++; last = p; }
    return n;
  }

  /** GeoJSON of all bicycle infrastructure: kind = 'path' (separate) or 'lane' (on a road). */
  infraGeoJSON() {
    const features = [];
    for (let e = 0; e < this.M; e++) {
      const f = this.fl[e];
      if (!(f & (F.INFRA_FWD | F.INFRA_BWD))) continue;
      features.push({ type: 'Feature', properties: { kind: f & F.ROAD ? 'lane' : 'path' },
        geometry: { type: 'LineString', coordinates: this.coords(2 * e) } });
    }
    return { type: 'FeatureCollection', features };
  }

  /** GeoJSON FeatureCollection of the route, one feature per run of the same mode. */
  toGeoJSON(result, props = {}) {
    const features = [];
    let cur = null, curMode = -1;
    for (const { de, mode, f0 = 0, f1 = 1 } of result.legs) {
      const c = this.coords(de, f0, f1);
      if (mode !== curMode) {
        cur = { type: 'Feature', properties: { ...props, mode: mode === RIDE ? 'ride' : 'walk' }, geometry: { type: 'LineString', coordinates: c } };
        features.push(cur);
        curMode = mode;
      } else {
        cur.geometry.coordinates.push(...c.slice(1));
      }
    }
    return { type: 'FeatureCollection', features };
  }

}

/** Nearest point on a polyline: { t (fraction of length), lon, lat, dist (m) }. */
function projectOnto(pts, lon, lat, kx, ky) {
  let total = 0;
  const segLen = [];
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot((pts[i][0] - pts[i - 1][0]) * kx, (pts[i][1] - pts[i - 1][1]) * ky);
    segLen.push(l); total += l;
  }
  let best = { dist: Infinity, t: 0, lon: pts[0][0], lat: pts[0][1] };
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const ax = (pts[i - 1][0] - lon) * kx, ay = (pts[i - 1][1] - lat) * ky;
    const bx = (pts[i][0] - lon) * kx, by = (pts[i][1] - lat) * ky;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let u = L2 > 0 ? -(ax * dx + ay * dy) / L2 : 0;
    u = Math.max(0, Math.min(1, u));
    const px = ax + u * dx, py = ay + u * dy, d = Math.hypot(px, py);
    if (d < best.dist) {
      best = {
        dist: d,
        t: total > 0 ? (acc + u * segLen[i - 1]) / total : 0,
        lon: pts[i - 1][0] + u * (pts[i][0] - pts[i - 1][0]),
        lat: pts[i - 1][1] + u * (pts[i][1] - pts[i - 1][1]),
      };
    }
    acc += segLen[i - 1];
  }
  return best;
}

/** Part of a polyline between length fractions f0 and f1. */
function cutLine(pts, f0, f1) {
  const kx = Math.cos((pts[0][1] * Math.PI) / 180);
  const seg = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot((pts[i][0] - pts[i - 1][0]) * kx, pts[i][1] - pts[i - 1][1]);
    seg.push(l); total += l;
  }
  const at = (f) => {
    let target = f * total, acc = 0;
    for (let i = 1; i < pts.length; i++) {
      if (acc + seg[i - 1] >= target || i === pts.length - 1) {
        const u = seg[i - 1] > 0 ? Math.min(1, Math.max(0, (target - acc) / seg[i - 1])) : 0;
        return { i, p: [pts[i - 1][0] + u * (pts[i][0] - pts[i - 1][0]), pts[i - 1][1] + u * (pts[i][1] - pts[i - 1][1])] };
      }
      acc += seg[i - 1];
    }
    return { i: pts.length - 1, p: pts[pts.length - 1] };
  };
  const a = at(Math.max(0, f0)), b = at(Math.min(1, f1));
  const out = [a.p];
  for (let i = a.i; i < b.i; i++) out.push(pts[i]);
  out.push(b.p);
  return out;
}

function emptyStats() {
  return { distM: 0, rideM: 0, walkM: 0, infraM: 0, pavementM: 0, timeS: 0, dismounts: 0, lights: 0, lefts: 0, rights: 0, points: [], explored: 0 };
}

export function haversine(lon1, lat1, lon2, lat2) {
  const R = 6371008.8, r = Math.PI / 180;
  const dp = (lat2 - lat1) * r, dl = (lon2 - lon1) * r;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  minKey() { return this.k[0]; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length; k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, top = v[0];
    const lk = k.pop(), lv = v.pop();
    const n = k.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}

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
};

// bike: ordinary bicycle. ebike: pedal-assist up to 0.25 kW / 25 km/h, which
// the 2027 rules class as a personal mobility device (СИМ), see build_graph.py.
export const PROFILES = { bike: 'bike', ebike: 'ebike' };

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
  uturnAngle: 150,      // degrees
  dismountPenalty: 150, // deciseconds
  remountPenalty: 100,
  turnPenalty: { straight: 10, right: 30, left: 80 },
};

const RIDE = 0, WALK = 1;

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
    const degOf = (mask) => {
      const d = new Uint8Array(this.N);
      for (let i = 0; i < this.M; i++) {
        if (!(this.fl[i] & mask)) continue;
        if (d[this.a[i]] < 255) d[this.a[i]]++;
        if (this.a[i] !== this.b[i] && d[this.b[i]] < 255) d[this.b[i]]++;
      }
      return d;
    };
    this.degBike = degOf(F.RIDE_FWD | F.RIDE_BWD);
    this.degEbike = degOf(F.EBIKE_FWD | F.EBIKE_BWD);
    this.setProfile(PROFILES.bike);
    this._costKey = null;
    this._buildIndex();
  }

  tail(de) { return de & 1 ? this.b[de >> 1] : this.a[de >> 1]; }
  head(de) { return de & 1 ? this.a[de >> 1] : this.b[de >> 1]; }
  setProfile(p) {
    this.profile = p;
    this.rideDeg = p === PROFILES.ebike ? this.degEbike : this.degBike;
    this._fwd = p === PROFILES.ebike ? F.EBIKE_FWD : F.RIDE_FWD;
    this._bwd = p === PROFILES.ebike ? F.EBIKE_BWD : F.RIDE_BWD;
  }
  canRide(de) { return (this.fl[de >> 1] & (de & 1 ? this._bwd : this._fwd)) !== 0; }
  hasInfra(de) { return (this.fl[de >> 1] & (de & 1 ? F.INFRA_BWD : F.INFRA_FWD)) !== 0; }
  rideTime(e) { return this.profile === PROFILES.ebike ? this.te[e] : this.tb[e]; }

  /** Riding cost (deciseconds, weighted) of every directed edge, or -1 if not rideable. */
  _rideCosts(o) {
    const key = `${this.profile}|${o.infraPreference}`;
    if (this._costKey === key) return this._cost;
    const D = 2 * this.M, cost = this._cost && this._cost.length === D ? this._cost : new Float32Array(D);
    const eb = this.profile === PROFILES.ebike;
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
  canWalk(de) { return (this.fl[de >> 1] & F.WALK) !== 0; }
  startBearing(de) { const e = de >> 1; return de & 1 ? (this.be[e] + 180) % 360 : this.bs[e]; }
  endBearing(de) { const e = de >> 1; return de & 1 ? (this.bs[e] + 180) % 360 : this.be[e]; }
  lanesInDir(de) { const e = de >> 1; return de & 1 ? this.lb[e] : this.lf[e]; }

  /** Signed turn angle in degrees: negative = left, positive = right. */
  turnAngle(din, dout) {
    return ((this.startBearing(dout) - this.endBearing(din) + 540) % 360) - 180;
  }

  /** Coordinates [[lon,lat],...] of a directed edge. */
  coords(de) {
    const e = de >> 1, g = this.geo[e];
    const pts = [[this.lon[this.a[e]], this.lat[this.a[e]]]];
    let x = Math.round(this.lon[this.a[e]] * 1e6), y = Math.round(this.lat[this.a[e]] * 1e6);
    for (let i = 0; i < g.length; i += 2) { x += g[i]; y += g[i + 1]; pts.push([x / 1e6, y / 1e6]); }
    pts.push([this.lon[this.b[e]], this.lat[this.b[e]]]);
    return de & 1 ? pts.reverse() : pts;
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
    if (this.rideDeg[v] < 3) return 0; // not a junction, just a bend
    let ang = this.turnAngle(din, dout);
    // following the same street round a bend is not "turning"
    const nIn = this.nm[din >> 1];
    if (this.names[nIn] && this.nm[dout >> 1] === nIn && this._straightestSameName(din, v) === dout) ang = 0;

    const isU = Math.abs(ang) > o.uturnAngle;
    const isLeft = ang < -o.leftAngle;
    const tp = o.turnPenalty;
    if (!isLeft && !isU) return ang > o.leftAngle ? tp.right : tp.straight;

    if (o.rules === RULES.none || this.zone[v]) return tp.left;
    if (o.rules === RULES.y2027) {
      if (o.pathsExempt && !(this.fl[din >> 1] & F.ROAD) && !(this.fl[dout >> 1] & F.ROAD)) return tp.left;
      return -1;
    }
    // legacy rule: only on the road you are leaving, if it has trams or 2+ lanes your way
    const e = din >> 1;
    if ((this.fl[e] & F.ROAD) && ((this.fl[e] & F.TRAM) || this.lanesInDir(din) > 1)) return -1;
    return tp.left;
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
   * Find the cheapest route from node src to node dst.
   * Returns { legs: [{de, mode}], stats } or null.
   */
  route(src, dst, options = {}) {
    const o = { ...DEFAULTS, ...options, turnPenalty: { ...DEFAULTS.turnPenalty, ...(options.turnPenalty || {}) } };
    if (src < 0 || dst < 0) return null;
    this.setProfile(o.profile);
    if (src === dst) return { legs: [], stats: emptyStats() };
    const rideCost = this._rideCosts(o);
    // A* bound: fastest possible riding speed for the profile, cost-weighted
    const vmax = o.profile === PROFILES.ebike ? 22 / 3.6 / 0.95 : 17 / 3.6 / 0.95;
    const S = 4 * this.M;
    const g = new Float64Array(S).fill(Infinity);
    const prev = new Int32Array(S).fill(-1);
    const done = new Uint8Array(S);
    const heap = new Heap();
    const tl = this.lon[dst], ta = this.lat[dst];
    const h = (node) => (haversine(this.lon[node], this.lat[node], tl, ta) / vmax) * 10; // ds
    const blocked = (de) => o.avoidMovableBridges && (this.fl[de >> 1] & F.MOVABLE);

    const push = (s, cost, from) => {
      if (cost < g[s]) { g[s] = cost; prev[s] = from; heap.push(cost + h(this.head(s >> 1)), s); }
    };
    for (let k = this.outStart[src]; k < this.outStart[src + 1]; k++) {
      const de = this.out[k];
      if (blocked(de)) continue;
      if (rideCost[de] >= 0) push(de * 2 + RIDE, rideCost[de], -1);
      if (this.canWalk(de)) push(de * 2 + WALK, this.wt[de >> 1], -1);
    }

    let found = -1, popped = 0;
    while (heap.size) {
      const s = heap.pop();
      if (done[s]) continue;
      done[s] = 1; popped++;
      const din = s >> 1, m = s & 1, v = this.head(din);
      if (v === dst) { found = s; break; }
      const base = g[s];
      for (let k = this.outStart[v]; k < this.outStart[v + 1]; k++) {
        const dout = this.out[k];
        if (dout === (din ^ 1) || blocked(dout)) continue;
        const e = dout >> 1;
        const rc = rideCost[dout];
        if (rc >= 0) {
          let c;
          if (m === RIDE) { const t = this.turnCost(din, dout, v, o); if (t >= 0) c = base + t + rc; }
          else c = base + o.remountPenalty + rc;
          if (c !== undefined) push(dout * 2 + RIDE, c, s);
        }
        if (this.canWalk(dout)) {
          push(dout * 2 + WALK, base + this.wt[e] + (m === RIDE ? o.dismountPenalty : 0), s);
        }
      }
    }
    if (found < 0) return null;

    const states = [];
    for (let s = found; s >= 0; s = prev[s]) states.push(s);
    states.reverse();
    const legs = states.map((s) => ({ de: s >> 1, mode: s & 1 }));
    return { legs, stats: this._stats(legs, o, popped) };
  }

  _stats(legs, o, popped) {
    const st = emptyStats();
    st.explored = popped;
    for (let i = 0; i < legs.length; i++) {
      const { de, mode } = legs[i], e = de >> 1;
      if (mode === RIDE) {
        st.rideM += this.len[e]; st.timeS += this.rideTime(e) / 10;
        if (this.hasInfra(de)) st.infraM += this.len[e];
        else if (this.fl[e] & F.PAVEMENT) st.pavementM += this.len[e];
      }
      else { st.walkM += this.len[e]; st.timeS += this.wt[e] / 10; }
      if (i > 0) {
        const p = legs[i - 1], v = this.tail(de);
        if (p.mode === RIDE && mode === WALK) { st.dismounts++; st.timeS += o.dismountPenalty / 10; st.points.push({ node: v, type: 'dismount' }); }
        if (p.mode === WALK && mode === RIDE) { st.timeS += o.remountPenalty / 10; st.points.push({ node: v, type: 'remount' }); }
        if (p.mode === RIDE && mode === RIDE && this.rideDeg[v] >= 3) {
          const a = this.turnAngle(p.de, de);
          if (a < -o.leftAngle) st.lefts++;
          else if (a > o.leftAngle) st.rights++;
        }
      }
    }
    st.distM = st.rideM + st.walkM;
    return st;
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
    for (const { de, mode } of result.legs) {
      const c = this.coords(de);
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

function emptyStats() {
  return { distM: 0, rideM: 0, walkM: 0, infraM: 0, pavementM: 0, timeS: 0, dismounts: 0, lefts: 0, rights: 0, points: [], explored: 0 };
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

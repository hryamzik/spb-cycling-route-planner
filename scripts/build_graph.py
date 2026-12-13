#!/usr/bin/env python3
"""Build a compact cycling/walking routing graph from an OpenStreetMap extract.

Usage:
    python scripts/build_graph.py INPUT.osm.pbf OUTPUT.json [--zones data/bike_zones.geojson]
                                  [--bbox minlon,minlat,maxlon,maxlat]

--bbox keeps only ways that touch the box, so a regional extract can be used
without the osmium command-line tool.

The output is read by site/router.js. Every edge carries:
  * whether it can be ridden forward/backward and walked,
  * riding time, riding "cost" (time x traffic stress) and walking time,
  * lanes per direction and tram presence (needed for the pre-2027 rule),
  * start/end bearings (needed to classify turns),
  * the interior geometry, delta-encoded.
Graph nodes are only the junctions and way ends, so the file stays small.
"""
import argparse
import json
import math
import sys
import time
from collections import defaultdict

import osmium

# ---------------------------------------------------------------- tag rules
#
# Two vehicle profiles:
#   bike  - "велосипед" (pedals only). Rides cycle paths, bike lanes and the
#           right edge of the carriageway (ПДД 24.1, 24.2). Not pavements.
#   ebike - pedal-assist e-bike up to 0.25 kW / 25 km/h, which the 2027 rules
#           class as "средство индивидуальной мобильности" (СИМ, п. 1.2).
#           May also ride pavements/footways where there is no bike
#           infrastructure (24.21), and the carriageway only where the speed
#           limit is 60 km/h or less.

ROAD_CLASSES = {
    # highway: (class, bike km/h, ebike km/h, stress, default lanes per direction)
    "primary": (1, 13.0, 20.0, 1.45, 2),
    "primary_link": (1, 13.0, 20.0, 1.45, 1),
    "secondary": (2, 14.0, 20.0, 1.30, 2),
    "secondary_link": (2, 14.0, 20.0, 1.30, 1),
    "tertiary": (3, 15.0, 21.0, 1.15, 1),
    "tertiary_link": (3, 15.0, 21.0, 1.15, 1),
    "unclassified": (4, 15.0, 21.0, 1.05, 1),
    "residential": (4, 15.0, 21.0, 1.00, 1),
    "road": (4, 15.0, 20.0, 1.05, 1),
    "living_street": (5, 12.0, 15.0, 1.00, 1),
    "service": (5, 13.0, 17.0, 1.05, 1),
    "track": (6, 11.0, 16.0, 1.10, 1),
}
# Not carriageways: (class, bike km/h, ebike km/h, bike stress, ebike stress on it)
PATH_CLASSES = {
    "cycleway": (7, 17.0, 22.0, 0.95, 0.95),
    "path": (8, 14.0, 18.0, 1.00, 1.10),
    "footway": (9, 14.0, 12.0, 1.00, 1.25),
    "pedestrian": (9, 12.0, 10.0, 1.00, 1.35),
    "bridleway": (8, 10.0, 12.0, 1.10, 1.20),
    "steps": (10, 0.0, 0.0, 1.00, 1.00),
    "corridor": (9, 0.0, 0.0, 1.00, 1.00),
}
FAST_ROADS = {"trunk", "trunk_link", "motorway", "motorway_link"}

YES = {"yes", "designated", "permissive", "official"}
NO = {"no", "private", "use_sidepath", "dismount"}
LANE_VALUES = {"lane", "track", "opposite_lane", "opposite_track"}
SLOW_SURFACES = {"sett": 1.45, "cobblestone": 1.6, "unhewn_cobblestone": 1.8,
                 "paving_stones": 1.1, "gravel": 1.35, "fine_gravel": 1.15,
                 "unpaved": 1.35, "ground": 1.4, "dirt": 1.4, "grass": 1.8,
                 "sand": 2.0, "mud": 2.0, "compacted": 1.1, "wood": 1.2}
WALK_KMH = 4.5
STEPS_KMH = 2.0
SIDEPATH_STRESS = 2.5   # carriageway next to a separately mapped cycle track

F_RIDE_FWD, F_RIDE_BWD, F_WALK, F_ROAD, F_TRAM, F_MOVABLE, F_STEPS = 1, 2, 4, 8, 16, 32, 64
F_INFRA_FWD, F_INFRA_BWD, F_EBIKE_FWD, F_EBIKE_BWD, F_SIDEPATH, F_PAVEMENT, F_LINK, F_CROSSING = (
    128, 256, 512, 1024, 2048, 4096, 8192, 16384)
F_NO_ELECTRIC = 32768   # inside a zone where electric vehicles are banned (park rules)
F_NO_VEHICLES = 262144  # inside a zone where no bicycles of any kind may enter, even pushed
# turn:lanes says the rightmost lane may only turn right: set on the LAST edge of the approach
# (in the direction of travel), because the arrows apply at the junction the way ends at
F_RLANE_RIGHT_ONLY_FWD, F_RLANE_RIGHT_ONLY_BWD = 524288, 1048576
RIGHT_TOKENS = {"right", "slight_right", "sharp_right", "merge_to_right"}


def right_lane_right_only(tags, oneway):
    """(fwd, bwd): is the rightmost lane marked for right turns only?"""
    def ok(v):
        if not v:
            return False
        last = {t for t in v.split("|")[-1].split(";") if t}
        return bool(last) and last <= RIGHT_TOKENS
    if oneway in ("yes", "1", "true"):
        return ok(tags.get("turn:lanes") or tags.get("turn:lanes:forward")), False
    if oneway == "-1":
        return False, ok(tags.get("turn:lanes") or tags.get("turn:lanes:backward"))
    return ok(tags.get("turn:lanes:forward")), ok(tags.get("turn:lanes:backward"))
# turn:lanes says the rightmost lane may turn left (current rules: then cyclists may too)
F_RLANE_LEFT_FWD, F_RLANE_LEFT_BWD = 65536, 131072


def right_lane_left(tags, oneway):
    """(fwd, bwd): does the rightmost lane allow a left turn, per direction?"""
    def ok(v):
        return bool(v) and "left" in v.split("|")[-1].split(";")
    if oneway in ("yes", "1", "true"):
        return ok(tags.get("turn:lanes") or tags.get("turn:lanes:forward")), False
    if oneway == "-1":
        return False, ok(tags.get("turn:lanes") or tags.get("turn:lanes:backward"))
    return ok(tags.get("turn:lanes:forward")), ok(tags.get("turn:lanes:backward"))
# Short footway pieces that join a bike path to the network are ridden (see build()).
LINK_MAX_M = 60.0   # measured along footways from the bike path
LINK_KMH = 10.0
LINK_STRESS = 1.6


def _speed(v):
    try:
        s = v.split(";")[0].strip()
        if s.endswith("mph"):
            return float(s[:-3]) * 1.609
        return float(s)
    except (ValueError, AttributeError):
        return None


def bike_infra(tags, hw, oneway):
    """Which riding directions have bicycle infrastructure: (fwd, bwd, sidepath)."""
    if hw == "cycleway":
        return True, True, False
    if hw in ("path", "footway", "pedestrian", "bridleway") and tags.get("bicycle") == "designated":
        return True, True, False
    g = lambda k: tags.get(k, "")
    both = g("cycleway:both") or g("cycleway")
    right, left = g("cycleway:right") or both, g("cycleway:left") or both
    sidepath = "separate" in (right, left, both) or tags.get("bicycle") == "use_sidepath"
    is_oneway = oneway in ("yes", "1", "true", "-1")
    fwd = bwd = False
    if is_oneway:
        # any lane on a one-way street runs with traffic, unless marked contraflow
        if right in LANE_VALUES - {"opposite_lane", "opposite_track"} or \
           left in LANE_VALUES - {"opposite_lane", "opposite_track"}:
            if g("cycleway:left:oneway") == "-1" or g("cycleway:right:oneway") == "-1":
                bwd = True
            else:
                fwd = True
        if "opposite_lane" in (right, left, both) or "opposite_track" in (right, left, both):
            bwd = True
        if oneway == "-1":
            fwd, bwd = bwd, fwd
    else:
        # right-hand traffic: right side serves forward, left side backward
        fwd = right in LANE_VALUES
        bwd = left in LANE_VALUES
        if g("cycleway:right:oneway") == "no" and fwd:
            bwd = True
        if g("cycleway:left:oneway") == "no" and bwd:
            fwd = True
    return fwd, bwd, sidepath


def classify(tags):
    """Return edge properties for a way, or None if it is not usable."""
    hw = tags.get("highway")
    if not hw or tags.get("area") == "yes" or hw in ("construction", "proposed"):
        return None
    access = tags.get("access", "")
    bicycle = tags.get("bicycle", "")
    foot = tags.get("foot", "")

    ride_ok = walk_ok = ebike_ok = True
    if hw in ROAD_CLASSES:
        cls, kmh, ekmh, stress, lanes_default = ROAD_CLASSES[hw]
        estress = stress
        road = True
    elif hw in PATH_CLASSES:
        cls, kmh, ekmh, stress, estress = PATH_CLASSES[hw]
        lanes_default = 1
        road = False
        if hw in ("footway", "pedestrian", "path", "bridleway", "corridor", "steps"):
            # 24.1/24.2: cyclists ride on cycle paths, not on footways,
            # unless the path is signed for bicycles.
            ride_ok = bicycle in YES
            # OSM's Russian defaults: highway=path is open to bicycles unless tagged otherwise
            if hw == "path" and bicycle == "":
                ride_ok = True
                stress = 1.1
            # 24.21: СИМ may use pavements, footways and pedestrian zones, but 24.6.1 (2027):
            # a carriageway is crossed on a bike crossing, otherwise on foot
            is_crossing = tags.get("footway") == "crossing" or "crossing" in tags
            ebike_ok = hw not in ("steps", "corridor") and (not is_crossing or bicycle in YES)
    elif hw in FAST_ROADS:
        if bicycle not in YES:
            return None
        cls, kmh, ekmh, stress, lanes_default = 0, 14.0, 20.0, 1.8, 2
        estress = stress
        road = True
        walk_ok = foot in YES
    else:
        return None

    if access in NO and bicycle not in YES and foot not in YES:
        return None
    if access in NO:
        ride_ok = ride_ok and bicycle in YES
        ebike_ok = ebike_ok and bicycle in YES
        walk_ok = walk_ok and foot in YES
    if bicycle in NO:
        ride_ok = ebike_ok = False
    if foot == "no":
        walk_ok = False
        if not road and hw != "cycleway":
            ebike_ok = ebike_ok and bicycle in YES  # pavement riding needs pedestrian space
    if hw == "cycleway" and foot in NO:
        walk_ok = False
    if kmh == 0:
        ride_ok = False
    if ekmh == 0:
        ebike_ok = False
    # 24.2.1: СИМ on the carriageway only where the limit is 60 km/h or less
    maxspeed = _speed(tags.get("maxspeed", ""))
    if road and maxspeed is not None and maxspeed > 60:
        ebike_ok = False
    if not (ride_ok or walk_ok or ebike_ok):
        return None

    oneway = tags.get("oneway", "no")
    if tags.get("junction") in ("roundabout", "circular") and oneway == "no":
        oneway = "yes"
    infra_f, infra_b, sidepath = bike_infra(tags, hw, oneway)
    if road and sidepath:
        # 24.2: with a cycle track alongside, the carriageway is not for bikes
        stress *= SIDEPATH_STRESS
        estress *= SIDEPATH_STRESS
    if road and tags.get("sidewalk", "") in ("both", "left", "right", "yes", "separate"):
        estress *= 1.3  # 24.21: an СИМ should use the pavement here

    mult = SLOW_SURFACES.get(tags.get("surface", ""), 1.0)
    if tags.get("smoothness") in ("bad", "very_bad", "horrible"):
        mult *= 1.3

    # one-way rules apply on the carriageway; on footways an СИМ rides both ways
    contraflow = tags.get("oneway:bicycle", "") == "no" or infra_b and oneway in ("yes", "1", "true") \
        or infra_f and oneway == "-1"
    fwd = bwd = ride_ok
    efwd = ebwd = ebike_ok
    if not contraflow:
        if oneway in ("yes", "1", "true"):
            bwd = ebwd = False
        elif oneway == "-1":
            fwd = efwd = False

    lanes_f, lanes_b = lanes_per_direction(tags, oneway, lanes_default)

    flags = 0
    for cond, bit in ((fwd, F_RIDE_FWD), (bwd, F_RIDE_BWD), (walk_ok, F_WALK), (road, F_ROAD),
                      (efwd, F_EBIKE_FWD), (ebwd, F_EBIKE_BWD),
                      (infra_f, F_INFRA_FWD), (infra_b, F_INFRA_BWD),
                      (road and sidepath, F_SIDEPATH),
                      (not road and ebike_ok and not ride_ok, F_PAVEMENT),
                      ("tram" in tags.get("embedded_rails", ""), F_TRAM),
                      (tags.get("bridge") == "movable" or "bridge:movable" in tags, F_MOVABLE),
                      (hw == "steps", F_STEPS),
                      (road and right_lane_left(tags, oneway)[0], F_RLANE_LEFT_FWD),
                      (road and right_lane_left(tags, oneway)[1], F_RLANE_LEFT_BWD),
                      # a pedestrian crossing of a carriageway (24.6.1: cross on foot)
                      (hw in ("footway", "path") and (tags.get("footway") == "crossing" or "crossing" in tags)
                       and not ride_ok, F_CROSSING)):
        if cond:
            flags |= bit

    return {
        "cls": cls,
        "ride_kmh": kmh / mult if kmh else 0.0,
        "ebike_kmh": ekmh / (1 + (mult - 1) * 0.7) if ekmh else 0.0,  # motor helps on rough surfaces
        "stress": stress,
        "estress": estress,
        "walk_kmh": STEPS_KMH if hw == "steps" else WALK_KMH,
        "flags": flags,
        "lanes_f": lanes_f,
        "lanes_b": lanes_b,
        "name": tags.get("name", "") or tags.get("ref", ""),
        "rro": right_lane_right_only(tags, oneway) if road else (False, False),
        # may become a short access link to a bike path (not a road crossing: 24.6.1)
        "link_ok": hw in ("footway", "pedestrian") and tags.get("footway") != "crossing"
                   and "crossing" not in tags and bicycle not in NO and access not in NO,
    }


def _int(v):
    try:
        return max(1, int(float(v.split(";")[0])))
    except (ValueError, AttributeError):
        return None


def lanes_per_direction(tags, oneway, default):
    lf, lb = _int(tags.get("lanes:forward")), _int(tags.get("lanes:backward"))
    total = _int(tags.get("lanes"))
    if oneway in ("yes", "1", "true", "-1"):
        n = total or default
        return n, n  # only the riding direction matters on a one-way road
    if lf is None and lb is None and total is not None:
        lf = (total + 1) // 2
        lb = max(1, total // 2)
    return lf or default, lb or default


# ---------------------------------------------------------------- geometry

R = 6371008.8


def dist(lon1, lat1, lon2, lat2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(a))


def bearing(lon1, lat1, lon2, lat2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def end_bearings(pts, look=15.0):
    """Bearing leaving the first point and arriving at the last point,
    measured over ~look metres so tiny kinks at junctions don't matter."""
    acc, j = 0.0, 1
    while j < len(pts) - 1:
        acc += dist(*pts[j - 1], *pts[j])
        if acc >= look:
            break
        j += 1
    b_start = bearing(*pts[0], *pts[j])
    acc, k = 0.0, len(pts) - 2
    while k > 0:
        acc += dist(*pts[k + 1], *pts[k])
        if acc >= look:
            break
        k -= 1
    b_end = bearing(*pts[k], *pts[-1])
    return b_start, b_end


def point_in_poly(lon, lat, rings):
    inside = False
    for ring in rings:
        n = len(ring)
        for i in range(n):
            x1, y1 = ring[i]
            x2, y2 = ring[(i + 1) % n]
            if (y1 > lat) != (y2 > lat):
                x = x1 + (lat - y1) * (x2 - x1) / (y2 - y1)
                if lon < x:
                    inside = not inside
    return inside


def load_zones(path):
    if not path:
        return []
    try:
        with open(path, encoding="utf-8") as f:
            gj = json.load(f)
    except FileNotFoundError:
        return []
    polys = []
    for feat in gj.get("features", []):
        g = feat.get("geometry") or {}
        if g.get("type") == "Polygon":
            polys.append(g["coordinates"])
        elif g.get("type") == "MultiPolygon":
            polys.extend(g["coordinates"])
    return polys


# ---------------------------------------------------------------- reading

class Collector(osmium.SimpleHandler):
    def __init__(self, bbox=None):
        super().__init__()
        self.bbox = bbox
        self.signals = set()   # node ids with traffic lights

    def node(self, n):
        hw = n.tags.get("highway")
        if hw == "traffic_signals" or (hw == "crossing" and n.tags.get("crossing") == "traffic_signals"):
            self.signals.add(n.id)
        self.ways = []          # (props, [(node_id, lon, lat), ...])
        self.trams = []         # [(lon, lat), ...] per tram way

    def _inside(self, pts):
        if not self.bbox:
            return True
        x0, y0, x1, y1 = self.bbox
        return any(x0 <= x <= x1 and y0 <= y <= y1 for x, y in pts)

    def way(self, w):
        tags = {t.k: t.v for t in w.tags}
        if "highway" not in tags and tags.get("railway") != "tram":
            return
        if tags.get("railway") == "tram":
            try:
                line = [(n.lon, n.lat) for n in w.nodes]
            except osmium.InvalidLocationError:
                return
            if self._inside(line):
                self.trams.append(line)
            return
        props = classify(tags)
        if props is None:
            return
        try:
            nodes = [(n.ref, n.lon, n.lat) for n in w.nodes]
        except osmium.InvalidLocationError:
            nodes = [(n.ref, n.lon, n.lat) for n in w.nodes if n.location.valid()]
        if len(nodes) >= 2 and self._inside([(x, y) for _, x, y in nodes]):
            self.ways.append((props, nodes))


def tram_index(trams, cell=0.0002):
    """Grid of points sampled every ~8 m along tram tracks."""
    grid = set()
    for line in trams:
        for (x1, y1), (x2, y2) in zip(line, line[1:]):
            d = dist(x1, y1, x2, y2)
            steps = max(1, int(d / 8))
            for s in range(steps + 1):
                t = s / steps
                grid.add((int((x1 + (x2 - x1) * t) / cell), int((y1 + (y2 - y1) * t) / (cell / 2))))
    return grid, cell


def near_tram(pts, grid, cell):
    """True if most of the edge runs within ~12 m of a tram track."""
    if not grid:
        return False
    hits = total = 0
    for x, y in pts:
        total += 1
        gx, gy = int(x / cell), int(y / (cell / 2))
        if any((gx + dx, gy + dy) in grid for dx in (-1, 0, 1) for dy in (-1, 0, 1)):
            hits += 1
    return total > 0 and hits / total >= 0.6


# ---------------------------------------------------------------- building

def load_restrictions(path):
    """Zones with local rules OSM doesn't carry (park bans, speed limits):
    GeoJSON polygons with properties no_vehicles (bool: no bicycles at all, not even
    pushed), no_electric (bool) and bike_max_kmh (number)."""
    if not path:
        return []
    try:
        with open(path, encoding="utf-8") as f:
            gj = json.load(f)
    except FileNotFoundError:
        return []
    zones = []
    for feat in gj.get("features", []):
        g, p = feat.get("geometry") or {}, feat.get("properties") or {}
        polys = [g["coordinates"]] if g.get("type") == "Polygon" else g.get("coordinates", []) if g.get("type") == "MultiPolygon" else []
        for rings in polys:
            xs = [x for x, _ in rings[0]]; ys = [y for _, y in rings[0]]
            zones.append({"rings": rings, "bbox": (min(xs), min(ys), max(xs), max(ys)),
                          "no_electric": bool(p.get("no_electric")), "bike_max_kmh": p.get("bike_max_kmh"),
                          "no_vehicles": bool(p.get("no_vehicles")),
                          "name": p.get("name", "")})
    return zones


def apply_restrictions(E, node_lon, node_lat, zones):
    """Mark edges whose midpoint lies in a restricted zone."""
    hits = 0
    for i in range(len(E["a"])):
        x = (node_lon[E["a"][i]] + node_lon[E["b"][i]]) / 2
        y = (node_lat[E["a"][i]] + node_lat[E["b"][i]]) / 2
        for z in zones:
            x0, y0, x1, y1 = z["bbox"]
            if not (x0 <= x <= x1 and y0 <= y <= y1) or not point_in_poly(x, y, z["rings"]):
                continue
            hits += 1
            if z["no_electric"] or z["no_vehicles"]:
                E["fl"][i] = (E["fl"][i] & ~(F_EBIKE_FWD | F_EBIKE_BWD)) | F_NO_ELECTRIC
            if z["no_vehicles"]:
                E["fl"][i] = (E["fl"][i] & ~(F_RIDE_FWD | F_RIDE_BWD)) | F_NO_VEHICLES
            if z["bike_max_kmh"]:
                L = E["len"][i] / 10
                E["tb"][i] = max(E["tb"][i], round(L / (z["bike_max_kmh"] / 3.6) * 10))
    return hits


def make_links(E, cand):
    """In OSM a cycle path usually meets the street through a few metres of footway or
    pavement. Footway pieces within LINK_MAX_M of a bike path (measured along footways)
    become rideable "links", slow and costly so they are not used as shortcuts."""
    import heapq
    bike = [i for i in range(len(E["a"])) if E["fl"][i] & (F_INFRA_FWD | F_INFRA_BWD) and not E["fl"][i] & F_ROAD]
    adj = defaultdict(list)
    for i in cand:
        adj[E["a"][i]].append(i)
        adj[E["b"][i]].append(i)
    dist = {}
    heap = []
    for i in bike:
        for v in (E["a"][i], E["b"][i]):
            if v in adj and dist.get(v, 1e9) > 0:
                dist[v] = 0.0
                heap.append((0.0, v))
    heapq.heapify(heap)
    while heap:
        d, v = heapq.heappop(heap)
        if d > dist.get(v, 1e9):
            continue
        for i in adj[v]:
            w = E["b"][i] if E["a"][i] == v else E["a"][i]
            nd = d + E["len"][i] / 10
            if nd <= LINK_MAX_M and nd < dist.get(w, 1e9):
                dist[w] = nd
                heapq.heappush(heap, (nd, w))
    made = 0
    for i in cand:
        L = E["len"][i] / 10
        if min(dist.get(E["a"][i], 1e9), dist.get(E["b"][i], 1e9)) + L <= LINK_MAX_M:
            E["fl"][i] |= F_RIDE_FWD | F_RIDE_BWD | F_LINK
            E["tb"][i] = round(L / (LINK_KMH / 3.6) * 10)
            E["sb"][i] = round(LINK_STRESS * 100)
            made += 1
    return made


def build(src, zones_path=None, bbox=None, restrictions_path=None):
    t0 = time.time()
    c = Collector(bbox)
    c.apply_file(src, locations=True, idx="flex_mem")
    print(f"read {len(c.ways)} ways, {len(c.trams)} tram ways in {time.time()-t0:.1f}s",
          file=sys.stderr)

    use = defaultdict(int)
    for _, nodes in c.ways:
        for i, (nid, _, _) in enumerate(nodes):
            use[nid] += 2 if i in (0, len(nodes) - 1) else 1

    node_index, node_lon, node_lat, node_osm_id = {}, [], [], []

    def nidx(nid, lon, lat):
        k = node_index.get(nid)
        if k is None:
            k = node_index[nid] = len(node_lon)
            node_osm_id.append(nid)
            node_lon.append(lon)
            node_lat.append(lat)
        return k

    grid, cell = tram_index(c.trams)
    names, name_ix = [], {}
    E = defaultdict(list)

    link_cand = []   # edge indices of footway pieces that could become access links
    sig_edges = {}   # edge index -> traffic light positions inside it (‰ of length)

    for props, nodes in c.ways:
        start = 0
        first_edge = len(E["a"])
        for i in range(1, len(nodes)):
            if i == len(nodes) - 1 or use[nodes[i][0]] > 1:
                seg = nodes[start:i + 1]
                start = i
                pts = [(lon, lat) for _, lon, lat in seg]
                length = sum(dist(*pts[j], *pts[j + 1]) for j in range(len(pts) - 1))
                if length < 0.01:
                    continue
                a = nidx(*seg[0])
                b = nidx(*seg[-1])
                bs, be = end_bearings(pts)
                flags = props["flags"]
                if flags & F_ROAD and near_tram(pts[:: max(1, len(pts) // 8)] + [pts[-1]], grid, cell):
                    flags |= F_TRAM
                nm = props["name"]
                if nm not in name_ix:
                    name_ix[nm] = len(names)
                    names.append(nm)
                kmh, ekmh = props["ride_kmh"], props["ebike_kmh"]
                stress = props["stress"]
                if props["link_ok"] and not flags & (F_RIDE_FWD | F_RIDE_BWD) and length <= LINK_MAX_M:
                    link_cand.append(len(E["a"]))
                E["a"].append(a)
                E["b"].append(b)
                E["len"].append(round(length * 10))                                # decimetres
                E["tb"].append(round(length / (kmh / 3.6) * 10) if kmh else 0)     # bike, ds
                E["te"].append(round(length / (ekmh / 3.6) * 10) if ekmh else 0)   # e-bike, ds
                E["sb"].append(round(stress * 100))
                E["se"].append(round(props["estress"] * 100))
                E["wt"].append(round(length / (props["walk_kmh"] / 3.6) * 10))
                E["cls"].append(props["cls"])
                E["fl"].append(flags)
                E["lf"].append(props["lanes_f"])
                E["lb"].append(props["lanes_b"])
                E["bs"].append(round(bs))
                E["be"].append(round(be))
                E["nm"].append(name_ix[nm])
                interior = pts[1:-1]
                # traffic lights inside this edge, as fractions of its length from a to b
                if any(nid in c.signals for nid, _, _ in seg[1:-1]):
                    acc, fr = 0.0, []
                    for j in range(1, len(seg) - 1):
                        acc += dist(*pts[j - 1], *pts[j])
                        if seg[j][0] in c.signals:
                            fr.append(round(acc / length * 1000))
                    sig_edges[len(E["a"]) - 1] = fr
                geo, px, py = [], round(pts[0][0] * 1e6), round(pts[0][1] * 1e6)
                for x, y in interior:
                    ix, iy = round(x * 1e6), round(y * 1e6)
                    geo += [ix - px, iy - py]
                    px, py = ix, iy
                E["geo"].append(geo)
        if len(E["a"]) > first_edge:
            f_only, b_only = props["rro"]
            if f_only:
                E["fl"][-1] |= F_RLANE_RIGHT_ONLY_FWD          # last edge, travelling forward
            if b_only:
                E["fl"][first_edge] |= F_RLANE_RIGHT_ONLY_BWD   # first edge, travelling backward

    links = make_links(E, link_cand)
    rro = sum(1 for i in range(len(E["a"])) if E["fl"][i] & (F_RLANE_RIGHT_ONLY_FWD | F_RLANE_RIGHT_ONLY_BWD))
    print(f"{rro} approach edges whose right lane may only turn right", file=sys.stderr)
    restricted = apply_restrictions(E, node_lon, node_lat, load_restrictions(restrictions_path))
    print(f"{restricted} edges inside restricted zones", file=sys.stderr)
    zones = load_zones(zones_path)
    node_flags = [0] * len(node_lon)
    if zones:
        for i, (x, y) in enumerate(zip(node_lon, node_lat)):
            if any(point_in_poly(x, y, rings) for rings in zones):
                node_flags[i] = 1

    out = {
        "version": 2,
        "built": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "names": names,
        "nodes": {
            "lon": [round(x * 1e6) for x in node_lon],
            "lat": [round(y * 1e6) for y in node_lat],
            "zone": node_flags,
            "sig": [1 if nid in c.signals else 0 for nid in node_osm_id],
        },
        "signals": {"e": list(sig_edges.keys()), "f": list(sig_edges.values())},
        "edges": dict(E),
    }
    print(f"{links} short footway links to bike paths made rideable", file=sys.stderr)
    print(f"{len(c.signals)} traffic-light nodes, {len(sig_edges)} edges with lights inside", file=sys.stderr)
    print(f"graph: {len(node_lon)} nodes, {len(E['a'])} edges, "
          f"{sum(node_flags)} nodes in bike zones, {time.time()-t0:.1f}s", file=sys.stderr)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--zones", default=None, help="GeoJSON polygons of bicycle zones (sign 5.39)")
    ap.add_argument("--bbox", default=None, help="minlon,minlat,maxlon,maxlat: keep only ways touching it")
    ap.add_argument("--restrictions", default=None, help="GeoJSON zones with local rules (no_electric, bike_max_kmh)")
    args = ap.parse_args()
    bbox = [float(v) for v in args.bbox.split(",")] if args.bbox else None
    if bbox and len(bbox) != 4:
        ap.error("--bbox needs four numbers: minlon,minlat,maxlon,maxlat")
    data = build(args.input, args.zones, bbox, args.restrictions)
    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()

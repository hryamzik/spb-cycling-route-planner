"""Write a small synthetic OSM file: a 5x5 street grid (~150 m blocks) with a
one-sided bike lane, a tram avenue, a footway, a fast road, a one-way street
and a movable bridge."""
import sys

LON0, LAT0 = 30.30, 59.93
DLON, DLAT = 0.0027, 0.00135   # ~150 m each way at this latitude
N = 5

nodes, ways = [], []
signals = set()


def nid(i, j):
    return 1000 + i * N + j


for i in range(N):
    for j in range(N):
        nodes.append((nid(i, j), LON0 + j * DLON, LAT0 + i * DLAT))

wid = 1
signals.update({nid(0, 2), nid(0, 3), nid(4, 1)})
nodes.append((8400, LON0 + 1 * DLON + 0.00036, LAT0 + 4 * DLAT))   # ~20 m east of (4,1)
signals.add(8400)
# east-west streets (rows), north-south streets (cols)
for i in range(N):
    tags = {"highway": "residential", "name": f"Row {i}"}
    if i == 1:
        # painted bike lane on the right side only: eastbound has it, westbound doesn't
        tags = {"highway": "residential", "name": "Lane street", "cycleway:right": "lane"}
    if i == 2:
        tags = {"highway": "secondary", "name": "Tram avenue", "lanes": "4"}
    if i == 3:
        # a park alley: bicycles not allowed (walk), СИМ may ride it (24.21)
        tags = {"highway": "footway", "name": "Park alley"}
    refs = [nid(i, j) for j in range(N)]
    if i == 4:
        refs.insert(2, 8400)
    ways.append((wid, refs, tags)); wid += 1
for j in range(N):
    tags = {"highway": "residential", "name": f"Col {j}"}
    if j == 0:
        # fast road: an СИМ may not ride the carriageway above 60 km/h
        tags = {"highway": "primary", "name": "Fast road", "maxspeed": "80"}
    if j == 4:
        tags = {"highway": "residential", "name": "Col 4", "oneway": "yes"}
    ways.append((wid, [nid(i, j) for i in range(N)], tags)); wid += 1

# a tram line along row 2, as separate ways (not sharing nodes)
tid = 9000
tram_nodes = []
for j in range(N):
    nodes.append((tid + j, LON0 + j * DLON, LAT0 + 2 * DLAT + 0.00003))
    tram_nodes.append(tid + j)
ways.append((wid, tram_nodes, {"railway": "tram"})); wid += 1

# a movable bridge: extend col 0 north over a river
nodes.append((8000, LON0, LAT0 + N * DLAT))
nodes.append((8001, LON0, LAT0 + (N + 1) * DLAT))
ways.append((wid, [nid(N - 1, 0), 8000], {"highway": "secondary", "name": "Bridge", "bridge": "movable"})); wid += 1
ways.append((wid, [8000, 8001], {"highway": "residential", "name": "Far side"})); wid += 1

# a dead-end garden footway off the south-east corner: reachable on foot,
# or riding only by a vehicle allowed on pavements
nodes.append((8100, LON0 + N * DLON, LAT0))
ways.append((wid, [nid(0, N - 1), 8100], {"highway": "footway", "name": "Garden path"})); wid += 1

# a bike path south of the grid, joined to Row 0 only by a 15 m footway (an "access link"),
# and a second bike path joined only by a 90 m footway (too long to count as a link)
nodes += [(8200, LON0 + 1 * DLON, LAT0 - 0.000135), (8201, LON0 + 3 * DLON, LAT0 - 0.000135),
          (8202, LON0 + 2 * DLON, LAT0 - 0.000135),
          (8300, LON0 + 4 * DLON, LAT0 - 0.0008), (8301, LON0 + 4 * DLON, LAT0 - 0.0018)]
ways.append((wid, [nid(0, 2), 8202], {"highway": "footway"})); wid += 1
ways.append((wid, [8200, 8202, 8201], {"highway": "cycleway", "name": "South bike path"})); wid += 1
ways.append((wid, [nid(0, 4), 8300], {"highway": "footway", "footway": "sidewalk"})); wid += 1
ways.append((wid, [8300, 8301], {"highway": "cycleway", "name": "Far bike path"})); wid += 1

with open(sys.argv[1], "w", encoding="utf-8") as f:
    f.write("<?xml version='1.0' encoding='UTF-8'?>\n<osm version='0.6' generator='fixture'>\n")
    for n, lon, lat in nodes:
        if n in signals:
            f.write(f"  <node id='{n}' version='1' lat='{lat:.7f}' lon='{lon:.7f}'>"
                    f"<tag k='highway' v='traffic_signals'/></node>\n")
        else:
            f.write(f"  <node id='{n}' version='1' lat='{lat:.7f}' lon='{lon:.7f}'/>\n")
    for w, refs, tags in ways:
        f.write(f"  <way id='{w}' version='1'>\n")
        for r in refs:
            f.write(f"    <nd ref='{r}'/>\n")
        for k, v in tags.items():
            f.write(f"    <tag k='{k}' v='{v}'/>\n")
        f.write("  </way>\n")
    f.write("</osm>\n")

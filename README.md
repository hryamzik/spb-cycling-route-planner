# Saint-Petersburg cycling

Bike and e-bike routes in St Petersburg without left turns.

**Open the map: <https://hryamzik.github.io/spb-cycling-route-planner/>**

A static web map that plans bicycle routes under the traffic rules that take effect
on **1 March 2027** (Government decree No. 1622 of 28.11.2026). The new paragraph 24.8 of the rules says:

> «поворачивать налево или разворачиваться на дорогах (за исключением дорог, находящихся в велосипедных зонах)»

In other words, cyclists may not turn left or make a U-turn on any road, except inside bicycle zones.
Source: <http://publication.pravo.gov.ru/document/0001202611300047>

Everything runs on GitHub Pages. Routes are calculated in the browser, with no server.

## How it works

```
GitHub Action (weekly)                         Browser
──────────────────────                         ───────
BBBike SPb extract (Geofabrik fallback,       MapLibre map (OpenFreeMap tiles)
  cached weekly) → clip to SPb bbox            Web Worker loads data/graph.json
 → scripts/build_graph.py → graph.json   ───▶  router.js: edge-based A*
 → deploy site/ to Pages
```

**Turn-aware routing.** A normal router searches over intersections and can't see turns.
This one searches over *(road segment you arrived on, riding or walking)*. At every junction
it compares the bearing you arrive on with the bearing you leave on:

| turn angle | 2027 rules | current rules |
|---|---|---|
| right / straight | allowed | allowed |
| left (< −40°) or U-turn (> 150°) | **forbidden** (except bike zones) | forbidden only off roads with trams or 2+ lanes your way, unless `turn:lanes` lets the rightmost lane turn left |

To get "left", the router goes round the block with right turns. If you allow dismounting,
it can also walk across (orange dashed line) and picks whichever is faster.
The slider sets how much a dismount "costs".

**Two vehicles.**

| | 🚲 Bicycle | ⚡ Pedal-assist e-bike (≤ 0.25 kW, ≤ 25 km/h) |
|---|---|---|
| Legal class from 2027 (п. 1.2) | велосипед | средство индивидуальной мобильности (СИМ) |
| Pavements / footways | walk only | may ride where there's no bike path or lane (24.21) |
| Carriageway | right edge (24.2) | only where the limit is ≤ 60 km/h |
| No left / U-turns (24.8) | yes | yes |
| Cruising speed used | 13–17 km/h | 20–22 km/h, 10–12 on pavements |

An e-bike with a motor over 0.25 kW is legally a moped. That isn't supported.

**No passengers on an СИМ.** The new 24.8 adds "перевозить пассажиров на средстве индивидуальной
мобильности" to what is forbidden. So a pedal-assist e-bike, including a cargo e-bike with a kid
in the box, may not carry passengers. A plain bicycle still may, if it is built for it. The UI says
this for the e-bike and both cargo types.

Two cargo types are marked **⚠ restricted** in the UI:

- **Cargo e-bike (2 wheels):** an СИМ, but over 35 kg, so **no pavements** (24.21). Pavements
  are also off-limits for commercial delivery at any weight. Routed like an e-bike without
  pavements, about 20 % slower.
- **Cargo trike (3 wheels):** from 2027 a "велосипед" has exactly two wheels (п. 1.2), so a
  trike no longer is one. With a 0.1–0.25 kW motor it is plausibly an СИМ, and that's how it
  is routed: no pavements, about 40 % slower than an e-bike. Without a motor it fits no
  category, and п. 1.7 bans vehicles the rules set no requirements for. The UI says so.

**No dismounting by default.** Unless you tick "Разрешить спешиваться", the route must be ridden end to end:
every left turn becomes a loop of right turns. If the destination can only be reached on foot
(a footway, or a spot that needs a left turn), you get a message instead of a route. Even with
walking on, pushing the bike costs 1.6× its time, so a zero "dismount cost" doesn't turn
riding a busy avenue into walking it.

**Bike lanes and paths.** Bike infrastructure is read per direction. `cycleway:right=lane`
counts only for the forward direction, `cycleway:left` only for backward, and contraflow
lanes on one-way streets are handled. A bike lane makes even an avenue "calm". If a road has
a separately mapped cycle track (`cycleway:*=separate`, `bicycle=use_sidepath`), the
carriageway is heavily penalised, because п. 24.2 only lets you ride on it when there is no
bike path. The "infrastructure vs traffic" slider adds extra weight to riding in traffic
without a lane. The busier the road, the stronger the push, so quiet residential streets
stay usable. The panel shows what share of the route uses bike infrastructure, and a map
layer shows all paths and lanes.

**Time, lights and the price of the rules.** The panel shows distance, number of traffic lights
and an estimated time. Riding is counted at an average speed you set (default 15 km/h), walking at
4.5 km/h, plus a wait at every light (default 2 min, the worst case where every light is red; a
typical cycle is 1–2 min, so on average it's about half). Lights come from OSM
(`highway=traffic_signals`, signal-controlled crossings), and several within 40 m count as one
intersection. Alongside, the app draws the route you would take with no turn rules at all (or,
if you choose, the one under current rules) with the same figures, and the difference between them.

**Lane arrows.** Where `turn:lanes` says the right-hand lane may only turn right, a cyclist at
the right edge can only go right at that junction; going straight or left would mean crossing
lanes. It's a strict reading of the rules and there's a setting to turn it off. 1,232 approaches
in the city are tagged like that. Where the right lane peels off as a slip road at a shallow angle
(the right-most way on bends less than 30°), only the slip road is allowed: carrying straight on
would mean leaving the right lane (93 such forks, e.g. набережная Макарова before Тучков мост).

**No legal route.** When the rules leave no way at all to ride there, the panel says so, gives the
distance without the rules, and shows the route that dismounts at zebra crossings (or, failing
that, walks part of the way).

**Reachability map.** The second mode colours every street within 5 km of a clicked point by how
much longer the trip is under the rules than without them, and marks the ones you can't reach at
all. It searches all streets once with the rules and once without (the same turn logic as routing,
2–3 s in the browser). Driveways, courtyards and footpaths are left out. Some findings with the
2027 rules and lane arrows: from Петроградская a third of the streets around can't be reached,
including the whole eastern part of Васильевский остров (every bridge lands you on an embankment
with the river on your right, so every way inland is a left turn); from улица Восстания at Невский
the start is in a closed loop of right-only lanes and nothing else is reachable.

Also modelled:
- 24.6¹: you can only cross a carriageway on a bike crossing, otherwise on foot. Footways and pavements are walk-only, so a `footway=crossing` is crossed on foot.
- One-way streets (respecting `oneway:bicycle=no` and contraflow lanes), steps, and cobbles (`surface=sett` is common in SPb; an e-bike slows down less on them).
- Drawbridges (`bridge=movable`), with an option to avoid them at night.
- How bike paths connect. In St Petersburg's OSM data, cycle paths usually meet the street through a few metres of footway or a pedestrian crossing. So:
  - footway pieces within 60 m of a bike path (measured along footways) are ridden as slow "links";
  - untagged `highway=path` is rideable (OSM's Russian default);
  - pedestrian crossings (`footway=crossing`) stay walk-only. From 2027 you may only cross a carriageway on a bike at a bike crossing, otherwise on foot (24.6¹).

  Without dismounting, 11% of separate bike paths are cut off (26% before the links). With the "dismount at pedestrian crossings" option, practically none are. Many paths run along one side of a street or bridge, so getting onto them from the other side means a crossing or a left turn. That's why, under the 2027 rules, routes often skip them unless that option is on.
- Bicycle zones (sign 5.39). These are almost never mapped in OSM, so draw them in `data/bike_zones.geojson`.
- Local rules OSM doesn't carry go in `data/restricted_zones.geojson`: polygons with `no_vehicles: true` (no bicycle of any kind, not even pushed), `no_electric: true` (no e-bikes, not even pushed) and/or `bike_max_kmh`. Right now it holds the ЦПКиО park on Елагин остров, where no bicycles are allowed at all, so routes go round it. Opening hours of park gates aren't modelled yet.

## Deploy

1. Create a GitHub repo and push this folder to `main`.
2. **Settings → Pages → Source: GitHub Actions.**
3. The workflow `.github/workflows/pages.yml` runs: tests → download OSM → build the graph → deploy.
   It reruns every Monday for fresh map data, and you can also run it by hand from the Actions tab.

## Run locally

You need Python 3, `make` and `curl`. Node is only needed for the tests.

```bash
make run        # creates .venv, downloads the city extract (~50 MB), builds the graph, serves it
```

Then open <http://localhost:8000/>. The first run takes a few minutes. After that, `make run`
only rebuilds what changed.

| target | what it does |
|---|---|
| `make run` | everything that's missing, then serve on `PORT` (default 8000) |
| `make serve` | just serve the existing graph |
| `make update` | download fresh OSM data and rebuild |
| `make test` | router tests on a synthetic street grid (also run in CI) |
| `make clean` / `make distclean` | remove the graph / also the venv and OSM data |

Override any of `PORT`, `BBOX`, `OSM_URL` or `PYTHON`, e.g. `make run PORT=9000`.
Locally and in CI the data comes from the weekly BBBike St Petersburg extract. CI falls back
to Geofabrik's north-west Russia extract if BBBike is unreachable, and then to last week's
cached copy, so one failed download doesn't break the deploy.

## Known limits / ideas

- Start and finish snap to the nearest point on a street the chosen vehicle can ride (within ~120 m), so routes begin and end mid-street. Every other rideable street within 25 m of that point is a candidate too, with a small penalty per extra metre. On a divided road that means either carriageway, so a finish that lands on the far one doesn't force a loop to arrive in its direction. A pavement wins only if no rideable street is nearby. In St Petersburg pavements are mapped as separate footways, so snapping to the nearest node used to land on them and force a walk.
- When the route includes walking, the app checks whether it can be avoided at all. If not, it labels it "иначе не доехать": no ride-only way in exists (a footway link, a one-way street, or a destination that needs a left turn).
- Turn detection uses geometry only:
  - Following the same street name through a junction counts as straight only for bends up to 60°. At the end of a divided road, the "same street" continues on the opposite carriageway, and that is a U-turn.
  - A U-turn is caught even where the road isn't a junction.
  - Turns through short connectors (under 30 m between junctions: medians, slip roads, crossings) are judged as one manoeuvre, up to 6 connectors / 100 m. Two 35° left bends are a left turn.
  - Doubling back within 60 m through short pieces is a U-turn when you end up on the same road: the same street name, the other carriageway, or the pavement alongside. Two right turns onto a *different* street a short block away are allowed. This stops tiny loops round a bit of pavement or a median end.
  - E-bikes (СИМ) may ride pavements (24.21), but not across zebra crossings. 24.6¹ applies to them too: cross on a bike crossing, otherwise on foot.
  - Remaining grey area: on long runs of very short pieces (pavements around big crossings, squares) a reversal can still slip through. A random-route audit finds one in roughly 10–15% of routes, all in such places.
- Whether a separate cycle path counts as a "road" for 24.8 is open to interpretation. There's a checkbox to treat them as exempt.
- For СИМ, "only where there's no bike path" (24.21) is approximated with costs: pavements are slower and more "stressful" than bike paths, but they aren't forbidden next to a bike path.
- Restricted zones for СИМ (sign 5.43) aren't mapped in OSM.
- The whole city graph is one file, probably 10–20 MB gzipped. If it's too heavy on mobile, split it into tiles or switch to a binary format.
- The old rule's lane counts fall back to defaults when OSM has no `lanes` tag. Tram detection relies on the road and track being close together.

Not legal advice.

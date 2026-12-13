// Routing runs here so the map stays responsive while the graph loads.
// The router is loaded with the same cache-busting stamp as this worker's own URL (see app.js).
// No top-level await: the message handler must exist before the first message arrives.
const routerReady = import(`./router.js${self.location.search}`);

let graph = null;

async function load(url) {
  // revalidate with the server every time (downloads again only if the file changed): a stale
  // cached graph silently lacks newer data such as traffic lights
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Не удалось загрузить граф (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    if (chunks.length % 20 === 0) postMessage({ type: 'progress', got, total });
  }
  const text = new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
  const { Graph } = await routerReady;
  graph = new Graph(JSON.parse(text));
  postMessage({ type: 'ready', nodes: graph.N, edges: graph.M, built: graph.built });
}

function run(from, to, options) {
  graph.setProfile(options.profile || 'bike');
  const snapOpts = { allowWalk: options.allowWalk !== false };
  // every rideable street right next to the click is a candidate (e.g. both carriageways)
  const s = graph.snapAll(from[0], from[1], snapOpts);
  const t = graph.snapAll(to[0], to[1], snapOpts);
  if (!s.length || !t.length) return { error: 'Точка слишком далеко от улиц, по которым можно проехать' };
  const t0 = performance.now();
  const res = graph.route(s, t, options);
  const ms = performance.now() - t0;
  if (!res) return { error: 'Маршрут не найден', noRoute: true };
  // is the walking part unavoidable? (no route at all without dismounting)
  let walkForced = false;
  if (res.stats.walkM > 0) walkForced = !graph.route(s, t, { ...options, allowWalk: false, walkCrossings: false });
  const pts = res.stats.points.map((p) => ({ type: p.type, coord: [graph.lon[p.node], graph.lat[p.node]] }));
  return {
    geojson: graph.toGeoJSON(res, { rules: options.rules }),
    stats: { ...res.stats, points: pts, ms, walkForced },
    snapped: [[res.from.lon, res.from.lat], [res.to.lon, res.to.lat]],
  };
}

onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === 'load') await load(m.url);
    else if (m.type === 'infra') postMessage({ type: 'infra', geojson: graph.infraGeoJSON() });
    else if (m.type === 'route') {
      const main = run(m.from, m.to, m.options);
      let compare = null;
      // the unrestricted route: what a rider would do with no turn rules and no lane arrows
      const free = () => run(m.from, m.to, { ...m.options, rules: 'none', laneArrows: false });
      if (m.compareWith === 'none') compare = free();
      else if (m.compareWith) compare = run(m.from, m.to, { ...m.options, rules: m.compareWith });
      // No legal ride at all: show what it takes instead — first walking only across zebra
      // crossings, then walking anywhere — and how far it would be without the rules.
      let fallback = null, fallbackKind = null, freeDistM = null;
      if (main.noRoute) {
        if (!m.options.walkCrossings) { fallback = run(m.from, m.to, { ...m.options, walkCrossings: true }); fallbackKind = 'crossings'; }
        if ((!fallback || fallback.error) && !m.options.allowWalk) { fallback = run(m.from, m.to, { ...m.options, allowWalk: true, walkCrossings: true }); fallbackKind = 'walk'; }
        if (fallback && fallback.error) { fallback = null; fallbackKind = null; }
        const f = m.compareWith === 'none' ? compare : free();
        freeDistM = f && !f.error ? f.stats.distM : null;
      }
      postMessage({ type: 'route', id: m.id, main, compare, fallback, fallbackKind, freeDistM });
    } else if (m.type === 'reach') {
      graph.setProfile(m.options.profile || 'bike');
      const s = graph.snapAll(m.from[0], m.from[1], { allowWalk: m.options.allowWalk !== false });
      if (!s.length) { postMessage({ type: 'reach', id: m.id, error: 'Точка слишком далеко от улиц, по которым можно проехать' }); return; }
      const t0 = performance.now();
      const r = graph.reachMap(s, m.options, m.radius || 5000);
      postMessage({ type: 'reach', id: m.id, ...r, ms: performance.now() - t0, snapped: [s[0].lon, s[0].lat] });
    }
  } catch (err) {
    postMessage({ type: 'error', message: String(err.message || err) });
  }
};


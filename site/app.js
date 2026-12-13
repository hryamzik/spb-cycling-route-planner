const SPB = [30.3158, 59.9391];
const GRAPH_URL = 'data/graph.json';

const $ = (id) => document.getElementById(id);
const status = (t) => { $('status').textContent = t; $('status').hidden = !t; };

// ---------------------------------------------------------------- map

const fallbackStyle = {
  version: 8,
  sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, attribution: '© OpenStreetMap' } },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/positron',
  center: SPB,
  zoom: 12,
  maxBounds: [[29.2, 59.55], [31.2, 60.3]],
});
window.__map = map; // handy for debugging and tests
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: false }), 'top-right');
let styleFailed = false;
map.on('error', (e) => {
  if (!styleFailed && !map.isStyleLoaded() && String(e.error?.message || '').match(/style|fetch/i)) {
    styleFailed = true;
    map.setStyle(fallbackStyle);
  }
});

const empty = { type: 'FeatureCollection', features: [] };
// detour classes (same order as REACH_CLASSES in router.js): almost none, up to ×2, ×2–3, more, unreachable
const REACH_COLORS = ['#8cc8a0', '#54aeff', '#0969da', '#0a3069', '#d1242f'];
const REACH_LABELS = ['почти без крюка (до ×1,25)', 'крюк до ×2', 'крюк ×2–3', 'крюк больше ×3', 'не доехать'];
function addLayers() {
  for (const id of ['reach', 'infra', 'cmp', 'route', 'points']) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: empty });
  const add = (l) => { if (!map.getLayer(l.id)) map.addLayer(l); };
  // reachability map: under everything else; unreachable streets drawn thicker
  add({ id: 'reach-line', type: 'line', source: 'reach', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['match', ['get', 'c'], ...REACH_COLORS.flatMap((c, i) => [i, c]), '#888'],
      'line-width': ['interpolate', ['linear'], ['zoom'], 11, ['match', ['get', 'c'], 4, 1.8, 1], 16, ['match', ['get', 'c'], 4, 5, 3.5]],
      'line-opacity': 0.9 } });
  const vis = $('showInfra').checked ? 'visible' : 'none';
  add({ id: 'infra-path', type: 'line', source: 'infra', filter: ['==', ['get', 'kind'], 'path'],
    layout: { visibility: vis, 'line-cap': 'round' }, paint: { 'line-color': '#2da44e', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1, 16, 3.5], 'line-opacity': 0.8 } });
  add({ id: 'infra-lane', type: 'line', source: 'infra', filter: ['==', ['get', 'kind'], 'lane'],
    layout: { visibility: vis }, paint: { 'line-color': '#2da44e', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1, 16, 3.5], 'line-dasharray': [2, 1.5], 'line-opacity': 0.8 } });
  // comparison route (current rules): purple, with a white casing, shifted a few pixels to the side
  // so it stays visible where both routes use the same street
  add({ id: 'cmp-casing', type: 'line', source: 'cmp', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': 7, 'line-offset': 5 } });
  add({ id: 'cmp-line', type: 'line', source: 'cmp', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#8250df', 'line-width': 4, 'line-offset': 5, 'line-dasharray': [2, 1.2] } });
  add({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': 8 } });
  add({ id: 'route-ride', type: 'line', source: 'route', filter: ['==', ['get', 'mode'], 'ride'],
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#1f6feb', 'line-width': 5 } });
  add({ id: 'route-walk', type: 'line', source: 'route', filter: ['==', ['get', 'mode'], 'walk'],
    layout: { 'line-join': 'round' }, paint: { 'line-color': '#e8590c', 'line-width': 5, 'line-dasharray': [1.2, 1.2] } });
  add({ id: 'points', type: 'circle', source: 'points',
    paint: { 'circle-radius': 6, 'circle-color': ['match', ['get', 'type'], 'dismount', '#e8590c', '#1f6feb'],
      'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
}
map.on('style.load', () => {
  addLayers();
  if (infraData) map.getSource('infra').setData(infraData);
  if (lastResult) draw(lastResult);
  if (lastReach) drawReach(lastReach);
});

// ---------------------------------------------------------------- worker

// Always load the current worker and router: browsers cache module workers aggressively, and a
// stale router next to a fresh app.js gives wrong numbers. The worker passes the same stamp on.
const worker = new Worker(new URL(`./worker.js?v=${Date.now()}`, import.meta.url), { type: 'module' });
let ready = false, reqId = 0, lastResult = null, lastReach = null, infraData = null;

worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'progress') {
    status(m.total && m.got <= m.total ? `Загрузка графа дорог… ${Math.round((100 * m.got) / m.total)}%` : `Загрузка графа дорог… ${(m.got / 1e6).toFixed(1)} МБ`);
  } else if (m.type === 'ready') {
    ready = true;
    status('');
    $('built').textContent = `граф от ${m.built?.slice(0, 10) || '?'}, ${m.edges.toLocaleString('ru')} участков`;
    if ($('showInfra').checked) worker.postMessage({ type: 'infra' });
    request();
  } else if (m.type === 'infra') {
    infraData = m.geojson;
    map.getSource('infra')?.setData(infraData);
  } else if (m.type === 'route') {
    if (m.id !== reqId) return;
    lastResult = m;
    draw(m);
  } else if (m.type === 'reach') {
    if (m.id !== reqId) return;
    lastReach = m;
    drawReach(m);
  } else if (m.type === 'error') {
    status(m.message);
  }
};
worker.postMessage({ type: 'load', url: new URL(GRAPH_URL, location.href).href });

// ---------------------------------------------------------------- input

let start = null, end = null;
const mk = (color, label) => {
  const el = document.createElement('div');
  el.className = 'pin'; el.style.background = color;
  el.innerHTML = `<span>${label}</span>`;
  return new maplibregl.Marker({ element: el, draggable: true });
};
const startM = mk('#2da44e', 'A'), endM = mk('#cf222e', 'Б');
startM.on('dragend', () => { start = startM.getLngLat().toArray(); request(); });
endM.on('dragend', () => { end = endM.getLngLat().toArray(); request(); });

const mode = () => document.querySelector('input[name=mode]:checked').value;
const HINTS = {
  route: 'Кликните по карте: первая точка — старт, вторая — финиш. Маркеры можно перетаскивать.',
  reach: 'Кликните по карте: улицы раскрасятся по тому, насколько дальше до них ехать по правилам. Красные — не доехать вовсе.',
};

map.on('click', (e) => {
  const p = e.lngLat.toArray();
  if (mode() === 'reach') {
    start = p; end = null;
    startM.setLngLat(p).addTo(map); endM.remove();
    request();
    return;
  }
  if (!start || (start && end)) {
    start = p; end = null;
    startM.setLngLat(p).addTo(map); endM.remove();
    clearRoute();
    $('hint').textContent = 'Теперь выберите финиш.';
  } else {
    end = p;
    endM.setLngLat(p).addTo(map);
    $('hint').textContent = 'Перетащите маркеры, чтобы изменить маршрут. Клик по карте — новый старт.';
    request();
  }
});

// speed and waiting time only change the numbers, not the route
for (const el of document.querySelectorAll('input:not(#showInfra):not(#speed):not(#lightWait):not([name=mode]), select')) el.addEventListener('change', request);
function setMode() {
  const m = mode();
  clearRoute(); clearReach();
  $('hint').textContent = HINTS[m];
  if (m === 'reach') { endM.remove(); end = null; }
  else if (start && !end) $('hint').textContent = 'Теперь выберите финиш.';
  request();
}
for (const el of document.querySelectorAll('input[name=mode]')) el.addEventListener('change', setMode);
const showSpeed = () => {
  $('speedOut').textContent = `${$('speed').value} км/ч`;
  const w = Number($('lightWait').value);
  $('lightWaitOut').textContent = w === 0 ? 'не учитывать' : `${String(w).replace('.', ',')} мин`;
  if (lastResult) draw(lastResult);
};
$('speed').addEventListener('input', showSpeed);
$('lightWait').addEventListener('input', showSpeed);
$('dismount').addEventListener('input', () => { $('dismountOut').textContent = $('dismount').value; });
$('infraPref').addEventListener('input', () => { $('infraPrefOut').textContent = `×${Number($('infraPref').value).toFixed(1)}`; });
$('showInfra').addEventListener('change', () => {
  const v = $('showInfra').checked ? 'visible' : 'none';
  for (const id of ['infra-path', 'infra-lane']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', v);
  if ($('showInfra').checked && !infraData && ready) worker.postMessage({ type: 'infra' });
});
const PROFILE_NOTES = {
  bike: { text: 'Едет по велодорожкам, велополосам и правому краю проезжей части. По тротуарам — только пешком.' },
  ebike: { text: 'Педальный ассист до 0,25 кВт и 25 км/ч — по ПДД 2027 это средство индивидуальной мобильности: можно по тротуарам, где нет велодорожки, но не по проезжей части с ограничением выше 60 км/ч. Пассажиров возить нельзя (п. 24.8).' },
  cargo: { warn: true, text: 'СИМ тяжелее 35 кг: ехать по тротуарам нельзя (п. 24.21), по проезжей части — только где ограничение не выше 60 км/ч. При коммерческой доставке тротуары запрещены при любой массе. Пассажиров возить нельзя — в том числе детей в кузове (п. 24.8). Скорость ниже, чем у обычного электровелосипеда.' },
  trike: { warn: true, text: 'С 1 марта 2027 «велосипед» — только двухколесный (п. 1.2). Маршрут строится как для тяжелого СИМ с мотором до 0,25 кВт: без тротуаров и медленнее обычного электровелосипеда. Как СИМ он не может возить пассажиров, в том числе детей в кузове (п. 24.8). Трицикл без мотора не подходит ни под одну категорию ПДД, а п. 1.7 запрещает на дорогах средства без установленных требований — уточните, прежде чем ехать.' },
};
function updateProfileNote() {
  const v = document.querySelector('input[name=profile]:checked').value;
  const n = PROFILE_NOTES[v];
  $('profileNote').textContent = (n.warn ? '⚠ ' : '') + n.text;
  $('profileNote').classList.toggle('warn', !!n.warn);
}
for (const el of document.querySelectorAll('input[name=profile]')) el.addEventListener('change', updateProfileNote);
updateProfileNote();
function updateWalk() {
  const on = $('allowWalk').checked;
  $('dismount').disabled = !on;
  $('dismountRow').classList.toggle('disabled', !on);
}
$('allowWalk').addEventListener('change', updateWalk);
updateWalk();

function options() {
  const rules = document.querySelector('input[name=rules]:checked').value;
  const d = Number($('dismount').value) * 10; // deciseconds
  return {
    rules,
    profile: document.querySelector('input[name=profile]:checked').value,
    infraPreference: Number($('infraPref').value),
    allowWalk: $('allowWalk').checked,
    laneArrows: $('laneArrows').checked,
    walkCrossings: $('walkCrossings').checked || $('allowWalk').checked,
    avoidMovableBridges: $('bridges').checked,
    pathsExempt: $('paths').checked,
    dismountPenalty: Math.round(d * 0.6),
    remountPenalty: Math.round(d * 0.4),
  };
}

function request() {
  if (mode() === 'reach') return requestReach();
  if (!start || !end) return;
  if (!ready) { status('Граф ещё загружается — маршрут построится автоматически.'); return; }
  const o = options();
  const sel = $('compareWith').value;
  const compareWith = sel && sel !== o.rules ? sel : null;
  status('Считаю маршрут…');
  worker.postMessage({ type: 'route', id: ++reqId, from: start, to: end, options: o, compareWith });
}

function requestReach() {
  if (!start) return;
  if (!ready) { status('Граф ещё загружается — карта построится автоматически.'); return; }
  status('Считаю, куда отсюда можно доехать… (несколько секунд)');
  worker.postMessage({ type: 'reach', id: ++reqId, from: start, options: options(), radius: 5000 });
}

// ---------------------------------------------------------------- output

const RULE_NAMES = { y2027: 'ПДД 2027 — без левых', legacy: 'Действующие ПДД', none: 'Без ограничений' };
const PROFILE_NAMES = { bike: 'велосипед', ebike: 'электровелосипед', cargo: 'грузовой электровелосипед', trike: 'грузовой трицикл' };
const km = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} км` : `${Math.round(m)} м`);
const min = (s) => `${Math.max(1, Math.round(s / 60))} мин`;

function clearRoute() {
  lastResult = null;
  for (const id of ['route', 'cmp', 'points']) map.getSource(id)?.setData(empty);
  $('result').hidden = true;
}
function clearReach() {
  lastReach = null;
  map.getSource('reach')?.setData(empty);
  $('reachResult').hidden = true;
}

function drawReach(m) {
  if (m.error || !m.geojson) { clearReach(); status(m.error || 'Не получилось посчитать'); return; }
  status('');
  map.getSource('reach')?.setData(m.geojson);
  const o = options();
  $('reachTitle').textContent = `Отсюда по правилам «${RULE_NAMES[o.rules]}» · ${PROFILE_NAMES[o.profile]}`;
  $('reachRows').innerHTML = m.share.map((sh, i) =>
    `<i style="background:${REACH_COLORS[i]}"></i><span>${REACH_LABELS[i]}</span>` +
    `<span class="num">${Math.round(sh * 100)}%</span><span class="num muted">${km(sh * m.totalM)}</span>`).join('');
  const no = m.share[4], long = m.share[3] + m.share[2];
  let note;
  if (o.rules === 'none') note = 'Без ограничений крюков нет — выберите правила, чтобы сравнить.';
  else if (no > 0.95) note = 'Отсюда по правилам почти никуда не выехать. ' + (o.laneArrows
    ? 'Обычно это замкнутый квартал: на каждом перекрестке вокруг правая полоса только направо, и выезд из круга — только через полосы. Снимите галочку «Учитывать разметку полос», чтобы увидеть картину без этого.'
    : 'Старт в ловушке из односторонних улиц и запрета левых поворотов.');
  else note = `Не доехать до ${Math.round(no * 100)}% улиц вокруг` + (long > 0.01 ? `, еще до ${Math.round(long * 100)}% — вдвое дальше и больше.` : '.');
  $('reachNote').innerHTML = `<span class="${no > 0.1 ? 'bad' : ''}">${note}</span>`;
  $('reachResult').hidden = false;
}

/** Travel time: riding at the chosen speed, walking at 4.5 km/h, dismounting, and every light. */
function eta(st) {
  const o = options();
  const v = Number($('speed').value) / 3.6, wait = Number($('lightWait').value) * 60;
  const ride = st.rideM / v, walk = st.walkM / (4.5 / 3.6);
  const dismount = st.dismounts * (o.dismountPenalty + o.remountPenalty) / 10;
  const lights = (st.lights || 0) * wait;
  return { total: ride + walk + dismount + lights, lights };
}

function summary(st) {
  const t = eta(st);
  const parts = [`<span class="big">${km(st.distM)} · ${min(t.total)}</span> · 🚦 ${st.lights ?? '?'}` +
    (t.lights > 0 ? ` <span class="small">(из них светофоры до ${min(t.lights)})</span>` : '') +
    (st.lights == null ? ' <span class="small">(нет данных о светофорах — пересоберите граф)</span>' : '')];
  if (st.rideM > 0) {
    const pct = (m) => Math.round((100 * m) / st.distM);
    let infra = `по велоинфраструктуре ${pct(st.infraM)}%`;
    if (st.pavementM > 0) infra += `, по тротуарам ${pct(st.pavementM)}%`;
    parts.push(infra);
  }
  if (st.walkM > 0) {
    parts.push(`пешком ${km(st.walkM)}, спешиться ${Math.max(1, st.dismounts)}×` +
      (st.walkForced ? ' — <span title="Без пешего участка сюда не доехать: тротуар, односторонняя улица или запрет левого поворота">иначе не доехать</span>' : ''));
  }
  parts.push(`поворотов: направо ${st.rights}, налево ${st.lefts}`);
  return parts.join('<br>');
}

function draw(m) {
  const { compare, fallback, fallbackKind, freeDistM } = m;
  let main = m.main, blocked = null;
  if (main.error) {
    if (!main.noRoute) { clearRoute(); status(main.error); return; }
    // no legal ride at all: say so plainly, then show what it takes
    const o = options();
    const free = freeDistM != null ? ` Без ограничений здесь ${km(freeDistM)}.` : '';
    blocked = `<p class="bad"><b>По этим правилам сюда не доехать — никаким объездом.</b>${free}</p>` +
      (fallback ? `<p class="small">${fallbackKind === 'crossings'
        ? 'Если спешиваться на пешеходных переходах, путь есть:'
        : 'Путь есть, только если идти пешком часть дороги:'}</p>` : '');
    if (!fallback) {
      clearRoute();
      $('result').hidden = false;
      $('rTitle').textContent = `${RULE_NAMES[o.rules]} · ${PROFILE_NAMES[o.profile]}`;
      $('rStats').innerHTML = blocked + '<p class="small">Даже пешком: точка в зоне, куда нельзя, или нет связи с улицами.</p>';
      $('cmpRow').hidden = !(compare && !compare.error);
      if (compare && !compare.error) { map.getSource('cmp')?.setData(compare.geojson); $('cStats').innerHTML = summary(compare.stats); }
      $('delta').textContent = '';
      status('');
      return;
    }
    main = fallback;
  }
  status('');
  map.getSource('route')?.setData(main.geojson);
  map.getSource('cmp')?.setData(compare && !compare.error ? compare.geojson : empty);
  map.getSource('points')?.setData({
    type: 'FeatureCollection',
    features: main.stats.points.map((p) => ({ type: 'Feature', properties: { type: p.type }, geometry: { type: 'Point', coordinates: p.coord } })),
  });

  $('result').hidden = false;
  const o = options();
  $('rTitle').textContent = `${RULE_NAMES[o.rules]} · ${PROFILE_NAMES[o.profile]}`;
  $('rStats').innerHTML = (blocked || '') + summary(main.stats);
  const showCmp = compare && !compare.error;
  $('cmpRow').hidden = !showCmp;
  const cmpName = RULE_NAMES[$('compareWith').value] || '';
  $('cTitle').textContent = cmpName;
  $('cmpLegend').textContent = cmpName.toLowerCase();
  if (showCmp) {
    $('cStats').innerHTML = summary(compare.stats);
    const dt = eta(main.stats).total - eta(compare.stats).total, dd = main.stats.distM - compare.stats.distM;
    const dl = (main.stats.lights || 0) - (compare.stats.lights || 0);
    $('delta').textContent = blocked ? '' : Math.abs(dt) < 30 && Math.abs(dd) < 50
      ? 'Ограничения почти не влияют на этот маршрут.'
      : `Цена ограничений: ${dt >= 0 ? '+' : '−'}${min(Math.abs(dt))}, ${dd >= 0 ? '+' : '−'}${km(Math.abs(dd))}` +
        (dl ? `, светофоров ${dl > 0 ? '+' : '−'}${Math.abs(dl)}` : '') + '.';
  } else {
    $('delta').textContent = '';
  }
}

// EVRS traffic control room (/traffic): emergency traffic priority for authorised traffic operators.
// Shows congestion, every signal junction, active emergency routes and the green corridor being
// held for each unit, live from the routing server (SSE /api/rt/stream).
import { placeName } from './geo.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLOR = { ambulance: '#ff4d5e', fire: '#ff9f43', police: '#5b8cff' };
const ICON = { ambulance: '+', fire: 'F', police: 'P' };
const HOME = { center: [75.795, 26.893], zoom: 11.6 };
const STYLE_URL = { dark: 'https://tiles.openfreemap.org/styles/dark', light: 'https://tiles.openfreemap.org/styles/positron' };
const FEED_MAX = 60;

const state = {
  theme: document.documentElement.dataset.theme || 'dark',
  raster: false,
  traffic: { spots: [], junctions: [], signalSystem: 'simulated', rush: 0, model: '' },
  vehicles: new Map(),      // id -> { callsign, type, status }
  live: new Map(),          // vehicle id -> { lat, lng, ts }
  dispatches: new Map(),    // id -> lite record
  jstate: new Map(),        // `${dispatch}|${junction}` -> planned | green | cleared
  eta: new Map(),           // `${dispatch}|${junction}` -> eta_s at the time it went green
  alerted: 0,
  seen: new Set(),          // corridor events already counted (dispatch|junction|state|at)
  jamMode: false,
  congAll: false,
};

// ---------------- small helpers ----------------
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtS = (s) => (s == null ? '–' : s < 60 ? `${Math.max(1, Math.round(s))} s` : `${Math.round(s / 60)} min`);
const destOf = (d) => (isHospLeg(d) && d.hospital ? d.hospital.name : d.incident?.address || 'incident scene');
const isHospLeg = (d) => (d.status === 'en_route_hospital' || d.status === 'on_scene') && Array.isArray(d.corridor_hospital);
const corridorOf = (d) => (isHospLeg(d) ? d.corridor_hospital : d.corridor_scene) || [];
const routeOf = (d) => (isHospLeg(d) ? d.route_hospital : d.route_scene) || [];
const jkey = (did, jid) => `${did}|${jid}`;
const PHASE = { en_route_scene: 'to scene', on_scene: 'on scene', en_route_hospital: 'to hospital', completed: 'done' };
let toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3600); }
async function getJson(url, opts = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), ...opts });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
const postJson = (url, body) => getJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

// ---------------- map ----------------
const rasterStyle = (dark) => ({
  version: 8,
  sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' } },
  layers: [
    { id: 'bg', type: 'background', paint: { 'background-color': dark ? '#0b0d12' : '#f1f1ee' } },
    { id: 'osm', type: 'raster', source: 'osm', paint: dark ? { 'raster-saturation': -1, 'raster-brightness-max': 0.42, 'raster-contrast': 0.2 } : { 'raster-saturation': -0.85, 'raster-brightness-min': 0.08 } },
  ],
});
const map = new maplibregl.Map({ container: 'map', style: STYLE_URL[state.theme], center: HOME.center, zoom: HOME.zoom, attributionControl: false, fadeDuration: 150 });
map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
let everLoaded = false;
function useRaster(why) {
  if (state.raster) return;
  state.raster = true;
  console.warn('Vector map unavailable, using raster tiles:', why);
  map.setStyle(rasterStyle(state.theme === 'dark'), { diff: false });
}
map.on('error', (e) => { if (!state.raster && !everLoaded) useRaster(e.error?.message || 'style failed'); });
setTimeout(() => { if (!everLoaded) useRaster('style timeout'); }, 8000);

// metres -> pixels at Jaipur's latitude (≈139 560 m per pixel at zoom 0)
const metresToPx = (z, k) => ['*', ['get', 'radius_m'], k];
function addLayers() {
  const empty = { type: 'FeatureCollection', features: [] };
  for (const id of ['spots', 'junctions', 'routes']) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: empty });
  if (!map.getLayer('spots-fill')) {
    map.addLayer({
      id: 'spots-fill', type: 'circle', source: 'spots',
      paint: {
        'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 10, metresToPx(10, 1024 / 139560), 18, metresToPx(18, 262144 / 139560)],
        'circle-color': ['match', ['get', 'state'], 'heavy', '#ff4d5e', 'moderate', '#ffb547', '#2fd39a'],
        'circle-opacity': ['match', ['get', 'state'], 'heavy', 0.32, 'moderate', 0.26, 0.08],
        'circle-stroke-color': ['match', ['get', 'state'], 'heavy', '#ff4d5e', 'moderate', '#ffb547', '#2fd39a'],
        'circle-stroke-width': ['case', ['==', ['get', 'kind'], 'jam'], 2, 1],
        'circle-stroke-opacity': ['match', ['get', 'state'], 'free', 0.25, 0.8],
      },
    });
  }
  if (!map.getLayer('routes-next')) {
    map.addLayer({ id: 'routes-next', type: 'line', source: 'routes', filter: ['==', ['get', 'leg'], 'next'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 2.5, 'line-opacity': 0.45, 'line-dasharray': [1.5, 2] } });
    map.addLayer({ id: 'routes-casing', type: 'line', source: 'routes', filter: ['==', ['get', 'leg'], 'now'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 10, 'line-opacity': 0.18, 'line-blur': 4 } });
    map.addLayer({ id: 'routes-line', type: 'line', source: 'routes', filter: ['==', ['get', 'leg'], 'now'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 4, 'line-opacity': 0.95 } });
  }
  if (!map.getLayer('junctions')) {
    map.addLayer({
      id: 'junctions', type: 'circle', source: 'junctions',
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 2.5, 15, 5], 'circle-color': '#8a909c', 'circle-opacity': 0.75, 'circle-stroke-width': 1, 'circle-stroke-color': state.theme === 'dark' ? '#07080b' : '#ffffff' },
    });
  }
  drawTraffic(); drawRoutes();
}
map.on('style.load', () => { everLoaded = true; addLayers(); });
const mapReady = new Promise((r) => map.once('load', r));

map.on('click', 'spots-fill', (e) => {
  if (state.jamMode) return;
  const p = e.features[0].properties;
  new maplibregl.Popup({ offset: 6 }).setLngLat(e.lngLat)
    .setHTML(`<b>${esc(p.name)}</b><br><span class="muted">${esc(stateWord(p.state))}${+p.delay_s > 0 ? ` · about ${esc(fmtS(+p.delay_s))} delay` : ''}${p.kind === 'jam' ? ' · reported jam' : ''}</span>`).addTo(map);
});
map.on('click', 'junctions', (e) => {
  if (state.jamMode) return;
  const p = e.features[0].properties;
  new maplibregl.Popup({ offset: 6 }).setLngLat(e.lngLat).setHTML(`<b>${esc(p.name)}</b><br><span class="muted">${p.kind === 'circle' ? 'Traffic circle' : 'Signal junction'} · normal cycle</span>`).addTo(map);
});
for (const l of ['spots-fill', 'junctions']) {
  map.on('mouseenter', l, () => { if (!state.jamMode) map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', l, () => { map.getCanvas().style.cursor = ''; });
}

$('#zoomIn').onclick = () => map.zoomIn();
$('#zoomOut').onclick = () => map.zoomOut();
$('#homeBtn').onclick = () => map.flyTo({ ...HOME, duration: 900 });
$('#themeBtn').onclick = () => {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  localStorage.setItem('evrs-theme', state.theme);
  map.setStyle(state.raster ? rasterStyle(state.theme === 'dark') : STYLE_URL[state.theme], { diff: false });
};

// ---------------- traffic ----------------
const stateWord = (s) => ({ heavy: 'Heavy traffic', moderate: 'Slow traffic', free: 'Moving freely' }[s] || s);
function setSource(id, features) { map.getSource(id)?.setData({ type: 'FeatureCollection', features }); }
function drawTraffic() {
  const t = state.traffic;
  setSource('spots', t.spots.map((s) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lng, s.lat] }, properties: { name: s.name, state: s.state, radius_m: s.radius_m || 250, delay_s: s.delay_s || 0, kind: s.kind } })));
  const onCorridor = new Set();
  for (const d of state.dispatches.values()) for (const j of corridorOf(d)) onCorridor.add(j.id);
  setSource('junctions', t.junctions.filter((j) => !onCorridor.has(j.id)).map((j) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [j.lng, j.lat] }, properties: { name: j.name, kind: j.kind } })));
}

async function loadTraffic() {
  try {
    const t = await getJson('/api/traffic');
    state.traffic = { spots: t.spots || [], junctions: t.junctions || [], signalSystem: t.signalSystem || 'simulated', rush: t.rush ?? 0, model: t.model || '' };
    renderSystem(); renderCongestion(); drawTraffic();
  } catch (e) { console.warn('traffic', e); }
}

function renderSystem() {
  const connected = state.traffic.signalSystem === 'connected';
  const b = $('#sysBadge');
  b.className = `tag ${connected ? 'conn' : 'sim'}`;
  b.innerHTML = `<i></i>${connected ? 'Connected to signal system' : 'Simulated signals'}`;
  $('#sysNote').innerHTML = connected
    ? 'Priority requests are being sent to the <b>city signal system</b>. Confirm on the junction cameras before relying on them.'
    : 'Demo mode: <b>no real traffic lights are controlled.</b> Signal states and road-user alerts below are simulated from each unit\'s route and position.';
}

function renderCongestion() {
  const order = { heavy: 0, moderate: 1, free: 2 };
  const spots = [...state.traffic.spots].sort((a, b) => order[a.state] - order[b.state] || b.level - a.level);
  const shown = state.congAll ? spots : spots.slice(0, 8);
  $('#cong').innerHTML = shown.map((s) => `<li class="${esc(s.state)}" data-lat="${+s.lat}" data-lng="${+s.lng}">
      <span class="dot"></span>
      <span class="nm">${esc(s.name)}${s.kind === 'jam' ? '<small>reported</small>' : ''}</span>
      <span class="lv">${s.state === 'free' ? 'clear' : esc(s.state)}${s.delay_s > 0 ? ` · +${esc(fmtS(s.delay_s))}` : ''}</span>
    </li>`).join('') || '<li class="muted" style="cursor:default">No congestion data</li>';
  const more = $('#congMore');
  more.hidden = spots.length <= 8;
  more.textContent = state.congAll ? 'Show fewer' : `Show all ${spots.length}`;
  const heavy = spots.filter((s) => s.state === 'heavy').length, mod = spots.filter((s) => s.state === 'moderate').length;
  $('#rush').textContent = `${heavy} heavy · ${mod} slow · rush ${Math.round((state.traffic.rush || 0) * 100)}%`;
  $('#clearBtn').disabled = !spots.some((s) => s.kind === 'jam');
}
$('#congMore').onclick = () => { state.congAll = !state.congAll; renderCongestion(); };
$('#cong').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-lat]'); if (!li) return;
  map.flyTo({ center: [+li.dataset.lng, +li.dataset.lat], zoom: 15, duration: 900 });
});

// report-a-jam mode: one click on the map drops a jam
function setJamMode(on) {
  state.jamMode = on;
  document.body.classList.toggle('jam-mode', on);
  const b = $('#jamBtn');
  b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on));
  b.textContent = on ? 'Click the map… (Esc to cancel)' : 'Report jam';
  const h = $('#hint');
  h.classList.remove('gone'); h.classList.toggle('warn', on);
  h.textContent = on ? 'Click the road where traffic is stuck' : 'Signals on emergency routes turn green as units approach';
}
$('#jamBtn').onclick = () => setJamMode(!state.jamMode);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.jamMode) setJamMode(false); });
map.on('click', async (e) => {
  if (!state.jamMode) return;
  setJamMode(false);
  const { lat, lng } = e.lngLat;
  const name = await Promise.race([placeName(lat, lng), new Promise((r) => setTimeout(() => r(null), 2500))]);
  try {
    const j = await postJson('/api/traffic/jam', { lat, lng, ...(name ? { name } : {}), minutes: 30 });
    toast(`Jam reported at ${j?.name || name || 'the selected spot'}. Units heading through it will be re-routed if a faster road exists.`);
    loadTraffic();
  } catch (err) { toast(`Could not report the jam: ${err.message}`); }
});
$('#clearBtn').onclick = async () => {
  try { await postJson('/api/traffic/clear'); toast('Reported jams cleared'); loadTraffic(); } catch (err) { toast(`Could not clear jams: ${err.message}`); }
};

// ---------------- dispatches / corridors ----------------
const jMarkers = new Map();   // `${dispatch}|${junction}` -> marker
function drawRoutes() {
  const feats = [];
  for (const d of state.dispatches.values()) {
    const color = COLOR[d.vehicle_type] || COLOR.ambulance;
    const now = routeOf(d);
    if (now.length > 1) feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: now }, properties: { color, leg: 'now' } });
    if (!isHospLeg(d) && d.route_hospital?.length > 1) feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: d.route_hospital }, properties: { color, leg: 'next' } });
  }
  setSource('routes', feats);
}

function drawCorridorMarkers() {
  const want = new Set();
  for (const d of state.dispatches.values()) {
    for (const j of corridorOf(d)) {
      const k = jkey(d.id, j.id); want.add(k);
      const st = state.jstate.get(k) || 'planned';
      let m = jMarkers.get(k);
      if (!m) {
        const el = document.createElement('div');
        el.className = 'sig';
        el.title = j.name;
        m = new maplibregl.Marker({ element: el }).setLngLat([j.lng, j.lat])
          .setPopup(new maplibregl.Popup({ offset: 10 })).addTo(map);
        jMarkers.set(k, m);
      }
      const el = m.getElement();
      el.className = `sig ${st}`;
      el.style.zIndex = st === 'green' ? 3 : st === 'planned' ? 2 : 1;
      m.getPopup().setHTML(`<b>${esc(j.name)}</b><br><span class="muted">${esc(d.callsign)} · ${st === 'green' ? 'priority green held' : st === 'cleared' ? 'unit passed · normal cycle' : 'green planned'}</span>`);
    }
  }
  for (const [k, m] of jMarkers) if (!want.has(k)) { m.remove(); jMarkers.delete(k); }
}

function renderCorridors() {
  const list = [...state.dispatches.values()].sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
  let greenNow = 0;
  $('#corridors').innerHTML = list.map((d) => {
    const js = corridorOf(d);
    const st = js.map((j) => state.jstate.get(jkey(d.id, j.id)) || 'planned');
    const g = st.filter((s) => s === 'green').length, c = st.filter((s) => s === 'cleared').length;
    greenNow += g;
    const saved = d.traffic?.saved_s > 0 ? `<span class="ok">avoids traffic, saves ${esc(fmtS(d.traffic.saved_s))}</span>` : '';
    return `<div class="cor" data-id="${esc(d.id)}" style="--c:${COLOR[d.vehicle_type] || COLOR.ambulance}">
      <div class="cor-head"><span class="unit-dot"></span><b>${esc(d.callsign)}</b><span class="muted">${esc(d.incident?.type || '')}</span><span class="ph">${esc(PHASE[d.status] || d.status || '')}</span></div>
      <div class="cor-dest">→ <b>${esc(destOf(d))}</b></div>
      ${js.length ? `<div class="jbar" title="Junctions on this route">${st.map((s) => `<i class="${s}"></i>`).join('')}</div>` : ''}
      <div class="cor-meta">
        <span><b>${js.length}</b> junction${js.length === 1 ? '' : 's'}</span>
        <span><b class="${g ? 'ok' : ''}">${g}</b> green now</span>
        <span><b>${c}</b> cleared</span>
        ${d.reroutes ? `<span><b>${+d.reroutes}</b> re-route${+d.reroutes === 1 ? '' : 's'}</span>` : ''}
        ${saved}
      </div>
    </div>`;
  }).join('');
  $('#kCor').textContent = list.length;
  $('#kGreen').textContent = greenNow;
  $('#kAlerts').textContent = state.alerted.toLocaleString();
}
$('#corridors').addEventListener('click', (e) => {
  const c = e.target.closest('.cor'); if (!c) return;
  const d = state.dispatches.get(c.dataset.id); if (!d) return;
  const pts = routeOf(d); if (pts.length < 2) return;
  const b = pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0]));
  map.fitBounds(b, { padding: 60, duration: 900, maxZoom: 15 });
});

function refreshAll() { drawRoutes(); drawCorridorMarkers(); drawTraffic(); renderCorridors(); drawVehicles(); }

function upsertDispatch(d) {
  if (!d?.id) return;
  const merged = { ...(state.dispatches.get(d.id) || {}), ...d };
  if ((merged.status === 'completed' || merged.status === 'cancelled')) {
    state.dispatches.delete(d.id);
    for (const k of [...state.jstate.keys()]) if (k.startsWith(`${d.id}|`)) state.jstate.delete(k);
  } else if (merged.callsign) state.dispatches.set(d.id, merged);
  refreshAll();
}

// ---------------- feeds ----------------
function pushFeed(listSel, html, cls, at, prepend = true) {
  const ol = $(listSel);
  const li = document.createElement('li');
  li.className = cls;
  li.innerHTML = `<span class="dot"></span><span>${html}</span><time>${esc(hhmm(at || Date.now()))}</time>`;
  if (prepend) ol.prepend(li); else ol.append(li);
  while (ol.children.length > FEED_MAX) ol.lastElementChild.remove();
  if (listSel === '#feed') $('#feedCount').textContent = `${ol.children.length} shown`;
}

function corridorHtml(ev, d) {
  const unit = `<b class="mono">${esc(ev.callsign)}</b>`;
  if (!ev.junction) {
    const n = d ? corridorOf(d).length : 0;
    return `${unit} green corridor <span class="wa">planned</span>${n ? ` through ${n} junction${n === 1 ? '' : 's'}` : ''}<span class="sub">→ ${esc(d ? destOf(d) : 'destination')}</span>`;
  }
  const j = esc(ev.junction.name);
  if (ev.state === 'green') {
    const bits = [`signal held <span class="ok">GREEN</span>`];
    if (ev.eta_s != null) bits.push(`ETA ${esc(fmtS(ev.eta_s))}`);
    if (ev.notified) bits.push(`${(+ev.notified).toLocaleString()} road users alerted`);
    return `${unit} → ${j}<span class="sub">${bits.join(' · ')}</span>`;
  }
  if (ev.state === 'cleared') return `${unit} passed ${j}<span class="sub">signal back to normal cycle</span>`;
  return `${unit} → ${j}<span class="sub">priority <span class="wa">planned</span></span>`;
}

function onCorridor(ev, { quiet = false } = {}) {
  if (!ev) return;
  const sig = `${ev.dispatch_id}|${ev.junction?.id || '-'}|${ev.state}|${ev.at}`;
  if (state.seen.has(sig)) return;
  state.seen.add(sig);
  const d = state.dispatches.get(ev.dispatch_id);
  if (!ev.junction && ev.state === 'planned') {
    // a new leg's corridor: forget the previous leg's junction states
    for (const k of [...state.jstate.keys()]) if (k.startsWith(`${ev.dispatch_id}|`)) state.jstate.delete(k);
  } else if (ev.junction) {
    const k = jkey(ev.dispatch_id, ev.junction.id);
    const order = { planned: 0, green: 1, cleared: 2 };
    if ((order[ev.state] ?? 0) >= (order[state.jstate.get(k)] ?? -1)) state.jstate.set(k, ev.state);
  }
  if (ev.notified) state.alerted += +ev.notified || 0;
  if (!quiet) pushFeed('#feed', corridorHtml(ev, d), ev.state, ev.at);
}

function onReroute(m, prepend = true) {
  const avoided = (m.avoided || []).map(esc).join(', ') || 'congestion';
  pushFeed('#reroutes', `<b class="mono">${esc(m.callsign)}</b> re-routed around ${avoided}<span class="sub">${m.saved_s > 0 ? `saves about <span class="ok">${esc(fmtS(m.saved_s))}</span>` : 'faster road found'}${m.phase === 'hosp' ? ' · to hospital' : ''}</span>`, 'reroute', m.at, prepend);
}

// ---------------- vehicles ----------------
const vMarkers = new Map();
function drawVehicles() {
  const busy = new Set([...state.dispatches.values()].map((d) => d.vehicle_id));
  for (const [vid, p] of state.live) {
    const v = state.vehicles.get(vid) || {};
    let m = vMarkers.get(vid);
    if (!m) {
      const el = document.createElement('div');
      el.className = 'vmk';
      m = new maplibregl.Marker({ element: el }).setLngLat([p.lng, p.lat]).addTo(map);
      vMarkers.set(vid, m);
    }
    const el = m.getElement();
    const type = v.type || [...state.dispatches.values()].find((d) => d.vehicle_id === vid)?.vehicle_type || 'ambulance';
    el.style.setProperty('--c', COLOR[type] || COLOR.ambulance);
    el.textContent = ICON[type] || '+';
    el.title = v.callsign || vid;
    el.classList.toggle('idle', !busy.has(vid));
    el.style.zIndex = busy.has(vid) ? 4 : 0;
    m.setLngLat([p.lng, p.lat]);
  }
}
function onLocation(vid, l) {
  if (!vid || typeof l?.latitude !== 'number' || typeof l?.longitude !== 'number') return;
  state.live.set(vid, { lat: l.latitude, lng: l.longitude, ts: l.timestamp || Date.now() });
  drawVehicles();
}

// ---------------- initial load + live stream ----------------
async function loadDispatches() {
  const list = await getJson('/api/dispatches?active=true').catch(() => []);
  state.dispatches.clear(); state.jstate.clear();
  const logs = [];
  for (const full of list) {
    const lite = { ...(full.lite || {}), status: full.status || full.lite?.status, reroutes: Array.isArray(full.reroutes) ? full.reroutes.length : full.lite?.reroutes };
    if (lite.id && lite.status !== 'completed' && lite.status !== 'cancelled') state.dispatches.set(lite.id, lite);
    for (const ev of full.corridorLog || []) logs.push(ev);
    for (const r of full.reroutes || []) onReroute({ callsign: lite.callsign, ...r }, true);
  }
  // replay junction history (oldest first) so the map shows where each corridor stands
  logs.sort((a, b) => a.at - b.at);
  for (const ev of logs) onCorridor(ev, { quiet: true });
  for (const ev of logs.slice(-10)) pushFeed('#feed', corridorHtml(ev, state.dispatches.get(ev.dispatch_id)), ev.state, ev.at);
  refreshAll();
}

function connect() {
  const es = new EventSource('/api/rt/stream');
  const conn = $('#conn');
  es.onopen = () => { conn.textContent = 'Live'; };
  es.onerror = () => { conn.textContent = 'Reconnecting'; };
  es.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    switch (m.type) {
      case 'snapshot':
        conn.textContent = 'Live';
        for (const d of Object.values(m.dispatches || {})) if (d?.id) {
          const merged = { ...(state.dispatches.get(d.id) || {}), ...d };
          if ((merged.status === 'completed' || merged.status === 'cancelled')) state.dispatches.delete(d.id); else if (merged.callsign) state.dispatches.set(d.id, merged);
        }
        for (const [vid, l] of Object.entries(m.vehicles || {})) if (typeof l?.latitude === 'number') state.live.set(vid, { lat: l.latitude, lng: l.longitude, ts: l.timestamp });
        refreshAll();
        break;
      case 'dispatch': upsertDispatch(m.d); break;
      case 'location': onLocation(m.vehicle_id, m.live); break;
      case 'corridor': onCorridor(m.ev); drawCorridorMarkers(); renderCorridors(); break;
      case 'traffic': loadTraffic(); break;
      case 'reroute': onReroute(m); toast(`${m.callsign} re-routed around ${(m.avoided || []).join(', ') || 'congestion'}`); break;
      case 'reset':
        $('#feed').innerHTML = ''; $('#reroutes').innerHTML = ''; $('#feedCount').textContent = '';
        state.alerted = 0; state.seen.clear(); state.live.clear();
        for (const m2 of vMarkers.values()) m2.remove(); vMarkers.clear();
        loadDispatches(); loadTraffic();
        break;
      default: break;
    }
  };
}

renderSystem();
await Promise.race([mapReady, new Promise((r) => setTimeout(r, 12000))]);
const vs = await getJson('/api/vehicles').catch(() => []);
for (const v of vs) {
  state.vehicles.set(v.id, { callsign: v.callsign, type: v.type, status: v.status });
}
await Promise.all([loadTraffic(), loadDispatches()]);
connect();
setInterval(loadTraffic, 20000);
setTimeout(() => $('#hint').classList.add('gone'), 9000);

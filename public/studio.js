// EVRS studio: minimal console + 3D MapLibre map (extruded buildings, hospital
// pillars sized by free beds, glowing routes that fill as units move).
// Falls back to raster tiles if vector tiles fail, and to /classic (Leaflet)
// if the browser has no WebGL, so there is always a map.
import { initRealtime } from './rt.js';
import { subscribe, onStatus } from './live.js';
import { initOps } from './ops-studio.js';
import { initBlood, demoContacts } from './ops-blood.js';
import { t, applyI18n, onLangChange, mountLangMenu } from './i18n.js';
import { getCurrentLocation, gpsHelp, helpCardHtml, permissionState, placeName, accuracyInfo, agoWords, distanceWords, distanceKm, CITY } from './geo.js';

const hasWebGL = (() => {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch { return false; }
})();
if (!window.maplibregl || !hasWebGL) location.replace('/classic' + location.hash);
else main().catch((e) => { console.error(e); location.replace('/classic' + location.hash); });

async function main() {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];

  const COLOR = { ambulance: '#ff4655', fire: '#ff9a2e', police: '#4c8dff', hospital: '#22d3c5', scene: '#ff4655' };
  const GLYPH = {
    ambulance: '<path d="M12 6v12M6 12h12"/>',
    fire: '<path d="M12 3c.8 3.2 4.5 4.8 4.5 9.2a4.5 4.5 0 0 1-9 0c0-2.2 1.2-3.5 2.2-4.4.1 1.6 1 2.7 2.3 2.7 0-3.2-1-4.8 0-7.5z"/>',
    police: '<path d="M12 3l7 3v5.5c0 4.3-3 7.6-7 9.5-4-1.9-7-5.2-7-9.5V6z"/>',
  };
  const svg = (t, s = 12) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${GLYPH[t]}</svg>`;
  const typeName = (k) => t(`type.${k}`);
  // accuracy words in the current language (geo.js keeps the English originals)
  const accLabel = (m) => { if (m == null) return t('acc.ok'); const a = accuracyInfo(m); return `${t(`acc.${a.level}`)} · ${t('acc.within', { d: distanceWords(m) })}`; };
  const accHint = (m) => (m != null && accuracyInfo(m).hint ? t(`acc.hint.${accuracyInfo(m).level}`) : '');
  const agoT = (ts) => { const s = Math.max(0, Math.round((Date.now() - ts) / 1000)); return s < 6 ? t('ago.now') : s < 60 ? t('ago.s', { n: s }) : t('ago.m', { n: Math.round(s / 60) }); };
  const SEV_LABEL = ['', 'Minor', 'Low', 'Moderate', 'High', 'Critical'];
  const SCENARIOS = [
    { lat: 26.8966, lng: 75.8271, type: 'cardiac', sev: 5, address: 'Raja Park, Govind Marg' },
    { lat: 26.9020, lng: 75.7736, type: 'accident', sev: 4, address: 'Ajmer Road, Sodala' },
    { lat: 26.9200, lng: 75.8262, type: 'fire', sev: 4, address: 'Johari Bazaar, Walled City' },
    { lat: 26.8228, lng: 75.8530, type: 'accident', sev: 4, address: 'Jagatpura Road, near Jagatpura Phatak' },
    { lat: 26.7768, lng: 75.8495, type: 'fire', sev: 5, address: 'Sitapura Industrial Area (RIICO)' },
  ];
  const STYLE_URL = { dark: 'https://tiles.openfreemap.org/styles/dark', light: 'https://tiles.openfreemap.org/styles/positron' };
  const HOME = { center: [75.795, 26.893], zoom: 11.7 };   // Jaipur
  const CAM3D = { pitch: 58, bearing: -18 };
  const SPEEDS = [15, 30, 60];

  const state = {
    type: 'cardiac', sev: 4, pin: null, vehicles: {}, hospitals: {}, stations: [], areas: [], dispatches: {}, history: [],
    theme: document.documentElement.dataset.theme || 'dark', is3d: true, raster: false, follow: false, focus: null, speed: 30,
  };

  // ---------------- map ----------------
  const rasterStyle = (dark) => ({
    version: 8,
    sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' } },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': dark ? '#07090b' : '#e7e6e0' } },
      { id: 'osm', type: 'raster', source: 'osm', paint: dark ? { 'raster-saturation': -1, 'raster-brightness-max': 0.42, 'raster-contrast': 0.2 } : { 'raster-saturation': -0.85, 'raster-brightness-min': 0.08 } },
    ],
  });
  const map = new maplibregl.Map({
    container: 'map', style: STYLE_URL[state.theme], center: HOME.center, zoom: 10.6, pitch: 0, bearing: 0,
    maxPitch: 75, attributionControl: false, antialias: true, fadeDuration: 150,
  });
  window.evrsMap = map;   // handy for debugging in the console
  map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Routing: OSRM' }), 'bottom-right');

  // vector tiles unreachable -> raster tiles (still tilts in 3D, no extruded buildings)
  let styleReady = false, everLoaded = false, vecErrors = 0;
  function useRaster(why) {
    if (state.raster) return;
    state.raster = true;
    console.warn('Vector map unavailable, switching to raster tiles:', why);
    map.setStyle(rasterStyle(state.theme === 'dark'), { diff: false });
  }
  map.on('error', (e) => {
    if (state.raster) return;
    if (!everLoaded) return useRaster(e.error?.message || 'style failed');
    if (e.sourceId === 'openmaptiles' && ++vecErrors >= 8) useRaster('tiles failing');
  });
  setTimeout(() => { if (!everLoaded) useRaster('style timeout'); }, 9000);
  map.on('style.load', () => { styleReady = everLoaded = true; });

  const mapLoaded = new Promise((r) => map.once('load', r));
  const rt = await initRealtime({ role: 'dispatcher' });
  const cfg = await fetch('/api/config', { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => ({}));
  const publicBase = cfg.publicUrl || location.origin;
  $('#rtMode').textContent = rt.mode === 'firebase' ? 'Firebase' : 'Local';
  $('#driverLink').href = publicBase + '/driver';
  // control-room features: sign-in, suggestions, traffic, green corridor, hospital coordination
  const blood = initBlood({ map, log: (...a) => log(...a), toast: (...a) => toast(...a), $ });
  const ops = initOps({ map, state, $, log, toast, prepLeg, along, styleRoutes, startDispatch: (d) => startDispatch(d), cancelTrip: (e, by) => cancelTrip(e, by) });

  // ---------------- geometry helpers ----------------
  const R = 6371000, rad = Math.PI / 180;
  function dist([lng1, lat1], [lng2, lat2]) {
    const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  function circle([lng, lat], r, n = 28) {
    const dLat = r / 111320, dLng = r / (111320 * Math.cos(lat * rad)), ring = [];
    for (let i = 0; i <= n; i++) { const a = (i / n) * 2 * Math.PI; ring.push([lng + dLng * Math.cos(a), lat + dLat * Math.sin(a)]); }
    return { type: 'Polygon', coordinates: [ring] };
  }
  const fc = (features) => ({ type: 'FeatureCollection', features });

  // ---------------- 3D layers (re-added after every style change) ----------------
  const dark = () => state.theme === 'dark';
  const hospFC = () => fc(Object.values(state.hospitals).map(({ data: h }) => ({
    type: 'Feature', geometry: circle([h.lng, h.lat], 130),
    properties: { id: h.id, color: h.free_beds > 0 ? COLOR.hospital : (dark() ? '#3a4450' : '#b4b7bd'), h: 120 + Math.max(0, h.free_beds) * 45 },
  })));
  const incFC = () => fc(Object.values(state.dispatches).map((e) => ({
    type: 'Feature', geometry: circle([e.d.incident.lng, e.d.incident.lat], 70),
    properties: { color: e.phase === 'done' ? '#3ddc84' : COLOR.scene, h: e.phase === 'done' ? 120 : 700 },
  })));
  const stationFC = () => fc(state.stations.map((s) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lng, s.lat] }, properties: { id: s.id, name: s.name, type: s.type } })));
  const areaFC = () => fc(state.areas.map((a) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [a.lng, a.lat] }, properties: { name: a.name.replace(/ \(.*\)$/, '') } })));
  function setData(id, data) { const s = map.getSource(id); if (s) s.setData(data); }
  // "could be anywhere in this circle": GPS accuracy around the pin and each caller
  const accFC = () => fc([
    ...(state.pin?.accuracy ? [{ type: 'Feature', geometry: circle([state.pin.lng, state.pin.lat], Math.min(state.pin.accuracy, 3000), 48), properties: { color: COLOR.scene } }] : []),
    ...Object.values(state.dispatches).filter((e) => e.caller?.accuracy).map((e) => ({ type: 'Feature', geometry: circle([e.caller.lng, e.caller.lat], Math.min(e.caller.accuracy, 3000), 48), properties: { color: '#4c8dff' } })),
  ]);
  const refreshAccuracy = () => setData('evrs-acc', accFC());

  // pillars are tall at city zoom and shrink near street level so they don't swallow the view
  const pillarHeight = ['interpolate', ['linear'], ['zoom'], 11, ['get', 'h'], 16, ['*', ['get', 'h'], 0.22]];

  function tintBase(d) {
    for (const l of map.getStyle().layers) {
      try {
        if (l.type === 'background') map.setPaintProperty(l.id, 'background-color', d ? '#07090b' : '#e7e6e0');
        else if (l.type === 'fill' && /water/.test(l.id)) map.setPaintProperty(l.id, 'fill-color', d ? '#0a1824' : '#c5d3db');
        else if (l.type === 'fill' && /park|wood|grass|landcover/.test(l.id)) map.setPaintProperty(l.id, 'fill-color', d ? '#0b1312' : '#dcdfd2');
      } catch { /* layer without that paint property */ }
    }
  }
  function decorate() {
    const d = dark();
    map.setLight({ anchor: 'viewport', color: '#ffffff', intensity: d ? 0.3 : 0.42, position: [1.4, 205, 32] });
    if (!state.raster) tintBase(d);
    const firstLabel = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    if (map.getSource('openmaptiles') && !map.getLayer('evrs-buildings')) {
      map.addLayer({
        id: 'evrs-buildings', type: 'fill-extrusion', source: 'openmaptiles', 'source-layer': 'building', minzoom: 13,
        layout: { visibility: state.is3d ? 'visible' : 'none' },
        paint: {
          'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 0], 0, d ? '#111820' : '#dedcd5', 40, d ? '#18222d' : '#d3d1c9', 150, d ? '#22354a' : '#c4c2b9'],
          'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 13, 0, 14.5, ['coalesce', ['get', 'render_height'], 8]],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
          'fill-extrusion-opacity': 0.92,
        },
      }, firstLabel);
      if (map.getLayer('building')) map.setLayoutProperty('building', 'visibility', state.is3d ? 'none' : 'visible');
    }
    if (map.getSource('evrs-stations')) return;   // already decorated
    map.addSource('evrs-stations', { type: 'geojson', data: stationFC() });
    map.addLayer({ id: 'evrs-stations', type: 'circle', source: 'evrs-stations', paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 2, 15, 5], 'circle-color': d ? '#8b93a7' : '#7a7f8a',
      'circle-stroke-width': 1.5, 'circle-stroke-color': d ? '#07090b' : '#ffffff', 'circle-pitch-alignment': 'map',
    } });
    if (map.getStyle().glyphs) {
      map.addSource('evrs-areas', { type: 'geojson', data: areaFC() });
      map.addLayer({ id: 'evrs-areas', type: 'symbol', source: 'evrs-areas', minzoom: 11, layout: {
        'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': ['interpolate', ['linear'], ['zoom'], 11, 10, 15, 13],
        'text-transform': 'uppercase', 'text-letter-spacing': 0.12, 'text-max-width': 8, 'text-allow-overlap': false, 'text-padding': 6,
      }, paint: { 'text-color': d ? '#8fa3b8' : '#4b525b', 'text-halo-color': d ? 'rgba(7,9,11,.9)' : 'rgba(244,243,238,.92)', 'text-halo-width': 1.4, 'text-opacity': 0.85 } });
    }
    map.addSource('evrs-hosp', { type: 'geojson', data: hospFC() });
    map.addLayer({ id: 'evrs-hosp', type: 'fill-extrusion', source: 'evrs-hosp', paint: {
      'fill-extrusion-color': ['get', 'color'], 'fill-extrusion-height': pillarHeight, 'fill-extrusion-opacity': 0.88,
    } });
    map.addSource('evrs-inc', { type: 'geojson', data: incFC() });
    map.addLayer({ id: 'evrs-inc', type: 'fill-extrusion', source: 'evrs-inc', paint: {
      'fill-extrusion-color': ['get', 'color'], 'fill-extrusion-height': pillarHeight, 'fill-extrusion-opacity': 0.8,
    } });
    map.addSource('evrs-acc', { type: 'geojson', data: accFC() });
    map.addLayer({ id: 'evrs-acc-fill', type: 'fill', source: 'evrs-acc', paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.12 } });
    map.addLayer({ id: 'evrs-acc-line', type: 'line', source: 'evrs-acc', paint: { 'line-color': ['get', 'color'], 'line-width': 1.2, 'line-opacity': 0.55, 'line-dasharray': [2, 2] } });
    Object.values(state.dispatches).forEach(drawRoutes);
  }

  // the style can finish loading before this point, so hook up now and catch up if needed
  const safeDecorate = () => { try { decorate(); } catch (err) { console.error('3D layers failed', err); } };
  map.on('style.load', safeDecorate);
  if (map.style && map.style._loaded) safeDecorate();   // style JSON is in (tiles may still be loading)

  // routes: soft glow + crisp line whose travelled part fades (line-gradient on line-progress)
  const rid = (e, k) => `rt-${e.d.id}-${k}`;
  function drawRoutes(e) {
    if (!styleReady || map.getSource(rid(e, 'scene'))) return;
    const legs = [['scene', e.d.toScene, COLOR.scene], ...(e.d.toHospital ? [['hosp', e.d.toHospital, COLOR.hospital]] : [])];
    for (const [k, leg, color] of legs) {
      const sid = rid(e, k);
      map.addSource(sid, { type: 'geojson', lineMetrics: true, data: { type: 'Feature', properties: {}, geometry: leg.geometry } });
      map.addLayer({ id: sid + '-glow', type: 'line', source: sid, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': 14, 'line-blur': 8, 'line-opacity': 0.35 } });
      if (k === 'hosp') map.addLayer({ id: sid + '-dash', type: 'line', source: sid, layout: { 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': 3, 'line-opacity': 0.75, 'line-dasharray': [1.2, 1.6] } });
      map.addLayer({ id: sid + '-line', type: 'line', source: sid, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': 4.5 } });
    }
    styleRoutes(e);
  }
  function removeRoutes(e) {
    for (const k of ['scene', 'hosp']) {
      const sid = rid(e, k);
      ['-glow', '-dash', '-line'].forEach((x) => map.getLayer(sid + x) && map.removeLayer(sid + x));
      if (map.getSource(sid)) map.removeSource(sid);
    }
  }
  const progressGrad = (color, p) => {
    const dim = dark() ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.16)';
    if (p <= 0) return ['interpolate', ['linear'], ['line-progress'], 0, color, 1, color];
    if (p >= 1) return ['interpolate', ['linear'], ['line-progress'], 0, dim, 1, dim];
    return ['step', ['line-progress'], dim, p, color];
  };
  function styleRoutes(e) {
    const s = rid(e, 'scene'), h = rid(e, 'hosp');
    if (!map.getLayer(s + '-line')) return;
    const onHosp = e.phase === 'hosp' || (e.phase === 'done' && e.legs.hosp);
    const vis = (id, on) => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    map.setPaintProperty(s + '-line', 'line-gradient', progressGrad(COLOR.scene, e.phase === 'scene' ? e.legs.scene.progress : 1));
    vis(s + '-glow', e.phase === 'scene');
    if (e.legs.hosp) {
      map.setPaintProperty(h + '-line', 'line-gradient', progressGrad(COLOR.hospital, onHosp ? e.legs.hosp.progress : 0));
      vis(h + '-line', onHosp); vis(h + '-glow', e.phase === 'hosp'); vis(h + '-dash', !onHosp);
    }
  }

  // ---------------- markers ----------------
  function unitMarker(v) {
    const el = document.createElement('div');
    el.className = 'unit'; el.style.setProperty('--c', COLOR[v.type]);
    el.innerHTML = `<i class="halo"></i><b>${svg(v.type)}</b>`;
    return new maplibregl.Marker({ element: el }).setLngLat([v.lng, v.lat]).setPopup(new maplibregl.Popup({ offset: 16, closeButton: false })).addTo(map);
  }
  function paintUnit(rec) {
    const el = rec.marker.getElement(), v = rec.data;
    el.classList.toggle('busy', v.status !== 'available' && !rec.moving);
    el.classList.toggle('moving', !!rec.moving);
    el.classList.toggle('gps', gpsFresh(rec));
    const base = state.stations.find((s) => s.id === v.station);
    rec.marker.getPopup().setHTML(`<b>${escapeHtml(v.callsign)}</b> <span class="muted">· ${v.type}</span><br>${escapeHtml(v.driver || '')}<br><span class="muted">${v.status}${gpsFresh(rec) ? ' · live GPS' : ''}</span>${base ? `<br><span class="muted">Based at ${escapeHtml(base.name)}</span>` : ''}`);
  }
  const gpsFresh = (rec) => !!(rec && rec.gpsTs && Date.now() - rec.gpsTs < 20000);   // boolean: classList.toggle treats undefined as 'flip'
  const hospPopup = (h) => `<b>${escapeHtml(h.name)}</b><br>Free beds <b>${h.free_beds}</b><br><span class="muted">${h.speciality.map(escapeHtml).join(' · ')}</span>`;
  function updateHospital(h) {
    let rec = state.hospitals[h.id];
    if (!rec) {
      const el = document.createElement('div'); el.className = 'hosp-mk'; el.textContent = 'H'; el.title = h.name;
      rec = state.hospitals[h.id] = { marker: new maplibregl.Marker({ element: el, anchor: 'bottom', offset: [0, -14] }).setLngLat([h.lng, h.lat]).setPopup(new maplibregl.Popup({ offset: 14, closeButton: false })).addTo(map) };
    }
    rec.data = h;
    rec.marker.getElement().classList.toggle('full', h.free_beds <= 0);
    rec.marker.getPopup().setHTML(hospPopup(h));
  }
  const refresh3D = () => { setData('evrs-hosp', hospFC()); setData('evrs-inc', incFC()); };

  // ---------------- data sync ----------------
  async function api(path, opts = {}) {
    const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return body;
  }
  async function refreshState(first = false) {
    const s = await api('/api/state');
    if (first) { state.stations = s.stations; state.areas = s.areas || []; setData('evrs-stations', stationFC()); setData('evrs-areas', areaFC()); fillAreas(); }
    s.hospitals.forEach(updateHospital);
    s.vehicles.forEach((v) => {
      let rec = state.vehicles[v.id];
      if (!rec) rec = state.vehicles[v.id] = { marker: unitMarker(v) };
      rec.data = v;
      if (!rec.moving && !gpsFresh(rec)) rec.marker.setLngLat([v.lng, v.lat]);
      paintUnit(rec);
    });
    refresh3D(); renderKpis();
  }
  function renderKpis() {
    const vs = Object.values(state.vehicles).map((r) => r.data);
    const free = (t) => vs.filter((v) => v.type === t && v.status === 'available').length;
    $('#kAmb').textContent = free('ambulance');
    $('#kFire').textContent = free('fire');
    $('#kPol').textContent = free('police');
    $('#kBeds').textContent = Object.values(state.hospitals).reduce((n, h) => n + Math.max(0, h.data.free_beds), 0);
    $('#kActive').textContent = Object.values(state.dispatches).filter((d) => d.phase !== 'done').length;
    $('#kAvg').textContent = state.history.length ? fmtMin(state.history.reduce((a, b) => a + b, 0) / state.history.length) : '–';
  }

  // ---------------- incident form ----------------
  let pinMarker = null;
  let pinSeq = 0;
  // accuracy: metres (from GPS), or null for a pin placed by hand / search
  function setPin(lat, lng, address, accuracy = null) {
    const seq = ++pinSeq;
    state.pin = { lat, lng, address: address || null, accuracy, lookingUp: !address };
    if (!pinMarker) {
      const el = document.createElement('div'); el.className = 'pin';
      pinMarker = new maplibregl.Marker({ element: el, draggable: true }).setLngLat([lng, lat]).addTo(map);
      pinMarker.on('dragend', () => { const p = pinMarker.getLngLat(); setPin(p.lat, p.lng); });
    } else pinMarker.setLngLat([lng, lat]);
    renderPinInfo(); refreshAccuracy(); ops.onPin();
    $('#dispatchBtn').disabled = false;
    $('#hint').classList.add('gone');
    if (!address) placeName(lat, lng).then((name) => {   // street name instead of raw coordinates
      if (seq !== pinSeq || !state.pin) return;
      state.pin.address = name; state.pin.lookingUp = false; renderPinInfo();
    });
  }
  function renderPinInfo(text) {
    const el = $('#pinInfo'), p = state.pin;
    if (text) { el.className = 'pin-info muted'; el.innerHTML = text; return; }
    if (!p) { el.className = 'pin-info muted'; el.textContent = t('pin.none'); return; }
    const acc = p.accuracy != null ? accuracyInfo(p.accuracy) : null;
    const place = p.address ? t('pin.near', { p: escapeHtml(p.address) }) : p.lookingUp ? `<span class="muted">${t('pin.finding')}</span>` : t('pin.dropped');
    el.className = 'pin-info';
    el.innerHTML = `<div class="pin-place">${place}</div>
      <div class="pin-acc ${acc ? acc.level : ''}">${acc ? `${accLabel(p.accuracy)} · ${t('pin.gps')}` : t('pin.placed')}</div>
      ${acc?.hint ? `<div class="pin-hint">${accHint(p.accuracy)}</div>` : ''}`;
  }
  function clearPin() {
    if (pinMarker) { pinMarker.remove(); pinMarker = null; }
    state.pin = null; pinSeq++;
    renderPinInfo(); refreshAccuracy(); ops.onPin();
  }
  map.on('click', (e) => {
    if (e.originalEvent.target.closest?.('.maplibregl-marker')) return;
    const hit = styleReady && map.getLayer('evrs-hosp') && map.queryRenderedFeatures(e.point, { layers: ['evrs-hosp'] })[0];
    if (hit) { const h = state.hospitals[hit.properties.id]?.data; if (h) new maplibregl.Popup({ closeButton: false }).setLngLat(e.lngLat).setHTML(hospPopup(h)).addTo(map); return; }
    const bbox = [[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]];
    const st = styleReady && map.getLayer('evrs-stations') && map.queryRenderedFeatures(bbox, { layers: ['evrs-stations'] })[0];
    if (st) { const s = state.stations.find((x) => x.id === st.properties.id); if (s) new maplibregl.Popup({ closeButton: false, offset: 8 }).setLngLat([s.lng, s.lat]).setHTML(stationPopup(s)).addTo(map); return; }
    setPin(e.lngLat.lat, e.lngLat.lng);
  });
  map.on('mousemove', (e) => {
    const bbox = [[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]];
    const over = styleReady && map.getLayer('evrs-hosp') && (map.queryRenderedFeatures(e.point, { layers: ['evrs-hosp'] }).length || map.queryRenderedFeatures(bbox, { layers: ['evrs-stations'] }).length);
    map.getCanvas().style.cursor = over ? 'pointer' : '';
  });

  function stationPopup(s) {
    const units = Object.values(state.vehicles).map((r) => r.data).filter((v) => v.station === s.id);
    const list = units.map((v) => `${escapeHtml(v.callsign)} <span class="muted">${v.status === 'available' ? 'ready' : v.status}</span>`).join('<br>');
    return `<b>${escapeHtml(s.name)}</b><br><span class="muted">${s.type} station</span>${list ? `<br>${list}` : ''}`;
  }
  // jump to a Jaipur area (sub-part of the city): fly there and drop the incident pin at its centre
  function fillAreas() {
    const sel = $('#areaSel'); if (!sel || !state.areas.length) return;
    const zones = [...new Set(state.areas.map((a) => a.zone))];
    sel.innerHTML = `<option value="">${t('area.jump')}</option>` + zones.map((z) => `<optgroup label="${escapeHtml(t(`zone.${z}`))}">${state.areas.filter((a) => a.zone === z).map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('')}</optgroup>`).join('');
  }
  $('#areaSel')?.addEventListener('change', (ev) => {
    const a = state.areas.find((x) => x.id === ev.target.value); if (!a) return;
    setPin(a.lat, a.lng, `${a.name}, Jaipur`);
    map.flyTo({ center: [a.lng, a.lat], zoom: 14.2, pitch: state.is3d ? CAM3D.pitch : 0, duration: 1600 });
    ev.target.value = '';
  });

  function selectType(t) { state.type = t; $$('#types button').forEach((x) => x.classList.toggle('active', x.dataset.type === t)); }
  function selectSev(n) {
    state.sev = n;
    $$('#sev button').forEach((x) => x.classList.toggle('on', +x.dataset.sev <= n));
    $('#sevLabel').textContent = `${n} · ${t(`sev.${n}`)}`;
  }
  $$('#types button').forEach((b) => b.addEventListener('click', () => selectType(b.dataset.type)));
  $$('#sev button').forEach((b) => b.addEventListener('click', () => selectSev(+b.dataset.sev)));
  selectSev(4);

  async function search() {
    const q = $('#addr').value.trim(), box = $('#addrResults');
    if (q.length < 3) return;
    box.innerHTML = '<li class="muted">Searching…</li>'; box.classList.add('open');
    try {
      const { results } = await api(`/api/geocode?q=${encodeURIComponent(q)}`);
      box.innerHTML = results.length ? '' : '<li class="muted">No match in the city. Try clicking the map.</li>';
      results.forEach((r) => {
        const li = document.createElement('li'); li.textContent = r.name;
        li.onclick = () => {
          setPin(r.lat, r.lng, r.name.split(',').slice(0, 2).join(','));
          map.flyTo({ center: [r.lng, r.lat], zoom: 15.5, pitch: state.is3d ? CAM3D.pitch : 0, duration: 1600 });
          box.classList.remove('open');
        };
        box.appendChild(li);
      });
    } catch { box.innerHTML = '<li class="muted">Search unavailable. Click the map instead.</li>'; }
  }
  $('#addr').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });

  // caller's own GPS -> incident pin. Explain first, then let the browser ask; on failure
  // keep step-by-step help on screen instead of a toast that disappears.
  const gpsBox = (html) => { $('#gpsBox').innerHTML = html || ''; };
  async function locateMe(explained = false) {
    const btn = $('#locBtn');
    if (btn.classList.contains('busy')) return;
    if (!explained && (await permissionState()) === 'prompt') {
      return gpsBox(`<div class="gps-ask"><b>Use this device's location?</b>
        <p>Your browser will ask for permission. It's only used to drop the incident pin where you are.</p>
        <div class="gps-help-acts"><button type="button" class="primary" data-gps="retry">Allow &amp; find me</button><button type="button" data-gps="dismiss">Not now</button></div></div>`);
    }
    gpsBox(''); btn.classList.add('busy');
    renderPinInfo('<span class="locating"></span>Finding where you are…');
    try {
      const p = await getCurrentLocation();
      setPin(p.lat, p.lng, null, p.accuracy);
      map.flyTo({ center: [p.lng, p.lat], zoom: p.accuracy > 500 ? 13.5 : 16, pitch: state.is3d ? CAM3D.pitch : 0, duration: 1600 });
      const away = distanceKm(p.lat, p.lng, CITY.lat, CITY.lng);
      if (away > CITY.radiusKm) gpsBox(`<div class="gps-note">You're about <b>${Math.round(away)} km from ${CITY.name}</b>. All units are in ${CITY.name}, so they'd take a long time to reach you. Search a ${CITY.name} address to try a local emergency.</div>`);
      log(`Caller location found (${accuracyInfo(p.accuracy).label.toLowerCase()})`, 'ok');
    } catch (err) {
      renderPinInfo();
      gpsBox(helpCardHtml(err));
      log(escapeHtml(gpsHelp(err).title), 'err');
    } finally { btn.classList.remove('busy'); }
  }
  $('#locBtn').onclick = () => locateMe(false);
  $('#gpsBox').addEventListener('click', (ev) => {
    const a = ev.target.closest('[data-gps]')?.dataset.gps;
    if (a === 'retry') locateMe(true);
    if (a === 'dismiss') gpsBox('');
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.search')) $('#addrResults').classList.remove('open'); });

  $$('.try button').forEach((b) => b.addEventListener('click', () => {
    const s = SCENARIOS[+b.dataset.scn];
    selectType(s.type); selectSev(s.sev); setPin(s.lat, s.lng, s.address); doDispatch();
  }));
  $('#dispatchBtn').onclick = doDispatch;

  async function doDispatch() {
    if (!state.pin) return;
    const btn = $('#dispatchBtn'), pin = state.pin;
    btn.classList.add('loading'); btn.disabled = true;
    btn.classList.add('busy-i18n'); btn.querySelector('.label').textContent = t('dispatching');
    try {
      const d = await api('/api/dispatch', { method: 'POST', body: JSON.stringify({ lat: pin.lat, lng: pin.lng, type: state.type, severity: state.sev, address: pin.address, ...ops.selection(), contacts: demoContacts() }) });
      clearPin();
      startDispatch(d);
      blood.afterDispatch(d);
    } catch (e) { toast(e.message); log(escapeHtml(e.message), 'err'); }
    finally {
      btn.classList.remove('loading');
      btn.classList.remove('busy-i18n'); btn.querySelector('.label').textContent = t('dispatch');
      btn.disabled = !state.pin;
    }
  }

  // ---------------- dispatch lifecycle ----------------
  function prepLeg(leg) {
    const pts = leg.geometry.coordinates, cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
    return { pts, cum, total: cum[cum.length - 1] || 1, eta: leg.eta_s, progress: 0 };
  }
  function along(leg, p) {
    const target = p * leg.total, i = leg.cum.findIndex((c) => c >= target);
    if (i <= 0) return leg.pts[0];
    const t = (target - leg.cum[i - 1]) / (leg.cum[i] - leg.cum[i - 1] || 1), a = leg.pts[i - 1], b = leg.pts[i];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  function frameRoutes(e) {
    const coords = [...e.d.toScene.geometry.coordinates, ...(e.d.toHospital ? e.d.toHospital.geometry.coordinates : [])];
    const b = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
    const panel = 90;
    const cam = map.cameraForBounds(b, { padding: { top: panel, bottom: panel, left: panel, right: panel + 40 }, bearing: state.is3d ? CAM3D.bearing : 0 });
    if (cam) map.flyTo({ ...cam, zoom: Math.min(15.5, cam.zoom - (state.is3d ? 0.35 : 0)), pitch: state.is3d ? CAM3D.pitch - 6 : 0, duration: 1800, essential: true });
  }

  function startDispatch(d) {
    const rec = state.vehicles[d.vehicle.id];
    rec.moving = true; rec.data.status = 'dispatched'; paintUnit(rec);
    if (d.hospital && state.hospitals[d.hospital.id]) updateHospital({ ...state.hospitals[d.hospital.id].data, free_beds: d.hospital.free_beds });

    const bel = document.createElement('div'); bel.className = 'beacon';
    const beacon = new maplibregl.Marker({ element: bel }).setLngLat([d.incident.lng, d.incident.lat])
      .setPopup(new maplibregl.Popup({ offset: 12, closeButton: false }).setHTML(`<b>${typeName(d.incident.type)}</b> · ${t('meta.sev', { n: d.incident.severity })}<br><span class="muted">${escapeHtml(d.incident.address || '')}</span>`)).addTo(map);

    const e = {
      d, rec, beacon, phase: 'scene', pauseLeft: 0, mode: 'sim', lastPush: 0, lastEta: 0, lastStyle: 0,
      legs: { scene: prepLeg(d.toScene), hosp: d.toHospital ? prepLeg(d.toHospital) : null },
    };
    state.dispatches[d.id] = e;
    e.el = renderCard(e);
    drawRoutes(e); refresh3D(); frameRoutes(e); focus(e, false);
    ops.onStart(e);
    if (rt.mode === 'firebase' && d.lite) rt.publishDispatch(d.lite);
    state.history.push(d.toScene.eta_s);
    log(`<b>${escapeHtml(d.vehicle.callsign)}</b> → ${typeName(d.incident.type)} (sev ${d.incident.severity}), ETA ${fmtMin(d.toScene.eta_s)}${d.hospital ? `, then ${escapeHtml(d.hospital.name)}` : ''}`, 'ok');
    if (d.fastestBeatNearest) log(`Nearest unit ${escapeHtml(d.nearestByDistance)} was <b>not</b> the fastest by road`, 'warn');
    if (d.routing === 'fallback') log('Routing service unreachable: using estimated ETAs', 'warn');
    renderKpis();
  }

  function renderCard(e) {
    const d = e.d, el = document.createElement('div');
    el.className = 'disp'; el.style.setProperty('--c', COLOR[d.vehicle.type]);
    el.innerHTML = `
      <div class="disp-head"><span class="chip-u"><i>${svg(d.vehicle.type, 11)}</i>${escapeHtml(d.vehicle.callsign)}</span>
        <span class="src" data-i18n="${d.routing === 'osrm' ? 'card.road' : 'card.est'}"></span><span class="phase scene" data-k="phase">${t('ph.scene')}</span></div>
      <div class="eta" data-k="eta">--:--</div>
      <div class="eta-sub" data-k="sub">${t('sub.scene')} · ${(d.toScene.distance_m / 1000).toFixed(1)} km</div>
      <div class="legs ${d.toHospital ? '' : 'single'}"><div class="leg"><i data-k="b1"></i></div>${d.toHospital ? '<div class="leg h"><i data-k="b2"></i></div>' : ''}</div>
      <div data-k="info">${cardInfo(d)}</div>
      <div class="caller-row" data-k="caller"></div>
      <div class="acts"><button data-a="why" data-i18n="act.why"></button><button data-a="trk" data-i18n="act.trk"></button><button data-a="follow" data-i18n="act.follow"></button></div>
      <div class="trk-url" data-k="trk"></div>`;
    el.onclick = (ev) => {
      const a = ev.target.closest('button')?.dataset.a;
      if (a === 'why') return openModal(d);
      if (a === 'trk') return openTracking(e);
      if (a === 'follow') { focus(e, true); setFollow(true); return; }
      focus(e, true);
    };
    applyI18n(el);
    $('#active').prepend(el);
    return el;
  }
  function cardInfo(d) {
    return `<div class="meta"><span><b>${typeName(d.incident.type)}</b> · ${t('meta.sev', { n: d.incident.severity })}</span>${d.hospital ? `<span>→ ${escapeHtml(d.hospital.name)} · ${t('meta.beds', { n: d.hospital.free_beds })}</span>` : ''}</div>
      ${d.fastestBeatNearest ? `<div class="insight">${t('insight', { u: escapeHtml(d.nearestByDistance) })}</div>` : ''}`;
  }
  async function openTracking(e) {
    const k = e.d.lite?.trackingKey ? `&key=${encodeURIComponent(e.d.lite.trackingKey)}` : '';
    const url = `${publicBase}/track?id=${e.d.id}${k}`;
    try { await navigator.clipboard.writeText(url); toast(t('toast.copied')); } catch {}
    e.el.querySelector('[data-k="trk"]').textContent = url;
    window.open(url, '_blank');
  }
  function focus(e, fly) {
    state.focus = e.d.id;
    $$('.disp').forEach((x) => x.classList.toggle('focus', x === e.el));
    if (fly) map.flyTo({ center: e.rec.marker.getLngLat(), zoom: Math.max(map.getZoom(), 15), pitch: state.is3d ? CAM3D.pitch + 4 : 0, duration: 1400, essential: true });
  }
  const q = (e, k) => e.el.querySelector(`[data-k="${k}"]`);
  const PH_KEY = { scene: 'ph.scene', onscene: 'ph.onscene', hosp: 'ph.hosp', done: 'ph.done' };
  const setSub = (e, fn) => { e.subFn = fn; q(e, 'sub').textContent = fn(); };
  function setPhase(e, phase, label) {
    e.phase = phase;
    e.phaseKey = label === 'Cancelled' ? 'ph.cancelled' : PH_KEY[phase];
    q(e, 'phase').className = `phase ${phase}`; q(e, 'phase').textContent = t(e.phaseKey);
    styleRoutes(e);
    ops.onPhase(e);
  }

  let last = performance.now(), lastFollow = 0;
  function tick(now) {
    const dt = Math.min(document.hidden ? 1100 : 100, now - last); last = now;
    for (const e of Object.values(state.dispatches)) {
      if (e.phase === 'done' || e.mode === 'gps') continue;
      if (e.phase === 'onscene') {
        e.pauseLeft -= dt;
        if (e.pauseLeft <= 0) {
          setPhase(e, 'hosp', 'To hospital');
          log(`${escapeHtml(e.d.vehicle.callsign)} leaving scene for ${escapeHtml(e.d.hospital.name)}`);
          rt.updateDispatch(e.d.id, { status: 'en_route_hospital', eta_s: e.legs.hosp.eta, by: 'dashboard' });
        }
        continue;
      }
      const leg = e.legs[e.phase];
      leg.progress = Math.min(1, leg.progress + dt / Math.max(5000, (leg.eta * 1000) / state.speed));
      const pos = along(leg, leg.progress);
      ops.onProgress(e, pos, now);
      if (!gpsFresh(e.rec)) e.rec.marker.setLngLat(pos);   // the phone's real GPS wins over the simulation
      if (now - e.lastPush > 1000 && !gpsFresh(e.rec)) { e.lastPush = now; rt.pushLocation(e.d.vehicle.id, { lat: pos[1], lng: pos[0], speed: 40, source: 'sim', ts: Date.now() }); }
      if (now - e.lastEta > 2000) { e.lastEta = now; rt.updateDispatch(e.d.id, { eta_s: Math.round(leg.eta * (1 - leg.progress)), by: 'dashboard' }); }
      if (now - e.lastStyle > 120) { e.lastStyle = now; styleRoutes(e); }
      q(e, 'eta').textContent = fmtClock(leg.eta * (1 - leg.progress));
      const kmLeft = ((1 - leg.progress) * e.d.toScene.distance_m / 1000).toFixed(1);
      setSub(e, () => (e.phase === 'scene' ? `${t('sub.scene')} · ${kmLeft} km` : `${t('sub.hosp')} · ${e.d.hospital.name}`));
      q(e, e.phase === 'scene' ? 'b1' : 'b2').style.width = `${leg.progress * 100}%`;
      if (leg.progress >= 1) {
        if (e.phase === 'scene' && e.legs.hosp) {
          e.pauseLeft = 2500; setPhase(e, 'onscene', 'On scene');
          q(e, 'eta').textContent = '00:00'; setSub(e, () => `${t('sub.onscene')} · ${t('sub.treating')}`);
          log(`${escapeHtml(e.d.vehicle.callsign)} arrived on scene`, 'ok');
          rt.updateDispatch(e.d.id, { status: 'on_scene', eta_s: 0, by: 'dashboard' });
        } else finish(e);
      }
    }
    const f = state.follow && state.dispatches[state.focus];
    if (f && f.phase !== 'done' && now - lastFollow > 700 && !map.isMoving()) {
      lastFollow = now;
      map.easeTo({ center: f.rec.marker.getLngLat(), duration: 700, easing: (t) => t });
    }
  }
  (function loop() { if (!document.hidden) tick(performance.now()); requestAnimationFrame(loop); })();
  setInterval(() => { if (document.hidden) tick(performance.now()); }, 1000);

  async function finish(e) {
    ops.onFinish(e);
    setPhase(e, 'done', 'Completed');
    q(e, 'eta').textContent = '00:00';
    setSub(e, () => (e.d.hospital ? t('sub.delivered') : `${t('sub.onscene')} · ${t('sub.resolved')}`));
    q(e, 'b1').style.width = '100%'; if (e.legs.hosp) q(e, 'b2').style.width = '100%';
    e.beacon.getElement().classList.add('resolved');
    refresh3D();
    log(`${escapeHtml(e.d.vehicle.callsign)} ${e.d.hospital ? `delivered patient to ${escapeHtml(e.d.hospital.name)}` : 'resolved incident'}; unit available again`, 'ok');
    if (e.mode !== 'gps') rt.updateDispatch(e.d.id, { status: 'completed', eta_s: 0, by: 'dashboard' });
    try { await api(`/api/dispatches/${e.d.id}/complete`, { method: 'POST', body: JSON.stringify(ops.simReport(e)) }); } catch (err) { log(escapeHtml(err.message), 'err'); }
    e.rec.moving = false;
    await refreshState().catch(() => {});
    setTimeout(() => {
      removeRoutes(e); e.beacon.remove(); e.callerMarker?.remove(); e.caller = null; refreshAccuracy();
      e.el.style.opacity = '0';
      setTimeout(() => {
        e.el.remove(); delete state.dispatches[e.d.id];
        if (state.focus === e.d.id) { state.focus = null; setFollow(false); }
        refresh3D(); renderKpis();
      }, 500);
    }, 6000);
  }

  // trip called off (by the caller or a dispatcher): stop the unit, clear the map, free it for the next call
  async function cancelTrip(e, by) {
    if (!e || e.phase === 'done') return;
    setPhase(e, 'done', 'Cancelled');
    q(e, 'phase').classList.add('cancelled');
    q(e, 'eta').textContent = '--:--';
    setSub(e, () => `${t('ph.cancelled')}${by ? ` · ${by}` : ''}`);
    e.beacon.getElement().classList.add('resolved');
    ops.onFinish(e, true);
    log(`${escapeHtml(e.d.vehicle.callsign)} trip cancelled${by ? ` by ${escapeHtml(by)}` : ''}; unit available again`, 'warn');
    e.rec.moving = false;
    await refreshState().catch(() => {});
    setTimeout(() => {
      removeRoutes(e); e.beacon.remove(); e.callerMarker?.remove(); e.caller = null; refreshAccuracy();
      e.el.style.opacity = '0';
      setTimeout(() => {
        e.el.remove(); delete state.dispatches[e.d.id];
        if (state.focus === e.d.id) { state.focus = null; setFollow(false); }
        refresh3D(); renderKpis();
      }, 500);
    }, 4000);
  }

  // ---------------- "why this unit" ----------------
  function openModal(d) {
    const vRows = d.candidates.map((c, i) => `
      <tr class="${i === 0 ? 'win' : ''}"><td>${escapeHtml(c.callsign)}${i === 0 ? `<span class="badge g">${t('m.chosen')}</span>` : ''}${c.callsign === d.nearestByDistance ? `<span class="badge a">${t('m.nearest')}</span>` : ''}</td>
      <td class="num">${(c.straight_m / 1000).toFixed(2)} km</td><td class="num">${(c.road_m / 1000).toFixed(2)} km</td><td class="num">${fmtMin(c.eta_s)}</td></tr>`).join('');
    const hRows = (d.hospitalCandidates || []).map((h, i) => `
      <tr class="${i === 0 ? 'win' : ''}"><td>${escapeHtml(h.name)}${i === 0 ? `<span class="badge g">${t('m.chosen')}</span>` : ''}</td><td class="num">${h.free_beds}</td><td class="num">${fmtMin(h.eta_s)}</td></tr>`).join('');
    $('#modalBody').innerHTML = `
      <h2>${t('m.why', { u: escapeHtml(d.vehicle.callsign) })}</h2>
      <p class="muted">${typeName(d.incident.type)} · ${t('meta.sev', { n: d.incident.severity })}. ${d.routing === 'osrm' ? t('m.osrm') : t('m.est')}</p>
      <h3>${t('m.units')}</h3>
      <table><tr><th>${t('m.unit')}</th><th class="num">${t('m.straight')}</th><th class="num">${t('m.road')}</th><th class="num">${t('card.road')}</th></tr>${vRows}</table>
      ${d.fastestBeatNearest ? `<p class="insight">${t('m.saved', { u: escapeHtml(d.nearestByDistance) })}</p>` : ''}
      ${d.hospital ? `<h3>${t('m.hosps')}</h3>
      <table><tr><th>${t('m.hosp')}</th><th class="num">${t('m.free')}</th><th class="num">ETA</th></tr>${hRows}</table>` : ''}`;
    state.modalFor = d;
    $('#modal').classList.remove('hidden');
  }
  const closeModal = () => { $('#modal').classList.add('hidden'); state.modalFor = null; };
  $('#modalClose').onclick = closeModal;
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

  // ---------------- map controls ----------------
  $('#zoomIn').onclick = () => map.zoomIn();
  $('#zoomOut').onclick = () => map.zoomOut();
  $('#homeBtn').onclick = () => { setFollow(false); map.flyTo({ ...HOME, zoom: HOME.zoom + 0.4, pitch: state.is3d ? CAM3D.pitch : 0, bearing: state.is3d ? CAM3D.bearing : 0, duration: 1600 }); };
  $('#viewBtn').onclick = () => {
    state.is3d = !state.is3d;
    $('#viewBtn').classList.toggle('on', state.is3d);
    $('#viewBtn').textContent = state.is3d ? '3D' : '2D';
    if (map.getLayer('evrs-buildings')) map.setLayoutProperty('evrs-buildings', 'visibility', state.is3d ? 'visible' : 'none');
    if (map.getLayer('building') && map.getLayer('evrs-buildings')) map.setLayoutProperty('building', 'visibility', state.is3d ? 'none' : 'visible');
    map.easeTo({ pitch: state.is3d ? CAM3D.pitch : 0, bearing: state.is3d ? CAM3D.bearing : 0, duration: 1000 });
  };
  function setFollow(on) {
    state.follow = on && !!state.dispatches[state.focus];
    $('#followBtn').classList.toggle('on', state.follow);
  }
  $('#followBtn').onclick = () => {
    if (!state.follow && !state.dispatches[state.focus]) {
      const latest = Object.values(state.dispatches).filter((x) => x.phase !== 'done').pop();
      if (!latest) return toast(t('toast.nofollow'));
      focus(latest, true);
    }
    setFollow(!state.follow);
  };
  map.on('dragstart', () => setFollow(false));
  $('#speedBtn').onclick = () => {
    state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length];
    $('#speedBtn').textContent = `${state.speed}×`;
  };
  $('#themeBtn').onclick = () => {
    state.theme = dark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = state.theme;
    localStorage.setItem('evrs-theme', state.theme);
    styleReady = false;
    map.setStyle(state.raster ? rasterStyle(dark()) : STYLE_URL[state.theme], { diff: false });
  };
  $('#resetBtn').onclick = async (ev) => { ev.preventDefault(); await api('/api/reset', { method: 'POST' }); location.reload(); };

  // ---------------- misc ----------------
  function log(html, cls = '') {
    const li = document.createElement('li');
    li.innerHTML = `<time>${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time><span class="${cls}">${html}</span>`;
    $('#log').prepend(li);
  }
  let toastTimer;
  function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3200); }
  function fmtMin(s) { return s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.max(1, Math.round(s / 60))} min`; }
  function fmtClock(s) { s = Math.max(0, Math.round(s)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }
  function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  // ---------------- live GPS from the caller's phone (tracking page) ----------------
  function showCaller(e, c) {
    if (typeof c.lat !== 'number' || typeof c.lng !== 'number') return;
    if (e.caller && c.ts <= e.caller.ts) return;   // older fix
    const first = !e.callerMarker;
    const prev = e.caller;
    e.caller = { ...c, place: prev?.place ?? null, placeAt: prev?.placeAt ?? null };
    if (first) {
      const el = document.createElement('div'); el.className = 'caller-mk';
      e.callerMarker = new maplibregl.Marker({ element: el }).setLngLat([c.lng, c.lat])
        .setPopup(new maplibregl.Popup({ offset: 14, closeButton: false })).addTo(map);
      log(`The caller for <b>${escapeHtml(e.d.vehicle.callsign)}</b> is sharing their live location`, 'ok');
    } else e.callerMarker.setLngLat([c.lng, c.lat]);
    // street name again only once they've moved ~40 m
    if (!e.caller.placeAt || distanceKm(c.lat, c.lng, e.caller.placeAt[0], e.caller.placeAt[1]) > 0.04) {
      e.caller.placeAt = [c.lat, c.lng];
      placeName(c.lat, c.lng).then((name) => { if (e.caller && name) { e.caller.place = name; renderCaller(e); } });
    }
    renderCaller(e); refreshAccuracy();
  }
  function renderCaller(e) {
    const c = e.caller; if (!c || !e.callerMarker) return;
    const quiet = Date.now() - c.ts > 20000;
    const fromPin = distanceKm(c.lat, c.lng, e.d.incident.lat, e.d.incident.lng) * 1000;
    const where = fromPin < 30 ? t('caller.at') : t('caller.from', { d: distanceWords(fromPin) });
    const near = c.place ? ` · ${t('pin.near', { p: escapeHtml(c.place) })}` : '';
    e.callerMarker.getElement().classList.toggle('stale', quiet);
    e.callerMarker.getPopup().setHTML(`${t('caller.line', { w: where })}${c.place ? `<br>${t('pin.near', { p: escapeHtml(c.place) })}` : ''}<br><span class="muted">${accLabel(c.accuracy)} · ${agoT(c.ts)}</span>`);
    q(e, 'caller').innerHTML = quiet
      ? `${t('caller.quiet', { ago: agoT(c.ts) })}${near}`
      : `${t('caller.line', { w: where })}${near} · ${agoT(c.ts)}`;
  }
  setInterval(() => Object.values(state.dispatches).forEach(renderCaller), 5000);   // keep "seen 12 s ago" fresh

  // ---------------- live GPS from driver phones ----------------
  const PHASE = { en_route_scene: ['scene', 'En route'], on_scene: ['onscene', 'On scene'], en_route_hospital: ['hosp', 'To hospital'] };
  const activeFor = (vid) => Object.values(state.dispatches).find((e) => e.d.vehicle.id === vid && e.phase !== 'done');
  function toGpsMode(e, why) {
    if (e.mode === 'gps') return;
    e.mode = 'gps';
    const src = e.el.querySelector('.src'); src.dataset.i18n = 'card.gps'; src.textContent = t('card.gps'); src.classList.add('gps');
    log(`<b>${escapeHtml(e.d.vehicle.callsign)}</b> is now tracked by ${why}`, 'ok');
  }
  rt.onLocations((vid, l) => {
    if (l.source !== 'gps') return;                 // ignore our own simulated positions
    const rec = state.vehicles[vid]; if (!rec) return;
    if (l.status === 'offline' || l.status === 'gps_denied') {
      rec.gpsTs = 0;
      paintUnit(rec);
      return;
    }
    const firstFix = !gpsFresh(rec);
    rec.gpsTs = l.timestamp || Date.now();
    rec.marker.setLngLat([l.longitude, l.latitude]);
    const e = activeFor(vid);
    if (e) rec.moving = true;   // marker follows real GPS; control passes to the driver once the app confirms the job (onDispatches)
    else if (firstFix) log(`${escapeHtml(rec.data.callsign)} driver came online with live GPS`, 'ok');
    paintUnit(rec);
  });
  rt.onDispatches((x) => {
    const e = state.dispatches[x.id];
    if (!e || e.phase === 'done') return;
    if (x.caller) showCaller(e, x.caller);
    if (x.by === 'driver') toGpsMode(e, state.vehicles[e.d.vehicle.id] && gpsFresh(state.vehicles[e.d.vehicle.id]) ? "the driver app (live GPS)" : 'the driver app');
    if (x.hospital_status) ops.onDispatchUpdate(e, x);
    if (e.mode !== 'gps') return;
    if (x.status === 'completed') return finish(e);
    const ph = PHASE[x.status];
    if (ph && e.phase !== ph[0]) {
      setPhase(e, ph[0], ph[1]);
      e.legEta = x.eta_s;
      if (ph[0] === 'onscene') { q(e, 'b1').style.width = '100%'; log(`${escapeHtml(e.d.vehicle.callsign)} arrived on scene`, 'ok'); }
      if (ph[0] === 'hosp') log(`${escapeHtml(e.d.vehicle.callsign)} leaving scene for ${escapeHtml(e.d.hospital.name)}`);
    }
    if (typeof x.eta_s === 'number') {
      e.legEta = Math.max(e.legEta || 0, x.eta_s);
      const p = e.legEta ? 1 - x.eta_s / e.legEta : 0;
      q(e, 'eta').textContent = fmtClock(x.eta_s);
      setSub(e, () => `${t(e.phase === 'hosp' ? 'sub.hosp' : e.phase === 'onscene' ? 'sub.onscene' : 'sub.scene')} · ${t('live')}`);
      if (e.phase === 'scene') { q(e, 'b1').style.width = `${p * 100}%`; e.legs.scene.progress = p; }
      if (e.phase === 'hosp' && e.legs.hosp) { q(e, 'b2').style.width = `${p * 100}%`; e.legs.hosp.progress = p; }
      styleRoutes(e);
      ops.onProgress(e, e.rec.marker.getLngLat().toArray(), performance.now());   // corridor + traffic for live-GPS trips too
    }
  });

  // ---------------- live city: server heartbeat, patrols, hospital beds ----------------
  // The server pushes a pulse every 2 s, police patrol positions every 3 s and hospital bed changes,
  // so the numbers and the map keep moving on their own, like a real control room.
  const liveEl = document.querySelector('.top .live');
  const modeName = rt.mode === 'firebase' ? 'Firebase' : 'Live';
  let lastPulse = 0;
  function setKpi(id, val) {
    const el = $(id); if (!el || el.textContent === String(val)) return;
    el.textContent = val;
    el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
  }
  function renderLiveBadge() {
    const fresh = Date.now() - lastPulse < 6000;
    liveEl.classList.toggle('off', !fresh);
    $('#rtMode').textContent = fresh ? `${modeName} · ${new Date().toLocaleTimeString([], { hour12: false })}` : 'Reconnecting…';
  }
  setInterval(renderLiveBadge, 1000);
  onStatus((ok) => { if (!ok) { lastPulse = 0; renderLiveBadge(); } });
  subscribe('pulse', (m) => {
    lastPulse = Date.now();
    const s = m.stats || {};
    setKpi('#kAmb', s.amb); setKpi('#kFire', s.fire); setKpi('#kPol', s.pol); setKpi('#kBeds', s.beds);
    renderLiveBadge();
  });
  // glide markers between patrol fixes instead of jumping
  function glide(rec, to, ms = 2800) {
    const from = rec.marker.getLngLat().toArray(), t0 = performance.now();
    cancelAnimationFrame(rec.glideRaf);
    const step = (now) => {
      if (rec.moving || gpsFresh(rec)) return;
      const k = Math.min(1, (now - t0) / ms);
      rec.marker.setLngLat([from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k]);
      if (k < 1) rec.glideRaf = requestAnimationFrame(step);
    };
    rec.glideRaf = requestAnimationFrame(step);
  }
  subscribe('patrol', (m) => {
    for (const u of m.units || []) {
      const rec = state.vehicles[u.id];
      if (!rec || rec.moving || gpsFresh(rec) || rec.data.status !== 'available') continue;
      rec.data.lat = u.lat; rec.data.lng = u.lng;
      if (document.hidden) rec.marker.setLngLat([u.lng, u.lat]); else glide(rec, [u.lng, u.lat]);
    }
  });
  subscribe('hospital', (m) => {
    const h = m.hospital; if (!h || !state.hospitals[h.id]) return;
    updateHospital({ ...state.hospitals[h.id].data, ...h });
    const el = state.hospitals[h.id].marker.getElement();
    el.classList.remove('ping'); void el.offsetWidth; el.classList.add('ping');
    refresh3D(); renderKpis();
  });
  subscribe('reset', () => refreshState().catch(() => {}));
  setInterval(() => { if (!document.hidden) refreshState().catch(() => {}); }, 30000);   // safety net if a push is missed

  // ---------------- language (⋮ menu in the corner) ----------------
  mountLangMenu($('#moreBtn'), $('#moreMenu'));
  applyI18n();
  onLangChange(() => {
    selectSev(state.sev); renderPinInfo(); fillAreas();
    const btn = $('#dispatchBtn'); if (!btn.classList.contains('busy-i18n')) btn.querySelector('.label').textContent = t('dispatch');
    for (const e of Object.values(state.dispatches)) {
      applyI18n(e.el);
      q(e, 'phase').textContent = t(e.phaseKey || 'ph.scene');
      if (e.subFn) q(e, 'sub').textContent = e.subFn();
      q(e, 'info').innerHTML = cardInfo(e.d);
      renderCaller(e);
    }
    if (state.modalFor) openModal(state.modalFor);
  });

  // ---------------- start ----------------
  await Promise.race([mapLoaded, new Promise((r) => setTimeout(r, 12000))]);
  refreshState(true).then(() => {
    log(`System online: ${Object.keys(state.vehicles).length} units, ${Object.keys(state.hospitals).length} hospitals`, 'ok');
    const m = location.hash.match(/scenario=(\d)/);       // e.g. /#scenario=1 auto-runs a demo
    if (m) document.querySelector(`.try button[data-scn="${m[1]}"]`)?.click();
    else map.flyTo({ ...HOME, ...CAM3D, duration: 2600, essential: true });   // intro: tilt into 3D
  }).catch((e) => toast('Cannot reach server: ' + e.message));
}

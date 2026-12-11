// Realtime layer shared by the dashboard, driver app and tracking page.
// Firebase Realtime Database when firebase-config.js has a config, otherwise the
// Node server's Server-Sent Events stream ("local mode"). Same API either way.
//
// Data model (both modes):
//   vehicles/{id}/live   { lat, lng, heading, speed, accuracy, source: 'gps'|'sim', ts }
//   dispatches/{id}      { id, vehicle_id, callsign, driver, incident{...}, hospital{...},
//                          status, eta_s, distance_m, route_scene, route_hospital, by, updated_at }
import { firebaseConfig } from './firebase-config.js';

const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});

function listeners() {
  const loc = new Set(), disp = new Set();
  return {
    loc, disp,
    emitLoc: (id, live) => loc.forEach((cb) => cb(id, live)),
    emitDisp: (d) => disp.forEach((cb) => cb(d)),
  };
}

async function firebaseBackend(cfg, run) {
  const V = '10.12.2';
  const { initializeApp } = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-app.js`);
  const { getDatabase, ref, set, update, onChildAdded, onChildChanged } = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-database.js`);
  const db = getDatabase(initializeApp(cfg));
  const P = (p) => `runs/${run}/${p}`;   // per-run namespace
  const L = listeners();
  const onVeh = (snap) => { const v = snap.val(); if (v && v.live) L.emitLoc(snap.key, v.live); };
  onChildAdded(ref(db, P('vehicles')), onVeh);
  onChildChanged(ref(db, P('vehicles')), onVeh);
  const onDisp = (snap) => { const d = snap.val(); if (d) L.emitDisp(d); };
  onChildAdded(ref(db, P('dispatches')), onDisp);
  onChildChanged(ref(db, P('dispatches')), onDisp);
  let serverSync = 0;
  return {
    mode: 'firebase',
    pushLocation(id, live) {
      set(ref(db, P(`vehicles/${id}/live`)), live);
      // keep the server's copy roughly current so new dispatches use real positions
      if (live.source === 'gps' && Date.now() - serverSync > 5000) { serverSync = Date.now(); post('/api/rt/location', { vehicle_id: id, ...live, quiet: true }); }
    },
    publishDispatch(d) { set(ref(db, P(`dispatches/${d.id}`)), d); },
    updateDispatch(id, patch) {
      const p = { ...patch, updated_at: Date.now() };
      update(ref(db, P(`dispatches/${id}`)), p);
      if (patch.status) post(`/api/rt/dispatch/${id}`, { status: patch.status, quiet: true });
    },
    onLocations(cb) { L.loc.add(cb); },
    onDispatches(cb) { L.disp.add(cb); },
  };
}

function localBackend() {
  const L = listeners();
  const cache = { vehicles: {}, dispatches: {} };
  const es = new EventSource('/api/rt/stream');
  es.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === 'snapshot') {
      Object.entries(msg.vehicles).forEach(([id, live]) => { cache.vehicles[id] = live; L.emitLoc(id, live); });
      Object.values(msg.dispatches).forEach((d) => { cache.dispatches[d.id] = d; L.emitDisp(d); });
    } else if (msg.type === 'location') { cache.vehicles[msg.vehicle_id] = msg.live; L.emitLoc(msg.vehicle_id, msg.live); }
    else if (msg.type === 'dispatch') { cache.dispatches[msg.d.id] = msg.d; L.emitDisp(msg.d); }
  };
  return {
    mode: 'local',
    pushLocation(id, live) { post('/api/rt/location', { vehicle_id: id, ...live }); },
    publishDispatch(d) { post(`/api/rt/dispatch/${d.id}`, d); },
    updateDispatch(id, patch) { post(`/api/rt/dispatch/${id}`, { ...patch, updated_at: Date.now() }); },
    onLocations(cb) { L.loc.add(cb); Object.entries(cache.vehicles).forEach(([id, l]) => cb(id, l)); },
    onDispatches(cb) { L.disp.add(cb); Object.values(cache.dispatches).forEach((d) => cb(d)); },
  };
}

export async function initRealtime() {
  const cfg = await fetch('/api/config', { signal: AbortSignal.timeout(5000) }).then((x) => x.json()).catch(() => ({}));
  // server restarted or demo reset -> reload so every screen joins the new run
  if (cfg.runId) setInterval(async () => {
    const c = await fetch('/api/config').then((x) => x.json()).catch(() => null);
    if (c && c.runId && c.runId !== cfg.runId) location.reload();
  }, 5000);
  if (firebaseConfig && firebaseConfig.databaseURL) {
    // never let a slow/blocked Firebase SDK download hang the page: give it 8 s, then use local mode
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('Firebase timed out')), 8000));
    try { return await Promise.race([firebaseBackend(firebaseConfig, cfg.runId || 'default'), timeout]); }
    catch (e) { console.error('Firebase failed, falling back to local mode', e); }
  }
  return localBackend();
}

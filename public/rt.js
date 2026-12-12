// Realtime layer shared by the dashboard, driver app, and tracking page.
// Uses Firebase Realtime Database + Firebase Auth when enabled, or falls back to
// the Node server's SSE stream ("local mode") with the exact same data model:
//
//   vehicles/{vehicleId}/location:
//     { latitude, longitude, heading, speed, accuracy, timestamp, status, source }
//   dispatches/{dispatchId}:
//     { id, vehicle_id, callsign, driver, incident{...}, hospital{...},
//       status, eta_s, distance_m, route_scene, route_hospital, trackingKey, ... }
import { firebaseConfig } from './firebase-config.js';

const post = (url, body) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});

function normalizeLoc(raw) {
  if (!raw) return null;
  const latitude = typeof raw.latitude === 'number' ? raw.latitude : raw.lat;
  const longitude = typeof raw.longitude === 'number' ? raw.longitude : raw.lng;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  const timestamp = typeof raw.timestamp === 'number' ? raw.timestamp : (typeof raw.ts === 'number' ? raw.ts : Date.now());
  return {
    latitude,
    longitude,
    lat: latitude,
    lng: longitude,
    heading: typeof raw.heading === 'number' && Number.isFinite(raw.heading) ? raw.heading : null,
    speed: typeof raw.speed === 'number' && Number.isFinite(raw.speed) ? raw.speed : null,
    accuracy: typeof raw.accuracy === 'number' && Number.isFinite(raw.accuracy) ? raw.accuracy : null,
    timestamp,
    ts: timestamp,
    status: raw.status || 'online',
    source: raw.source || 'gps',
  };
}

function toFirebaseLoc(raw) {
  const n = normalizeLoc(raw);
  if (!n) return null;
  const out = {
    latitude: n.latitude,
    longitude: n.longitude,
    timestamp: n.timestamp,
    status: n.status,
    source: n.source,
  };
  if (n.heading != null) out.heading = Math.max(0, Math.min(360, n.heading));
  if (n.speed != null) out.speed = n.speed;
  if (n.accuracy != null) out.accuracy = n.accuracy;
  return out;
}

function makeEmitter(runId = null) {
  const loc = new Set(), disp = new Set(), conn = new Set();
  const lastTs = {};
  let connected = navigator.onLine;
  return {
    loc, disp, conn,
    get connected() { return connected; },
    setConnected(val) {
      connected = !!val && navigator.onLine;
      conn.forEach((cb) => cb(connected));
    },
    emitLoc(id, raw) {
      const n = normalizeLoc(raw);
      if (!n) return;
      if (lastTs[id] && n.timestamp < lastTs[id]) return;   // ignore stale updates
      lastTs[id] = n.timestamp;
      loc.forEach((cb) => cb(id, n));
    },
    emitDisp(d) {
      if (!d) return;
      if (runId && d.run !== runId) return;   // stale dispatch from an earlier server run
      disp.forEach((cb) => cb(d));
    },
  };
}

async function firebaseBackend(cfg, opts) {
  const V = '10.12.2';
  const [
    { initializeApp },
    { getAuth, signInAnonymously, signInWithEmailAndPassword, signOut },
    { getDatabase, ref, set, update, get, onValue, onChildAdded, onChildChanged, onDisconnect },
  ] = await Promise.all([
    import(`https://www.gstatic.com/firebasejs/${V}/firebase-app.js`),
    import(`https://www.gstatic.com/firebasejs/${V}/firebase-auth.js`),
    import(`https://www.gstatic.com/firebasejs/${V}/firebase-database.js`),
  ]);

  const app = initializeApp(cfg);
  const auth = getAuth(app);
  const db = getDatabase(app);

  // Authenticate before reading/writing RTDB (no unauthenticated access allowed)
  if (!auth.currentUser) {
    if (opts.email && opts.password) {
      await signInWithEmailAndPassword(auth, opts.email, opts.password);
    } else {
      await signInAnonymously(auth);
    }
  }

  const uid = auth.currentUser.uid;
  const role = opts.role || 'dispatcher';
  const E = makeEmitter(opts.runId);
  let serverSync = 0;
  let claimedVehicle = null;
  let activeLocUnsub = null;
  let activeDispUnsub = null;
  let activeVehUnsub = null;

  // Register role / tracking authorization in users/{uid}
  if (role === 'user' && opts.dispatchId) {
    await update(ref(db, `users/${uid}`), {
      role: 'user',
      trackDispatch: opts.dispatchId,
      ...(opts.trackKey ? { trackKey: opts.trackKey } : {}),
    });
  } else {
    await update(ref(db, `users/${uid}`), { role });
  }

  // Connection state via Firebase .info/connected + browser online/offline
  onValue(ref(db, '.info/connected'), (snap) => E.setConnected(!!snap.val()));
  window.addEventListener('online', () => E.setConnected(true));
  window.addEventListener('offline', () => E.setConnected(false));

  function watchDispatch(dispatchId) {
    if (activeDispUnsub) { activeDispUnsub(); activeDispUnsub = null; }
    let watchedVid = null;
    activeDispUnsub = onValue(ref(db, `dispatches/${dispatchId}`), (snap) => {
      const d = snap.val();
      if (!d) return;
      E.emitDisp(d);
      if (d.vehicle_id && d.vehicle_id !== watchedVid) {
        watchedVid = d.vehicle_id;
        if (activeLocUnsub) { activeLocUnsub(); activeLocUnsub = null; }
        activeLocUnsub = onValue(ref(db, `vehicles/${watchedVid}/location`), (lsnap) => {
          if (lsnap.exists()) E.emitLoc(watchedVid, lsnap.val());
        });
      }
    });
  }

  if (role === 'dispatcher') {
    onChildAdded(ref(db, 'vehicles'), (snap) => { const v = snap.val(); if (v?.location) E.emitLoc(snap.key, v.location); });
    onChildChanged(ref(db, 'vehicles'), (snap) => { const v = snap.val(); if (v?.location) E.emitLoc(snap.key, v.location); });
    onChildAdded(ref(db, 'dispatches'), (snap) => E.emitDisp(snap.val()));
    onChildChanged(ref(db, 'dispatches'), (snap) => E.emitDisp(snap.val()));
  } else if (role === 'user' && opts.dispatchId) {
    watchDispatch(opts.dispatchId);
  }

  return {
    mode: 'firebase',
    uid,
    isAuthenticated: true,
    get connected() { return E.connected; },
    async signInEmail(email, password) {
      const cred = await signInWithEmailAndPassword(auth, email, password);
      await update(ref(db, `users/${cred.user.uid}`), { role });
      return cred.user;
    },
    async signOutUser() { await signOut(auth); },
    async claimVehicle(vehicleId) {
      const curUid = auth.currentUser?.uid;
      if (!curUid) throw new Error('Not authenticated');
      const assignRef = ref(db, `vehicles/${vehicleId}/assignedDriverUid`);
      await set(assignRef, curUid);
      await update(ref(db, `users/${curUid}`), { role: 'driver', assignedVehicle: vehicleId });
      claimedVehicle = vehicleId;

      // Auto-mark vehicle offline if driver disconnects abruptly
      onDisconnect(ref(db, `vehicles/${vehicleId}/location/status`)).set('offline');

      if (activeVehUnsub) { activeVehUnsub(); activeVehUnsub = null; }
      activeVehUnsub = onValue(ref(db, `vehicles/${vehicleId}/activeDispatchId`), (snap) => {
        const did = snap.val();
        if (did) watchDispatch(did);
      });
    },
    async releaseVehicle(vehicleId) {
      const vid = vehicleId || claimedVehicle;
      if (!vid) return;
      try { await update(ref(db, `vehicles/${vid}/location`), { status: 'offline', timestamp: Date.now() }); } catch {}
      try { await set(ref(db, `vehicles/${vid}/assignedDriverUid`), null); } catch {}
      if (activeVehUnsub) { activeVehUnsub(); activeVehUnsub = null; }
      if (activeDispUnsub) { activeDispUnsub(); activeDispUnsub = null; }
      claimedVehicle = null;
    },
    async authorizeTracking(dispatchId, key) {
      const curUid = auth.currentUser?.uid;
      if (!curUid) return;
      await update(ref(db, `users/${curUid}`), { role: 'user', trackDispatch: dispatchId, trackKey: key });
      watchDispatch(dispatchId);
    },
    async pushLocation(id, raw) {
      const payload = toFirebaseLoc(raw);
      if (!payload) return;
      await set(ref(db, `vehicles/${id}/location`), payload);
      if (payload.source === 'gps' && Date.now() - serverSync > 5000) {
        serverSync = Date.now();
        post('/api/rt/location', { vehicle_id: id, ...payload, quiet: true });
      }
    },
    async setStatus(id, status) {
      const snap = await get(ref(db, `vehicles/${id}/location`)).catch(() => null);
      if (snap && snap.exists()) {
        await update(ref(db, `vehicles/${id}/location`), { status, timestamp: Date.now() });
      }
      post('/api/rt/location', { vehicle_id: id, status, timestamp: Date.now() });
    },
    // caller's live GPS from the tracking page -> dispatches/{id}/caller (rule: tracking key holder only)
    async shareCallerLocation(dispatchId, loc) {
      await set(ref(db, `dispatches/${dispatchId}/caller`), loc);
    },
    async publishDispatch(d) {
      const curUid = auth.currentUser?.uid;
      await set(ref(db, `dispatches/${d.id}`), { ...d, dispatcherUid: curUid });
      if (d.vehicle_id) await set(ref(db, `vehicles/${d.vehicle_id}/activeDispatchId`), d.id);
    },
    updateDispatch(id, patch) {
      const p = { ...patch, updated_at: Date.now() };
      update(ref(db, `dispatches/${id}`), p);
      if (patch.status) post(`/api/rt/dispatch/${id}`, { status: patch.status, quiet: true });
    },
    onLocations(cb) { E.loc.add(cb); },
    onDispatches(cb) { E.disp.add(cb); },
    onConnectionChange(cb) { E.conn.add(cb); cb(E.connected); },
  };
}

function localBackend(fallbackReason = null, runId = null) {
  const E = makeEmitter(runId);
  const cache = { vehicles: {}, dispatches: {} };
  const es = new EventSource('/api/rt/stream');
  es.onopen = () => E.setConnected(true);
  es.onerror = () => E.setConnected(false);
  window.addEventListener('online', () => E.setConnected(es.readyState === EventSource.OPEN));
  window.addEventListener('offline', () => E.setConnected(false));

  es.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === 'snapshot') {
      E.setConnected(true);
      Object.entries(msg.vehicles).forEach(([id, loc]) => { cache.vehicles[id] = loc; E.emitLoc(id, loc); });
      Object.values(msg.dispatches).forEach((d) => { cache.dispatches[d.id] = d; E.emitDisp(d); });
    } else if (msg.type === 'location') {
      cache.vehicles[msg.vehicle_id] = msg.live;
      E.emitLoc(msg.vehicle_id, msg.live);
    } else if (msg.type === 'dispatch') {
      cache.dispatches[msg.d.id] = msg.d;
      E.emitDisp(msg.d);
    }
  };

  return {
    mode: 'local',
    fallbackReason,
    isAuthenticated: false,
    get connected() { return E.connected; },
    async claimVehicle() {},
    async releaseVehicle(id) { if (id) post('/api/rt/location', { vehicle_id: id, status: 'offline', timestamp: Date.now() }); },
    async authorizeTracking() {},
    pushLocation(id, raw) {
      const payload = toFirebaseLoc(raw);
      if (payload) post('/api/rt/location', { vehicle_id: id, ...payload });
    },
    setStatus(id, status) {
      post('/api/rt/location', { vehicle_id: id, status, timestamp: Date.now() });
    },
    publishDispatch(d) { post(`/api/rt/dispatch/${d.id}`, d); },
    shareCallerLocation(dispatchId, loc) { post(`/api/rt/dispatch/${dispatchId}`, { caller: loc }); },
    updateDispatch(id, patch) { post(`/api/rt/dispatch/${id}`, { ...patch, updated_at: Date.now() }); },
    onLocations(cb) { E.loc.add(cb); Object.entries(cache.vehicles).forEach(([id, l]) => cb(id, normalizeLoc(l))); },
    onDispatches(cb) { E.disp.add(cb); Object.values(cache.dispatches).forEach((d) => cb(d)); },
    onConnectionChange(cb) { E.conn.add(cb); cb(E.connected); },
  };
}

export async function initRealtime(opts = {}) {
  const cfg = await fetch('/api/config', { signal: AbortSignal.timeout(5000) }).then((x) => x.json()).catch(() => ({}));
  if (cfg.runId) {
    setInterval(async () => {
      const c = await fetch('/api/config').then((x) => x.json()).catch(() => null);
      if (c && c.runId && c.runId !== cfg.runId) location.reload();
    }, 5000);
  }
  // If Firebase failed recently in this browser, go straight to local mode: waiting on a
  // sign-in that keeps failing froze every page (map blank, clicks ignored) for up to 8 s.
  const FAIL_KEY = 'evrs.firebaseFail';
  let recentFail = null;
  try { const f = JSON.parse(localStorage.getItem(FAIL_KEY) || 'null'); if (f && Date.now() - f.t < 5 * 60 * 1000) recentFail = f.why; } catch {}
  if (firebaseConfig && firebaseConfig.databaseURL && !recentFail) {
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('Firebase timed out')), 3500));
    try {
      const be = await Promise.race([firebaseBackend(firebaseConfig, { ...opts, runId: cfg.runId }), timeout]);
      try { localStorage.removeItem(FAIL_KEY); } catch {}
      return be;
    } catch (e) {
      const why = e.code || e.message;
      console.warn('Firebase auth/init failed, falling back to local SSE mode:', why);
      try { localStorage.setItem(FAIL_KEY, JSON.stringify({ t: Date.now(), why })); } catch {}
      return localBackend(why, cfg.runId);
    }
  }
  if (recentFail) return localBackend(`firebase skipped (failed recently: ${recentFail})`, cfg.runId);
  return localBackend('no firebaseConfig', cfg.runId);
}

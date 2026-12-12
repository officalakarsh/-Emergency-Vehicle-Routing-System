// Emergency Vehicle Routing System - zero-dependency Node server (Node 18+).
// Run: node server.js  ->  http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const OSRM = (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/$/, '');
const NOMINATIM = 'https://nominatim.openstreetmap.org';
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- in-memory "database" loaded from JSON ----------
const load = (f) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
let db;
// Jaipur localities (sub-areas) for quick jump, map labels and offline-friendly search
const AREAS = load('areas.json');
const areaMatches = (q) => { const n = q.toLowerCase().replace(/,?\s*jaipur$/, '').trim(); return n.length < 3 ? [] : AREAS.filter((a) => a.name.toLowerCase().includes(n) || a.id.includes(n.replace(/\s+/g, '-'))); };

// traffic intelligence (simulated congestion) + green corridor (real OSM junctions)
const { createTraffic } = require('./traffic');
const JUNCTIONS = load('signals.json');
const traffic = createTraffic(load('traffic.json'), JUNCTIONS);
// optional: forward green-corridor requests to an authorised traffic-signal system
const SIGNAL_API_URL = process.env.SIGNAL_API_URL || null;

// completed trips survive restarts and resets (data/history.json)
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
let history = [];
try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch {}
function saveHistory() { fs.writeFile(HISTORY_FILE, JSON.stringify(history, null, 1), () => {}); }

// Crew sign-in (driver app /driver: ambulance, fire, police). CREW_PIN (or the older name DISPATCH_PIN)
// is the PIN crews type; unset = demo PIN 1080. Google/Apple/email/phone sign-ins are checked below.
const CREW_PIN = process.env.CREW_PIN || process.env.DISPATCH_PIN || null;
const DEMO_PIN = '1080';
const sessions = new Map();   // token -> crew member name
// The control room is open to everyone: no sign-in needed to dispatch
function requireDispatcher() { return 'control room'; }

// ---------- Firebase sign-in (Google / Apple / email / phone OTP) ----------
// The browser signs in with Firebase Authentication and sends its ID token; we verify it here
// (RS256 signature against Google's published certs, plus audience, issuer and expiry) and then
// hand out the same dispatcher session as the PIN flow. No extra packages needed.
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || (() => {
  try { return (fs.readFileSync(path.join(PUBLIC_DIR, 'firebase-config.js'), 'utf8').match(/projectId\s*:\s*['"]([^'"]+)['"]/) || [])[1] || null; } catch { return null; }
})();
// Optional crew allow-list (CREW_ALLOW, or the older DISPATCHER_ALLOW): comma-separated emails, phone numbers or "@domain" entries. Unset = any verified account.
const DISPATCHER_ALLOW = (process.env.CREW_ALLOW || process.env.DISPATCHER_ALLOW || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let certCache = { keys: null, until: 0 };
async function firebaseCerts() {
  if (certCache.keys && Date.now() < certCache.until) return certCache.keys;
  const r = await fetch(CERTS_URL);
  if (!r.ok) throw httpError(503, 'Could not reach Google to check the sign-in. Try again.');
  const age = Number((r.headers.get('cache-control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
  certCache = { keys: await r.json(), until: Date.now() + age * 1000 };
  return certCache.keys;
}
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
async function verifyFirebaseToken(idToken) {
  if (!FIREBASE_PROJECT_ID) throw httpError(501, 'Firebase sign-in is not set up on this server');
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw httpError(401, 'Invalid sign-in token');
  let header, claims;
  try { header = b64json(parts[0]); claims = b64json(parts[1]); } catch { throw httpError(401, 'Invalid sign-in token'); }
  if (header.alg !== 'RS256') throw httpError(401, 'Invalid sign-in token');
  let certs = await firebaseCerts();
  if (!certs[header.kid]) { certCache.until = 0; certs = await firebaseCerts(); }   // keys rotated
  const pem = certs[header.kid];
  if (!pem) throw httpError(401, 'Invalid sign-in token');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), new crypto.X509Certificate(pem).publicKey, Buffer.from(parts[2], 'base64url'));
  const now = Math.floor(Date.now() / 1000);
  if (!ok) throw httpError(401, 'Invalid sign-in token');
  if (claims.aud !== FIREBASE_PROJECT_ID || claims.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`
    || !(claims.exp > now) || !(claims.iat <= now + 300) || !claims.sub) throw httpError(401, 'Sign-in expired. Please sign in again.');
  return claims;
}
function dispatcherFromClaims(c) {
  const provider = c.firebase?.sign_in_provider || '';
  const email = (c.email || '').toLowerCase();
  const phone = c.phone_number || '';
  if (provider === 'anonymous') throw httpError(403, 'Guest accounts cannot sign in as crew');
  if (provider === 'password' && !c.email_verified) throw Object.assign(httpError(403, 'Verify your email first. We sent you a link.'), { code: 'email-unverified' });
  if (DISPATCHER_ALLOW.length) {
    const okEmail = email && (c.email_verified || provider !== 'password') && DISPATCHER_ALLOW.some((a) => a === email || (a.startsWith('@') && email.endsWith(a)));
    const okPhone = phone && DISPATCHER_ALLOW.includes(phone.toLowerCase());
    if (!okEmail && !okPhone) throw httpError(403, 'This account is not on the crew list. Ask your control room to add it.');
  }
  return String(c.name || email || phone || 'Dispatcher').trim().slice(0, 40);
}
function resetDb() {
  db = {
    stations: load('stations.json'),
    vehicles: load('vehicles.json'),
    hospitals: load('hospitals.json'),
    incidents: [],
    dispatches: [],
    seq: 1,
  };
  live = { vehicles: {}, dispatches: {} };
  runId = Date.now().toString(36);   // each run/reset gets its own Firebase space, so old demo data never leaks in
}
let runId;
let live;
resetDb();

// ---------- family / emergency contacts ----------
// The caller (SOS page / tracking page) or the control room (demo contacts) adds phone numbers; each
// gets the live tracking link: by SMS when an SMS provider is set up (notify.js), otherwise the page
// shows one-tap WhatsApp / SMS buttons. Phone numbers are kept here only, never broadcast in full.
const notify = require('./notify');
// demo team (data/team.json): one person per service, gets every fire / ambulance / police trip's live link
const TEAM_WORD = { fire: 'Fire team', ambulance: 'Ambulance team', police: 'Police team' };
function loadTeam() {
  try {
    const t = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'team.json'), 'utf8'));
    const out = {};
    for (const k of Object.keys(TEAM_WORD)) { const phone = t[k] && notify.normalisePhone(t[k].phone); if (phone) out[k] = { name: String(t[k].name || TEAM_WORD[k]).slice(0, 40), phone, role: TEAM_WORD[k] }; }
    return out;
  } catch { return {}; }
}
const team = loadTeam();
const teamContacts = (type) => (team[type] ? [{ name: team[type].name, phone: team[type].phone, relation: 'team' }] : []);
const contactStore = new Map();   // dispatch id -> [{ name, phone, relation, status }]
const UNIT_WORD = { ambulance: 'ambulance', fire: 'fire engine', police: 'police unit' };
const CALL_WORD = { cardiac: 'a heart problem', trauma: 'an injury', accident: 'a road accident', medical: 'a medical emergency', burns: 'burns', fire: 'a fire', crime: 'a crime / danger' };
const baseUrl = (req) => (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `${String(req.headers['x-forwarded-proto'] || 'http').split(',')[0]}://${req.headers.host}`).replace(/\/$/, '');
const trackLink = (d, base) => `${base}/track?id=${d.id}&key=${d.lite.trackingKey}`;
function familyMessage(d, base, demo) {
  const mins = Math.max(1, Math.round(d.toScene.eta_s / 60));
  const unit = `${d.vehicle.callsign} (${UNIT_WORD[d.vehicle.type] || 'unit'})`;
  const where = d.incident.address ? ` at ${String(d.incident.address).split(',').slice(0, 2).join(',')}` : '';
  return demo
    ? `EVRS Jaipur (live demo): ${unit} has been dispatched to ${CALL_WORD[d.incident.type] || 'an emergency'}${where}, about ${mins} min away. Watch it move live: ${trackLink(d, base)}`
    : `EVRS Jaipur: ${d.incident.reporter || 'Someone in your family'} asked for help with ${CALL_WORD[d.incident.type] || 'an emergency'}${where}. ${unit} is on the way, about ${mins} min. Follow live: ${trackLink(d, base)}`;
}
function publishFamily(d) {
  const fam = (contactStore.get(d.id) || []).map((c) => ({ name: c.name, relation: c.relation, phone: notify.maskPhone(c.phone), status: c.status }));
  d.lite.family = fam;
  const cur = live.dispatches[d.id];
  if (cur && cur !== d.lite) cur.family = fam;
  broadcast({ type: 'dispatch', d: cur || d.lite });
}
// adds contacts to a trip, texts them if SMS is set up; returns what the page needs for share buttons
function addContacts(d, contacts, base, demo = false) {
  const list = contactStore.get(d.id) || [];
  for (const c of contacts) {
    if (list.some((x) => x.phone === c.phone)) continue;
    const entry = { ...c, status: notify.smsEnabled ? 'sending' : 'share', demo: demo || c.relation === 'demo' || c.relation === 'team' };
    list.push(entry);
    if (notify.smsEnabled) notify.sendSms(c.phone, familyMessage(d, base, entry.demo)).then((s) => { entry.status = s.status; publishFamily(d); });
  }
  contactStore.set(d.id, list.slice(0, 10));
  if (list.length) publishFamily(d);
  return list.map((c) => ({ name: c.name, relation: c.relation, phone: c.phone, status: c.status, message: familyMessage(d, base, c.demo) }));
}

// ---------- blood service (blood banks + walking blood bank) and people's reviews ----------
const { createBlood } = require('./blood');
const { createReviews } = require('./reviews');
const blood = createBlood({ dataDir: DATA_DIR, broadcast: (m) => broadcast(m), haversine: (a, b) => haversine(a, b), notify });
const reviews = createReviews({
  dataDir: DATA_DIR, broadcast: (m) => broadcast(m),
  verify: (ref, key) => {
    const d = db.dispatches.find((x) => x.id === ref);
    // trip ids restart at D1 after a reset, so the unique tracking key identifies the trip
    if (d && d.lite.trackingKey === key) return { service: d.vehicle.type, ref: `${d.id}:${key}` };
    const b = blood.findRequest(ref);
    if (b && b.key === key) return { service: 'blood', ref: `${b.id}:${key}` };
    return null;
  },
});

// ---------- realtime (local mode): Server-Sent Events ----------
const sseClients = new Set();
function broadcast(msg) {
  const line = `data: ${JSON.stringify(msg)}\n\n`;
  for (const c of sseClients) c.write(line);
}
setInterval(() => { for (const c of sseClients) c.write(': ping\n\n'); }, 25000);

// ---------- live city: keeps every open page updating in real time ----------
// pulse  (every 2 s): live counts for the KPI strip + server clock, so pages can show "updated just now"
// patrol (every 3 s): free police units without a driver phone drive a slow beat around their station
// hospital (every ~7 s): one hospital admits or discharges a patient, so bed counts move like a real city
// Set LIVE_SIM=0 to turn off the simulated patrols and bed changes (the pulse always runs).
const LIVE_SIM = process.env.LIVE_SIM !== '0';
const PATROL_RADIUS_M = 1500;
const patrol = {};   // vehicle id -> heading (degrees)
function liveStats() {
  const free = (t) => db.vehicles.filter((v) => v.type === t && v.status === 'available').length;
  return {
    amb: free('ambulance'), fire: free('fire'), pol: free('police'),
    beds: db.hospitals.reduce((n, h) => n + Math.max(0, h.free_beds), 0),
    icu: db.hospitals.reduce((n, h) => n + Math.max(0, h.icu_free || 0), 0),
    active: db.dispatches.filter((d) => !['completed', 'cancelled'].includes(d.status)).length,
    viewers: sseClients.size,
  };
}
setInterval(() => { if (sseClients.size) broadcast({ type: 'pulse', ts: Date.now(), stats: liveStats() }); }, 2000);
setInterval(() => {
  if (!LIVE_SIM || !sseClients.size) return;
  const units = [];
  for (const v of db.vehicles) {
    if (v.type !== 'police' || v.status !== 'available') continue;
    const g = live.vehicles[v.id];
    if (g && g.source === 'gps' && g.status !== 'offline' && Date.now() - g.timestamp < 60000) continue;   // a real phone is driving it
    const st = db.stations.find((s) => s.id === v.station) || v;
    let hd = patrol[v.id] ?? Math.random() * 360;
    if (haversine(v, st) > PATROL_RADIUS_M) {   // turn back towards the station
      hd = (Math.atan2(st.lng - v.lng, st.lat - v.lat) * 180) / Math.PI;
    } else hd += (Math.random() - 0.5) * 50;
    hd = (hd + 360) % 360;
    patrol[v.id] = hd;
    const step = 35 + Math.random() * 35;   // metres per tick (~40-80 km/h city crawl)
    v.lat += (step * Math.cos((hd * Math.PI) / 180)) / 111320;
    v.lng += (step * Math.sin((hd * Math.PI) / 180)) / (111320 * Math.cos((v.lat * Math.PI) / 180));
    units.push({ id: v.id, lat: +v.lat.toFixed(6), lng: +v.lng.toFixed(6), heading: Math.round(hd) });
  }
  if (units.length) broadcast({ type: 'patrol', ts: Date.now(), units });
}, 3000);
setInterval(() => {
  if (!LIVE_SIM || !sseClients.size || !db.hospitals.length) return;
  const pool = db.hospitals.filter((x) => !x.staffTs || Date.now() - x.staffTs > 5 * 60 * 1000);
  if (!pool.length) return;
  const h = pool[Math.floor(Math.random() * pool.length)];
  h.base_beds ??= h.free_beds;
  const admit = h.free_beds > Math.max(0, h.base_beds - 4) && (h.free_beds >= h.base_beds + 3 || Math.random() < 0.5);
  h.free_beds = Math.max(0, h.free_beds + (admit ? -1 : 1));
  if (typeof h.icu_free === 'number' && Math.random() < 0.25) {
    h.base_icu ??= h.icu_free;
    h.icu_free = Math.max(0, Math.min(h.base_icu + 2, h.icu_free + (Math.random() < 0.5 ? -1 : 1)));
  }
  broadcast({ type: 'hospital', hospital: hospitalInfo(h), change: admit ? 'admit' : 'discharge' });
}, 7000);

// compact dispatch record shared with driver app and tracking page
function liteDispatch(d) {
  return {
    id: d.id,
    vehicle_id: d.vehicle.id,
    callsign: d.vehicle.callsign,
    vehicle_type: d.vehicle.type,
    driver: db.vehicles.find((v) => v.id === d.vehicle.id)?.driver || null,
    incident: { type: d.incident.type, severity: d.incident.severity, address: d.incident.address || null, lat: d.incident.lat, lng: d.incident.lng },
    hospital: d.hospital ? { id: d.hospital.id, name: d.hospital.name, lat: d.hospital.lat, lng: d.hospital.lng, phone: d.hospital.phone } : null,
    hospital_status: d.hospitalAlert ? d.hospitalAlert.status : null,
    corridor_scene: d.toScene.corridor,
    corridor_hospital: d.toHospital ? d.toHospital.corridor : null,
    traffic: { avoided: d.toScene.traffic.avoided.map((h) => h.name), saved_s: d.toScene.traffic.saved_s, delay_s: d.toScene.traffic.delay_s },
    source: d.incident.source,
    status: 'en_route_scene',
    eta_s: d.toScene.eta_s,
    distance_m: d.toScene.distance_m,
    eta_hospital: d.toHospital ? d.toHospital.eta_s : null,
    route_scene: d.toScene.geometry.coordinates,
    route_hospital: d.toHospital ? d.toHospital.geometry.coordinates : null,
    by: 'server',
    trackingKey: crypto.randomBytes(6).toString('hex'),
    run: runId,   // clients ignore dispatches left in Firebase by earlier runs (ids restart at D1)
    created_at: Date.now(),
    updated_at: Date.now(),
  };
}

// incident type -> which vehicle goes and which hospital speciality is needed
const TYPES = {
  cardiac:  { vehicle: 'ambulance', speciality: 'cardiac' },
  trauma:   { vehicle: 'ambulance', speciality: 'trauma' },
  accident: { vehicle: 'ambulance', speciality: 'trauma' },
  medical:  { vehicle: 'ambulance', speciality: 'general' },
  burns:    { vehicle: 'ambulance', speciality: 'burns' },
  fire:     { vehicle: 'fire',      speciality: null },
  crime:    { vehicle: 'police',    speciality: null },
};

// ---------- geo helpers ----------
const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
function haversine(a, b) {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const ROAD_FACTOR = 1.35;          // straight line -> road distance estimate
const FALLBACK_SPEED = 30 / 3.6;   // 30 km/h in m/s
const coord = (p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`;

// ---------- external API calls with timeout + cache ----------
const cache = new Map();
async function getJSON(url, timeoutMs = 7000) {
  if (cache.has(url)) return cache.get(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'EVRS-student-demo/1.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    cache.set(url, json);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

// GPS point -> short human address ("Near MI Road, C-Scheme"). Rounded to ~11 m so a
// caller standing still is looked up once; Nominatim allows 1 request per second.
const reverseCache = new Map();
let nominatimQueue = Promise.resolve();
function reverseGeocode(lat, lng) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  if (reverseCache.has(key)) return reverseCache.get(key);
  const job = nominatimQueue.then(async () => {
    try {
      const j = await getJSON(`${NOMINATIM}/reverse?format=json&zoom=18&addressdetails=1&lat=${lat.toFixed(5)}&lon=${lng.toFixed(5)}`);
      const a = j.address || {};
      const place = j.name && j.name !== a.road ? j.name : null;
      const area = a.neighbourhood || a.suburb || a.quarter || a.city_district || a.residential;
      const parts = [place, a.road, area].filter(Boolean).filter((x, i, arr) => arr.indexOf(x) === i);
      return { short: parts.slice(0, 2).join(', ') || (a.city || a.town || a.village || null), full: j.display_name || null };
    } catch {
      reverseCache.delete(key);   // retry next time
      return { short: null, full: null };
    }
  });
  nominatimQueue = job.then(() => new Promise((r) => setTimeout(r, 1100)));
  reverseCache.set(key, job);
  if (reverseCache.size > 2000) reverseCache.delete(reverseCache.keys().next().value);
  return job;
}

// Road ETA matrix: sources x destinations, seconds and metres
async function table(sources, dests) {
  const coords = [...sources, ...dests].map(coord).join(';');
  const s = sources.map((_, i) => i).join(';');
  const d = dests.map((_, j) => j + sources.length).join(';');
  try {
    const j = await getJSON(`${OSRM}/table/v1/driving/${coords}?sources=${s}&destinations=${d}&annotations=duration,distance`);
    if (j.code !== 'Ok') throw new Error(j.code);
    return { durations: j.durations, distances: j.distances, source: 'osrm' };
  } catch (e) {
    console.warn('[osrm table] fallback:', e.message);
    const distances = sources.map((a) => dests.map((b) => haversine(a, b) * ROAD_FACTOR));
    return { durations: distances.map((r) => r.map((m) => m / FALLBACK_SPEED)), distances, source: 'fallback' };
  }
}

// Raw OSRM routes (with alternatives) through optional via points
async function osrmRoutes(points, alternatives) {
  const j = await getJSON(`${OSRM}/route/v1/driving/${points.map(coord).join(';')}?overview=full&geometries=geojson${alternatives ? '&alternatives=3' : ''}`);
  if (j.code !== 'Ok' || !j.routes.length) throw new Error(j.code);
  return j.routes.map((r) => ({ geometry: r.geometry, base_eta_s: Math.round(r.duration), distance_m: Math.round(r.distance) }));
}

// Best route between two points, traffic-aware:
//  1. ask OSRM for the normal route + alternatives
//  2. add the delay of every congested spot each one passes through
//  3. if the best still crosses heavy traffic, also try detours around that spot
//  4. lowest (road time + traffic delay) wins; the plan records what was avoided
async function route(a, b) {
  try {
    const score = (r) => { const t = traffic.routeDelay(r.geometry.coordinates); return { ...r, traffic: t, eta_s: r.base_eta_s + t.delay_s }; };
    let options = (await osrmRoutes([a, b], true)).map(score);
    const usual = options[0];   // what a normal sat-nav would pick
    let best = [...options].sort((x, y) => x.eta_s - y.eta_s)[0];
    const worst = best.traffic.hits.filter((h) => h.state === 'heavy').sort((x, y) => y.delay_s - x.delay_s)[0];
    if (worst) {
      const detours = await Promise.all(traffic.detourPoints(a, b, worst).map((w) => osrmRoutes([a, w, b], false).then((r) => score(r[0])).catch(() => null)));
      options = [...options, ...detours.filter(Boolean)];
      best = [...options].sort((x, y) => x.eta_s - y.eta_s)[0];
    }
    const avoided = usual.traffic.hits.filter((h) => !best.traffic.hits.some((k) => k.id === h.id));
    return {
      geometry: best.geometry, eta_s: best.eta_s, base_eta_s: best.base_eta_s, distance_m: best.distance_m, source: 'osrm',
      traffic: {
        delay_s: best.traffic.delay_s, hits: best.traffic.hits, avoided,
        saved_s: Math.max(0, usual.eta_s - best.eta_s), options: options.length,
      },
      corridor: traffic.corridor(best.geometry.coordinates),
    };
  } catch (e) {
    console.warn('[osrm route] fallback:', e.message);
    const m = haversine(a, b) * ROAD_FACTOR;
    const geometry = { type: 'LineString', coordinates: [[a.lng, a.lat], [b.lng, b.lat]] };
    return {
      geometry, eta_s: Math.round(m / FALLBACK_SPEED), base_eta_s: Math.round(m / FALLBACK_SPEED), distance_m: Math.round(m), source: 'fallback',
      traffic: { delay_s: 0, hits: [], avoided: [], saved_s: 0, options: 1 }, corridor: [],
    };
  }
}

// hospital as shown to dispatchers: contact + readiness (only trusted when the hospital is connected)
const hospitalInfo = (h) => ({
  id: h.id, name: h.name, lat: h.lat, lng: h.lng, speciality: h.speciality, free_beds: h.free_beds,
  phone: h.phone, phone_note: h.phone_note, connected: !!h.connected,
  readiness: h.connected ? { er_status: h.er_status, icu_free: h.icu_free, on_duty: h.on_duty, source: 'hospital feed (demo)' } : null,
});

// ranked suggestions for a location: units by road ETA, hospitals by suitability + ETA
async function suggest({ lat, lng, type }) {
  const rule = TYPES[type];
  if (!rule) throw httpError(400, `Unknown incident type "${type}"`);
  const scene = { lat, lng };
  const pool = db.vehicles.filter((v) => v.type === rule.vehicle && v.status === 'available')
    .sort((x, y) => haversine(x, scene) - haversine(y, scene)).slice(0, 5);
  const t = pool.length ? await table(pool, [scene]) : { durations: [] };
  const units = pool.map((v, i) => ({ vehicle_id: v.id, callsign: v.callsign, driver: v.driver, eta_s: Math.round(t.durations?.[i]?.[0] ?? haversine(v, scene) * ROAD_FACTOR / FALLBACK_SPEED) }))
    .sort((x, y) => x.eta_s - y.eta_s);
  let hospitals = [];
  if (rule.speciality) {
    const near = db.hospitals.filter((h) => h.free_beds > 0 && h.er_status !== 'diverting')
      .sort((x, y) => haversine(scene, x) - haversine(scene, y)).slice(0, 6);
    const ht = near.length ? await table([scene], near) : { durations: [[]] };
    hospitals = near.map((h, j) => ({
      ...hospitalInfo(h),
      eta_s: Math.round(ht.durations?.[0]?.[j] ?? haversine(scene, h) * ROAD_FACTOR / FALLBACK_SPEED),
      match: h.speciality.includes(rule.speciality),
    }))
      // speciality match first, then road time
      .sort((x, y) => (y.match - x.match) || (x.eta_s - y.eta_s)).slice(0, 4);
  }
  return { type, vehicle_type: rule.vehicle, speciality: rule.speciality, units, hospitals };
}

// ---------- dispatch engine ----------
async function dispatch({ lat, lng, type, severity, address, vehicle_id, hospital_id, source = 'dispatcher', reporter = null }) {
  const rule = TYPES[type];
  if (!rule) throw httpError(400, `Unknown incident type "${type}"`);
  if (typeof lat !== 'number' || typeof lng !== 'number') throw httpError(400, 'lat and lng are required numbers');
  const sev = Math.min(5, Math.max(1, Number(severity) || 3));
  const scene = { lat, lng };

  // 1. nearest 5 available units of the right type (straight line)
  const pool = db.vehicles
    .filter((v) => v.type === rule.vehicle && v.status === 'available')
    .map((v) => ({ v, straight_m: haversine(v, scene) }))
    .sort((a, b) => a.straight_m - b.straight_m)
    .slice(0, 5);
  if (!pool.length) throw httpError(409, `No ${rule.vehicle} units available right now`);

  // 2. real road ETAs for those candidates
  const t = await table(pool.map((p) => p.v), [scene]);
  const candidates = pool
    .map((p, i) => ({
      vehicle_id: p.v.id,
      callsign: p.v.callsign,
      straight_m: Math.round(p.straight_m),
      road_m: Math.round(t.distances?.[i]?.[0] ?? p.straight_m * ROAD_FACTOR),
      eta_s: Math.round(t.durations?.[i]?.[0] ?? Number.MAX_SAFE_INTEGER),
    }))
    .sort((a, b) => a.eta_s - b.eta_s);

  // 3. take the fastest unit that is still free (another request may have taken one meanwhile),
  //    or the unit the dispatcher chose by hand
  let pick;
  if (vehicle_id) {
    const chosen = db.vehicles.find((v) => v.id === vehicle_id);
    if (!chosen || chosen.type !== rule.vehicle) throw httpError(400, `Unit ${vehicle_id} cannot take a ${type} call`);
    if (chosen.status !== 'available') throw httpError(409, `${chosen.callsign} is no longer available`);
    pick = candidates.find((c) => c.vehicle_id === vehicle_id);
    if (!pick) {
      const one = await table([chosen], [scene]);
      pick = { vehicle_id: chosen.id, callsign: chosen.callsign, straight_m: Math.round(haversine(chosen, scene)), road_m: Math.round(one.distances?.[0]?.[0] ?? 0), eta_s: Math.round(one.durations?.[0]?.[0] ?? 0) };
      candidates.push(pick);
    }
    pick.manual = true;
  } else pick = candidates.find((c) => db.vehicles.find((v) => v.id === c.vehicle_id).status === 'available');
  if (!pick) throw httpError(409, 'All candidate units were just assigned; try again');
  const vehicle = db.vehicles.find((v) => v.id === pick.vehicle_id);
  vehicle.status = 'dispatched';
  const nearestByDistance = [...candidates].sort((a, b) => a.straight_m - b.straight_m)[0];

  // 4. hospital: free beds, matching speciality, lowest ETA from the scene
  let hospital = null, toHospital = null, hospitalCandidates = [];
  if (rule.speciality) {
    let options = db.hospitals.filter((h) => h.free_beds > 0 && h.speciality.includes(rule.speciality));
    if (!options.length) options = db.hospitals.filter((h) => h.free_beds > 0);
    options = options.sort((a, b) => haversine(scene, a) - haversine(scene, b)).slice(0, 5);
    if (options.length) {
      const ht = await table([scene], options);
      hospitalCandidates = options
        .map((h, j) => ({ hospital_id: h.id, name: h.name, free_beds: h.free_beds, eta_s: Math.round(ht.durations?.[0]?.[j] ?? Number.MAX_SAFE_INTEGER) }))
        .sort((a, b) => a.eta_s - b.eta_s || b.free_beds - a.free_beds);
      hospital = db.hospitals.find((h) => h.id === hospitalCandidates[0].hospital_id);
    }
    if (hospital_id) {   // dispatcher's choice of hospital
      const chosen = db.hospitals.find((h) => h.id === hospital_id);
      if (!chosen) throw httpError(400, `Unknown hospital ${hospital_id}`);
      if (!hospitalCandidates.some((c) => c.hospital_id === chosen.id)) {
        const one = await table([scene], [chosen]);
        hospitalCandidates.push({ hospital_id: chosen.id, name: chosen.name, free_beds: chosen.free_beds, eta_s: Math.round(one.durations?.[0]?.[0] ?? 0) });
      }
      hospitalCandidates = [...hospitalCandidates].sort((x, y) => (y.hospital_id === chosen.id) - (x.hospital_id === chosen.id));
      hospital = chosen;
    }
    if (hospital) hospital.free_beds -= 1;
  }

  // 5. full routes
  const [toScene, hosp] = await Promise.all([route(vehicle, scene), hospital ? route(scene, hospital) : null]);
  toHospital = hosp;

  const incident = { id: `I${db.seq}`, type, severity: sev, address: address || null, lat, lng, status: 'assigned', source, reporter, created_at: new Date().toISOString() };
  const d = {
    id: `D${db.seq++}`,
    incident,
    vehicle: { id: vehicle.id, callsign: vehicle.callsign, type: vehicle.type, lat: vehicle.lat, lng: vehicle.lng, driver: vehicle.driver || null },
    hospital: hospital ? { ...hospitalInfo(hospital), free_beds: hospital.free_beds } : null,
    // hospital is told at once: what is coming, how bad, and when (step 6 of the workflow)
    hospitalAlert: hospital ? { status: 'pre_alerted', at: Date.now(), note: null } : null,
    manualUnit: !!pick.manual,
    manualHospital: !!hospital_id,
    timeline: [{ status: 'reported', at: Date.parse(incident.created_at), by: source }, { status: 'assigned', at: Date.now(), by: pick.manual ? 'dispatcher' : 'auto' }],
    reroutes: [],
    corridorLog: [],
    toScene,
    toHospital,
    candidates,
    hospitalCandidates,
    nearestByDistance: nearestByDistance.callsign,
    fastestBeatNearest: !pick.manual && nearestByDistance.vehicle_id !== pick.vehicle_id,
    routing: toScene.source === 'osrm' && t.source === 'osrm' ? 'osrm' : 'fallback',
    status: 'en_route_scene',
    created_at: incident.created_at,
  };
  db.incidents.push(incident);
  db.dispatches.push(d);
  d.lite = liteDispatch(d);
  live.dispatches[d.id] = d.lite;
  broadcast({ type: 'dispatch', d: d.lite });
  if (d.hospital) broadcast({ type: 'hospital_alert', hospital_id: d.hospital.id, dispatch_id: d.id });
  if (d.toScene.corridor.length) corridorEvent(d, null, 'planned');
  return d;
}

// status changes from the dashboard / driver app -> timeline (used for history)
function recordStatus(d, status, by) {
  if (!d || d.timeline.some((t) => t.status === status)) return;
  d.timeline.push({ status, at: Date.now(), by: by || null });
}

function completeDispatch(id, by, sim = null) {
  const d = db.dispatches.find((x) => x.id === id);
  if (!d) throw httpError(404, 'Dispatch not found');
  if (d.status === 'completed' || d.status === 'cancelled') return d;
  const v = db.vehicles.find((x) => x.id === d.vehicle.id);
  const end = d.hospital || d.incident;          // unit ends at the hospital (or the scene)
  v.lat = end.lat; v.lng = end.lng; v.status = 'available';
  d.status = 'completed';
  d.incident.status = 'resolved';
  recordStatus(d, 'completed', by);
  if (d.hospital && d.hospitalAlert) d.hospitalAlert.status = 'patient_delivered';
  // history: one compact record per finished trip (step 7)
  const at = (s) => d.timeline.find((t) => t.status === s)?.at || null;
  const start = at('assigned');
  const rec = {
    id: d.id, run: runId,
    incident: { type: d.incident.type, severity: d.incident.severity, address: d.incident.address, lat: d.incident.lat, lng: d.incident.lng, source: d.incident.source },
    unit: { id: d.vehicle.id, callsign: d.vehicle.callsign, type: d.vehicle.type, driver: d.vehicle.driver },
    hospital: d.hospital ? { id: d.hospital.id, name: d.hospital.name } : null,
    planned: { to_scene_s: d.toScene.eta_s, to_hospital_s: d.toHospital?.eta_s ?? null, distance_m: d.toScene.distance_m + (d.toHospital?.distance_m || 0) },
    // simulated trips run faster than real time: the dashboard reports the real-world equivalent
    actual: sim
      ? { response_s: sim.response_s, total_s: sim.total_s, simulated: true }
      : {
        response_s: at('on_scene') && start ? Math.round((at('on_scene') - start) / 1000) : null,
        total_s: start ? Math.round((Date.now() - start) / 1000) : null,
        simulated: false,
      },
    traffic: { avoided: [...d.toScene.traffic.avoided, ...(d.toHospital?.traffic.avoided || [])].map((h) => h.name), reroutes: d.reroutes.length },
    corridor: { junctions: d.toScene.corridor.length + (d.toHospital?.corridor.length || 0), greened: d.corridorLog.filter((c) => c.state === 'green').length },
    hospital_ack: d.hospitalAlert?.ackAt ? 'acknowledged' : null,
    timeline: d.timeline,
    completed_at: new Date().toISOString(),
  };
  history.unshift(rec);
  if (history.length > 500) history.length = 500;
  saveHistory();
  broadcast({ type: 'history', record: rec });
  return d;
}

// caller or dispatcher calls the emergency off: unit freed, hospital bed released, corridor ended
function cancelDispatch(d, by, reason) {
  if (d.status === 'completed' || d.status === 'cancelled') throw httpError(409, `Trip is already ${d.status}`);
  const v = db.vehicles.find((x) => x.id === d.vehicle.id);
  if (v) v.status = 'available';   // unit stays where it is and can take the next call
  if (d.hospital) {
    const h = db.hospitals.find((x) => x.id === d.hospital.id);
    if (h) h.free_beds += 1;
    if (d.hospitalAlert) d.hospitalAlert.status = 'cancelled';
  }
  d.status = 'cancelled';
  d.incident.status = 'cancelled';
  d.cancel = { by, reason: reason || null, at: Date.now() };
  recordStatus(d, 'cancelled', by);
  const patch = { status: 'cancelled', eta_s: 0, hospital_status: d.hospitalAlert ? 'cancelled' : null, cancelled_by: by, cancel_reason: reason || null, updated_at: Date.now() };
  Object.assign(d.lite, patch);
  live.dispatches[d.id] = { ...(live.dispatches[d.id] || d.lite), ...patch };
  broadcast({ type: 'dispatch', d: live.dispatches[d.id] });
  broadcast({ type: 'cancelled', dispatch_id: d.id, callsign: d.vehicle.callsign, hospital_id: d.hospital?.id || null, by, reason: reason || null });
  corridorEvent(d, null, 'cancelled');
  history.unshift({
    id: d.id, run: runId, status: 'cancelled', cancel: d.cancel,
    incident: { type: d.incident.type, severity: d.incident.severity, address: d.incident.address, lat: d.incident.lat, lng: d.incident.lng, source: d.incident.source },
    unit: { id: d.vehicle.id, callsign: d.vehicle.callsign, type: d.vehicle.type, driver: d.vehicle.driver },
    hospital: d.hospital ? { id: d.hospital.id, name: d.hospital.name } : null,
    planned: { to_scene_s: d.toScene.eta_s, to_hospital_s: d.toHospital?.eta_s ?? null, distance_m: d.toScene.distance_m + (d.toHospital?.distance_m || 0) },
    actual: { response_s: null, total_s: null, simulated: false },
    traffic: { avoided: [], reroutes: d.reroutes.length },
    corridor: { junctions: d.toScene.corridor.length + (d.toHospital?.corridor.length || 0), greened: d.corridorLog.filter((c) => c.state === 'green').length },
    hospital_ack: null, timeline: d.timeline, completed_at: new Date().toISOString(),
  });
  saveHistory();
  broadcast({ type: 'history', record: history[0] });
  return d;
}

// ---------- green corridor ----------
// state per junction: planned -> green (unit approaching, signal held green) -> cleared (unit passed)
function corridorEvent(d, junction, state, extra = {}) {
  const ev = {
    dispatch_id: d.id, callsign: d.vehicle.callsign, vehicle_type: d.vehicle.type,
    junction: junction ? { id: junction.id, name: junction.name, lat: junction.lat, lng: junction.lng } : null,
    state, at: Date.now(), ...extra,
  };
  if (junction) d.corridorLog.push(ev);
  broadcast({ type: 'corridor', ev });
  // authorised traffic-signal system, if configured (otherwise everything above is the simulation)
  if (SIGNAL_API_URL && junction) {
    fetch(SIGNAL_API_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ev), signal: AbortSignal.timeout(4000) })
      .catch((e) => console.warn('[signal api]', e.message));
  }
  return ev;
}

// ---------- re-routing around new congestion ----------
async function reroute(d, { lat, lng, phase }) {
  const legKey = phase === 'hosp' ? 'toHospital' : 'toScene';
  const leg = d[legKey];
  if (!leg) throw httpError(400, 'No such leg');
  const here = { lat, lng };
  const target = phase === 'hosp' ? d.hospital : d.incident;
  // one reroute per leg every 30 s at most, so a single jam doesn't cause a string of reroutes
  const lastR = d.reroutes.filter((r) => r.phase === phase).pop();
  if (lastR && Date.now() - lastR.at < 30000) return { rerouted: false, reason: 'just rerouted' };
  const ahead = traffic.remainingFrom(leg.geometry.coordinates, [lng, lat]);
  const jam = traffic.routeDelay(ahead);
  if (!jam.hits.length) return { rerouted: false, reason: 'clear' };
  const remaining_m = traffic.lengthOf(ahead);
  const speed = leg.distance_m && leg.base_eta_s ? leg.distance_m / leg.base_eta_s : FALLBACK_SPEED;
  const stayEta = Math.round(remaining_m / speed) + jam.delay_s;
  const alt = await route(here, target);
  const saved = stayEta - alt.eta_s;
  if (alt.source !== 'osrm' || saved < 45) return { rerouted: false, reason: 'no faster road', ahead: jam.hits.map((h) => h.name), saved_s: saved };
  const info = { at: Date.now(), phase, from: here, avoided: jam.hits.map((h) => h.name), saved_s: saved };
  d.reroutes.push(info);
  d[legKey] = { ...alt, rerouted: true };
  const patch = phase === 'hosp'
    ? { route_hospital: alt.geometry.coordinates, eta_hospital: alt.eta_s, corridor_hospital: alt.corridor }
    : { route_scene: alt.geometry.coordinates, eta_s: alt.eta_s, distance_m: alt.distance_m, corridor_scene: alt.corridor };
  Object.assign(d.lite, patch, { reroutes: d.reroutes.length, updated_at: Date.now() });
  live.dispatches[d.id] = { ...(live.dispatches[d.id] || {}), ...patch, reroutes: d.reroutes.length };
  broadcast({ type: 'dispatch', d: live.dispatches[d.id] });
  broadcast({ type: 'reroute', dispatch_id: d.id, callsign: d.vehicle.callsign, ...info });
  return { rerouted: true, leg: d[legKey], ...info };
}

// ---------- tiny HTTP framework ----------
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(httpError(400, 'Invalid JSON')); } });
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json; charset=utf-8' };
function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (['/driver', '/track', '/classic', '/hospital', '/traffic', '/sos', '/history', '/blood'].includes(urlPath)) urlPath += '.html';   // pretty URLs
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: 'Not found' });
    // no-cache: the browser always picks up the latest files (no stale map code)
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    const helpers = { send, readBody, httpError, baseUrl: baseUrl(req) };
    if (await blood.handle(req, res, p, url, helpers)) return;
    if (await reviews.handle(req, res, p, url, helpers)) return;
    if (req.method === 'GET' && p === '/api/state') {
      return send(res, 200, { stations: db.stations, areas: AREAS, vehicles: db.vehicles, hospitals: db.hospitals, dispatches: db.dispatches.filter((d) => d.status !== 'completed').length });
    }
    if (req.method === 'GET' && p === '/api/vehicles') {
      const { status, type } = Object.fromEntries(url.searchParams);
      return send(res, 200, db.vehicles.filter((v) => (!status || v.status === status) && (!type || v.type === type)));
    }
    if (req.method === 'GET' && p === '/api/hospitals') return send(res, 200, db.hospitals);
    if (req.method === 'GET' && p === '/api/areas') return send(res, 200, AREAS);
    if (req.method === 'GET' && p === '/api/dispatches') {
      const active = url.searchParams.get('active') === 'true';
      return send(res, 200, db.dispatches.filter((d) => !active || d.status !== 'completed'));
    }
    if (req.method === 'POST' && p === '/api/dispatch') {
      const who = requireDispatcher(req);
      const b = await readBody(req);
      const d = await dispatch({ ...b, source: 'dispatcher', reporter: who });
      // demo contacts: the control room's saved numbers + DEMO_CONTACTS from the server settings
      const family_share = addContacts(d, [...teamContacts(d.vehicle.type), ...notify.cleanContacts(b.contacts, 10), ...notify.demoContacts()], baseUrl(req), true);
      return send(res, 201, { ...d, family_share, sms: notify.smsEnabled });
    }
    // citizen app: report an emergency from a phone (no sign-in; auto-assigns the fastest unit)
    if (req.method === 'POST' && p === '/api/sos') {
      const b = await readBody(req);
      const d = await dispatch({ lat: b.lat, lng: b.lng, type: b.type, severity: b.severity || 4, address: b.address, source: 'citizen', reporter: b.name ? String(b.name).slice(0, 60) : null });
      const family_share = addContacts(d, [...notify.cleanContacts(b.contacts), ...teamContacts(d.vehicle.type), ...notify.demoContacts()], baseUrl(req));   // caller's family first
      return send(res, 201, { id: d.id, trackingKey: d.lite.trackingKey, callsign: d.vehicle.callsign, vehicle_type: d.vehicle.type, eta_s: d.toScene.eta_s, hospital: d.hospital?.name || null, family_share, sms: notify.smsEnabled });
    }
    // caller adds family numbers later, from the tracking page (needs the trip's tracking key)
    const fc = p.match(/^\/api\/dispatches\/(D\d+)\/contacts$/);
    if (fc && (req.method === 'POST' || req.method === 'GET')) {
      const d = db.dispatches.find((x) => x.id === fc[1]);
      if (!d) throw httpError(404, 'Trip not found');
      const b = req.method === 'POST' ? await readBody(req) : { key: url.searchParams.get('key') };
      if (!b.key || b.key !== d.lite.trackingKey) throw httpError(403, 'This link is not valid for this trip');
      const contacts = notify.cleanContacts(b.contacts);
      if (req.method === 'POST' && !contacts.length) throw httpError(400, 'Enter a valid phone number');
      return send(res, 200, { family_share: addContacts(d, contacts, baseUrl(req)), sms: notify.smsEnabled });
    }
    const m = p.match(/^\/api\/dispatches\/(D\d+)\/complete$/);
    if (req.method === 'POST' && m) { requireDispatcher(req); const b = await readBody(req);
      const sim = Number(b.sim_speed) > 1 && Number.isFinite(b.response_s) && Number.isFinite(b.total_s) ? { response_s: Math.max(0, Math.round(b.response_s)), total_s: Math.max(0, Math.round(b.total_s)) } : null;
      return send(res, 200, completeDispatch(m[1], 'dashboard', sim)); }
    const cn = p.match(/^\/api\/dispatches\/(D\d+)\/cancel$/);
    if (req.method === 'POST' && cn) {
      const d = db.dispatches.find((x) => x.id === cn[1]);
      if (!d) throw httpError(404, 'Dispatch not found');
      const b = await readBody(req);
      // the caller may cancel with their tracking key (until the unit arrives); otherwise a dispatcher
      let by;
      if (b.key && b.key === d.lite.trackingKey) {
        if (d.status !== 'en_route_scene') throw httpError(409, 'The unit has already arrived: please speak to the crew');
        by = 'caller';
      } else by = requireDispatcher(req);
      cancelDispatch(d, by, b.reason ? String(b.reason).slice(0, 200) : null);
      return send(res, 200, { ok: true, id: d.id, status: d.status, by });
    }
    const one = p.match(/^\/api\/dispatches\/(D\d+)$/);
    if (req.method === 'GET' && one) {
      const d = db.dispatches.find((x) => x.id === one[1]);
      if (!d) throw httpError(404, 'Dispatch not found');
      return send(res, 200, d);
    }

    // ----- dispatcher sign-in -----
    if (req.method === 'POST' && p === '/api/login') {
      const b = await readBody(req);
      if (b.idToken) {
        const fname = dispatcherFromClaims(await verifyFirebaseToken(b.idToken));
        const token = crypto.randomBytes(16).toString('hex');
        sessions.set(token, fname);
        return send(res, 200, { token, name: fname, enforced: !!CREW_PIN, via: 'firebase' });
      }
      const name = String(b.name || '').trim().slice(0, 40);
      if (!name) throw httpError(400, 'Enter your name');
      if (String(b.pin || '') !== (CREW_PIN || DEMO_PIN)) throw httpError(401, 'Wrong PIN');
      const token = crypto.randomBytes(16).toString('hex');
      sessions.set(token, name);
      return send(res, 200, { token, name, enforced: !!CREW_PIN });
    }
    if (req.method === 'POST' && p === '/api/logout') {
      sessions.delete(req.headers['x-dispatcher-token']);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/login') {
      return send(res, 200, { name: sessions.get(req.headers['x-dispatcher-token']) || null, enforced: !!CREW_PIN, demoPin: CREW_PIN ? null : DEMO_PIN });
    }

    // ----- suggestions: best units + suitable hospitals for a location -----
    if (req.method === 'GET' && p === '/api/suggest') {
      const lat = +url.searchParams.get('lat'), lng = +url.searchParams.get('lng');
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw httpError(400, 'lat and lng required');
      return send(res, 200, await suggest({ lat, lng, type: url.searchParams.get('type') || 'medical' }));
    }

    // ----- hospital coordination -----
    const hin = p.match(/^\/api\/hospitals\/(H\d+)\/incoming$/);
    if (req.method === 'GET' && hin) {
      const h = db.hospitals.find((x) => x.id === hin[1]);
      if (!h) throw httpError(404, 'Hospital not found');
      const incoming = db.dispatches.filter((d) => d.hospital?.id === h.id).map((d) => ({
        id: d.id, status: d.status, callsign: d.vehicle.callsign, driver: d.vehicle.driver,
        incident: d.incident, alert: d.hospitalAlert, eta_hospital_s: d.toHospital?.eta_s ?? null, eta_scene_s: d.toScene.eta_s,
        created_at: d.created_at, timeline: d.timeline,
      })).reverse();
      return send(res, 200, { hospital: { ...hospitalInfo(h), er_status: h.er_status, icu_free: h.icu_free, on_duty: h.on_duty }, incoming });
    }
    const hack = p.match(/^\/api\/hospitals\/(H\d+)\/(ack|readiness)$/);
    if (req.method === 'POST' && hack) {
      const h = db.hospitals.find((x) => x.id === hack[1]);
      if (!h) throw httpError(404, 'Hospital not found');
      const b = await readBody(req);
      if (hack[2] === 'readiness') {   // the hospital updates its own status
        if (['open', 'busy', 'diverting', 'full'].includes(b.er_status)) h.er_status = b.er_status;
        if (Number.isInteger(b.free_beds) && b.free_beds >= 0) h.free_beds = b.free_beds;
        if (Number.isInteger(b.icu_free) && b.icu_free >= 0) h.icu_free = b.icu_free;
        h.connected = true;
        h.staffTs = Date.now();   // staff numbers win: the live-city simulation leaves this hospital alone for a while
        h.base_beds = h.free_beds; h.base_icu = h.icu_free;
        broadcast({ type: 'hospital', hospital: hospitalInfo(h) });
        return send(res, 200, hospitalInfo(h));
      }
      const d = db.dispatches.find((x) => x.id === b.dispatch_id && x.hospital?.id === h.id);
      if (!d) throw httpError(404, 'No such patient incoming');
      const status = ['acknowledged', 'ready', 'diverting'].includes(b.status) ? b.status : 'acknowledged';
      d.hospitalAlert = { ...d.hospitalAlert, status, note: b.note ? String(b.note).slice(0, 200) : d.hospitalAlert?.note || null, ackAt: d.hospitalAlert?.ackAt || Date.now(), updatedAt: Date.now() };
      d.lite.hospital_status = status;
      live.dispatches[d.id] = { ...(live.dispatches[d.id] || d.lite), hospital_status: status, hospital_note: d.hospitalAlert.note };
      broadcast({ type: 'dispatch', d: live.dispatches[d.id] });
      broadcast({ type: 'hospital_ack', hospital_id: h.id, hospital: h.name, dispatch_id: d.id, callsign: d.vehicle.callsign, status, note: d.hospitalAlert.note });
      return send(res, 200, { ok: true, alert: d.hospitalAlert });
    }

    // ----- traffic intelligence + green corridor -----
    if (req.method === 'GET' && p === '/api/traffic') {
      return send(res, 200, { model: 'simulated (time of day + reported jams)', rush: +traffic.rush().toFixed(2), spots: traffic.levels(), junctions: JUNCTIONS, signalSystem: SIGNAL_API_URL ? 'connected' : 'simulated' });
    }
    if (req.method === 'POST' && p === '/api/traffic/jam') {
      const b = await readBody(req);
      if (typeof b.lat !== 'number' || typeof b.lng !== 'number') throw httpError(400, 'lat and lng required');
      const j = traffic.addJam(b);
      broadcast({ type: 'traffic', jam: j });
      return send(res, 201, j);
    }
    if (req.method === 'POST' && p === '/api/traffic/clear') { traffic.clearJams(); broadcast({ type: 'traffic' }); return send(res, 200, { ok: true }); }
    const rr = p.match(/^\/api\/dispatches\/(D\d+)\/reroute$/);
    if (req.method === 'POST' && rr) {
      const d = db.dispatches.find((x) => x.id === rr[1]);
      if (!d || d.status === 'completed' || d.status === 'cancelled') throw httpError(404, 'No active dispatch');
      const b = await readBody(req);
      if (d.rerouting) return send(res, 200, { rerouted: false, reason: 'busy' });   // one check at a time per trip
      d.rerouting = true;
      try { return send(res, 200, await reroute(d, b)); } finally { d.rerouting = false; }
    }
    const cr = p.match(/^\/api\/corridor\/(D\d+)$/);
    if (req.method === 'POST' && cr) {
      const d = db.dispatches.find((x) => x.id === cr[1]);
      if (!d) throw httpError(404, 'Dispatch not found');
      const b = await readBody(req);
      const j = JUNCTIONS.find((x) => x.id === b.junction_id);
      if (!j || !['green', 'cleared'].includes(b.state)) throw httpError(400, 'junction_id and state (green|cleared) required');
      // road users within ~300 m get an "emergency vehicle approaching" alert (simulated count)
      const notified = b.state === 'green' ? 20 + Math.floor(Math.random() * 60) : 0;
      return send(res, 200, corridorEvent(d, j, b.state, { eta_s: b.eta_s ?? null, notified, system: SIGNAL_API_URL ? 'signal-api' : 'simulated' }));
    }

    // ----- history of completed trips -----
    if (req.method === 'GET' && p === '/api/history') return send(res, 200, history.slice(0, Math.min(200, +url.searchParams.get('limit') || 50)));
    if (req.method === 'GET' && p === '/api/geocode') {
      const q = (url.searchParams.get('q') || '').trim();
      if (q.length < 3) return send(res, 200, { results: [] });
      // bounded to the demo city (Jaipur); 1 req/s policy respected by the cache + user typing pace
      // known Jaipur areas first (instant, works even if Nominatim is down), then street-level matches
      const local = areaMatches(q).map((a) => ({ name: `${a.name}, Jaipur`, lat: a.lat, lng: a.lng, area: true }));
      let osm = [];
      try { osm = (await getJSON(`${NOMINATIM}/search?format=json&limit=5&bounded=1&viewbox=75.65,27.05,75.95,26.74&q=${encodeURIComponent(q)}`)).map((r) => ({ name: r.display_name, lat: +r.lat, lng: +r.lon })); } catch (e) { if (!local.length) throw e; }
      return send(res, 200, { results: [...local, ...osm].slice(0, 7) });
    }
    if (req.method === 'GET' && p === '/api/reverse') {
      const lat = +url.searchParams.get('lat'), lng = +url.searchParams.get('lng');
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw httpError(400, 'lat and lng required');
      return send(res, 200, await reverseGeocode(lat, lng));
    }
    if (req.method === 'POST' && p === '/api/reset') { requireDispatcher(req); traffic.clearJams(); resetDb(); blood.reset(); contactStore.clear(); broadcast({ type: 'reset' }); return send(res, 200, { ok: true }); }

    // ----- realtime / live tracking -----
    if (req.method === 'GET' && p === '/api/config') return send(res, 200, { publicUrl: process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || null, runId, sms: notify.smsEnabled, demoContacts: notify.demoContacts().length, team });
    if (req.method === 'GET' && p === '/api/rt/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`data: ${JSON.stringify({ type: 'snapshot', vehicles: live.vehicles, dispatches: live.dispatches })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'POST' && p === '/api/rt/location') {
      const b = await readBody(req);
      const v = db.vehicles.find((x) => x.id === b.vehicle_id);
      if (!v) throw httpError(400, 'valid vehicle_id required');
      const prev = live.vehicles[v.id];
      const lat = typeof b.latitude === 'number' ? b.latitude : (typeof b.lat === 'number' ? b.lat : prev?.latitude);
      const lng = typeof b.longitude === 'number' ? b.longitude : (typeof b.lng === 'number' ? b.lng : prev?.longitude);
      if (typeof lat !== 'number' || typeof lng !== 'number') throw httpError(400, 'latitude and longitude required');
      const ts = typeof b.timestamp === 'number' ? b.timestamp : (typeof b.ts === 'number' ? b.ts : Date.now());
      if (prev && typeof prev.timestamp === 'number' && ts < prev.timestamp) {
        return send(res, 200, { ok: true, stale: true });
      }
      const l = {
        latitude: lat,
        longitude: lng,
        heading: b.heading ?? null,
        speed: b.speed ?? null,
        accuracy: b.accuracy ?? null,
        timestamp: ts,
        status: b.status || 'online',
        source: b.source || 'gps',
      };
      if (l.source === 'gps' && v.status === 'available') { v.lat = l.latitude; v.lng = l.longitude; }   // real position used for next dispatch
      if (!b.quiet) { live.vehicles[v.id] = l; broadcast({ type: 'location', vehicle_id: v.id, live: l }); }
      return send(res, 200, { ok: true });
    }
    const rd = p.match(/^\/api\/rt\/dispatch\/(D\d+)$/);
    if (req.method === 'POST' && rd) {
      const b = await readBody(req);
      const quiet = b.quiet; delete b.quiet;
      // a cancelled trip ignores late updates from the dashboard or driver app
      if (db.dispatches.find((x) => x.id === rd[1])?.status === 'cancelled') return send(res, 200, { ok: true, cancelled: true });
      const cur = live.dispatches[rd[1]] || {};
      const merged = { ...cur, ...b, id: rd[1] };
      if (!quiet) { live.dispatches[rd[1]] = merged; broadcast({ type: 'dispatch', d: merged }); }
      const full = db.dispatches.find((x) => x.id === rd[1]);
      if (full && b.status) {
        if (b.status === 'completed') { if (b.by !== 'dashboard') completeDispatch(rd[1], b.by); }   // the dashboard completes via /complete with trip times
        else { full.status = b.status; recordStatus(full, b.status, b.by); }
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/eta') {
      const [fl, fg] = (url.searchParams.get('from') || '').split(',').map(Number);
      const [tl, tg] = (url.searchParams.get('to') || '').split(',').map(Number);
      if ([fl, fg, tl, tg].some(Number.isNaN)) throw httpError(400, 'from=lat,lng&to=lat,lng required');
      const r = await route({ lat: fl, lng: fg }, { lat: tl, lng: tg });
      return send(res, 200, { eta_s: r.eta_s, distance_m: r.distance_m, coordinates: r.geometry.coordinates, source: r.source });
    }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'Unknown endpoint' });
    return serveStatic(req, res);
  } catch (e) {
    if (!e.status) console.error(e);
    return send(res, e.status || 500, { error: e.message || 'Server error', code: e.status ? e.code : undefined });
  }
});

server.listen(PORT, () => console.log(`EVRS running at http://localhost:${PORT}  (routing: ${OSRM})`));

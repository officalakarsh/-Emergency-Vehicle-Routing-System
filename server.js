// Emergency Vehicle Routing System - zero-dependency Node server (Node 18+).
// Run: node server.js  ->  http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const OSRM = (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/$/, '');
const NOMINATIM = 'https://nominatim.openstreetmap.org';
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- in-memory "database" loaded from JSON ----------
const load = (f) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
let db;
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

// ---------- realtime (local mode): Server-Sent Events ----------
const sseClients = new Set();
function broadcast(msg) {
  const line = `data: ${JSON.stringify(msg)}\n\n`;
  for (const c of sseClients) c.write(line);
}
setInterval(() => { for (const c of sseClients) c.write(': ping\n\n'); }, 25000);

// compact dispatch record shared with driver app and tracking page
function liteDispatch(d) {
  return {
    id: d.id,
    vehicle_id: d.vehicle.id,
    callsign: d.vehicle.callsign,
    vehicle_type: d.vehicle.type,
    driver: db.vehicles.find((v) => v.id === d.vehicle.id)?.driver || null,
    incident: { type: d.incident.type, severity: d.incident.severity, address: d.incident.address || null, lat: d.incident.lat, lng: d.incident.lng },
    hospital: d.hospital ? { name: d.hospital.name, lat: d.hospital.lat, lng: d.hospital.lng } : null,
    status: 'en_route_scene',
    eta_s: d.toScene.eta_s,
    distance_m: d.toScene.distance_m,
    eta_hospital: d.toHospital ? d.toHospital.eta_s : null,
    route_scene: d.toScene.geometry.coordinates,
    route_hospital: d.toHospital ? d.toHospital.geometry.coordinates : null,
    by: 'server',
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

// Full route geometry between two points
async function route(a, b) {
  try {
    const j = await getJSON(`${OSRM}/route/v1/driving/${coord(a)};${coord(b)}?overview=full&geometries=geojson`);
    if (j.code !== 'Ok' || !j.routes.length) throw new Error(j.code);
    const r = j.routes[0];
    return { geometry: r.geometry, eta_s: Math.round(r.duration), distance_m: Math.round(r.distance), source: 'osrm' };
  } catch (e) {
    console.warn('[osrm route] fallback:', e.message);
    const m = haversine(a, b) * ROAD_FACTOR;
    return {
      geometry: { type: 'LineString', coordinates: [[a.lng, a.lat], [b.lng, b.lat]] },
      eta_s: Math.round(m / FALLBACK_SPEED), distance_m: Math.round(m), source: 'fallback',
    };
  }
}

// ---------- dispatch engine ----------
async function dispatch({ lat, lng, type, severity, address }) {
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

  // 3. take the fastest unit that is still free (another request may have taken one meanwhile)
  const pick = candidates.find((c) => db.vehicles.find((v) => v.id === c.vehicle_id).status === 'available');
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
      hospital.free_beds -= 1;
    }
  }

  // 5. full routes
  const [toScene, hosp] = await Promise.all([route(vehicle, scene), hospital ? route(scene, hospital) : null]);
  toHospital = hosp;

  const incident = { id: `I${db.seq}`, type, severity: sev, address: address || null, lat, lng, status: 'assigned', created_at: new Date().toISOString() };
  const d = {
    id: `D${db.seq++}`,
    incident,
    vehicle: { id: vehicle.id, callsign: vehicle.callsign, type: vehicle.type, lat: vehicle.lat, lng: vehicle.lng },
    hospital: hospital ? { id: hospital.id, name: hospital.name, lat: hospital.lat, lng: hospital.lng, free_beds: hospital.free_beds } : null,
    toScene,
    toHospital,
    candidates,
    hospitalCandidates,
    nearestByDistance: nearestByDistance.callsign,
    fastestBeatNearest: nearestByDistance.vehicle_id !== pick.vehicle_id,
    routing: toScene.source === 'osrm' && t.source === 'osrm' ? 'osrm' : 'fallback',
    status: 'en_route_scene',
    created_at: incident.created_at,
  };
  db.incidents.push(incident);
  db.dispatches.push(d);
  d.lite = liteDispatch(d);
  live.dispatches[d.id] = d.lite;
  broadcast({ type: 'dispatch', d: d.lite });
  return d;
}

function completeDispatch(id) {
  const d = db.dispatches.find((x) => x.id === id);
  if (!d) throw httpError(404, 'Dispatch not found');
  if (d.status === 'completed') return d;
  const v = db.vehicles.find((x) => x.id === d.vehicle.id);
  const end = d.hospital || d.incident;          // unit ends at the hospital (or the scene)
  v.lat = end.lat; v.lng = end.lng; v.status = 'available';
  d.status = 'completed';
  d.incident.status = 'resolved';
  return d;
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
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath === '/driver' || urlPath === '/track' || urlPath === '/classic') urlPath += '.html';   // pretty URLs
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
    if (req.method === 'GET' && p === '/api/state') {
      return send(res, 200, { stations: db.stations, vehicles: db.vehicles, hospitals: db.hospitals, dispatches: db.dispatches.filter((d) => d.status !== 'completed').length });
    }
    if (req.method === 'GET' && p === '/api/vehicles') {
      const { status, type } = Object.fromEntries(url.searchParams);
      return send(res, 200, db.vehicles.filter((v) => (!status || v.status === status) && (!type || v.type === type)));
    }
    if (req.method === 'GET' && p === '/api/hospitals') return send(res, 200, db.hospitals);
    if (req.method === 'GET' && p === '/api/dispatches') {
      const active = url.searchParams.get('active') === 'true';
      return send(res, 200, db.dispatches.filter((d) => !active || d.status !== 'completed'));
    }
    if (req.method === 'POST' && p === '/api/dispatch') {
      return send(res, 201, await dispatch(await readBody(req)));
    }
    const m = p.match(/^\/api\/dispatches\/(D\d+)\/complete$/);
    if (req.method === 'POST' && m) return send(res, 200, completeDispatch(m[1]));
    if (req.method === 'GET' && p === '/api/geocode') {
      const q = (url.searchParams.get('q') || '').trim();
      if (q.length < 3) return send(res, 200, { results: [] });
      // bounded to the demo city (Bengaluru); 1 req/s policy respected by the cache + user typing pace
      const j = await getJSON(`${NOMINATIM}/search?format=json&limit=5&bounded=1&viewbox=77.45,13.10,77.80,12.85&q=${encodeURIComponent(q)}`);
      return send(res, 200, { results: j.map((r) => ({ name: r.display_name, lat: +r.lat, lng: +r.lon })) });
    }
    if (req.method === 'POST' && p === '/api/reset') { resetDb(); broadcast({ type: 'reset' }); return send(res, 200, { ok: true }); }

    // ----- realtime / live tracking -----
    if (req.method === 'GET' && p === '/api/config') return send(res, 200, { publicUrl: process.env.PUBLIC_URL || null, runId });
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
      if (!v || typeof b.lat !== 'number' || typeof b.lng !== 'number') throw httpError(400, 'vehicle_id, lat, lng required');
      const l = { lat: b.lat, lng: b.lng, heading: b.heading ?? null, speed: b.speed ?? null, accuracy: b.accuracy ?? null, source: b.source || 'gps', ts: b.ts || Date.now() };
      if (l.source === 'gps' && v.status === 'available') { v.lat = l.lat; v.lng = l.lng; }   // real position used for next dispatch
      if (!b.quiet) { live.vehicles[v.id] = l; broadcast({ type: 'location', vehicle_id: v.id, live: l }); }
      return send(res, 200, { ok: true });
    }
    const rd = p.match(/^\/api\/rt\/dispatch\/(D\d+)$/);
    if (req.method === 'POST' && rd) {
      const b = await readBody(req);
      const quiet = b.quiet; delete b.quiet;
      const cur = live.dispatches[rd[1]] || {};
      const merged = { ...cur, ...b, id: rd[1] };
      if (!quiet) { live.dispatches[rd[1]] = merged; broadcast({ type: 'dispatch', d: merged }); }
      const full = db.dispatches.find((x) => x.id === rd[1]);
      if (full && b.status) {
        if (b.status === 'completed') completeDispatch(rd[1]);
        else full.status = b.status;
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
    return send(res, e.status || 500, { error: e.message || 'Server error' });
  }
});

server.listen(PORT, () => console.log(`EVRS running at http://localhost:${PORT}  (routing: ${OSRM})`));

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
}
resetDb();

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
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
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
    if (req.method === 'POST' && p === '/api/reset') { resetDb(); return send(res, 200, { ok: true }); }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'Unknown endpoint' });
    return serveStatic(req, res);
  } catch (e) {
    if (!e.status) console.error(e);
    return send(res, e.status || 500, { error: e.message || 'Server error' });
  }
});

server.listen(PORT, () => console.log(`EVRS running at http://localhost:${PORT}  (routing: ${OSRM})`));

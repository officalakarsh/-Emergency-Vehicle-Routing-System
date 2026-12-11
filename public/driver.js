// EVRS driver app: shares the phone's GPS live and runs the job (scene -> hospital).
import { initRealtime } from './rt.js';
import { addBaseMap, toLatLngs, makeLeg, ICON, TYPE_LABEL, fmtMin, escapeHtml } from './map-base.js';

const $ = (s) => document.querySelector(s);
const rt = await initRealtime();

const S = {
  vehicles: [],
  vid: localStorage.getItem('evrs.vid') || '',
  onShift: false,
  demo: localStorage.getItem('evrs.demo') === '1',
  me: null,              // [lat, lng]
  watchId: null,
  lastPush: 0,
  job: null,             // live dispatch record
  sim: { leg: null, key: null, p: 0 },
  wake: null,
};

// ---------- map ----------
const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([12.965, 77.605], 13);
addBaseMap(map);
const meMarker = L.marker([0, 0], { icon: L.divIcon({ className: '', iconSize: [40, 40], iconAnchor: [20, 20], html: '<div class="veh">🚑</div>' }), zIndexOffset: 1000 });
const destMarker = L.marker([0, 0]);
let routeLine = null;

// ---------- data ----------
S.vehicles = await fetch('/api/vehicles').then((r) => r.json());
const myVehicle = () => S.vehicles.find((v) => v.id === S.vid);

// ---------- GPS ----------
function setPill(text, cls) { const p = $('#gpsPill'); p.className = `pill ${cls || ''}`; p.innerHTML = `<i></i>${text}`; }

function onPosition(lat, lng, extra = {}) {
  S.me = [lat, lng];
  meMarker.setLatLng(S.me);
  if (!map.hasLayer(meMarker)) { meMarker.addTo(map); map.setView(S.me, 15); }
  const now = Date.now();
  if (now - S.lastPush > 2000) {
    S.lastPush = now;
    rt.pushLocation(S.vid, { lat, lng, heading: extra.heading ?? null, speed: extra.speed ?? null, accuracy: extra.accuracy ?? null, source: 'gps', ts: now, ...(S.demo ? { demo: true } : {}) });
  }
}

function startGps() {
  if (S.demo) { setPill('DEMO GPS', 'on'); return; }
  if (!('geolocation' in navigator)) { setPill('NO GPS', 'warn'); return; }
  if (!window.isSecureContext) { setPill('NEEDS HTTPS', 'warn'); alert('Phones only share GPS on an https:// link. Open the public https link, or turn on Demo mode.'); return; }
  setPill('LOCATING…', 'warn');
  S.watchId = navigator.geolocation.watchPosition(
    (pos) => {
      if (S.demo) return;
      const c = pos.coords;
      setPill(`LIVE GPS ±${Math.round(c.accuracy)}m`, 'on');
      onPosition(c.latitude, c.longitude, { heading: c.heading, speed: c.speed != null ? +(c.speed * 3.6).toFixed(1) : null, accuracy: Math.round(c.accuracy) });
    },
    (err) => setPill(err.code === 1 ? 'GPS BLOCKED' : 'GPS ERROR', 'warn'),
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 },
  );
}
function stopGps() { if (S.watchId != null) navigator.geolocation.clearWatch(S.watchId); S.watchId = null; setPill('GPS OFF'); }

// demo mode: no real movement needed. Idle = sit at the station, on a job = drive the route.
setInterval(() => {
  if (!S.onShift || !S.demo) return;
  if (S.job && S.sim.leg && ['en_route_scene', 'en_route_hospital'].includes(S.job.status)) {
    const etaLeg = S.job.status === 'en_route_scene' ? S.sim.etaStart : S.sim.etaStart;
    const durationS = Math.max(20, Math.min(60, etaLeg / 12));   // a 10-min trip drives in ~50 s
    S.sim.p = Math.min(1, S.sim.p + 1 / durationS);
    const [lat, lng] = S.sim.leg.at(S.sim.p);
    S.lastPush = 0;
    onPosition(lat, lng, { speed: 40 });
    const remaining = Math.round(S.sim.etaStart * (1 - S.sim.p));
    if (Math.round(S.sim.p * 100) % 3 === 0 || S.sim.p >= 1) rt.updateDispatch(S.job.id, { eta_s: remaining, by: 'driver' });
    renderJob();
  } else if (S.me) {
    if (Date.now() - S.lastPush > 5000) onPosition(S.me[0], S.me[1]);
  }
}, 1000);

// real GPS: recompute ETA (and re-route) from the actual position every 15 s
setInterval(async () => {
  if (!S.onShift || S.demo || !S.job || !S.me) return;
  const target = S.job.status === 'en_route_scene' ? S.job.incident : S.job.status === 'en_route_hospital' ? S.job.hospital : null;
  if (!target) return;
  try {
    const r = await fetch(`/api/eta?from=${S.me[0]},${S.me[1]}&to=${target.lat},${target.lng}`).then((x) => x.json());
    const key = S.job.status === 'en_route_scene' ? 'route_scene' : 'route_hospital';
    rt.updateDispatch(S.job.id, { eta_s: r.eta_s, distance_m: r.distance_m, [key]: r.coordinates, by: 'driver' });
  } catch {}
}, 15000);

// ---------- jobs ----------
rt.onDispatches((d) => {
  if (!S.onShift || d.vehicle_id !== S.vid) return;
  if (d.status === 'completed') {
    if (S.job && S.job.id === d.id) { S.job = null; clearRoute(); render(); }
    return;
  }
  const isNew = !S.job || S.job.id !== d.id;
  const legChanged = S.job && S.job.status !== d.status;
  S.job = { ...(S.job && !isNew ? S.job : {}), ...d };
  if (isNew) { navigator.vibrate?.([300, 100, 300]); }
  if (isNew || legChanged) drawLeg();
  render();
});

function legInfo() {
  const j = S.job;
  if (j.status === 'en_route_scene') return { key: 'route_scene', dest: j.incident, label: 'Go to scene', cls: 'scene', icon: '!' };
  if (j.status === 'en_route_hospital') return { key: 'route_hospital', dest: j.hospital, label: `Go to ${j.hospital?.name}`, cls: 'hosp', icon: 'H' };
  return { key: null, dest: j.status === 'on_scene' ? j.incident : j.hospital, label: 'On scene', cls: 'scene', icon: '!' };
}

function drawLeg() {
  clearRoute();
  const info = legInfo();
  if (info.dest) destMarker.setLatLng([info.dest.lat, info.dest.lng]).setIcon(L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 13], html: `<div class="dest ${info.cls}">${info.icon}</div>` })).addTo(map);
  if (info.key && S.job[info.key]) {
    const ll = toLatLngs(S.job[info.key]);
    routeLine = L.polyline(ll, { color: info.cls === 'hosp' ? '#4da3ff' : '#ff4d5e', weight: 6, opacity: .9 }).addTo(map);
    map.fitBounds(routeLine.getBounds().pad(0.2));
    if (S.sim.key !== `${S.job.id}:${info.key}`) {
      S.sim = { leg: makeLeg(ll, map), key: `${S.job.id}:${info.key}`, p: 0, etaStart: S.job.eta_s || 300 };
    }
  }
}
function clearRoute() { if (routeLine) map.removeLayer(routeLine); routeLine = null; if (map.hasLayer(destMarker)) map.removeLayer(destMarker); }

function act(status) {
  const j = S.job; const patch = { status, by: 'driver' };
  if (status === 'en_route_hospital') { patch.eta_s = j.eta_hospital; }
  if (status === 'on_scene') patch.eta_s = 0;
  rt.updateDispatch(j.id, patch);
  S.job = { ...j, ...patch };
  if (status === 'completed') { S.job = null; clearRoute(); }
  else drawLeg();
  render();
}

// ---------- UI ----------
function render() {
  const v = myVehicle();
  $('#unitLabel').textContent = S.onShift && v ? `${v.callsign} · ${v.driver || ''}` : 'Not on shift';
  if (v) meMarker.setIcon(L.divIcon({ className: '', iconSize: [40, 40], iconAnchor: [20, 20], html: `<div class="veh">${ICON[v.type]}</div>` }));
  if (!S.onShift) return renderSetup();
  if (!S.job) return renderIdle();
  renderJob();
}

function renderSetup() {
  $('#sheet').innerHTML = `
    <div class="big">Start your shift</div>
    <p class="muted">Your location is shared live with the control room while you are on shift.</p>
    <select id="unit" class="select">
      <option value="">Select your unit…</option>
      ${S.vehicles.map((v) => `<option value="${v.id}" ${v.id === S.vid ? 'selected' : ''}>${ICON[v.type]} ${v.callsign} · ${escapeHtml(v.driver || '')}</option>`).join('')}
    </select>
    <div class="toggle">Demo mode (simulate driving, no real GPS)<div id="demoSw" class="switch ${S.demo ? 'on' : ''}"></div></div>
    <button id="start" class="btn primary" ${S.vid ? '' : 'disabled'}>Start shift</button>`;
  $('#unit').onchange = (e) => { S.vid = e.target.value; localStorage.setItem('evrs.vid', S.vid); $('#start').disabled = !S.vid; render(); };
  $('#demoSw').onclick = () => { S.demo = !S.demo; localStorage.setItem('evrs.demo', S.demo ? '1' : '0'); render(); };
  $('#start').onclick = startShift;
}

async function startShift() {
  S.onShift = true;
  try { S.wake = await navigator.wakeLock?.request('screen'); } catch {}
  const v = myVehicle();
  if (S.demo && v) onPosition(v.lat, v.lng);
  startGps();
  render();
}

function renderIdle() {
  $('#sheet').innerHTML = `
    <div class="row"><div class="avatar">${ICON[myVehicle().type]}</div>
      <div><div class="big" style="font-size:20px">Waiting for a job…</div><div class="muted">You are visible to the control room</div></div></div>
    <button id="end" class="btn">End shift</button>`;
  $('#end').onclick = () => { S.onShift = false; stopGps(); S.wake?.release?.(); render(); };
}

function renderJob() {
  const j = S.job; const info = legInfo();
  const statusTag = { en_route_scene: ['red', 'To scene'], on_scene: ['amber', 'On scene'], en_route_hospital: ['blue', 'To hospital'] }[j.status] || ['green', j.status];
  const next = j.status === 'en_route_scene' ? ['on_scene', 'Arrived at scene', 'green']
    : j.status === 'on_scene' ? (j.hospital ? ['en_route_hospital', 'Patient on board → hospital', 'blue'] : ['completed', 'Job complete', 'green'])
    : ['completed', 'Patient handed over', 'green'];
  const arrived = S.demo && S.sim.p >= 1 && j.status.startsWith('en_route');
  const navUrl = info.dest ? `https://www.google.com/maps/dir/?api=1&destination=${info.dest.lat},${info.dest.lng}&travelmode=driving` : null;
  $('#sheet').innerHTML = `
    <div class="row"><span class="tag ${statusTag[0]}">${statusTag[1]}</span><span class="muted" style="font-size:13px">${j.id} · severity ${j.incident.severity}</span></div>
    <div class="big" style="margin-top:8px">${j.status === 'on_scene' ? 'Attend the patient' : escapeHtml(info.label)}</div>
    <div class="muted">${TYPE_LABEL[j.incident.type] || j.incident.type}${j.incident.address ? ' · ' + escapeHtml(j.incident.address) : ''}</div>
    <div class="card"><dl class="kv">
      <dt>ETA</dt><dd><b>${j.status.startsWith('en_route') ? fmtMin(j.eta_s) : '–'}</b></dd>
      ${j.distance_m && j.status === 'en_route_scene' ? `<dt>Distance</dt><dd>${(j.distance_m / 1000).toFixed(1)} km</dd>` : ''}
      ${j.hospital ? `<dt>Hospital</dt><dd>${escapeHtml(j.hospital.name)}</dd>` : ''}
    </dl></div>
    ${arrived ? '<p style="margin-top:10px;color:var(--green);font-weight:600">You have reached the destination</p>' : ''}
    <button id="next" class="btn ${next[2]}">${next[1]}</button>
    ${navUrl && j.status.startsWith('en_route') ? `<a class="nav" href="${navUrl}" target="_blank" rel="noopener">Open in Google Maps navigation ↗</a>` : ''}`;
  $('#next').onclick = () => act(next[0]);
}

render();

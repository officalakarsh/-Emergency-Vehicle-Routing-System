// EVRS Driver Navigation App (Rapido-style live GPS + MapLibre Heading-up/North-up)
import { initRealtime } from './rt.js';
import { mountCrewSignIn } from './signin.js';
import { ICON, TYPE_LABEL, fmtMin, escapeHtml } from './map-base.js';
import {
  createNavMap,
  createVehicleAnimator,
  makePinMarker,
  projectOnRoute,
  haversineMeters,
  angleDiff,
} from './nav-map.js';

const $ = (s) => document.querySelector(s);
const COLORS = { ambulance: '#ff4d5e', fire: '#ffb547', police: '#5b8cff' };

const S = {
  vehicles: [],
  vid: localStorage.getItem('evrs.vid') || '',
  onShift: false,
  navigating: false,
  follow: true,
  headingUp: true,
  me: null,               // { lng, lat, heading, speed, accuracy, ts }
  watchId: null,
  lastPushTs: 0,
  lastCamTs: 0,
  lastCamPos: null,
  lastCamHeading: 0,
  lastRerouteTs: 0,
  rerouting: false,
  gpsError: null,         // null | 'denied' | 'unavailable' | 'insecure' | 'unsupported'
  job: null,
  routeCoords: null,      // active leg [[lng, lat], ...]
  remainingM: null,
  etaS: null,
  lastEtaSyncTs: 0,
  wake: null,
};

let rt = await initRealtime({ role: 'driver' });

// ---------- Crew sign-in (drivers, police, fire crews) ----------
// Nothing below runs until the crew member has signed in. Signing out takes the unit offline.
const crew = mountCrewSignIn({
  chip: $('#crewChip'),
  onSignedOut: () => { try { if (S.vid) rt.releaseVehicle?.(S.vid); } catch {} setTimeout(() => location.reload(), 300); },
});

// ---------- Map & Markers ----------
const nav = createNavMap('map', { center: [75.795, 26.893], zoom: 13 });
const { map } = nav;
const vehicleAnim = createVehicleAnimator(map, { color: COLORS.ambulance });
const scenePin = makePinMarker(map, 'scene', '!');
const hospPin = makePinMarker(map, 'hosp', 'H');

// Pause auto-follow when user drags/zooms manually
map.on('dragstart', (e) => { if (e.originalEvent) setFollow(false); });
map.on('wheel', (e) => { if (e.originalEvent) setFollow(false); });
map.on('touchstart', (e) => { if (e.originalEvent) setFollow(false); });

function getBottomPad() {
  if (window.innerWidth >= 768) return 90;
  const h = $('#sheetWrap')?.offsetHeight || 220;
  return Math.min(window.innerHeight * 0.55, h + 24);
}

function updateCamera(force = false) {
  if (!S.me || (!S.follow && !force)) return;
  const now = performance.now();
  if (!force && now - S.lastCamTs < 850) return;

  const pos = [S.me.lng, S.me.lat];
  const hdg = S.headingUp ? (S.me.heading ?? vehicleAnim.getState().heading ?? 0) : 0;
  const movedM = S.lastCamPos ? haversineMeters(S.lastCamPos, pos) : Infinity;
  const hdgDelta = angleDiff(S.lastCamHeading, hdg);

  if (!force && movedM < 4 && hdgDelta < 4) return;

  S.lastCamTs = now;
  S.lastCamPos = pos;
  S.lastCamHeading = hdg;

  map.easeTo({
    center: pos,
    bearing: S.headingUp ? hdg : 0,
    pitch: S.headingUp ? 48 : 0,
    zoom: S.headingUp ? Math.max(map.getZoom(), 16.6) : Math.max(map.getZoom(), 15.4),
    padding: { top: 110, bottom: getBottomPad(), left: 24, right: 24 },
    duration: force ? 650 : 900,
    easing: (t) => t,
  });
}

function setFollow(on) {
  S.follow = !!on;
  const btn = $('#recenterBtn');
  btn.classList.toggle('active', S.follow);
  btn.classList.toggle('needs', !S.follow && S.navigating);
  if (S.follow) updateCamera(true);
}

function toggleHeadingMode() {
  S.headingUp = !S.headingUp;
  $('#modeBtn').classList.toggle('active', S.headingUp);
  $('#modeIcon').textContent = S.headingUp ? 'HDG' : 'N↑';
  if (S.me) {
    setFollow(true);
    updateCamera(true);
  } else {
    map.easeTo({ bearing: 0, pitch: S.headingUp ? 48 : 0, duration: 500 });
  }
}

$('#modeBtn').onclick = toggleHeadingMode;
$('#recenterBtn').onclick = () => setFollow(true);
$('#zoomInBtn').onclick = () => { setFollow(false); map.zoomIn({ duration: 250 }); };
$('#zoomOutBtn').onclick = () => { setFollow(false); map.zoomOut({ duration: 250 }); };

// ---------- Connection & GPS Status ----------
function updateConnPill(connected) {
  const pill = $('#connPill');
  const label = rt.mode === 'firebase' ? 'FB' : 'LOCAL';
  if (connected) {
    pill.className = 'pill on';
    pill.innerHTML = `<i></i>${label} LIVE`;
  } else {
    pill.className = 'pill err';
    pill.innerHTML = `<i></i>OFFLINE`;
  }
}
rt.onConnectionChange(updateConnPill);

function setGpsPill(text, cls) {
  const p = $('#gpsPill');
  p.className = `pill ${cls || ''}`;
  p.innerHTML = `<i></i>${escapeHtml(text)}`;
}

// ---------- Data ----------
S.crewName = await crew.ready;
S.vehicles = await fetch('/api/vehicles').then((r) => r.json());
const myVehicle = () => S.vehicles.find((v) => v.id === S.vid);

// ---------- Live GPS Tracking (navigator.geolocation.watchPosition) ----------
async function handlePosition(pos) {
  const c = pos.coords;
  const ts = typeof pos.timestamp === 'number' && pos.timestamp > 0 ? pos.timestamp : Date.now();
  if (S.me && ts <= S.me.ts) return;   // ignore stale GPS updates

  S.gpsError = null;
  const acc = Math.round(c.accuracy);
  const speedKmh = c.speed != null && Number.isFinite(c.speed) ? +(c.speed * 3.6).toFixed(1) : null;
  const gpsHeading = c.heading != null && Number.isFinite(c.heading) ? c.heading : null;

  const animRes = vehicleAnim.push(c.longitude, c.latitude, gpsHeading, speedKmh, ts);
  vehicleAnim.setOffline(false);

  const resolvedHeading = animRes ? animRes.heading : (gpsHeading ?? S.me?.heading ?? 0);
  S.me = {
    lng: c.longitude,
    lat: c.latitude,
    heading: resolvedHeading,
    speed: speedKmh,
    accuracy: acc,
    ts,
  };

  setGpsPill(acc > 40 ? `WEAK ±${acc}m` : `GPS ±${acc}m`, acc > 40 ? 'warn' : 'on');

  // Push to Firebase / Local RTDB (throttled ~1s so movement is live and smooth)
  const now = Date.now();
  if (S.vid && now - S.lastPushTs >= 900) {
    S.lastPushTs = now;
    rt.pushLocation(S.vid, {
      latitude: c.latitude,
      longitude: c.longitude,
      heading: resolvedHeading,
      speed: speedKmh,
      accuracy: acc,
      timestamp: now,
      status: S.navigating ? 'navigating' : 'online',
      source: 'gps',
    });
  }

  updateCamera(false);
  await checkRouteProgressAndDeviation();
  renderBanner();
  renderJobMetricsOnly();
}

function handleGpsError(err) {
  if (err.code === 1) {
    S.gpsError = 'denied';
    setGpsPill('GPS DENIED', 'err');
    if (S.vid) rt.setStatus(S.vid, 'gps_denied');
  } else {
    S.gpsError = 'unavailable';
    setGpsPill('WEAK GPS', 'warn');
    if (S.vid) rt.setStatus(S.vid, 'gps_lost');
  }
  renderBanner();
  render();
}

function startWatch() {
  if (!('geolocation' in navigator)) {
    S.gpsError = 'unsupported';
    setGpsPill('NO GPS', 'err');
    renderBanner();
    return false;
  }
  if (!window.isSecureContext) {
    S.gpsError = 'insecure';
    setGpsPill('NEEDS HTTPS', 'warn');
    renderBanner();
    return false;
  }
  if (S.watchId != null) return true;

  S.gpsError = null;
  setGpsPill('LOCATING…', 'warn');
  S.watchId = navigator.geolocation.watchPosition(handlePosition, handleGpsError, {
    enableHighAccuracy: true,
    maximumAge: 1000,
    timeout: 15000,
  });
  return true;
}

function stopWatch() {
  if (S.watchId != null) {
    navigator.geolocation.clearWatch(S.watchId);
    S.watchId = null;
  }
  setGpsPill('GPS OFF', '');
}

async function startNavigation() {
  if (!S.vid) return;
  try { S.wake = await navigator.wakeLock?.request('screen'); } catch {}
  if (!S.onShift) {
    try { await rt.claimVehicle(S.vid); } catch (e) { alert(`Could not claim unit: ${e.message}`); return; }
    S.onShift = true;
  }
  S.navigating = true;
  vehicleAnim.setOffline(false);
  setFollow(true);
  startWatch();
  if (S.me) {
    rt.pushLocation(S.vid, {
      latitude: S.me.lat,
      longitude: S.me.lng,
      heading: S.me.heading,
      speed: S.me.speed,
      accuracy: S.me.accuracy,
      timestamp: Date.now(),
      status: 'navigating',
      source: 'gps',
    });
    updateCamera(true);
  }
  resumeJobs();
  if (S.job && S.me) await rerouteFromCurrentPosition(true);
  render();
}

async function stopNavigation() {
  S.navigating = false;
  stopWatch();
  try { await S.wake?.release?.(); } catch {}
  S.wake = null;
  vehicleAnim.setOffline(true);
  if (S.vid) await rt.setStatus(S.vid, 'offline');
  renderBanner();
  render();
}

async function endShift() {
  await stopNavigation();
  if (S.vid) await rt.releaseVehicle(S.vid);
  S.onShift = false;
  S.job = null;
  clearRoute();
  render();
}

// ---------- Routing & Off-Route Deviation Detection ----------
function activeDestination() {
  if (!S.job) return null;
  if (S.job.status === 'en_route_scene') return { key: 'route_scene', dest: S.job.incident, label: 'Emergency scene', color: '#ff4d5e' };
  if (S.job.status === 'en_route_hospital') return { key: 'route_hospital', dest: S.job.hospital, label: S.job.hospital?.name || 'Hospital', color: '#4da3ff' };
  return null;
}

async function rerouteFromCurrentPosition(force = false) {
  const leg = activeDestination();
  if (!leg || !leg.dest || !S.me) return;
  const now = Date.now();
  if (!force && (S.rerouting || now - S.lastRerouteTs < 6000)) return;

  S.rerouting = true;
  S.lastRerouteTs = now;
  renderBanner();

  try {
    const r = await fetch(`/api/eta?from=${S.me.lat},${S.me.lng}&to=${leg.dest.lat},${leg.dest.lng}`).then((x) => x.json());
    if (r && Array.isArray(r.coordinates) && r.coordinates.length >= 2) {
      S.routeCoords = r.coordinates;
      S.remainingM = r.distance_m;
      S.etaS = r.eta_s;
      S.job[leg.key] = r.coordinates;
      S.job.eta_s = r.eta_s;
      S.job.distance_m = r.distance_m;
      nav.setRoute(S.routeCoords, leg.color, 0);
      rt.updateDispatch(S.job.id, {
        eta_s: r.eta_s,
        distance_m: r.distance_m,
        [leg.key]: r.coordinates,
        by: 'driver',
      });
    }
  } catch (e) {
    console.warn('Re-route failed:', e);
  } finally {
    S.rerouting = false;
    renderBanner();
  }
}

async function checkRouteProgressAndDeviation() {
  const leg = activeDestination();
  if (!leg || !S.me) return;

  if (!S.routeCoords || S.routeCoords.length < 2) {
    await rerouteFromCurrentPosition(true);
    return;
  }

  const proj = projectOnRoute([S.me.lng, S.me.lat], S.routeCoords);
  if (!proj) return;

  nav.updateProgress(proj.progress);
  S.remainingM = Math.round(proj.remainingM);

  // Estimate remaining ETA proportionally from remaining distance (and refresh via OSRM on deviation or every 25s)
  if (S.job.distance_m > 0 && S.job.eta_s >= 0) {
    const speedMps = S.me.speed && S.me.speed > 5 ? S.me.speed / 3.6 : null;
    const baseEta = speedMps ? Math.round(proj.remainingM / speedMps) : Math.round((proj.remainingM / Math.max(1, S.job.distance_m)) * (S.job.eta_s || 300));
    S.etaS = Math.max(0, baseEta);
  }

  // Off-route deviation > 50 meters -> automatic reroute!
  if (proj.distanceM > 50) {
    await rerouteFromCurrentPosition(false);
    return;
  }

  // Periodic live ETA/distance sync to Firebase / User UI
  const now = Date.now();
  if (now - S.lastEtaSyncTs > 4000 && S.etaS != null) {
    S.lastEtaSyncTs = now;
    rt.updateDispatch(S.job.id, { eta_s: S.etaS, distance_m: S.remainingM, by: 'driver' });
  }
}

// ---------- Jobs ----------
const allJobs = {};
rt.onDispatches((d) => {
  allJobs[d.id] = { ...(allJobs[d.id] || {}), ...d };
  handleJob(allJobs[d.id]);
});

function resumeJobs() {
  Object.values(allJobs)
    .filter((j) => j.vehicle_id === S.vid && j.status !== 'completed' && j.status !== 'cancelled')
    .forEach(handleJob);
}

function handleJob(d) {
  if (!S.onShift || d.vehicle_id !== S.vid) return;
  if (d.status === 'completed' || d.status === 'cancelled') {
    if (S.job && S.job.id === d.id) {
      if (d.status === 'cancelled') setTimeout(() => alert(`Job ${d.id} was cancelled${d.cancelled_by === 'caller' ? ' by the caller' : ' by the control room'}. Stop and wait for the next call.`), 50);
      S.job = null;
      clearRoute();
      renderBanner();
      render();
    }
    return;
  }

  const isNew = !S.job || S.job.id !== d.id;
  const legChanged = S.job && S.job.status !== d.status;
  S.job = { ...(S.job && !isNew ? S.job : {}), ...d };

  if (isNew) {
    navigator.vibrate?.([250, 100, 250]);
    rt.updateDispatch(d.id, { by: 'driver', driver_online: true });
  }
  if (isNew || legChanged) {
    drawLeg();
    if (S.me && activeDestination()) rerouteFromCurrentPosition(true);
  }
  renderBanner();
  render();
}

function drawLeg() {
  clearRoute();
  const j = S.job;
  if (!j) return;

  if (j.incident) scenePin.setLngLat([j.incident.lng, j.incident.lat]).addTo(map);
  if (j.hospital) hospPin.setLngLat([j.hospital.lng, j.hospital.lat]).addTo(map);

  const leg = activeDestination();
  if (leg && j[leg.key]) {
    S.routeCoords = j[leg.key];
    S.remainingM = j.distance_m ?? null;
    S.etaS = j.eta_s ?? null;
    nav.setRoute(S.routeCoords, leg.color, 0);
    if (j.status === 'en_route_scene' && j.route_hospital) {
      nav.setSecondaryRoute(j.route_hospital, '#4da3ff');
    }
    if (!S.me) nav.fitRoute(S.routeCoords, getBottomPad());
  }
}

function clearRoute() {
  S.routeCoords = null;
  S.remainingM = null;
  S.etaS = null;
  nav.setRoute(null);
  nav.setSecondaryRoute(null);
  scenePin.remove();
  hospPin.remove();
}

function act(status) {
  const j = S.job;
  if (!j) return;
  const patch = { status, by: 'driver' };
  if (status === 'en_route_hospital') patch.eta_s = j.eta_hospital ?? null;
  if (status === 'on_scene' || status === 'completed') patch.eta_s = 0;
  rt.updateDispatch(j.id, patch);
  S.job = { ...j, ...patch };
  if (status === 'completed') {
    S.job = null;
    clearRoute();
  } else {
    drawLeg();
    if (S.me && activeDestination()) rerouteFromCurrentPosition(true);
  }
  renderBanner();
  render();
}

// ---------- UI Rendering ----------
function renderBanner() {
  const bn = $('#navBanner');
  if (S.gpsError === 'denied') {
    bn.className = 'nav-banner err';
    $('#bannerIco').textContent = '!';
    $('#bannerTitle').textContent = 'Location permission denied';
    $('#bannerSub').textContent = 'Allow browser location access to share live GPS';
    return;
  }
  if (S.gpsError === 'insecure') {
    bn.className = 'nav-banner warn';
    $('#bannerIco').textContent = '!';
    $('#bannerTitle').textContent = 'HTTPS required for phone GPS';
    $('#bannerSub').textContent = 'Open via localhost or an https:// tunnel';
    return;
  }
  if (S.gpsError === 'unavailable') {
    bn.className = 'nav-banner warn';
    $('#bannerIco').textContent = '~';
    $('#bannerTitle').textContent = 'Weak GPS signal';
    $('#bannerSub').textContent = 'Waiting for satellite / network fix…';
    return;
  }
  if (!S.onShift || !S.job) {
    bn.className = 'nav-banner hidden';
    return;
  }
  if (!S.navigating) {
    bn.className = 'nav-banner warn';
    $('#bannerIco').textContent = '⏸';
    $('#bannerTitle').textContent = 'Navigation paused';
    $('#bannerSub').textContent = 'Tap Start Navigation to resume live GPS';
    return;
  }
  const leg = activeDestination();
  if (S.rerouting) {
    bn.className = 'nav-banner warn';
    $('#bannerIco').textContent = '↻';
    $('#bannerTitle').textContent = 'Recalculating route…';
    $('#bannerSub').textContent = `Routing to ${leg?.label || 'destination'}`;
    return;
  }
  if (leg) {
    bn.className = 'nav-banner';
    $('#bannerIco').textContent = S.job.status === 'en_route_hospital' ? 'H' : '↑';
    $('#bannerTitle').textContent = S.job.status === 'en_route_hospital' ? `To ${S.job.hospital?.name || 'Hospital'}` : `To ${TYPE_LABEL[S.job.incident.type] || S.job.incident.type} Scene`;
    $('#bannerSub').textContent = S.job.incident?.address || `${leg.dest.lat.toFixed(4)}, ${leg.dest.lng.toFixed(4)}`;
    return;
  }
  bn.className = 'nav-banner';
  $('#bannerIco').textContent = '✓';
  $('#bannerTitle').textContent = 'Arrived on scene';
  $('#bannerSub').textContent = 'Attend patient and update status below';
}

function fmtDist(m) {
  if (m == null) return '–';
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.max(10, Math.round(m))} m`;
}

function renderJobMetricsOnly() {
  const etaEl = $('#mEta'), distEl = $('#mDist'), spdEl = $('#mSpd');
  if (!etaEl) return;
  etaEl.textContent = S.job?.status?.startsWith('en_route') ? fmtMin(S.etaS ?? S.job.eta_s) : '–';
  distEl.textContent = S.job?.status?.startsWith('en_route') ? fmtDist(S.remainingM ?? S.job.distance_m) : '–';
  spdEl.textContent = S.me?.speed != null ? `${Math.round(S.me.speed)} km/h` : '0 km/h';
}

function render() {
  const v = myVehicle();
  $('#unitLabel').textContent = S.onShift && v ? `${v.callsign} · ${v.driver || ''}` : 'Select unit to start';
  if (v) vehicleAnim.setColor(COLORS[v.type] || COLORS.ambulance);
  renderBanner();
  if (!S.onShift) return renderSetup();
  if (!S.job) return renderIdle();
  renderJob();
}

function renderSetup() {
  const fbNotice = rt.mode !== 'firebase'
    ? `<div class="notice">Running in Local SSE realtime mode${rt.fallbackReason ? ` (${escapeHtml(rt.fallbackReason)})` : ''}. Enable Firebase Auth + rules to sync via Firebase RTDB.</div>`
    : '';
  $('#sheet').innerHTML = `
    <div class="big">Driver Navigation</div>
    <p class="muted">Select your assigned unit and tap Start Navigation to share real-time GPS.</p>
    <select id="unit" class="select">
      <option value="">Select your unit…</option>
      ${S.vehicles.map((v) => `<option value="${v.id}" ${v.id === S.vid ? 'selected' : ''}>${ICON[v.type]} ${v.callsign} · ${escapeHtml(v.driver || '')}</option>`).join('')}
    </select>
    <button id="startNavBtn" class="btn primary" ${S.vid ? '' : 'disabled'}>Start Navigation</button>
    ${fbNotice}
    <details class="auth-box">
      <summary>Firebase Email Sign-In (optional)</summary>
      <input id="authEmail" class="input" type="email" placeholder="driver@evrs.local" />
      <input id="authPass" class="input" type="password" placeholder="Password" />
      <button id="authSignInBtn" class="btn">Sign in to Firebase</button>
    </details>`;
  $('#unit').onchange = (e) => {
    S.vid = e.target.value;
    localStorage.setItem('evrs.vid', S.vid);
    $('#startNavBtn').disabled = !S.vid;
    render();
  };
  $('#startNavBtn').onclick = startNavigation;
  $('#authSignInBtn').onclick = async () => {
    const email = $('#authEmail').value.trim();
    const password = $('#authPass').value;
    if (!email || !password) return;
    try {
      if (rt.mode === 'firebase') await rt.signInEmail(email, password);
      else rt = await initRealtime({ role: 'driver', email, password });
      rt.onConnectionChange(updateConnPill);
      render();
    } catch (e) {
      alert(`Sign-in failed: ${e.message}`);
    }
  };
}

function renderIdle() {
  const v = myVehicle();
  $('#sheet').innerHTML = `
    <div class="row">
      <div class="avatar">${ICON[v.type]}</div>
      <div style="flex:1">
        <div class="big" style="font-size:19px">${S.navigating ? 'Waiting for dispatch…' : 'Navigation stopped'}</div>
        <div class="muted" style="font-size:12.5px">${S.me ? `GPS locked (${S.me.lat.toFixed(5)}, ${S.me.lng.toFixed(5)})` : 'Waiting for GPS fix…'}</div>
      </div>
    </div>
    <div class="metrics">
      <div class="metric accent"><b id="mEta">–</b><span>Status</span></div>
      <div class="metric"><b id="mDist">${S.me?.accuracy ? `±${S.me.accuracy}m` : '–'}</b><span>Accuracy</span></div>
      <div class="metric"><b id="mSpd">${S.me?.speed != null ? `${Math.round(S.me.speed)} km/h` : '0 km/h'}</b><span>Speed</span></div>
    </div>
    <div class="btn-grid">
      ${S.navigating
        ? '<button id="stopNavBtn" class="btn danger">Stop Navigation</button>'
        : '<button id="resumeNavBtn" class="btn primary">Start Navigation</button>'}
      <button id="endShiftBtn" class="btn">End Shift</button>
    </div>`;
  $('#mEta').textContent = S.navigating ? 'ONLINE' : 'PAUSED';
  if ($('#stopNavBtn')) $('#stopNavBtn').onclick = stopNavigation;
  if ($('#resumeNavBtn')) $('#resumeNavBtn').onclick = startNavigation;
  $('#endShiftBtn').onclick = endShift;
}

function renderJob() {
  const j = S.job;
  const statusTag = {
    en_route_scene: ['red', 'To scene'],
    on_scene: ['amber', 'On scene'],
    en_route_hospital: ['blue', 'To hospital'],
  }[j.status] || ['green', j.status];
  const next = j.status === 'en_route_scene'
    ? ['on_scene', 'Arrived at scene', 'green']
    : j.status === 'on_scene'
      ? (j.hospital ? ['en_route_hospital', 'Patient on board → Hospital', 'blue'] : ['completed', 'Job complete', 'green'])
      : ['completed', 'Patient handed over', 'green'];
  const leg = activeDestination();
  const navUrl = leg?.dest ? `https://www.google.com/maps/dir/?api=1&destination=${leg.dest.lat},${leg.dest.lng}&travelmode=driving` : null;

  $('#sheet').innerHTML = `
    <div class="row between">
      <span class="tag ${statusTag[0]}">${statusTag[1]}</span>
      <span class="muted" style="font-size:12px">${escapeHtml(j.id)} · Severity ${j.incident.severity}</span>
    </div>
    <div class="metrics">
      <div class="metric accent"><b id="mEta">–</b><span>ETA</span></div>
      <div class="metric"><b id="mDist">–</b><span>Remaining</span></div>
      <div class="metric"><b id="mSpd">0 km/h</b><span>Speed</span></div>
    </div>
    <div class="card">
      <dl class="kv">
        <dt>Incident</dt><dd>${TYPE_LABEL[j.incident.type] || j.incident.type}${j.incident.address ? ' · ' + escapeHtml(j.incident.address) : ''}</dd>
        ${j.hospital ? `<dt>Hospital</dt><dd>${escapeHtml(j.hospital.name)}</dd>` : ''}
      </dl>
    </div>
    <button id="nextBtn" class="btn ${next[2]}">${next[1]}</button>
    <div class="btn-grid">
      ${S.navigating
        ? '<button id="stopNavBtn" class="btn danger">Stop Navigation</button>'
        : '<button id="resumeNavBtn" class="btn primary">Start Navigation</button>'}
      <button id="recenterSheetBtn" class="btn">Recenter Map</button>
    </div>
    ${navUrl && j.status.startsWith('en_route') ? `<a class="nav" href="${navUrl}" target="_blank" rel="noopener">Open in Google Maps ↗</a>` : ''}`;

  renderJobMetricsOnly();
  $('#nextBtn').onclick = () => act(next[0]);
  if ($('#stopNavBtn')) $('#stopNavBtn').onclick = stopNavigation;
  if ($('#resumeNavBtn')) $('#resumeNavBtn').onclick = startNavigation;
  $('#recenterSheetBtn').onclick = () => setFollow(true);
}

render();

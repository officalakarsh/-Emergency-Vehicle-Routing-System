// EVRS User Tracking Interface (Rapido-style live vehicle tracking via Firebase / Local SSE)
import { initRealtime } from './rt.js';
import { ICON, TYPE_LABEL, fmtMin, escapeHtml } from './map-base.js';
import {
  createNavMap,
  createVehicleAnimator,
  makePinMarker,
  makeUserMarker,
  projectOnRoute,
  haversineMeters,
} from './nav-map.js';
import { permissionState, placeName, accuracyInfo, agoWords, helpCardHtml, distanceKm } from './geo.js';

const $ = (s) => document.querySelector(s);
const COLORS = { ambulance: '#ff4d5e', fire: '#ffb547', police: '#5b8cff' };

const params = new URLSearchParams(location.search);
const id = params.get('id');
const trackKey = params.get('key') || '';
const ended = (x) => x.status === 'completed' || x.status === 'cancelled';

const nav = createNavMap('map', { center: [75.795, 26.893], zoom: 13 });
const { map } = nav;

function getBottomPad() {
  if (window.innerWidth >= 768) return 90;
  const h = $('#sheetWrap')?.offsetHeight || 240;
  return Math.min(window.innerHeight * 0.55, h + 24);
}

if (!id) {
  const list = await fetch('/api/dispatches?active=true').then((r) => r.json()).catch(() => []);
  $('#connPill').className = 'pill';
  $('#connPill').innerHTML = '<i></i>READY';
  $('#livePill').className = 'pill';
  $('#livePill').innerHTML = '<i></i>PICK ONE';
  $('#sheet').innerHTML = `
    <div class="big">Active emergencies</div>
    <p class="muted" style="font-size:12.5px;margin-top:2px">Select a dispatch to track live on the map.</p>
    <div class="list">${
      list.length
        ? list.map((d) => {
            const k = d.lite?.trackingKey ? `&key=${encodeURIComponent(d.lite.trackingKey)}` : '';
            return `<a href="track?id=${encodeURIComponent(d.id)}${k}">${ICON[d.vehicle.type] || '🚑'} <b>${escapeHtml(d.vehicle.callsign)}</b> · ${TYPE_LABEL[d.incident.type] || d.incident.type} <span class="muted">(${escapeHtml(d.id)})</span></a>`;
          }).join('')
        : '<p class="muted" style="margin-top:10px">No active dispatches right now. Dispatch a unit from the console first.</p>'
    }</div>`;
} else {
  start();
}

async function start() {
  $('#mapCtrls').style.display = 'flex';

  const rt = await initRealtime({ role: 'user', dispatchId: id, trackKey });
  let d = null;
  let live = null;
  let userPos = null;       // [lng, lat]
  let userGpsStatus = 'locating'; // 'ok' | 'denied' | 'unavailable' | 'locating'
  let lastCallerShare = 0;
  let lastFix = null;   // caller's latest GPS fix
  // share the caller's live location with the control room (like the driver's GPS).
  // Sent on every new fix (max every 3 s), as soon as the dispatch is known, and as a 5 s
  // heartbeat: a caller standing still gets no new fixes from the browser.
  function shareCaller(force) {
    const now = Date.now();
    if (!lastFix || !d || ended(d)) return;
    if (!force && now - lastCallerShare < 3000) return;
    lastCallerShare = now;
    Promise.resolve(rt.shareCallerLocation?.(id, { ...lastFix, ts: now }))
      .catch((e) => console.warn('Could not share caller location:', e.message || e));
  }
  setInterval(() => shareCaller(true), 5000);
  let follow = false;
  let fitted = false;
  let routeKey = '';
  let activeCoords = null;
  let remainingM = null;
  let lastCamTs = 0;
  let lastCamPos = null;
  let netConnected = rt.connected;

  const vehicleAnim = createVehicleAnimator(map, { color: COLORS.ambulance });
  const sceneMarker = makePinMarker(map, 'scene', '!');
  const hospMarker = makePinMarker(map, 'hosp', 'H');
  const userMarker = makeUserMarker(map);
  let userMarkerAdded = false;

  // Connection badge
  function updateConn(ok) {
    netConnected = ok;
    const p = $('#connPill');
    const lbl = rt.mode === 'firebase' ? 'FB' : 'LOCAL';
    p.className = `pill ${ok ? 'on' : 'err'}`;
    p.innerHTML = `<i></i>${ok ? `${lbl} LIVE` : 'OFFLINE'}`;
    renderStatusBanner();
  }
  rt.onConnectionChange(updateConn);

  // Caller's own location. Ask like a person ("help the crew find you") instead of a cold
  // browser popup on page load; if they already allowed it, just start.
  let lastGpsErr = null, watchId = null, callerPlace = null, callerPlaceAt = null;
  function startSharing() {
    if (!('geolocation' in navigator)) { lastGpsErr = { code: 'unsupported' }; userGpsStatus = 'error'; return render(); }
    if (!window.isSecureContext) { lastGpsErr = { code: 'insecure' }; userGpsStatus = 'error'; return render(); }
    if (watchId != null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
    userGpsStatus = 'locating'; render();
    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        userGpsStatus = 'ok'; lastGpsErr = null;
        userPos = [pos.coords.longitude, pos.coords.latitude];
        userMarker.setLngLat(userPos);
        if (!userMarkerAdded) { userMarker.addTo(map); userMarkerAdded = true; }
        lastFix = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: Math.round(pos.coords.accuracy) };
        if (!callerPlaceAt || distanceKm(lastFix.lat, lastFix.lng, callerPlaceAt[0], callerPlaceAt[1]) > 0.04) {
          callerPlaceAt = [lastFix.lat, lastFix.lng];
          placeName(lastFix.lat, lastFix.lng).then((n) => { if (n) { callerPlace = n; render(); } });
        }
        shareCaller(false);
        render();
      },
      (err) => {
        lastGpsErr = err; userGpsStatus = 'error';
        if (err.code === 1) { navigator.geolocation.clearWatch(watchId); watchId = null; }
        render();
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 },
    );
  }
  permissionState().then((st) => {
    if (st === 'granted') startSharing();
    else if (!window.isSecureContext) { lastGpsErr = { code: 'insecure' }; userGpsStatus = 'error'; render(); }
    else { userGpsStatus = 'ask'; render(); }
  });
  $('#sheet').addEventListener('click', (ev) => {
    const a = ev.target.closest('[data-share], [data-gps]'); if (!a) return;
    const act = a.dataset.share || a.dataset.gps;
    if (act === 'start' || act === 'retry') startSharing();
    if (act === 'later' || act === 'dismiss') { userGpsStatus = 'off'; render(); }
  });
  function shareCardHtml() {
    if (!d || ended(d)) return '';
    if (userGpsStatus === 'ask') return `<div class="share-ask">
        <b>📍 Help the crew find you</b>
        <p>Share your live location so the ${({ fire: 'fire crew', police: 'police' })[d.vehicle_type] || 'ambulance'} can reach you, even if you move. Only this emergency team sees it, and it stops when the job ends.</p>
        <div class="share-acts"><button type="button" class="primary" data-share="start">Share my location</button><button type="button" data-share="later">Not now</button></div>
      </div>`;
    if (userGpsStatus === 'error' && lastGpsErr) return helpCardHtml(lastGpsErr, { retryLabel: 'Share my location' });
    if (userGpsStatus === 'off') return '<div class="share-off">Your location isn\'t shared · <button type="button" data-share="start">Share it</button></div>';
    return '';
  }
  function myLocationWords() {
    if (userGpsStatus === 'ok' && lastFix) {
      const acc = accuracyInfo(lastFix.accuracy);
      return `Shared live${callerPlace ? ` · near ${escapeHtml(callerPlace)}` : ''} · ${acc.label.split(' · ')[0].toLowerCase()}`;
    }
    return { locating: 'Finding you…', ask: 'Not shared yet', off: 'Not shared', error: 'Not shared (see above)' }[userGpsStatus] || 'Not shared';
  }

  // Camera & controls
  map.on('dragstart', (e) => { if (e.originalEvent) setFollow(false); });
  map.on('wheel', (e) => { if (e.originalEvent) setFollow(false); });
  map.on('touchstart', (e) => { if (e.originalEvent) setFollow(false); });

  function setFollow(on) {
    follow = !!on;
    $('#followBtn').classList.toggle('active', follow);
    if (follow) centerOnVehicle(true);
  }

  function centerOnVehicle(force = false) {
    const st = vehicleAnim.getState();
    if (!st.hasPosition || (!follow && !force)) return;
    const now = performance.now();
    if (!force && now - lastCamTs < 850) return;
    const moved = lastCamPos ? haversineMeters(lastCamPos, st.pos) : Infinity;
    if (!force && moved < 5) return;
    lastCamTs = now;
    lastCamPos = st.pos;
    map.easeTo({
      center: st.pos,
      zoom: Math.max(map.getZoom(), 15.6),
      padding: { top: 100, bottom: getBottomPad(), left: 24, right: 24 },
      duration: force ? 650 : 900,
      easing: (t) => t,
    });
  }

  $('#followBtn').onclick = () => setFollow(!follow);
  $('#recenterBtn').onclick = () => {
    if (follow) return centerOnVehicle(true);
    if (activeCoords && activeCoords.length >= 2) {
      const st = vehicleAnim.getState();
      const pts = st.hasPosition ? [st.pos, ...activeCoords] : activeCoords;
      nav.fitRoute(pts, getBottomPad());
    } else if (vehicleAnim.getState().hasPosition) {
      centerOnVehicle(true);
    }
  };
  $('#zoomInBtn').onclick = () => { setFollow(false); map.zoomIn({ duration: 250 }); };
  $('#zoomOutBtn').onclick = () => { setFollow(false); map.zoomOut({ duration: 250 }); };

  // Realtime subscriptions
  rt.onDispatches((x) => {
    if (x.id !== id) return;
    const firstLoad = !d;
    d = { ...d, ...x };
    if (firstLoad) shareCaller(true);
    draw();
    render();
  });

  rt.onLocations((vid, l) => {
    if (!d || vid !== d.vehicle_id) return;
    if (live && l.timestamp < live.timestamp) return;  // ignore stale timestamp
    live = l;
    const isOff = l.status === 'offline' || l.status === 'gps_denied' || l.status === 'gps_lost';
    vehicleAnim.setOffline(isOff);
    vehicleAnim.push(l.longitude, l.latitude, l.heading, l.speed, l.timestamp);

    if (activeCoords) {
      const proj = projectOnRoute([l.longitude, l.latitude], activeCoords);
      if (proj) {
        nav.updateProgress(proj.progress);
        remainingM = Math.round(proj.remainingM);
      }
    }
    if (follow) centerOnVehicle(false);
    render();
  });

  setInterval(() => { renderStatusBanner(); render(); }, 1000);

  function draw() {
    if (!d) return;
    vehicleAnim.setColor(COLORS[d.vehicle_type] || COLORS.ambulance);
    sceneMarker.setLngLat([d.incident.lng, d.incident.lat]).addTo(map);
    if (d.hospital) hospMarker.setLngLat([d.hospital.lng, d.hospital.lat]).addTo(map);

    const toHosp = d.status === 'en_route_hospital' || (d.status === 'completed' && d.hospital);
    const coords = toHosp ? d.route_hospital : d.route_scene;
    const key = `${toHosp}:${coords?.length}:${coords?.[0]?.[0]}:${coords?.[0]?.[1]}:${coords?.[coords?.length - 1]?.[0]}`;

    if (coords && coords.length >= 2 && key !== routeKey) {
      routeKey = key;
      activeCoords = coords;
      nav.setRoute(coords, toHosp ? '#4da3ff' : '#ff4d5e', 0);
      nav.setSecondaryRoute(!toHosp && d.route_hospital ? d.route_hospital : null, '#4da3ff');
      if (!follow && (!fitted || toHosp)) {
        const pts = userPos ? [userPos, ...coords] : coords;
        nav.fitRoute(pts, getBottomPad());
        fitted = true;
      }
      if (!vehicleAnim.getState().hasPosition) {
        vehicleAnim.push(coords[0][0], coords[0][1], 0, 0, 1);
      }
    }
    if (live && activeCoords) {
      const proj = projectOnRoute([live.longitude, live.latitude], activeCoords);
      if (proj) {
        nav.updateProgress(proj.progress);
        remainingM = Math.round(proj.remainingM);
      }
    }
  }

  function fmtDist(m) {
    if (m == null) return '–';
    return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.max(10, Math.round(m))} m`;
  }

  function renderStatusBanner() {
    const bn = $('#statusBanner');
    if (!d) { bn.className = 'nav-banner hidden'; return; }
    const age = live ? Math.max(0, Math.round((Date.now() - live.timestamp) / 1000)) : null;

    if (!netConnected) {
      bn.className = 'nav-banner err';
      $('#statusIco').textContent = '!';
      $('#statusTitle').textContent = 'Connection lost';
      $('#statusSub').textContent = 'Trying to reconnect to live tracking…';
      return;
    }
    if (!ended(d) && live) {
      if (live.status === 'offline') {
        bn.className = 'nav-banner err';
        $('#statusIco').textContent = '⏸';
        $('#statusTitle').textContent = 'Vehicle went offline';
        $('#statusSub').textContent = `Last position received ${age}s ago`;
        vehicleAnim.setOffline(true);
        return;
      }
      if (live.status === 'gps_denied' || live.status === 'gps_lost') {
        bn.className = 'nav-banner warn';
        $('#statusIco').textContent = '~';
        $('#statusTitle').textContent = 'Driver GPS unavailable';
        $('#statusSub').textContent = `Waiting for signal · last fix ${age}s ago`;
        vehicleAnim.setOffline(true);
        return;
      }
      if (age > 15) {
        bn.className = 'nav-banner warn';
        $('#statusIco').textContent = '~';
        $('#statusTitle').textContent = 'GPS signal delayed';
        $('#statusSub').textContent = `Last update ${age}s ago`;
        return;
      }
    }
    bn.className = 'nav-banner hidden';
    vehicleAnim.setOffline(false);
  }

  function render() {
    renderStatusBanner();
    if (!d) {
      $('#sheet').innerHTML = `
        <div class="big">Looking up ${escapeHtml(id)}…</div>
        <p class="muted" style="margin-top:4px">Waiting for dispatch data. Ensure the link includes a valid dispatch ID.</p>`;
      return;
    }

    const age = live ? Math.max(0, Math.round((Date.now() - live.timestamp) / 1000)) : null;
    const pill = $('#livePill');
    const isOff = live && (live.status === 'offline' || live.status === 'gps_denied' || live.status === 'gps_lost');

    if (ended(d)) {
      pill.className = 'pill';
      pill.innerHTML = `<i></i>${d.status === 'cancelled' ? 'CANCELLED' : 'ENDED'}`;
    } else if (isOff) {
      pill.className = 'pill err';
      pill.innerHTML = `<i></i>${live.status === 'offline' ? 'OFFLINE' : 'NO GPS'}`;
    } else if (live && age < 15) {
      pill.className = 'pill on';
      pill.innerHTML = `<i></i>${live.source === 'gps' ? 'LIVE GPS' : 'LIVE'}`;
    } else {
      pill.className = 'pill warn';
      pill.innerHTML = '<i></i>WAITING GPS';
    }

    const unit = { ambulance: 'Ambulance', fire: 'Fire Engine', police: 'Police' }[d.vehicle_type] || 'Emergency Unit';
    const trackStatus = {
      en_route_scene: 'En route to scene',
      on_scene: 'On scene',
      en_route_hospital: 'En route to hospital',
      completed: d.hospital ? 'Delivered to hospital' : 'Resolved',
      cancelled: 'Cancelled',
    }[d.status] || 'Assigned';

    const title = {
      en_route_scene: `${unit} arriving in <em>${fmtMin(d.eta_s)}</em>`,
      on_scene: `${unit} has <em>arrived</em>`,
      en_route_hospital: `To hospital in <em>${fmtMin(d.eta_s)}</em>`,
      completed: d.hospital ? 'Patient reached the hospital' : 'Emergency resolved',
      cancelled: `Request <em>cancelled</em>`,
    }[d.status] || 'Unit assigned';

    const steps = d.hospital ? ['Assigned', 'On the way', 'Arrived', 'To hospital', 'Done'] : ['Assigned', 'On the way', 'Arrived', 'Done'];
    const idx = { en_route_scene: 1, on_scene: 2, en_route_hospital: 3, completed: steps.length - 1 }[d.status] ?? 0;
    const distDisplay = d.status.startsWith('en_route') ? fmtDist(remainingM ?? d.distance_m) : '–';
    const spdDisplay = live?.speed != null ? `${Math.round(live.speed)} km/h` : '–';

    $('#sub').textContent = `${d.id} · ${TYPE_LABEL[d.incident.type] || d.incident.type}`;
    $('#sheet').innerHTML = `
      <div class="row between">
        <span class="tag ${d.status === 'cancelled' ? '' : d.status === 'completed' ? 'green' : d.status === 'en_route_hospital' ? 'blue' : d.status === 'on_scene' ? 'amber' : 'red'}">${trackStatus}</span>
        <span class="muted" style="font-size:11.5px">${live && !ended(d) ? `Updated ${agoWords(live.timestamp)}` : ''}</span>
      </div>
      <div class="big" style="margin-top:6px">${title}</div>
      ${shareCardHtml()}

      <div class="metrics">
        <div class="metric accent"><b>${d.status.startsWith('en_route') ? fmtMin(d.eta_s) : '–'}</b><span>ETA</span></div>
        <div class="metric"><b>${distDisplay}</b><span>Remaining</span></div>
        <div class="metric"><b>${spdDisplay}</b><span>Speed</span></div>
      </div>

      <div class="steps">
        <span class="bar" style="width:calc(${(idx / (steps.length - 1)) * 100}% - 18px)"></span>
        ${steps.map((s, i) => `<div class="step ${i < idx ? 'done' : i === idx ? 'now' : ''}"><i></i>${s}</div>`).join('')}
      </div>

      <div class="card row">
        <div class="avatar">${ICON[d.vehicle_type] || '🚑'}</div>
        <div style="flex:1;min-width:0">
          <b>${escapeHtml(d.callsign)} <span class="muted" style="font-weight:500;font-size:12px">(${escapeHtml(d.vehicle_id)})</span></b>
          <div class="muted" style="font-size:12.5px">${escapeHtml(d.driver || 'Assigned driver')} · ${unit}</div>
        </div>
        <span class="pill ${isOff ? 'err' : live && age < 15 ? 'on' : 'warn'}"><i></i>${isOff ? 'OFF' : live && age < 15 ? 'LIVE' : 'WAIT'}</span>
      </div>

      <div class="card">
        <dl class="kv">
          <dt>Emergency</dt><dd>${TYPE_LABEL[d.incident.type] || d.incident.type} · Severity ${d.incident.severity}</dd>
          ${d.incident.address ? `<dt>Pickup</dt><dd>${escapeHtml(d.incident.address)}</dd>` : ''}
          ${d.hospital ? `<dt>Hospital</dt><dd>${escapeHtml(d.hospital.name)}</dd>` : ''}
          <dt>Your location</dt><dd>${myLocationWords()}</dd>
        </dl>
      </div>
      ${d.status === 'cancelled' ? `<div class="card"><b>This request was cancelled</b><div class="muted" style="font-size:12.5px">${d.cancelled_by === 'caller' ? 'You cancelled it.' : 'Cancelled by the control room.'}${d.cancel_reason ? ` Reason: ${escapeHtml(d.cancel_reason)}` : ''} If you still need help, call 112 (or 108 for an ambulance).</div></div>` : ''}
      ${d.status === 'en_route_scene' && trackKey ? '<button id="cancelReq" class="cancel-req" type="button">Cancel request (help no longer needed)</button>' : ''}`;
  }

  render();
}

// the caller can call off the emergency until the unit arrives
document.addEventListener('click', async (ev) => {
  if (ev.target.id !== 'cancelReq') return;
  if (!confirm('Cancel this emergency request? Only do this if help is no longer needed.')) return;
  ev.target.disabled = true; ev.target.textContent = 'Cancelling…';
  try {
    const r = await fetch(`/api/dispatches/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: trackKey, reason: 'cancelled by caller' }) });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(b.error || 'Could not cancel');
  } catch (e) { alert(e.message); ev.target.disabled = false; ev.target.textContent = 'Cancel request (help no longer needed)'; }
});

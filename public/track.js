// Caller tracking page: live map of the assigned unit, like a delivery tracking screen.
import { initRealtime } from './rt.js';
import { addBaseMap, toLatLngs, ICON, TYPE_LABEL, fmtMin, escapeHtml } from './map-base.js';

const $ = (s) => document.querySelector(s);
const id = new URLSearchParams(location.search).get('id');

const map = L.map('map', { zoomControl: false }).setView([12.965, 77.605], 13);
addBaseMap(map);

if (!id) {
  // no id: list active dispatches to choose from
  const list = await fetch('/api/dispatches?active=true').then((r) => r.json());
  $('#livePill').className = 'pill'; $('#livePill').innerHTML = '<i></i>PICK ONE';
  $('#sheet').innerHTML = `<div class="big">Active emergencies</div>
    <div class="list">${list.length ? list.map((d) => `<a href="track?id=${d.id}">${ICON[d.vehicle.type]} <b>${d.vehicle.callsign}</b> · ${TYPE_LABEL[d.incident.type]} <span class="muted">(${d.id})</span></a>`).join('') : '<p class="muted" style="margin-top:8px">No active dispatches right now.</p>'}</div>`;
} else {
  start();
}

async function start() {
  const rt = await initRealtime();
  let d = null, live = null, fitted = false, routeKey = '';
  const vehMarker = L.marker([0, 0], { zIndexOffset: 1000 });
  const sceneMarker = L.marker([0, 0], { icon: L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 13], html: '<div class="dest scene">!</div>' }) });
  const hospMarker = L.marker([0, 0], { icon: L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 13], html: '<div class="dest hosp">H</div>' }) });
  let routeLine = null;
  // smooth marker movement between GPS points
  let from = null, to = null, t0 = 0;
  (function animate() {
    if (from && to) {
      const k = Math.min(1, (performance.now() - t0) / 1000);
      vehMarker.setLatLng([from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k]);
    }
    requestAnimationFrame(animate);
  })();

  rt.onDispatches((x) => { if (x.id === id) { d = { ...d, ...x }; draw(); render(); } });
  rt.onLocations((vid, l) => {
    if (!d || vid !== d.vehicle_id) return;
    live = l;
    const cur = vehMarker.getLatLng();
    from = map.hasLayer(vehMarker) ? [cur.lat, cur.lng] : [l.lat, l.lng];
    to = [l.lat, l.lng]; t0 = performance.now();
    if (!map.hasLayer(vehMarker)) vehMarker.setLatLng(to).addTo(map);
    render();
  });
  setInterval(render, 1000);   // keeps "updated Xs ago" fresh

  function draw() {
    if (!d) return;
    vehMarker.setIcon(L.divIcon({ className: '', iconSize: [40, 40], iconAnchor: [20, 20], html: `<div class="veh">${ICON[d.vehicle_type] || '🚑'}</div>` }));
    sceneMarker.setLatLng([d.incident.lat, d.incident.lng]).addTo(map);
    if (d.hospital) hospMarker.setLatLng([d.hospital.lat, d.hospital.lng]).addTo(map);
    const toHosp = d.status === 'en_route_hospital' || (d.status === 'completed' && d.hospital);
    const coords = toHosp ? d.route_hospital : d.route_scene;
    const key = `${toHosp}:${coords?.length}:${coords?.[0]}`;
    if (coords && key !== routeKey) {
      routeKey = key;
      if (routeLine) map.removeLayer(routeLine);
      routeLine = L.polyline(toLatLngs(coords), { color: toHosp ? '#4da3ff' : '#ff4d5e', weight: 6, opacity: .9 }).addTo(map);
      if (!fitted || toHosp) { map.fitBounds(routeLine.getBounds().pad(0.25)); fitted = true; }
    }
    if (!map.hasLayer(vehMarker) && coords) vehMarker.setLatLng(toLatLngs(coords)[0]).addTo(map);
  }

  function render() {
    if (!d) { $('#sheet').innerHTML = `<div class="big">Looking up ${escapeHtml(id)}…</div><p class="muted">If this takes long, the dispatch may have ended.</p>`; return; }
    const age = live ? Math.round((Date.now() - live.ts) / 1000) : null;
    const pill = $('#livePill');
    if (d.status === 'completed') { pill.className = 'pill'; pill.innerHTML = '<i></i>ENDED'; }
    else if (live && age < 20) { pill.className = 'pill on'; pill.innerHTML = `<i></i>${live.source === 'gps' ? 'LIVE GPS' : 'LIVE'}`; }
    else { pill.className = 'pill warn'; pill.innerHTML = '<i></i>WAITING FOR GPS'; }

    const unit = { ambulance: 'Ambulance', fire: 'Fire engine', police: 'Police' }[d.vehicle_type] || 'Unit';
    const title = {
      en_route_scene: `${unit} arriving in <em>${fmtMin(d.eta_s)}</em>`,
      on_scene: `${unit} has <em>arrived</em>`,
      en_route_hospital: `Reaching hospital in <em>${fmtMin(d.eta_s)}</em>`,
      completed: d.hospital ? 'Patient reached the hospital' : 'Emergency resolved',
    }[d.status] || 'Unit assigned';
    const steps = d.hospital ? ['Assigned', 'On the way', 'Arrived', 'To hospital', 'Done'] : ['Assigned', 'On the way', 'Arrived', 'Done'];
    const idx = { en_route_scene: 1, on_scene: 2, en_route_hospital: 3, completed: steps.length - 1 }[d.status] ?? 0;
    $('#sub').textContent = `${d.id} · ${TYPE_LABEL[d.incident.type] || d.incident.type}`;
    $('#sheet').innerHTML = `
      <div class="big">${title}</div>
      <div class="muted">${d.status === 'en_route_scene' && d.distance_m ? `${(d.distance_m / 1000).toFixed(1)} km away · ` : ''}${age != null && d.status !== 'completed' ? `updated ${age}s ago` : ''}</div>
      <div class="steps"><span class="bar" style="width:calc(${(idx / (steps.length - 1)) * 100}% - 18px)"></span>
        ${steps.map((s, i) => `<div class="step ${i < idx ? 'done' : i === idx ? 'now' : ''}"><i></i>${s}</div>`).join('')}</div>
      <div class="card row">
        <div class="avatar">${ICON[d.vehicle_type] || '🚑'}</div>
        <div style="flex:1"><b>${escapeHtml(d.callsign)}</b><div class="muted" style="font-size:13px">${escapeHtml(d.driver || 'Driver')} · ${unit}</div></div>
        ${live?.speed ? `<div style="text-align:right"><b>${Math.round(live.speed)}</b><div class="muted" style="font-size:11px">km/h</div></div>` : ''}
      </div>
      <div class="card"><dl class="kv">
        <dt>Emergency</dt><dd>${TYPE_LABEL[d.incident.type] || d.incident.type} · severity ${d.incident.severity}</dd>
        ${d.incident.address ? `<dt>Location</dt><dd>${escapeHtml(d.incident.address)}</dd>` : ''}
        ${d.hospital ? `<dt>Hospital</dt><dd>${escapeHtml(d.hospital.name)}</dd>` : ''}
      </dl></div>`;
  }
  render();
}

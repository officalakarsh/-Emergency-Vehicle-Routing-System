// EVRS front end: Leaflet map, dispatch form, live route animation.
(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const ICON = { ambulance: '🚑', fire: '🚒', police: '🚓' };
  const TYPE_LABEL = { cardiac: 'Cardiac', trauma: 'Trauma', accident: 'Accident', medical: 'Medical', burns: 'Burns', fire: 'Fire', crime: 'Crime' };
  const SCENARIOS = [
    { lat: 12.9600, lng: 77.6200, type: 'cardiac', sev: 5, address: 'Ejipura Main Road' },
    { lat: 12.9170, lng: 77.6230, type: 'accident', sev: 4, address: 'Silk Board Junction' },
    { lat: 13.0285, lng: 77.5410, type: 'fire', sev: 4, address: 'Yeshwanthpur Industrial Area' },
  ];

  const state = { type: 'cardiac', sev: 4, pin: null, vehicles: {}, hospitals: {}, dispatches: {}, history: [] };

  // ---------------- map ----------------
  const map = L.map('map', { zoomControl: false }).setView([12.965, 77.605], 12.5);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  // ---- base map: tries each provider in order, switches automatically if tiles fail ----
  // Optional: paste a free MapTiler key (https://cloud.maptiler.com) to use it first.
  const MAPTILER_KEY = '';
  const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  const PROVIDERS = [
    MAPTILER_KEY && { url: `https://api.maptiler.com/maps/streets-v2-dark/{z}/{x}/{y}.png?key=${MAPTILER_KEY}`, attr: '&copy; MapTiler ' + OSM_ATTR, dark: false },
    { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: OSM_ATTR, dark: true },
    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', attr: 'Tiles &copy; Esri', dark: true },
    { url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', attr: OSM_ATTR + ', HOT', dark: true },
  ].filter(Boolean);
  let providerIdx = 0, baseLayer = null;
  function useProvider(i) {
    if (baseLayer) map.removeLayer(baseLayer);
    const p = PROVIDERS[i];
    let errors = 0, loaded = 0;
    baseLayer = L.tileLayer(p.url, { maxZoom: 19, className: p.dark ? 'dark-tiles' : '', attribution: `${p.attr} · Routing: OSRM` });
    baseLayer.on('tileload', () => { loaded++; });
    baseLayer.on('tileerror', () => {
      errors++;
      if (errors >= 4 && loaded < errors && providerIdx < PROVIDERS.length - 1) {
        providerIdx++; console.warn('Map tiles failing, switching provider to', PROVIDERS[providerIdx].url);
        useProvider(providerIdx);
      }
    });
    baseLayer.addTo(map).bringToBack();
  }
  useProvider(0);

  const vehicleIcon = (v, moving) => L.divIcon({
    className: '', iconSize: [30, 30], iconAnchor: [15, 15],
    html: `<div class="mk ${v.type} ${v.status !== 'available' && !moving ? 'busy' : ''} ${moving ? 'moving' : ''}" style="width:30px;height:30px">${ICON[v.type]}</div>`,
  });
  const hospitalIcon = (h) => L.divIcon({ className: '', iconSize: [28, 28], iconAnchor: [14, 14], html: `<div class="mk-h ${h.free_beds <= 0 ? 'full' : ''}">H</div>` });
  const stationIcon = L.divIcon({ className: '', iconSize: [12, 12], iconAnchor: [6, 6], html: '<div class="mk-s"></div>' });
  const incidentIcon = (resolved) => L.divIcon({ className: '', iconSize: [22, 22], iconAnchor: [11, 11], html: `<div class="incident-pin ${resolved ? 'resolved' : ''}"></div>` });

  let pinMarker = null;

  // ---------------- data sync ----------------
  async function api(path, opts = {}) {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return body;
  }

  function updateHospital(h) {
    const popup = `<b>${h.name}</b><br>Free beds: <b>${h.free_beds}</b><br><span style="color:#8a97ad">${h.speciality.join(' · ')}</span>`;
    if (!state.hospitals[h.id]) state.hospitals[h.id] = { marker: L.marker([h.lat, h.lng], { icon: hospitalIcon(h) }).addTo(map) };
    state.hospitals[h.id].data = h;
    state.hospitals[h.id].marker.setIcon(hospitalIcon(h)).bindPopup(popup);
  }

  async function refreshState(first = false) {
    const s = await api('/api/state');
    if (first) {
      s.stations.forEach((st) => L.marker([st.lat, st.lng], { icon: stationIcon, zIndexOffset: -500 }).bindPopup(`<b>${st.name}</b><br><span style="color:#8a97ad">${st.type} station</span>`).addTo(map));
    }
    s.hospitals.forEach(updateHospital);
    s.vehicles.forEach((v) => {
      let rec = state.vehicles[v.id];
      if (!rec) rec = state.vehicles[v.id] = { marker: L.marker([v.lat, v.lng], { icon: vehicleIcon(v) }).addTo(map) };
      rec.data = v;
      if (!rec.moving) rec.marker.setLatLng([v.lat, v.lng]).setIcon(vehicleIcon(v));
      rec.marker.bindPopup(`<b>${v.callsign}</b><br>${v.type} · <b>${v.status}</b>`);
    });
    renderKpis();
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

  // ---------------- form ----------------
  function setPin(lat, lng, address) {
    state.pin = { lat, lng, address: address || null };
    if (pinMarker) pinMarker.setLatLng([lat, lng]); else pinMarker = L.marker([lat, lng], { icon: incidentIcon(false), zIndexOffset: 900 }).addTo(map);
    $('#pinInfo').classList.remove('muted');
    $('#pinInfo').innerHTML = `${address ? escapeHtml(address) + '<br>' : ''}<b>${lat.toFixed(5)}, ${lng.toFixed(5)}</b>`;
    $('#dispatchBtn').disabled = false;
  }
  map.on('click', (e) => setPin(e.latlng.lat, e.latlng.lng));

  $$('#types .chip').forEach((b) => b.addEventListener('click', () => {
    $$('#types .chip').forEach((x) => x.classList.remove('active'));
    b.classList.add('active'); state.type = b.dataset.type;
  }));
  $$('#sev button').forEach((b) => b.addEventListener('click', () => {
    $$('#sev button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active'); state.sev = +b.dataset.sev;
  }));

  async function search() {
    const q = $('#addr').value.trim();
    const box = $('#addrResults');
    if (q.length < 3) return;
    box.innerHTML = '<li class="muted">Searching…</li>'; box.classList.add('open');
    try {
      const { results } = await api(`/api/geocode?q=${encodeURIComponent(q)}`);
      box.innerHTML = results.length ? '' : '<li class="muted">No match in the city. Try clicking the map.</li>';
      results.forEach((r) => {
        const li = document.createElement('li');
        li.textContent = r.name;
        li.onclick = () => { setPin(r.lat, r.lng, r.name.split(',').slice(0, 2).join(',')); map.flyTo([r.lat, r.lng], 15); box.classList.remove('open'); };
        box.appendChild(li);
      });
    } catch (e) { box.innerHTML = `<li class="muted">Search unavailable. Click the map instead.</li>`; }
  }
  $('#addrBtn').onclick = search;
  $('#addr').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
  document.addEventListener('click', (e) => { if (!e.target.closest('.search')) $('#addrResults').classList.remove('open'); });

  $$('.scenarios button').forEach((b) => b.addEventListener('click', () => {
    const s = SCENARIOS[+b.dataset.scn];
    $$('#types .chip').forEach((x) => x.classList.toggle('active', x.dataset.type === s.type)); state.type = s.type;
    $$('#sev button').forEach((x) => x.classList.toggle('active', +x.dataset.sev === s.sev)); state.sev = s.sev;
    setPin(s.lat, s.lng, s.address);
    doDispatch();
  }));

  $('#dispatchBtn').onclick = doDispatch;

  async function doDispatch() {
    if (!state.pin) return;
    const btn = $('#dispatchBtn');
    btn.classList.add('loading'); btn.disabled = true;
    btn.querySelector('.label').textContent = 'Computing road ETAs…';
    const pin = state.pin;
    try {
      const d = await api('/api/dispatch', { method: 'POST', body: JSON.stringify({ lat: pin.lat, lng: pin.lng, type: state.type, severity: state.sev, address: pin.address }) });
      // hand the pulsing pin over to this dispatch, ready for the next incident
      if (pinMarker) { map.removeLayer(pinMarker); pinMarker = null; }
      state.pin = null;
      $('#pinInfo').classList.add('muted'); $('#pinInfo').textContent = 'No location yet: click anywhere on the map.';
      startDispatch(d);
    } catch (e) {
      toast(e.message); log(e.message, 'err');
      btn.disabled = false;
    } finally {
      btn.classList.remove('loading');
      btn.querySelector('.label').textContent = 'Dispatch nearest-by-ETA unit';
      if (!state.pin) btn.disabled = true;
    }
  }

  // ---------------- dispatch lifecycle + animation ----------------
  function prepLeg(leg) {
    const pts = leg.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + map.distance(pts[i - 1], pts[i]));
    return { pts, cum, total: cum[cum.length - 1] || 1, eta: leg.eta_s, progress: 0 };
  }
  function along(leg, p) {
    const target = p * leg.total;
    let i = leg.cum.findIndex((c) => c >= target);
    if (i <= 0) return leg.pts[0];
    const seg = leg.cum[i] - leg.cum[i - 1] || 1;
    const t = (target - leg.cum[i - 1]) / seg;
    const [a, b] = [leg.pts[i - 1], leg.pts[i]];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }

  function startDispatch(d) {
    const rec = state.vehicles[d.vehicle.id];
    rec.moving = true;
    rec.data.status = 'dispatched';
    rec.marker.setIcon(vehicleIcon(rec.data, true));
    if (d.hospital && state.hospitals[d.hospital.id]) {
      updateHospital({ ...state.hospitals[d.hospital.id].data, free_beds: d.hospital.free_beds });
    }

    const incidentMarker = L.marker([d.incident.lat, d.incident.lng], { icon: incidentIcon(false), zIndexOffset: 800 })
      .bindPopup(`<b>${TYPE_LABEL[d.incident.type]}</b> · severity ${d.incident.severity}<br>${escapeHtml(d.incident.address || '')}`).addTo(map);
    const sceneLine = L.polyline(d.toScene.geometry.coordinates.map(([x, y]) => [y, x]), { color: '#ff4d5e', weight: 5, opacity: .9 }).addTo(map);
    const hospLine = d.toHospital ? L.polyline(d.toHospital.geometry.coordinates.map(([x, y]) => [y, x]), { color: '#4da3ff', weight: 4, opacity: .55, dashArray: '8 8' }).addTo(map) : null;
    map.flyToBounds(L.featureGroup([sceneLine, ...(hospLine ? [hospLine] : [])]).getBounds().pad(0.25), { duration: 0.8 });

    const entry = {
      d, rec, incidentMarker, sceneLine, hospLine,
      legs: { scene: prepLeg(d.toScene), hosp: d.toHospital ? prepLeg(d.toHospital) : null },
      phase: 'scene', pauseLeft: 0, el: renderCard(d),
    };
    state.dispatches[d.id] = entry;
    state.history.push(d.toScene.eta_s);
    log(`<b>${d.vehicle.callsign}</b> → ${TYPE_LABEL[d.incident.type]} (sev ${d.incident.severity}), ETA ${fmtMin(d.toScene.eta_s)}${d.hospital ? `, then ${d.hospital.name}` : ''}`, 'ok');
    if (d.fastestBeatNearest) log(`Nearest unit ${d.nearestByDistance} was <b>not</b> the fastest by road`, 'warn');
    if (d.routing === 'fallback') log('Routing service unreachable: using estimated ETAs', 'warn');
    renderKpis();
  }

  function renderCard(d) {
    const el = document.createElement('div');
    el.className = 'disp';
    el.innerHTML = `
      <div class="disp-head"><b>${ICON[d.vehicle.type]} ${d.vehicle.callsign}</b><span class="tag scene" data-k="phase">En route</span>
        <span class="tag src">${d.routing === 'osrm' ? 'OSRM road ETA' : 'Estimated'}</span></div>
      <div class="eta" data-k="eta">--:--<small>to scene</small></div>
      <div class="bar" data-k="barwrap"><i data-k="bar"></i></div>
      <dl class="rows">
        <dt>Incident</dt><dd>${TYPE_LABEL[d.incident.type]} · severity ${d.incident.severity}</dd>
        <dt>Distance</dt><dd>${(d.toScene.distance_m / 1000).toFixed(1)} km to scene</dd>
        ${d.hospital ? `<dt>Hospital</dt><dd>${d.hospital.name}</dd><dt>Beds left</dt><dd>${d.hospital.free_beds}</dd>` : ''}
      </dl>
      ${d.fastestBeatNearest ? `<div class="insight">✓ Beat nearest unit ${d.nearestByDistance} on real road time</div>` : ''}
      <button class="why">Why this unit and hospital?</button>`;
    el.querySelector('.why').onclick = () => openModal(d);
    $('#active').prepend(el);
    return el;
  }

  let last = performance.now();
  function tick(now) {
    const dt = Math.min(100, now - last); last = now;
    const speed = +$('#speed').value;
    for (const e of Object.values(state.dispatches)) {
      if (e.phase === 'done') continue;
      const q = (k) => e.el.querySelector(`[data-k="${k}"]`);
      if (e.phase === 'onscene') {
        e.pauseLeft -= dt;
        if (e.pauseLeft <= 0) {
          e.phase = 'hosp';
          q('phase').className = 'tag hosp'; q('phase').textContent = 'To hospital';
          q('barwrap').classList.add('hosp');
          e.sceneLine.setStyle({ opacity: .25 });
          e.hospLine.setStyle({ opacity: .95, dashArray: null, weight: 5 });
          log(`${e.d.vehicle.callsign} leaving scene for ${e.d.hospital.name}`);
        }
        continue;
      }
      const leg = e.legs[e.phase];
      const legMs = Math.max(5000, (leg.eta * 1000) / speed);
      leg.progress = Math.min(1, leg.progress + dt / legMs);
      e.rec.marker.setLatLng(along(leg, leg.progress));
      q('eta').innerHTML = `${fmtClock(leg.eta * (1 - leg.progress))}<small>${e.phase === 'scene' ? 'to scene' : 'to hospital'}</small>`;
      q('bar').style.width = `${leg.progress * 100}%`;
      if (leg.progress >= 1) {
        if (e.phase === 'scene' && e.legs.hosp) {
          e.phase = 'onscene'; e.pauseLeft = 2500;
          q('phase').className = 'tag onscene'; q('phase').textContent = 'On scene';
          log(`${e.d.vehicle.callsign} arrived on scene`, 'ok');
        } else finish(e);
      }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  async function finish(e) {
    e.phase = 'done';
    const q = (k) => e.el.querySelector(`[data-k="${k}"]`);
    q('phase').className = 'tag done'; q('phase').textContent = 'Completed';
    q('eta').innerHTML = `00:00<small>${e.d.hospital ? 'patient delivered' : 'on scene, resolved'}</small>`;
    e.incidentMarker.setIcon(incidentIcon(true));
    log(`${e.d.vehicle.callsign} ${e.d.hospital ? `delivered patient to ${e.d.hospital.name}` : 'resolved incident'}; unit available again`, 'ok');
    try { await api(`/api/dispatches/${e.d.id}/complete`, { method: 'POST' }); } catch (err) { log(err.message, 'err'); }
    e.rec.moving = false;
    await refreshState().catch(() => {});
    setTimeout(() => {
      [e.sceneLine, e.hospLine, e.incidentMarker].forEach((l) => l && map.removeLayer(l));
      e.el.style.transition = 'opacity .5s'; e.el.style.opacity = '0';
      setTimeout(() => { e.el.remove(); delete state.dispatches[e.d.id]; renderKpis(); }, 500);
    }, 6000);
  }

  // ---------------- "why" modal ----------------
  function openModal(d) {
    const vRows = d.candidates.map((c, i) => `
      <tr class="${i === 0 ? 'win' : ''}"><td>${c.callsign}${i === 0 ? '<span class="badge g">CHOSEN</span>' : ''}${c.callsign === d.nearestByDistance ? '<span class="badge a">NEAREST</span>' : ''}</td>
      <td class="num">${(c.straight_m / 1000).toFixed(2)} km</td><td class="num">${(c.road_m / 1000).toFixed(2)} km</td><td class="num">${fmtMin(c.eta_s)}</td></tr>`).join('');
    const hRows = d.hospitalCandidates.map((h, i) => `
      <tr class="${i === 0 ? 'win' : ''}"><td>${h.name}${i === 0 ? '<span class="badge g">CHOSEN</span>' : ''}</td><td class="num">${h.free_beds}</td><td class="num">${fmtMin(h.eta_s)}</td></tr>`).join('');
    $('#modalBody').innerHTML = `
      <h2>Dispatch decision · ${d.vehicle.callsign}</h2>
      <p class="muted">${TYPE_LABEL[d.incident.type]}, severity ${d.incident.severity}. ${d.routing === 'osrm' ? 'ETAs are real road travel times from OSRM.' : 'Routing service was unreachable, so ETAs are estimates (straight line × 1.35 at 30 km/h).'}</p>
      <h3>Unit candidates (5 nearest available, ranked by road ETA)</h3>
      <table><tr><th>Unit</th><th class="num">Straight line</th><th class="num">By road</th><th class="num">Road ETA</th></tr>${vRows}</table>
      ${d.fastestBeatNearest ? `<p class="insight">The nearest unit by distance (${d.nearestByDistance}) would have arrived later. Routing by real road time saved time.</p>` : ''}
      ${d.hospital ? `<h3>Hospital candidates (free beds, needed speciality, ranked by ETA from scene)</h3>
      <table><tr><th>Hospital</th><th class="num">Free beds</th><th class="num">ETA</th></tr>${hRows}</table>` : ''}`;
    $('#modal').classList.remove('hidden');
  }
  $('#modalClose').onclick = () => $('#modal').classList.add('hidden');
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('#modal').classList.add('hidden'); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#modal').classList.add('hidden'); });

  // ---------------- misc ----------------
  $('#resetBtn').onclick = async () => { await api('/api/reset', { method: 'POST' }); location.reload(); };

  function log(html, cls = '') {
    const li = document.createElement('li');
    li.innerHTML = `<time>${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time><span class="${cls}">${html}</span>`;
    $('#log').prepend(li);
  }
  let toastTimer;
  function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3500); }
  function fmtMin(s) { return s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.max(1, Math.round(s / 60))} min`; }
  function fmtClock(s) { s = Math.max(0, Math.round(s)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  refreshState(true).then(() => {
    log(`System online: ${Object.keys(state.vehicles).length} units, ${Object.keys(state.hospitals).length} hospitals loaded`, 'ok');
    // open http://localhost:3000/#scenario=1 to auto-run a demo scenario
    const m = location.hash.match(/scenario=(\d)/);
    if (m) document.querySelector(`.scenarios button[data-scn="${m[1]}"]`)?.click();
  }).catch((e) => toast('Cannot reach server: ' + e.message));
})();

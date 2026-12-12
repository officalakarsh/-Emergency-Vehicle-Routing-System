// Control-room features on top of the 3D dashboard (studio.js):
//   - authorised dispatcher sign-in
//   - suggestions: best units + suitable hospitals (contact, ETA, readiness) before dispatching
//   - traffic intelligence: congestion layer, reroute around new jams, "report jam ahead"
//   - green corridor: junctions on the route turn green as the unit approaches
//   - hospital coordination: pre-alert + acknowledgement shown on each trip
//   - citizen SOS reports picked up automatically
//   - the 7-step workflow shown on every trip card
// studio.js calls the hooks returned by initOps(); everything else lives here.

import { t as tr, applyI18n, onLangChange } from './i18n.js';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mins = (s) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.max(1, Math.round(s / 60))} min`);
const TOKEN_KEY = 'evrs.dispatcherToken';
export const authHeaders = () => { const t = localStorage.getItem(TOKEN_KEY); return t ? { 'X-Dispatcher-Token': t } : {}; };

const STEPS = [
  ['reported', 'Reported'], ['assigned', 'Unit assigned'], ['route', 'Best route'], ['tracking', 'Live tracking'],
  ['traffic', 'Traffic intelligence'], ['hospital', 'Hospital coordinated'], ['completed', 'Completed'],
];
const HOSP_WORD = { pre_alerted: 'PRE-ALERTED', acknowledged: 'ACKNOWLEDGED', ready: 'BAY READY', diverting: 'DIVERTING', patient_delivered: 'DELIVERED', cancelled: 'ALERT CANCELLED' };

export function initOps(ctx) {
  const { map, state, $, log, toast } = ctx;
  const api = (path, opts = {}) => fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(opts.headers || {}) } })
    .then(async (r) => { const b = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(b.error || `Request failed (${r.status})`), { status: r.status }); return b; });

  // ================= dispatcher sign-in =================
  const top = document.querySelector('.console .top');
  const who = document.createElement('button');
  who.className = 'who'; who.type = 'button'; who.title = 'Signed-in dispatcher (click to sign out)';
  top.insertBefore(who, top.querySelector('#themeBtn'));
  const gate = document.createElement('div');
  gate.className = 'gate hidden';
  gate.innerHTML = `<form class="gate-card" autocomplete="off">
      <div class="gate-mark" aria-hidden="true"></div>
      <h2 data-i18n="gate.title">Dispatcher sign-in</h2>
      <p class="muted" data-i18n="gate.desc">Only authorised control-room staff can dispatch units.</p>
      <label><span data-i18n="gate.name">Your name</span><input name="name" required maxlength="40" placeholder="e.g. Control Room 1" /></label>
      <label><span data-i18n="gate.pin">PIN</span><input name="pin" required inputmode="numeric" type="password" placeholder="••••" /></label>
      <div class="gate-err" role="alert"></div>
      <button class="primary" type="submit" data-i18n="gate.signin">Sign in</button>
      <p class="gate-hint muted"></p>
    </form>`;
  document.body.appendChild(gate);
  applyI18n(gate);
  let whoName = null;
  const setWho = (name) => { whoName = name; who.textContent = name ? name : tr('gate.signin'); who.classList.toggle('on', !!name); };
  onLangChange(() => setWho(whoName));
  async function checkLogin() {
    const s = await api('/api/login').catch(() => ({}));
    gate.querySelector('.gate-hint').textContent = s.demoPin ? `Demo PIN: ${s.demoPin}` : '';
    if (s.name) { setWho(s.name); return; }
    localStorage.removeItem(TOKEN_KEY); setWho(null);
    gate.classList.remove('hidden');
    setTimeout(() => gate.querySelector('input[name=name]').focus(), 50);
  }
  gate.querySelector('form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    try {
      const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ name: f.get('name'), pin: f.get('pin') }) });
      localStorage.setItem(TOKEN_KEY, r.token); setWho(r.name);
      gate.classList.add('hidden');
      log(`Dispatcher <b>${esc(r.name)}</b> signed in`, 'ok');
    } catch (e) { gate.querySelector('.gate-err').textContent = e.message; }
  });
  who.onclick = () => { localStorage.removeItem(TOKEN_KEY); checkLogin(); };
  checkLogin();

  // ================= extra links =================
  const links = document.querySelector('.activity .links');
  if (links) {
    const add = (href, text) => { const a = document.createElement('a'); a.href = href; a.target = '_blank'; a.textContent = text; links.insertBefore(a, links.querySelector('#resetBtn')); };
    add('/hospital', 'Hospital desk ↗'); add('/traffic', 'Traffic room ↗'); add('/history', 'History ↗'); add('/sos', 'Citizen SOS ↗');
  }

  // ================= suggestions (units + hospitals) =================
  const box = document.createElement('div');
  box.id = 'suggest'; box.className = 'suggest';
  $('#dispatchBtn').before(box);
  const sel = { vehicle_id: null, hospital_id: null, data: null, auto: true };
  let sugSeq = 0, sugTimer;
  function refreshSuggest() {
    clearTimeout(sugTimer);
    if (!state.pin) { box.innerHTML = ''; sel.data = null; return; }
    sugTimer = setTimeout(async () => {
      const seq = ++sugSeq, p = state.pin;
      box.innerHTML = '<div class="sg-load muted">Finding the best unit and hospital…</div>';
      try {
        const s = await api(`/api/suggest?lat=${p.lat}&lng=${p.lng}&type=${state.type}`);
        if (seq !== sugSeq) return;
        sel.data = s; sel.vehicle_id = s.units[0]?.vehicle_id || null; sel.hospital_id = s.hospitals[0]?.id || null; sel.auto = true;
        renderSuggest();
      } catch (e) { if (seq === sugSeq) box.innerHTML = `<div class="sg-load err">${esc(e.message)}</div>`; }
    }, 250);
  }
  function renderSuggest() {
    const s = sel.data; if (!s) return;
    const units = s.units.map((u, i) => `<button type="button" class="sg-row ${u.vehicle_id === sel.vehicle_id ? 'on' : ''}" data-v="${esc(u.vehicle_id)}">
        <b>${esc(u.callsign)}</b><span class="muted">${esc(u.driver || '')}</span><em>${mins(u.eta_s)}</em>${i === 0 ? '<small class="tag g">FASTEST</small>' : ''}</button>`).join('')
      || `<div class="sg-load err">No ${esc(s.vehicle_type)} units free</div>`;
    const hosp = s.hospitals.map((h, i) => {
      const r = h.readiness;
      const ready = r ? `<span class="rd ${r.er_status}">ER ${esc(r.er_status.toUpperCase())}</span> · ICU ${r.icu_free}` : '<span class="rd unk">Not connected · call to confirm</span>';
      return `<button type="button" class="sg-row hs ${h.id === sel.hospital_id ? 'on' : ''}" data-h="${esc(h.id)}">
        <b>${esc(h.name)}</b><em>${mins(h.eta_s)}</em>
        <span class="sg-meta">${h.free_beds} beds · ${h.match ? `<span class="ok">✓ ${esc(s.speciality)}</span>` : '<span class="warn">no ' + esc(s.speciality) + ' specialist</span>'} · ${ready}</span>
        <span class="sg-meta"><a href="tel:${esc(h.phone.replace(/\s/g, ''))}" title="${esc(h.phone_note || '')}">${esc(h.phone)}</a>${h.phone_note ? ` <i class="muted">(${esc(h.phone_note)})</i>` : ''}${i === 0 ? ' <small class="tag g">BEST MATCH</small>' : ''}</span></button>`;
    }).join('');
    box.innerHTML = `<div class="sg-h">Assign unit <span class="muted">· by road ETA</span></div>${units}
      ${s.speciality ? `<div class="sg-h">Hospital <span class="muted">· speciality, beds, ETA from scene</span></div>${hosp || '<div class="sg-load err">No hospital with free beds</div>'}` : ''}`;
    const v = s.units.find((u) => u.vehicle_id === sel.vehicle_id);
    $('#dispatchBtn .label').textContent = v ? (sel.auto ? `Dispatch ${v.callsign} (fastest)` : `Dispatch ${v.callsign}`) : 'Dispatch fastest unit';
  }
  box.addEventListener('click', (ev) => {
    if (ev.target.closest('a')) return;
    const r = ev.target.closest('.sg-row'); if (!r) return;
    if (r.dataset.v) { sel.vehicle_id = r.dataset.v; sel.auto = r.dataset.v === sel.data.units[0]?.vehicle_id; }
    if (r.dataset.h) sel.hospital_id = r.dataset.h;
    renderSuggest();
  });
  document.querySelectorAll('#types button').forEach((b) => b.addEventListener('click', () => setTimeout(refreshSuggest, 0)));
  const selection = () => (sel.data ? { vehicle_id: sel.auto ? undefined : sel.vehicle_id, hospital_id: sel.data.hospitals[0]?.id === sel.hospital_id ? undefined : sel.hospital_id } : {});

  // ================= traffic layer =================
  let spots = [], showTraffic = true;
  const ring = (lng, lat, r, n = 40) => {
    const k = Math.PI / 180, dLat = r / 111320, dLng = r / (111320 * Math.cos(lat * k)), c = [];
    for (let i = 0; i <= n; i++) { const a = (i / n) * 2 * Math.PI; c.push([lng + dLng * Math.cos(a), lat + dLat * Math.sin(a)]); }
    return { type: 'Polygon', coordinates: [c] };
  };
  const trafficFC = () => ({ type: 'FeatureCollection', features: spots.filter((s) => s.state !== 'free').map((s) => ({ type: 'Feature', geometry: ring(s.lng, s.lat, s.radius_m), properties: { state: s.state, name: s.name } })) });
  function decorate() {
    if (map.getSource('ops-traffic')) return;
    const before = map.getLayer('evrs-stations') ? 'evrs-stations' : undefined;
    map.addSource('ops-traffic', { type: 'geojson', data: trafficFC() });
    map.addLayer({ id: 'ops-traffic', type: 'fill', source: 'ops-traffic', layout: { visibility: showTraffic ? 'visible' : 'none' },
      paint: { 'fill-color': ['match', ['get', 'state'], 'heavy', '#ff4d5e', '#ffb020'], 'fill-opacity': ['match', ['get', 'state'], 'heavy', 0.28, 0.18] } }, before);
    map.addLayer({ id: 'ops-traffic-edge', type: 'line', source: 'ops-traffic', layout: { visibility: showTraffic ? 'visible' : 'none' },
      paint: { 'line-color': ['match', ['get', 'state'], 'heavy', '#ff4d5e', '#ffb020'], 'line-width': 1.2, 'line-dasharray': [2, 2], 'line-opacity': 0.8 } }, before);
  }
  async function loadTraffic() {
    try {
      const t = await api('/api/traffic');
      spots = t.spots;
      const s = map.getSource('ops-traffic'); if (s) s.setData(trafficFC());
      const heavy = spots.filter((x) => x.state === 'heavy').length, mod = spots.filter((x) => x.state === 'moderate').length;
      tBtn.title = `Traffic (simulated model): ${heavy} heavy, ${mod} moderate`;
    } catch {}
  }
  const tBtn = document.createElement('button');
  tBtn.className = 'txt on'; tBtn.textContent = 'TRF'; tBtn.title = 'Traffic layer';
  document.querySelector('.controls').appendChild(document.createElement('hr'));
  document.querySelector('.controls').appendChild(tBtn);
  tBtn.onclick = () => {
    showTraffic = !showTraffic; tBtn.classList.toggle('on', showTraffic);
    ['ops-traffic', 'ops-traffic-edge'].forEach((l) => map.getLayer(l) && map.setLayoutProperty(l, 'visibility', showTraffic ? 'visible' : 'none'));
  };
  const legend = document.querySelector('.legend');
  if (legend) legend.insertAdjacentHTML('beforeend', '<span><i class="sq" style="--c:#ffb020"></i><span data-i18n="legend.cong">Congestion</span></span><span><i class="sig-dot"></i><span data-i18n="legend.sig">Signal · green = priority</span></span>');
  if (legend) applyI18n(legend);
  map.on('style.load', () => { try { decorate(); } catch {} });
  if (map.style && map.style._loaded) try { decorate(); } catch {}
  loadTraffic(); setInterval(loadTraffic, 20000);

  // ================= per-trip: workflow, corridor, reroute, hospital =================
  const legKey = (phase) => (phase === 'hosp' ? 'toHospital' : 'toScene');
  function setStep(e, key) {
    e.ops.steps.add(key);
    e.el.querySelectorAll('.wf i').forEach((i) => i.classList.toggle('on', e.ops.steps.has(i.dataset.s)));
  }
  function buildCorridor(e, phase) {
    (e.ops.sig[phase] || []).forEach((j) => j.marker.remove());
    const leg = e.d[legKey(phase)];
    e.ops.sig[phase] = (leg?.corridor || []).map((j) => {
      const el = document.createElement('div');
      el.className = `sig ${phase === (e.phase === 'hosp' ? 'hosp' : 'scene') ? '' : 'later'}`;
      el.title = j.name;
      const marker = new maplibregl.Marker({ element: el }).setLngLat([j.lng, j.lat])
        .setPopup(new maplibregl.Popup({ offset: 10, closeButton: false }).setHTML(`<b>${esc(j.name)}</b><br><span class="muted">${j.kind === 'circle' ? 'Circle' : 'Traffic signal'} · on ${esc(e.d.vehicle.callsign)}'s route</span>`))
        .addTo(map);
      return { ...j, marker, state: 'planned' };
    });
    renderCorr(e);
  }
  function renderCorr(e) {
    const all = [...(e.ops.sig.scene || []), ...(e.ops.sig.hosp || [])];
    const g = all.filter((j) => j.state !== 'planned').length;
    const el = e.el.querySelector('[data-k="corr"]');
    if (el) el.innerHTML = all.length ? `🚦 Green corridor · <b>${g}/${all.length}</b> junctions${e.ops.lastGreen ? ` · now: ${esc(e.ops.lastGreen)}` : ''}` : '<span class="muted">No signalised junctions on this route</span>';
  }

  function onStart(e) {
    const d = e.d;
    e.ops = { steps: new Set(), sig: {}, nextCheck: 0, backoff: 0, lastGreen: null, drive: {}, lp: {}, sceneAt: 0, onScene: 0 };
    // workflow + extra rows on the card
    e.el.querySelector('.meta').insertAdjacentHTML('afterend', `
      <div class="wf" title="Emergency workflow">${STEPS.map(([k, t], i) => `<i data-s="${k}" title="${i + 1}. ${t}"></i>`).join('')}<span class="wf-l">workflow</span></div>
      <div class="ops-row" data-k="traffic"></div>
      <div class="ops-row" data-k="corr"></div>
      ${d.hospital ? `<div class="ops-row" data-k="hosp"></div>` : ''}`);
    e.el.querySelector('.acts').insertAdjacentHTML('beforeend', '<button data-a="jam" title="Simulate a traffic jam ahead of this unit" data-i18n="act.jam">Jam ahead</button><button data-a="cancel" class="danger" title="Call off this emergency" data-i18n="act.cancel">Cancel</button>');
    applyI18n(e.el.querySelector('.acts'));
    e.el.addEventListener('click', (ev) => { const a = ev.target.closest('button')?.dataset.a; if (a === 'jam') { ev.stopPropagation(); jamAhead(e); } if (a === 'cancel') { ev.stopPropagation(); cancelFromCard(e); } }, true);
    ['reported', 'assigned', 'route', 'tracking'].forEach((s) => setStep(e, s));
    const t = d.toScene.traffic || { avoided: [], hits: [] };
    const tr = e.el.querySelector('[data-k="traffic"]');
    if (t.avoided?.length) { tr.innerHTML = `🛣 Avoided <b>${esc(t.avoided.map((h) => h.name.split(',')[0]).join(', '))}</b>${t.saved_s ? ` · saves ${mins(t.saved_s)}` : ''}`; setStep(e, 'traffic'); }
    else if (t.hits?.length) tr.innerHTML = `🛣 Through ${esc(t.hits.map((h) => `${h.name.split(',')[0]} (${h.state})`).join(', '))} · +${mins(t.delay_s)} in ETA`;
    else tr.innerHTML = '🛣 Route is clear of known congestion';
    if (d.manualUnit) log(`${esc(d.vehicle.callsign)} assigned by the dispatcher (not the automatic pick)`, 'warn');
    buildCorridor(e, 'scene'); if (d.toHospital) buildCorridor(e, 'hosp');
    if (d.hospital) {
      renderHosp(e, d.hospitalAlert?.status || 'pre_alerted');
      log(`🏥 ${esc(d.hospital.name)} pre-alerted: ${esc(d.incident.type)}, severity ${d.incident.severity}, ETA ${mins(d.toScene.eta_s + (d.toHospital?.eta_s || 0))}`, 'ok');
    }
    box.innerHTML = ''; sel.data = null;
  }
  function renderHosp(e, status) {
    const el = e.el.querySelector('[data-k="hosp"]'); if (!el) return;
    const ok = status === 'acknowledged' || status === 'ready';
    el.innerHTML = `🏥 ${esc(e.d.hospital.name.split(',')[0])}: <b class="hs-${status}">${HOSP_WORD[status] || esc(status)}</b>${e.d.hospital.phone ? ` · <a href="tel:${esc(e.d.hospital.phone.replace(/\s/g, ''))}">${esc(e.d.hospital.phone)}</a>` : ''}`;
    if (ok) setStep(e, 'hospital');
    if (status === 'diverting') toast(`${e.d.hospital.name} is diverting: choose another hospital`);
  }

  async function checkReroute(e, pos) {
    if (e.ops.checking) return;   // one check at a time per trip
    e.ops.checking = true;
    const r = await api(`/api/dispatches/${e.d.id}/reroute`, { method: 'POST', body: JSON.stringify({ lat: pos[1], lng: pos[0], phase: e.phase }) })
      .catch(() => null).finally(() => { e.ops.checking = false; });
    if (!r) return;
    if (!r.rerouted) { e.ops.backoff = r.reason === 'clear' ? 4000 : r.reason === 'busy' ? 1000 : 15000; return; }
    e.ops.backoff = 25000;
    applyReroute(e, r);
  }
  function applyReroute(e, r) {
    const phase = r.phase === 'hosp' ? 'hosp' : 'scene';
    if (e.phase !== phase) return;
    e.d[legKey(phase)] = r.leg;
    e.legs[phase] = ctx.prepLeg(r.leg);
    e.ops.lp[phase] = 0;
    const src = map.getSource(`rt-${e.d.id}-${phase}`);
    if (src) src.setData({ type: 'Feature', properties: {}, geometry: r.leg.geometry });
    buildCorridor(e, phase);
    ctx.styleRoutes(e);
    setStep(e, 'traffic');
    const tr = e.el.querySelector('[data-k="traffic"]');
    tr.innerHTML = `🛣 <b>Rerouted</b> around ${esc(r.avoided.map((n) => n.split(',')[0]).join(', '))} · saves ${mins(r.saved_s)}`;
    tr.classList.add('flash'); setTimeout(() => tr.classList.remove('flash'), 1600);
    log(`🛣 Congestion ahead of <b>${esc(e.d.vehicle.callsign)}</b> at ${esc(r.avoided.join(', '))}: rerouted, saves ${mins(r.saved_s)}`, 'warn');
    toast(`${e.d.vehicle.callsign} rerouted around ${r.avoided[0]}`);
  }
  async function jamAhead(e) {
    if (e.phase !== 'scene' && e.phase !== 'hosp') return toast('Unit is not driving right now');
    const leg = e.legs[e.phase];
    const at = Math.min(0.92, leg.progress + Math.max(0.2, (1 - leg.progress) * 0.5));
    const target = at * leg.total, i = Math.max(1, leg.cum.findIndex((c) => c >= target));
    const p = leg.pts[i];
    try {
      const jam = await api('/api/traffic/jam', { method: 'POST', body: JSON.stringify({ lat: p[1], lng: p[0], name: `Jam reported ahead of ${e.d.vehicle.callsign}`, minutes: 15 }) });
      log(`⚠ Traffic jam reported ahead of <b>${esc(e.d.vehicle.callsign)}</b>`, 'warn');
      await loadTraffic();
      e.ops.backoff = 0; e.ops.nextCheck = 0;
      checkReroute(e, ctx.along(leg, leg.progress));
      return jam;
    } catch (err) { toast(err.message); }
  }

  async function cancelFromCard(e) {
    if (e.phase === 'done') return;
    const reason = prompt(`Cancel ${e.d.vehicle.callsign}'s trip? Optional reason (e.g. "duplicate call", "false alarm"):`, '');
    if (reason === null) return;   // dispatcher pressed Cancel on the prompt
    try { await api(`/api/dispatches/${e.d.id}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) }); }
    catch (err) { toast(err.message); }
  }

  // called from studio's animation loop for simulated trips and on live GPS updates
  function onProgress(e, pos, now) {
    if (!e.ops || (e.phase !== 'scene' && e.phase !== 'hosp')) return;
    const leg = e.legs[e.phase];
    // real-world seconds driven (simulation runs faster than real time)
    const k = e.phase;
    e.ops.drive[k] = (e.ops.drive[k] || 0) + Math.max(0, leg.progress - (e.ops.lp[k] || 0)) * leg.eta;
    e.ops.lp[k] = leg.progress;
    // green corridor: hold a signal green ~600 m before the unit reaches it, release once passed
    const done = leg.progress * leg.total, speed = leg.total / Math.max(1, leg.eta);
    for (const j of e.ops.sig[e.phase] || []) {
      const ahead = j.at_m - done;
      if (j.state === 'planned' && ahead <= 600) {
        j.state = 'green'; j.marker.getElement().className = 'sig green';
        e.ops.lastGreen = j.name;
        api(`/api/corridor/${e.d.id}`, { method: 'POST', body: JSON.stringify({ junction_id: j.id, state: 'green', eta_s: Math.round(Math.max(0, ahead) / speed) }) })
          .then((ev) => log(`🚦 <b>${esc(j.name)}</b> held green for ${esc(e.d.vehicle.callsign)} · traffic control alerted · ${ev.notified} road users notified`, 'ok')).catch(() => {});
        setStep(e, 'traffic'); renderCorr(e);
      } else if (j.state === 'green' && ahead < -30) {
        j.state = 'cleared'; j.marker.getElement().className = 'sig cleared';
        api(`/api/corridor/${e.d.id}`, { method: 'POST', body: JSON.stringify({ junction_id: j.id, state: 'cleared' }) }).catch(() => {});
        renderCorr(e);
      }
    }
    // traffic intelligence: ask the server whether the road ahead got worse
    if (now > e.ops.nextCheck) {
      e.ops.nextCheck = now + 5000 + e.ops.backoff;
      checkReroute(e, pos);
    }
  }
  function onPhase(e) {
    if (!e.ops) return;
    if (e.phase === 'onscene') e.ops.sceneAt = performance.now();
    if (e.phase === 'hosp' && e.ops.sceneAt) e.ops.onScene = ((performance.now() - e.ops.sceneAt) / 1000) * state.speed;
    if (e.phase === 'hosp') (e.ops.sig.hosp || []).forEach((j) => j.marker.getElement().classList.remove('later'));
    e.ops.nextCheck = 0; e.ops.backoff = 0;
  }
  function onFinish(e, cancelled = false) {
    if (!e.ops) return;
    if (cancelled) { e.el.querySelector('.wf')?.classList.add('cancelled'); if (e.d.hospital) renderHosp(e, 'cancelled'); }
    else { setStep(e, 'completed'); if (e.d.hospital) renderHosp(e, 'patient_delivered'); }
    setTimeout(() => { Object.values(e.ops.sig).flat().forEach((j) => j.marker.remove()); }, 6000);
  }
  function onDispatchUpdate(e, x) {
    if (!e.ops) return;
    if (x.hospital_status && x.hospital_status !== e.ops.hosp) { e.ops.hosp = x.hospital_status; renderHosp(e, x.hospital_status); }
  }

  // ================= server push: hospital replies, citizen SOS =================
  const es = new EventSource('/api/rt/stream');
  es.onmessage = async (m) => {
    let msg; try { msg = JSON.parse(m.data); } catch { return; }
    if (msg.type === 'hospital_ack') {
      log(`🏥 <b>${esc(msg.hospital)}</b> replied for ${esc(msg.callsign)}: <b>${HOSP_WORD[msg.status] || esc(msg.status)}</b>${msg.note ? ` · "${esc(msg.note)}"` : ''}`, msg.status === 'diverting' ? 'err' : 'ok');
      const e = state.dispatches[msg.dispatch_id];
      if (e) onDispatchUpdate(e, { hospital_status: msg.status });
    }
    if (msg.type === 'traffic') loadTraffic();
    if (msg.type === 'cancelled') ctx.cancelTrip(state.dispatches[msg.dispatch_id], msg.by);
    if (msg.type === 'dispatch' && msg.d?.source === 'citizen' && !state.dispatches[msg.d.id] && msg.d.status === 'en_route_scene') {
      try {
        const d = await api(`/api/dispatches/${msg.d.id}`);
        if (state.dispatches[d.id] || d.status === 'completed') return;
        ctx.startDispatch(d);
        log(`📱 Citizen SOS: <b>${esc(d.incident.type)}</b> at ${esc(d.incident.address || 'GPS location')} → ${esc(d.vehicle.callsign)} sent automatically`, 'warn');
        toast(`Citizen SOS: ${d.vehicle.callsign} dispatched`);
      } catch {}
    }
  };

  // what a simulated trip would have taken in real life (sent to history)
  const simReport = (e) => (e.ops && e.mode !== 'gps'
    ? { sim_speed: state.speed, response_s: Math.round(e.ops.drive.scene || 0), total_s: Math.round((e.ops.drive.scene || 0) + e.ops.onScene + (e.ops.drive.hosp || 0)) }
    : { sim_speed: 1 });

  return { simReport, onPin: refreshSuggest, selection, onStart, onProgress, onPhase, onFinish, onDispatchUpdate, decorate, checkLogin };
}

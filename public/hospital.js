// EVRS · Hospital coordination desk (/hospital)
// The emergency department sees every patient heading its way, with a live ETA,
// and answers the pre-alert (acknowledge / bay ready / divert) and keeps its readiness current.
import { initRealtime } from './rt.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TYPE_LABEL = { cardiac: 'Cardiac', trauma: 'Trauma', accident: 'Accident', medical: 'Medical', burns: 'Burns', fire: 'Fire', crime: 'Crime' };
const typeLabel = (t) => TYPE_LABEL[t] || (t ? String(t)[0].toUpperCase() + String(t).slice(1) : 'Unknown');
const SCENE_TIME_S = 60;   // assumed time on scene before leaving for hospital

const PHASE = {
  en_route_scene: ['EN ROUTE TO SCENE', 'p-scene'],
  on_scene: ['ON SCENE', 'p-on'],
  en_route_hospital: ['EN ROUTE TO HOSPITAL', 'p-hosp'],
  completed: ['DELIVERED', 'p-hosp'],
};
const ALERT = {
  pre_alerted: ['PRE-ALERT', 'warn'],
  acknowledged: ['ACKNOWLEDGED', 'info'],
  ready: ['BAY READY', 'ok'],
  diverting: ['DIVERTING', 'crit'],
  patient_delivered: ['DELIVERED', 'ok'],
};
const ER = { open: ['OPEN', 'ok'], busy: ['BUSY', 'warn'], diverting: ['DIVERTING', 'crit'], full: ['FULL', 'crit'] };

// ---------- theme ----------
$('#themeBtn').onclick = () => {
  const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  localStorage.setItem('evrs-theme', t);
};

// ---------- toasts + sound ----------
function toast(text, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 6000);
}

let audio = null;   // created only after the user has interacted (browser autoplay rules)
function unlockAudio() {
  if (audio) return;
  try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch { audio = null; }
  $('#soundHint').textContent = audio ? 'Alert sound on' : '';
}
['pointerdown', 'keydown'].forEach((ev) => window.addEventListener(ev, unlockAudio, { once: true, capture: true }));
function beep() {
  if (!audio) return;
  if (audio.state === 'suspended') audio.resume();
  const t0 = audio.currentTime;
  [0, 0.22].forEach((off, i) => {
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.type = 'sine';
    o.frequency.value = i ? 990 : 784;
    g.gain.setValueAtTime(0.0001, t0 + off);
    g.gain.exponentialRampToValueAtTime(0.12, t0 + off + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + off + 0.18);
    o.connect(g).connect(audio.destination);
    o.start(t0 + off);
    o.stop(t0 + off + 0.2);
  });
}

// ---------- state ----------
let hospitals = [];
let hid = null;
let info = null;                 // hospital record from /incoming
const rest = new Map();          // dispatch id -> REST incoming item
const live = new Map();          // dispatch id -> live rt record (any hospital)
const fresh = new Map();         // dispatch id -> highlight-until timestamp
let seen = null;                 // Set of dispatch ids already known (null = first load pending)
let pendingReady = null;         // local readiness edits not yet confirmed

async function getJSON(url, opts) {
  const r = await fetch(url, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}
const post = (url, body) => getJSON(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// ---------- hospital picker ----------
async function loadHospitals() {
  hospitals = await getJSON('/api/hospitals').catch(() => []);
  const want = new URLSearchParams(location.search).get('id') || localStorage.getItem('evrs-hospital');
  if (!hospitals.some((h) => h.id === hid)) hid = hospitals.some((h) => h.id === want) ? want : hospitals[0]?.id || null;
  $('#pick').innerHTML = hospitals.map((h) => `<option value="${esc(h.id)}"${h.id === hid ? ' selected' : ''}>${esc(h.name)}</option>`).join('');
}
$('#pick').onchange = () => {
  hid = $('#pick').value;
  localStorage.setItem('evrs-hospital', hid);
  const u = new URL(location.href); u.searchParams.set('id', hid); history.replaceState(null, '', u);
  info = null; rest.clear(); fresh.clear(); seen = null; pendingReady = null;
  $('#incoming').innerHTML = '';
  loadIncoming();
};

// ---------- data ----------
let loading = null;
function loadIncoming() {
  if (!hid) return Promise.resolve();
  if (loading) return loading;
  const id = hid;
  loading = getJSON(`/api/hospitals/${encodeURIComponent(id)}/incoming`)
    .then((data) => {
      if (id !== hid) return;
      info = data.hospital;
      rest.clear();
      (data.incoming || []).forEach((x) => rest.set(x.id, x));
      renderHead();
      renderReadiness();
      render();
    })
    .catch((e) => { $('#head').innerHTML = `<div class="muted">Could not load hospital: ${esc(e.message)}</div>`; })
    .finally(() => { loading = null; });
  return loading;
}

const er = () => pendingReady?.er_status ?? info?.readiness?.er_status ?? info?.er_status ?? 'open';
const beds = () => pendingReady?.free_beds ?? info?.free_beds ?? 0;
const icu = () => pendingReady?.icu_free ?? info?.readiness?.icu_free ?? info?.icu_free ?? 0;

// One merged view of a patient: REST gives the full record, the live feed gives phase + ETA.
function patients() {
  const now = Date.now();
  const out = new Map();
  rest.forEach((r, id) => {
    const l = live.get(id);
    if (l && l.hospital && l.hospital.id !== hid) return;          // re-assigned elsewhere
    out.set(id, merge(r, l, now));
  });
  live.forEach((l, id) => {                                        // brand new before REST catches up
    if (out.has(id) || !l.hospital || l.hospital.id !== hid) return;
    out.set(id, merge(null, l, now));
  });
  return [...out.values()];
}

function merge(r, l, now) {
  const status = l?.status || r?.status || 'en_route_scene';
  const alert = l?.hospital_status || r?.alert?.status || 'pre_alerted';
  const inc = r?.incident || l?.incident || {};
  let etaHosp = null, base = now;
  if (status === 'completed') etaHosp = 0;
  else if (l && l._at) {
    base = l._at;
    const hospLeg = l.eta_hospital ?? r?.eta_hospital_s ?? 0;
    if (status === 'en_route_hospital') etaHosp = l.eta_s ?? hospLeg;
    else if (status === 'on_scene') etaHosp = SCENE_TIME_S + hospLeg;
    else etaHosp = (l.eta_s ?? 0) + SCENE_TIME_S + hospLeg;
  } else if (r) {                                                  // no live feed: estimate from the plan
    const at = (s) => r.timeline?.find((t) => t.status === s)?.at;
    const created = at('assigned') || Date.parse(r.created_at) || now;
    const hospLeg = r.eta_hospital_s ?? 0;
    if (status === 'en_route_hospital') {
      const left = at('en_route_hospital') || at('on_scene') || created;
      etaHosp = hospLeg; base = left;
    } else if (status === 'on_scene') etaHosp = SCENE_TIME_S + hospLeg;
    else { etaHosp = (r.eta_scene_s ?? 0) + SCENE_TIME_S + hospLeg; base = created; }
  }
  const done = r?.timeline?.find((t) => t.status === 'completed')?.at || (status === 'completed' ? l?._at : null);
  return {
    id: r?.id || l.id,
    status, alert, inc,
    callsign: r?.callsign || l?.callsign || '—',
    driver: r?.driver || l?.driver || '',
    note: l?.hospital_note ?? r?.alert?.note ?? null,
    etaHosp, base, done,
    active: status !== 'completed' && alert !== 'patient_delivered',
  };
}

const remaining = (p) => (p.etaHosp == null ? null : Math.max(0, Math.round(p.etaHosp - (Date.now() - p.base) / 1000)));
function fmtClock(s) {
  if (s == null) return '--:--';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = String(m).padStart(2, '0'), ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
const timeOf = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

// ---------- render ----------
function renderHead() {
  if (!info) return;
  const spec = (info.speciality || []).map((s) => `<span class="chip">${esc(s)}</span>`).join('');
  const phone = info.phone ? `<span class="phone">☎ <a href="tel:${esc(String(info.phone).replace(/\s+/g, ''))}">${esc(info.phone)}</a>${info.phone_note ? `<small>${esc(info.phone_note)}</small>` : ''}</span>` : '';
  const [erTxt, erCls] = ER[er()] || [String(er()).toUpperCase(), ''];
  $('#head').innerHTML = `
    <h1>${esc(info.name)}</h1>
    <div class="meta"><span class="mono">${esc(info.id)}</span>${phone}<span class="badge ${erCls}"><i></i>ER ${esc(erTxt)}</span></div>
    <div class="chips">${spec}</div>`;
  document.title = `EVRS · ${info.name}`;
}

function renderReadiness() {
  if (!info) return;
  document.querySelectorAll('#erSeg button').forEach((b) => b.classList.toggle('on', b.dataset.v === er()));
  $('#bedsOut').textContent = beds();
  $('#icuOut').textContent = icu();
  const duty = info.on_duty || info.readiness?.on_duty || [];
  $('#onDuty').textContent = duty.length ? `On duty: ${duty.join(', ')}` : '';
  const lb = $('#linkBadge');
  lb.className = `badge ${info.connected ? 'ok' : 'warn'}`;
  lb.innerHTML = `<i></i>${info.connected ? 'SHARED LIVE' : 'NOT SHARED'}`;
  lb.title = info.connected ? 'Dispatchers see this readiness' : 'Update any value to share readiness with dispatchers';
}

const cardEls = new Map();   // id -> { el, html }
function cardHtml(p) {
  const [phase, pcls] = PHASE[p.status] || [String(p.status).toUpperCase(), ''];
  const [aTxt, aCls] = ALERT[p.alert] || [String(p.alert).toUpperCase(), ''];
  const sev = Number(p.inc.severity) || 0;
  const dis = p.alert === 'diverting' ? ' disabled' : '';
  const on = (s) => (p.alert === s ? ' on' : '');
  return `
    <div class="row1">
      <div class="who">
        <b>${esc(p.callsign)}</b> <span class="drv">${esc(p.driver)}</span>
        <div class="what"><span class="type">${esc(typeLabel(p.inc.type))}</span><span class="sev s${sev}">SEV ${sev || '?'}</span><span class="phase ${pcls}">${esc(phase)}</span></div>
      </div>
      <div class="eta" data-eta><div class="num">--:--</div><small>ETA to hospital</small></div>
    </div>
    <div class="addr">${esc(p.inc.address || 'Address not given')}</div>
    <div class="alertline"><span class="badge ${aCls}"><i></i>${esc(aTxt)}</span>${p.note ? `<span>${esc(p.note)}</span>` : ''}<span class="mono small">${esc(p.id)}</span></div>
    <div class="actions">
      <button class="act ack${on('acknowledged')}" data-act="acknowledged" data-id="${esc(p.id)}"${dis}>Acknowledge</button>
      <button class="act ready${on('ready')}" data-act="ready" data-id="${esc(p.id)}"${dis}>Bay ready</button>
      <button class="act divert${on('diverting')}" data-act="diverting" data-id="${esc(p.id)}"${dis}>Divert</button>
    </div>`;
}

function render() {
  if (!hid) return;
  const list = patients();
  const active = list.filter((p) => p.active).sort((a, b) => (remaining(a) ?? 1e9) - (remaining(b) ?? 1e9));
  const done = list.filter((p) => !p.active).sort((a, b) => (b.done || 0) - (a.done || 0)).slice(0, 6);

  // new pre-alerts: highlight + sound + toast (not on the first load of a hospital)
  if (seen === null) seen = new Set(list.map((p) => p.id));
  else {
    const news = active.filter((p) => !seen.has(p.id));
    news.forEach((p) => {
      seen.add(p.id);
      fresh.set(p.id, Date.now() + 20000);
      const r = remaining(p);
      toast(`Incoming: ${typeLabel(p.inc.type)}, severity ${p.inc.severity ?? '?'}, ETA ${r == null ? '—' : Math.max(1, Math.round(r / 60))} min`, Number(p.inc.severity) >= 4 ? 'crit' : '');
    });
    list.forEach((p) => seen.add(p.id));
    if (news.length) beep();
  }

  $('#inCount').textContent = active.length;
  const box = $('#incoming');
  if (!active.length) {
    cardEls.clear();
    box.innerHTML = '<div class="empty">No patients incoming. New pre-alerts appear here.</div>';
  } else {
    box.querySelector('.empty')?.remove();
    const keep = new Set(active.map((p) => p.id));
    cardEls.forEach((c, id) => { if (!keep.has(id)) { c.el.remove(); cardEls.delete(id); } });
    active.forEach((p) => {
      let c = cardEls.get(p.id);
      if (!c) { c = { el: document.createElement('article'), html: '' }; c.el.className = 'card'; cardEls.set(p.id, c); }
      const html = cardHtml(p);
      if (html !== c.html) { c.el.innerHTML = html; c.html = html; }
      c.p = p;
      c.el.classList.toggle('fresh', (fresh.get(p.id) || 0) > Date.now());
      box.appendChild(c.el);   // keeps order (moves existing nodes)
    });
  }

  $('#delivered').innerHTML = done.length
    ? done.map((p) => `<div class="d"><b class="mono">${esc(p.callsign)}</b><span>${esc(typeLabel(p.inc.type))}</span><span class="sev s${Number(p.inc.severity) || 0}">SEV ${esc(p.inc.severity ?? '?')}</span><span class="badge ok"><i></i>DELIVERED</span><span class="t">${esc(timeOf(p.done))}</span></div>`).join('')
    : '<div class="empty">None yet.</div>';
  tick();
}

function tick() {
  cardEls.forEach((c) => {
    const r = remaining(c.p);
    const eta = c.el.querySelector('[data-eta]');
    if (!eta) return;
    eta.querySelector('.num').textContent = r === 0 ? 'ARRIVING' : fmtClock(r);
    eta.classList.toggle('soon', r != null && r <= 180);
    if (c.el.classList.contains('fresh') && (fresh.get(c.p.id) || 0) <= Date.now()) c.el.classList.remove('fresh');
  });
}
setInterval(tick, 1000);

// ---------- actions ----------
$('#incoming').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b || b.disabled) return;
  const status = b.dataset.act;
  const p = cardEls.get(b.dataset.id)?.p;
  let note;
  if (status === 'diverting') {
    if (!confirm(`Divert ${p?.callsign || 'this unit'} to another hospital?\nDispatch will be told this hospital cannot take the patient.`)) return;
    note = 'Hospital cannot accept, please divert';
  }
  b.disabled = true;
  try {
    const res = await post(`/api/hospitals/${encodeURIComponent(hid)}/ack`, { dispatch_id: b.dataset.id, status, ...(note ? { note } : {}) });
    const r = rest.get(b.dataset.id);
    if (r) r.alert = res.alert;
    const l = live.get(b.dataset.id);
    if (l) l.hospital_status = res.alert?.status || status;
    fresh.delete(b.dataset.id);
    toast(status === 'ready' ? 'Bay ready, crew informed' : status === 'diverting' ? 'Divert sent to dispatch' : 'Acknowledged', status === 'diverting' ? 'crit' : 'ok');
    render();
  } catch (err) {
    toast(`Could not send: ${err.message}`, 'crit');
    b.disabled = false;
  }
});

document.querySelectorAll('#erSeg button').forEach((b) => {
  b.onclick = () => { pendingReady = { ...(pendingReady || {}), er_status: b.dataset.v }; renderReadiness(); renderHead(); sendReadiness(); };
});
document.querySelectorAll('.stepper button').forEach((b) => {
  b.onclick = () => {
    const k = b.dataset.k;
    const cur = k === 'free_beds' ? beds() : icu();
    pendingReady = { ...(pendingReady || {}), [k]: Math.max(0, cur + Number(b.dataset.d)) };
    renderReadiness();
    sendReadiness();
  };
});
let readyTimer = null;
function sendReadiness() {
  clearTimeout(readyTimer);
  readyTimer = setTimeout(async () => {
    if (!pendingReady || !hid) return;
    const body = pendingReady;
    try {
      const h = await post(`/api/hospitals/${encodeURIComponent(hid)}/readiness`, body);
      if (pendingReady === body) pendingReady = null;
      applyHospital(h);
    } catch (err) {
      toast(`Readiness not saved: ${err.message}`, 'crit');
      pendingReady = null;
      renderReadiness(); renderHead();
    }
  }, 450);
}
function applyHospital(h) {
  if (!h || h.id !== hid) return;
  info = { ...info, ...h, er_status: h.readiness?.er_status ?? info?.er_status, icu_free: h.readiness?.icu_free ?? info?.icu_free, on_duty: h.readiness?.on_duty ?? info?.on_duty };
  renderHead(); renderReadiness();
}

// ---------- connection badge ----------
let sseOk = false, rtOk = true;
function renderConn() {
  const ok = sseOk && rtOk;
  $('#conn').className = `badge ${ok ? 'ok live' : 'warn'}`;
  $('#conn').innerHTML = `<i></i>${ok ? 'CONNECTED TO EVRS' : 'RECONNECTING'}`;
}

// ---------- boot ----------
await loadHospitals();
if (!hid) $('#head').innerHTML = '<div class="muted">No hospitals configured.</div>';
await loadIncoming();

try {
  const rt = await initRealtime({ role: 'dispatcher' });
  rt.onConnectionChange?.((c) => { rtOk = !!c; renderConn(); });
  let raf = 0;
  rt.onDispatches((d) => {
    if (!d || !d.id) return;
    const prev = live.get(d.id);
    live.set(d.id, { ...d, _at: Date.now() });
    // a new patient for us, or a hospital change: ask the server for the full record
    if (d.hospital?.id === hid && !rest.has(d.id) && !prev) loadIncoming();
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); });
  });
} catch (e) {
  console.warn('realtime unavailable', e);
  rtOk = false;
}

const es = new EventSource('/api/rt/stream');
es.onopen = () => { sseOk = true; renderConn(); };
es.onerror = () => { sseOk = false; renderConn(); };
es.onmessage = (m) => {
  let msg; try { msg = JSON.parse(m.data); } catch { return; }
  sseOk = true;
  if (msg.type === 'hospital_alert' && msg.hospital_id === hid) loadIncoming();
  else if (msg.type === 'hospital_ack' && msg.hospital_id === hid) loadIncoming();
  else if (msg.type === 'hospital' && msg.hospital?.id === hid && !pendingReady) applyHospital(msg.hospital);
  else if (msg.type === 'reset') {
    live.clear(); rest.clear(); fresh.clear(); seen = null; cardEls.clear();
    $('#incoming').innerHTML = '';
    loadHospitals().then(loadIncoming);
  }
};
renderConn();
setInterval(loadIncoming, 15000);

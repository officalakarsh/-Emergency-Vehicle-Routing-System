// EVRS citizen app (/sos): report an emergency from a phone in three calm steps.
// 1) where (GPS or address, pin can be dragged)  2) what happened  3) send -> live tracking page.
import { getCurrentLocation, helpCardHtml, placeName, accuracyInfo, distanceKm, CITY } from './geo.js';
import { mountContactEditor, shareListHtml } from './contacts.js';
import { mountReviews } from './reviews-ui.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STYLE_URL = { dark: 'https://tiles.openfreemap.org/styles/dark', light: 'https://tiles.openfreemap.org/styles/positron' };
const LABEL = { cardiac: 'Heart problem', trauma: 'Injury', accident: 'Road accident', medical: 'Feeling unwell', burns: 'Burns', fire: 'Fire', crime: 'Crime / danger' };
const SEVERITY = { cardiac: 5, trauma: 4, accident: 4, medical: 3, burns: 4, fire: 4, crime: 4 };
const HELP = { fire: 'fire engine', crime: 'police unit' };

const state = {
  theme: document.documentElement.dataset.theme || 'dark',
  loc: null,        // { lat, lng, accuracy?, source: 'gps' | 'search' | 'pin' }
  place: null,      // human-readable address
  type: null,
  sending: false,
};

// ---------------- theme ----------------
$('#themeBtn').onclick = () => {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  localStorage.setItem('evrs-theme', state.theme);
  if (map) map.setStyle(raster ? rasterStyle(state.theme === 'dark') : STYLE_URL[state.theme], { diff: false });
};

// ---------------- mini map (created on first location) ----------------
let map = null, pin = null, raster = false;
const rasterStyle = (dark) => ({
  version: 8,
  sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' } },
  layers: [
    { id: 'bg', type: 'background', paint: { 'background-color': dark ? '#0b0d12' : '#f1f1ee' } },
    { id: 'osm', type: 'raster', source: 'osm', paint: dark ? { 'raster-saturation': -1, 'raster-brightness-max': 0.5, 'raster-contrast': 0.2 } : { 'raster-saturation': -0.6 } },
  ],
});
function ensureMap(center) {
  $('#miniMap').classList.remove('hidden');
  if (map) { map.resize(); return; }
  if (typeof maplibregl === 'undefined') { $('#miniMap').classList.add('hidden'); return; }
  map = new maplibregl.Map({ container: 'map', style: STYLE_URL[state.theme], center, zoom: 16, attributionControl: false, cooperativeGestures: false, dragRotate: false, pitchWithRotate: false });
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
  map.touchZoomRotate.disableRotation();
  let loaded = false;
  const useRaster = () => { if (raster) return; raster = true; map.setStyle(rasterStyle(state.theme === 'dark'), { diff: false }); };
  map.on('style.load', () => { loaded = true; });
  map.on('error', () => { if (!loaded) useRaster(); });
  setTimeout(() => { if (!loaded) useRaster(); }, 8000);

  const el = document.createElement('div');
  el.className = 'pin drag';
  el.setAttribute('aria-label', 'Your location pin');
  pin = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(center).addTo(map);
  pin.on('dragend', () => {
    const p = pin.getLngLat();
    setLocation({ lat: p.lat, lng: p.lng, source: 'pin' }, { move: false });
  });
  map.on('click', (e) => setLocation({ lat: e.lngLat.lat, lng: e.lngLat.lng, source: 'pin' }, { move: false }));
}

// ---------------- location ----------------
let placeSeq = 0;
async function setLocation(loc, { move = true, name = null } = {}) {
  state.loc = loc;
  state.place = name;
  $('#sendErr').innerHTML = '';
  ensureMap([loc.lng, loc.lat]);
  if (pin) pin.setLngLat([loc.lng, loc.lat]);
  if (map && move) map.jumpTo({ center: [loc.lng, loc.lat], zoom: loc.accuracy > 1000 ? 13 : 16 });
  renderWhere(true);
  update();
  if (!name) {
    const seq = ++placeSeq;
    const n = await placeName(loc.lat, loc.lng);
    if (seq !== placeSeq) return;     // a newer location arrived meanwhile
    state.place = n;
    renderWhere(false);
    update();
  }
}

function renderWhere(looking) {
  const l = state.loc;
  if (!l) { $('#where').innerHTML = ''; return; }
  const far = distanceKm(l.lat, l.lng, CITY.lat, CITY.lng) > CITY.radiusKm;
  const placeHtml = state.place
    ? `<span class="pin-place">${esc(state.place)}</span>`
    : `<span class="pin-place">${looking ? '<span class="locating"></span>Finding the street name…' : 'Location set on the map'}</span>`;
  let accHtml = '';
  if (l.source === 'gps') {
    const a = accuracyInfo(l.accuracy);
    accHtml = `<span class="pin-acc ${esc(a.level)}">${esc(a.label)}</span>${a.hint ? `<span class="pin-hint">${esc(a.hint.replace('Confirm the address with the caller and drag', 'If you know your spot, drag'))}</span>` : ''}`;
  } else if (l.source === 'pin') {
    accHtml = '<span class="pin-acc good">Pin placed by you</span>';
  } else {
    accHtml = '<span class="pin-acc ok">From address search · drag the pin if it is not exact</span>';
  }
  const farHtml = far ? `<span class="pin-hint">This looks outside ${esc(CITY.name)}. This service only covers ${esc(CITY.name)}: please call 112.</span>` : '';
  $('#where').innerHTML = placeHtml + accHtml + farHtml;
}

$('#gpsBtn').onclick = locate;
async function locate() {
  const btn = $('#gpsBtn');
  btn.disabled = true;
  $('#gpsLabel').innerHTML = '<span class="locating"></span>Finding you…';
  $('#gpsBox').innerHTML = '';
  try {
    const p = await getCurrentLocation();
    await setLocation({ lat: p.lat, lng: p.lng, accuracy: p.accuracy, source: 'gps' });
    $('#gpsLabel').textContent = 'Update my location';
  } catch (err) {
    $('#gpsBox').innerHTML = helpCardHtml(err, { retryLabel: 'Try again' });
    $('#gpsLabel').textContent = 'Use my location';
  } finally {
    btn.disabled = false;
  }
}
$('#gpsBox').addEventListener('click', (e) => {
  const b = e.target.closest('[data-gps]'); if (!b) return;
  if (b.dataset.gps === 'retry') locate();
  else { $('#gpsBox').innerHTML = ''; $('#addr').focus(); }
});

// address search
const input = $('#addr'), results = $('#addrResults');
let searchTimer, searchSeq = 0, lastResults = [];
input.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = input.value.trim();
  if (q.length < 3) { results.classList.remove('open'); return; }
  searchTimer = setTimeout(() => search(q), 450);
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTimer); const q = input.value.trim(); if (q) search(q, true); }
  if (e.key === 'Escape') results.classList.remove('open');
});
document.addEventListener('click', (e) => { if (!e.target.closest('.search')) results.classList.remove('open'); });
async function search(q, pickFirst = false) {
  const seq = ++searchSeq;
  results.innerHTML = '<li class="muted"><span class="locating"></span>Searching…</li>';
  results.classList.add('open');
  try {
    const r = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    if (seq !== searchSeq) return;
    lastResults = (j.results || []).filter((x) => Number.isFinite(+x.lat) && Number.isFinite(+x.lng)).slice(0, 6);
    if (!lastResults.length) { results.innerHTML = '<li class="muted">No match. Try a nearby landmark or area name.</li>'; return; }
    if (pickFirst && lastResults.length === 1) return pick(0);
    results.innerHTML = lastResults.map((x, i) => `<li role="option" data-i="${i}">${esc(x.name)}</li>`).join('');
  } catch {
    if (seq === searchSeq) results.innerHTML = '<li class="muted">Search is not responding. Use your location or tap the map instead.</li>';
  }
}
results.addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]'); if (!li) return;
  pick(+li.dataset.i);
});
function pick(i) {
  const x = lastResults[i]; if (!x) return;
  results.classList.remove('open');
  const short = String(x.name).split(',').slice(0, 3).join(',').trim();
  input.value = short;
  input.blur();
  setLocation({ lat: +x.lat, lng: +x.lng, source: 'search' }, { name: short });
}

// ---------------- what happened ----------------
$('#kinds').addEventListener('click', (e) => {
  const b = e.target.closest('.kind'); if (!b) return;
  state.type = b.dataset.type;
  for (const k of document.querySelectorAll('.kind')) k.setAttribute('aria-pressed', String(k === b));
  update();
  if (state.loc && window.innerWidth < 700) $('#step3').scrollIntoView({ behavior: 'smooth', block: 'center' });
});

// ---------------- summary + send ----------------
function outsideCity() {
  return state.loc && distanceKm(state.loc.lat, state.loc.lng, CITY.lat, CITY.lng) > CITY.radiusKm;
}
function update() {
  $('#step1').classList.toggle('done', !!state.loc);
  $('#step2').classList.toggle('done', !!state.type);
  const ok = state.loc && state.type && !outsideCity();
  $('#sendBtn').disabled = !ok || state.sending;
  const where = state.loc ? (state.place || 'the pin on the map') : null;
  $('#summary').innerHTML = !state.loc && !state.type ? 'Tell us where you are and what happened.'
    : !state.loc ? `<b>${esc(LABEL[state.type])}</b>. Now tell us where you are (step 1).`
    : !state.type ? `At <b>${esc(where)}</b>. Now choose what happened (step 2).`
    : outsideCity() ? 'This location is outside the area we cover. Please call 112.'
    : `<b>${esc(LABEL[state.type])}</b> at <b>${esc(where)}</b>. We will send the nearest free ${esc(HELP[state.type] || 'ambulance')}.`;
}

$('#sendBtn').onclick = async () => {
  if (state.sending || !state.loc || !state.type) return;
  state.sending = true;
  const btn = $('#sendBtn');
  btn.classList.add('loading'); btn.disabled = true;
  btn.querySelector('.label').textContent = 'Sending…';
  $('#sendErr').innerHTML = '';
  const name = $('#name').value.trim();
  try {
    const r = await fetch('/api/sos', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30000),
      body: JSON.stringify({ lat: state.loc.lat, lng: state.loc.lng, type: state.type, severity: SEVERITY[state.type] || 4, address: state.place || undefined, ...(name ? { name } : {}), contacts: family.get() }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.id) {
      const e = new Error(j.error || `The service answered ${r.status}`); e.status = r.status; throw e;
    }
    showResult(j);
  } catch (err) {
    state.sending = false;
    btn.classList.remove('loading');
    btn.querySelector('.label').textContent = 'Try sending again';
    update();
    const busy = err.status === 409;
    $('#sendErr').innerHTML = `<b>${busy ? 'No unit is free right now' : 'Your request did not go through'}</b>
      ${busy ? 'All nearby units are busy.' : esc(err.name === 'TimeoutError' ? 'The connection is too slow.' : err.message || 'Network problem.')}
      Please call <a href="tel:112"><b style="display:inline">112</b></a> or <a href="tel:108"><b style="display:inline">108</b></a> now.`;
  }
};

function showResult(j) {
  const needsTap = (j.family_share || []).some((c) => c.status === 'share' || c.status === 'failed');
  const mins = Math.max(1, Math.round((+j.eta_s || 0) / 60));
  const trackUrl = `/track?id=${encodeURIComponent(j.id)}&key=${encodeURIComponent(j.trackingKey || '')}`;
  try { sessionStorage.setItem('evrs-last-sos', JSON.stringify({ id: j.id, url: trackUrl, at: Date.now() })); } catch { /* private mode */ }
  $('#flow').hidden = true;
  const res = $('#result');
  res.hidden = false;
  res.innerHTML = `<div class="done-card" role="status">
      <div class="tick" aria-hidden="true">✓</div>
      <h2>Help is on the way</h2>
      <div class="eta-big">${esc(j.callsign || 'Unit assigned')}</div>
      <p>About <b>${mins} min</b> away${j.hospital ? ` · hospital alerted: <b>${esc(j.hospital)}</b>` : ''}</p>
      <p>Stay where you are if it is safe. Keep your phone with you.</p>
      ${j.family_share?.length ? `<div class="fam-sent" style="width:100%;text-align:left"><p style="margin:6px 0 8px"><b>${j.sms ? 'Your family is being texted the live link' : 'Send your family the live link'}</b></p>${shareListHtml(j.family_share, { sms: j.sms })}</div>` : ''}
      <a class="big-btn primary" href="${esc(trackUrl)}">Track your help live</a>
      ${needsTap ? '' : '<p class="fine" id="redir">Opening live tracking in <span id="cd">5</span> s…</p>'}
      <button type="button" id="cancelSos" class="big-btn" style="margin-top:10px">Cancel request (sent by mistake)</button>
    </div>`;
  window.scrollTo({ top: 0, behavior: 'smooth' });
  let n = 5;
  // when family links still need a tap, stay on this screen instead of jumping to tracking
  const t = needsTap ? null : setInterval(() => {
    n -= 1;
    const cd = $('#cd'); if (cd) cd.textContent = String(n);
    if (n <= 0) { clearInterval(t); location.href = trackUrl; }
  }, 1000);
  $('#cancelSos').onclick = async (ev) => {
    clearInterval(t);
    if (!confirm('Cancel this emergency request? Only do this if help is no longer needed.')) { location.href = trackUrl; return; }   // kept: go on to live tracking
    ev.target.disabled = true; ev.target.textContent = 'Cancelling…';
    try {
      const r = await fetch(`/api/dispatches/${encodeURIComponent(j.id)}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: j.trackingKey, reason: 'sent by mistake' }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(b.error || 'Could not cancel');
      res.innerHTML = `<div class="done-card" role="status"><h2>Request cancelled</h2><p>The unit has been told to stand down. If you need help, call <a href="tel:112"><b>112</b></a> or <a href="tel:108"><b>108</b></a>.</p><a class="big-btn" href="/sos">Report another emergency</a></div>`;
    } catch (e) { alert(e.message); ev.target.disabled = false; ev.target.textContent = 'Cancel request (sent by mistake)'; }
  };
}


// ---------------- family contacts + reviews ----------------
const famCount = (list) => { $('#famCount').textContent = list.length ? `${list.length} saved` : 'add numbers'; };
const family = mountContactEditor($('#famEditor'), { key: 'evrs.family', placeholderName: 'Name (e.g. Papa)', onChange: famCount });
famCount(family.get());
mountReviews($('#reviews'), { heading: 'What people say' });

update();

// EVRS blood service (/blood): find blood (banks + walking blood bank donors), browse blood banks, join as a donor.
// Everything here is live: requests, donor answers and new reviews arrive over the shared live connection.
import { getCurrentLocation, helpCardHtml, placeName, distanceKm, CITY } from './geo.js';
import { subscribe, onStatus } from './live.js';
import { mountReviews } from './reviews-ui.js';
import { normalisePhone, prettyPhone } from './contacts.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const GROUPS = ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];
const CAN_RECEIVE = { 'O-': ['O-'], 'O+': ['O+', 'O-'], 'A-': ['A-', 'O-'], 'A+': ['A+', 'A-', 'O+', 'O-'], 'B-': ['B-', 'O-'], 'B+': ['B+', 'B-', 'O+', 'O-'], 'AB-': ['AB-', 'A-', 'B-', 'O-'], 'AB+': GROUPS };
const REQ_KEY = 'evrs.bloodRequest', DONOR_KEY = 'evrs.donorToken';
const km = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);
const clock = (t) => new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const mapsLink = (lat, lng) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };

const S = { banks: [], donors: [], areas: [], requests: new Map(), need: { group: null, units: 1, urgency: 'emergency', loc: null, place: null }, bankGroup: null, me: null };

// ---------- theme ----------
$('#themeBtn').onclick = () => {
  const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t; localStorage.setItem('evrs-theme', t);
  if (map) map.setStyle(STYLE[t]);
};

// ---------- tabs ----------
function tab(name) {
  document.querySelectorAll('.bl-tabs [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  document.querySelectorAll('.bl-pane').forEach((p) => { p.hidden = p.dataset.pane !== name; });
  if (name === 'banks') ensureMap();
  history.replaceState(null, '', `#${name}`);
}
document.querySelectorAll('.bl-tabs [data-tab]').forEach((b) => b.addEventListener('click', () => tab(b.dataset.tab)));

// ---------- live status ----------
onStatus((on) => { for (const el of [$('#liveDot'), $('#feedLive')]) el.classList.toggle('off', !on); });

// ---------- data ----------
const data = await fetch('/api/blood').then((r) => r.json());
S.banks = data.banks; S.donors = data.donors;
S.areas = await fetch('/api/areas').then((r) => r.json()).catch(() => []);
for (const r of data.requests) S.requests.set(r.id, r);
stats();
function stats() {
  $('#stBanks').textContent = S.banks.length;
  $('#stDonors').textContent = S.donors.filter((d) => d.eligible).length;
  $('#stOpen').textContent = [...S.requests.values()].filter((r) => r.status === 'open').length;
}

// ================= NEED BLOOD =================
$('#needGroups').innerHTML = GROUPS.map((g) => `<button type="button" data-g="${g}" aria-pressed="false">${g}</button>`).join('');
$('#needGroups').addEventListener('click', (e) => {
  const b = e.target.closest('[data-g]'); if (!b) return;
  S.need.group = b.dataset.g;
  $('#needGroups').querySelectorAll('[data-g]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
});
document.querySelector('.stepper').addEventListener('click', (e) => {
  const b = e.target.closest('[data-step]'); if (!b) return;
  S.need.units = Math.min(6, Math.max(1, S.need.units + +b.dataset.step));
  $('#units').textContent = S.need.units;
});
$('#urgency').addEventListener('click', (e) => {
  const b = e.target.closest('[data-u]'); if (!b) return;
  S.need.urgency = b.dataset.u;
  $('#urgency').querySelectorAll('[data-u]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
});
$('#phone').value = localStorage.getItem('evrs.myPhone') || '';

function setWhere(loc, name) {
  S.need.loc = loc; S.need.place = name || null;
  $('#where').innerHTML = `<span class="pin-place">${esc(name || 'Finding the place…')}</span>`;
  if (!name) placeName(loc.lat, loc.lng).then((n) => { if (S.need.loc === loc) { S.need.place = n; $('#where').innerHTML = `<span class="pin-place">${esc(n)}</span>`; } });
}
$('#gpsBtn').onclick = async () => {
  $('#gpsBtn').disabled = true; $('#gpsLabel').innerHTML = '<span class="locating"></span>Finding you…'; $('#gpsBox').innerHTML = '';
  try { const p = await getCurrentLocation(); setWhere({ lat: p.lat, lng: p.lng }); $('#gpsLabel').textContent = 'Update my location'; }
  catch (err) { $('#gpsBox').innerHTML = helpCardHtml(err, { retryLabel: 'Try again' }); $('#gpsLabel').textContent = 'Use my location'; }
  finally { $('#gpsBtn').disabled = false; }
};
$('#gpsBox').addEventListener('click', (e) => { const b = e.target.closest('[data-gps]'); if (!b) return; if (b.dataset.gps === 'retry') $('#gpsBtn').click(); else { $('#gpsBox').innerHTML = ''; $('#addr').focus(); } });
// address / hospital search (same service as the SOS page)
let searchTimer, found = [];
$('#addr').addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = $('#addr').value.trim();
  if (q.length < 3) { $('#addrResults').classList.remove('open'); return; }
  searchTimer = setTimeout(async () => {
    $('#addrResults').innerHTML = '<li class="muted"><span class="locating"></span>Searching…</li>'; $('#addrResults').classList.add('open');
    try {
      const j = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`).then((r) => r.json());
      // blood banks / hospitals from our own list first
      const own = S.banks.filter((b) => b.name.toLowerCase().includes(q.toLowerCase())).map((b) => ({ name: b.name + ', ' + b.address, lat: b.lat, lng: b.lng }));
      found = [...own, ...(j.results || [])].slice(0, 7);
      $('#addrResults').innerHTML = found.length ? found.map((x, i) => `<li role="option" data-i="${i}">${esc(x.name)}</li>`).join('') : '<li class="muted">No match. Try the hospital or area name.</li>';
    } catch { $('#addrResults').innerHTML = '<li class="muted">Search is not responding. Use your location instead.</li>'; }
  }, 400);
});
$('#addrResults').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]'); if (!li) return;
  const x = found[+li.dataset.i]; const short = String(x.name).split(',').slice(0, 3).join(',').trim();
  $('#addr').value = short; $('#addrResults').classList.remove('open');
  setWhere({ lat: +x.lat, lng: +x.lng }, short);
  if (!$('#hospital').value && /hospital|blood bank|medical|clinic/i.test(short)) $('#hospital').value = short.split(',')[0];
});
document.addEventListener('click', (e) => { if (!e.target.closest('.search')) $('#addrResults').classList.remove('open'); });

$('#needForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = (m) => { $('#needErr').innerHTML = m ? `<b>${esc(m)}</b>` : ''; };
  if (!S.need.group) return err('Choose the blood group needed (step 1).');
  if (!S.need.loc) return err('Set where the patient is (step 2).');
  if (distanceKm(S.need.loc.lat, S.need.loc.lng, CITY.lat, CITY.lng) > CITY.radiusKm) return err('This location is outside Jaipur. This service covers Jaipur only.');
  const phone = normalisePhone($('#phone').value);
  if (!phone) return err('Enter your mobile number so donors can call you.');
  err('');
  const btn = $('#needBtn'); btn.classList.add('loading'); btn.disabled = true; btn.querySelector('.label').textContent = 'Finding blood…';
  try {
    const r = await fetch('/api/blood/requests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ group: S.need.group, units: S.need.units, urgency: S.need.urgency, lat: S.need.loc.lat, lng: S.need.loc.lng, place: S.need.place, hospital: $('#hospital').value, patient: $('#patient').value, phone }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'Could not send the request');
    localStorage.setItem('evrs.myPhone', phone);
    localStorage.setItem(REQ_KEY, JSON.stringify({ id: j.id, key: j.key }));
    S.requests.set(j.id, j);
    showMine(j);
  } catch (ex) { err(ex.message); }
  finally { btn.classList.remove('loading'); btn.disabled = false; btn.querySelector('.label').textContent = 'Find blood now'; }
});

// ---------- my live request ----------
let mine = null;
const DSTATUS = { alerted: 'Asking…', accepted: 'Coming', declined: "Can't", no_answer: 'No answer', not_needed: 'Not needed' };
function showMine(r) {
  mine = r;
  $('#needForm').hidden = true;
  const acc = r.donors.filter((d) => d.status === 'accepted');
  const done = r.status !== 'open';
  const head = r.status === 'fulfilled' ? 'Blood arranged' : r.status === 'cancelled' ? 'Request cancelled' : r.status === 'expired' ? 'Request expired'
    : acc.length >= r.units ? 'Donors are on the way' : acc.length ? `${acc.length} of ${r.units} donor${r.units > 1 ? 's' : ''} coming` : 'Looking for donors…';
  $('#reqLive').innerHTML = `<section class="card req-card" style="margin-bottom:14px">
      <div class="req-head"><div class="req-group">${esc(r.group)}</div><div><h2>${esc(head)}</h2><p>${r.units} unit${r.units > 1 ? 's' : ''} · ${esc(r.urgency_label || '')}${r.hospital ? ` · ${esc(r.hospital)}` : ''}</p></div>${done ? '' : '<span class="live-dot" style="margin-left:auto">Live</span>'}</div>
      <div class="progress" aria-label="Donors found"><i style="--p:${Math.min(100, Math.round((acc.length / r.units) * 100))}%"></i></div>
      ${r.banks.length ? `<h3 class="step-h" style="font-size:14px">Nearest blood banks with ${esc(r.group)}-compatible stock</h3>
        <ul class="bank-list">${r.banks.slice(0, 3).map((b) => `<li class="bank"><h3>${esc(b.name)}<span class="km">${km(b.distance_m)}</span></h3>
          <div class="tags"><span class="tag2 bl">${b.exact} × ${esc(r.group)}</span><span class="tag2">${b.compatible} compatible</span>${b.open_24x7 ? '<span class="tag2 ok">24×7</span>' : ''}</div>
          <div class="bacts"><a class="pri" href="tel:${esc(b.phone.replace(/\s/g, ''))}">Call${b.phone_note ? ' (demo no.)' : ''}</a><a href="${mapsLink(b.lat, b.lng)}" target="_blank" rel="noopener">Directions</a></div></li>`).join('')}</ul>` : ''}
      <h3 class="step-h" style="font-size:14px">Walking blood bank donors</h3>
      ${r.donors.length ? `<ul class="donor-list">${r.donors.map((d) => `<li class="${esc(d.status)}"><span class="g">${esc(d.group)}</span><span class="who">${esc(d.name || `Volunteer ${d.id}`)}${d.demo ? ' <small style="display:inline">(demo)</small>' : ''}<small>${esc(d.area)} · ${km(d.distance_m)}${d.status === 'accepted' ? ` · about ${d.eta_min} min` : ''}</small></span>${d.status === 'accepted' && d.phone ? `<a class="call" href="tel:${esc(d.phone)}">Call</a>` : ''}<span class="s">${esc(DSTATUS[d.status] || d.status)}</span></li>`).join('')}</ul>`
        : '<p class="note-demo">No eligible donor within 15 km right now. Please call the blood banks above.</p>'}
      <ol class="tl">${r.timeline.map((t) => `<li><time>${clock(t.at)}</time>${esc(t.text)}</li>`).join('')}</ol>
      ${done ? '<button type="button" class="big-btn" id="newReq">Make a new request</button>' : `<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px"><button type="button" class="big-btn primary" data-close="fulfilled">Blood arranged ✓</button><button type="button" class="big-btn" data-close="cancelled">Cancel request</button></div>`}
    </section>`;
  if (done) mountRequestReview(r);
}
$('#reqLive').addEventListener('click', async (e) => {
  if (e.target.closest('#newReq')) { localStorage.removeItem(REQ_KEY); mine = null; $('#reqLive').innerHTML = ''; $('#needForm').hidden = false; return; }
  const b = e.target.closest('[data-close]'); if (!b) return;
  const saved = JSON.parse(localStorage.getItem(REQ_KEY) || '{}');
  if (b.dataset.close === 'cancelled' && !confirm('Cancel this blood request? Donors will be told it is no longer needed.')) return;
  const r = await fetch(`/api/blood/requests/${saved.id}/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: saved.key, outcome: b.dataset.close }) }).then((x) => x.json());
  if (r.id) showMine(r);
});
function mountRequestReview(r) {
  const saved = JSON.parse(localStorage.getItem(REQ_KEY) || '{}');
  if (r.status !== 'fulfilled' || localStorage.getItem(`evrs.reviewed.${r.id}.${saved.key}`)) return;
  const box = document.createElement('section'); box.className = 'card'; box.style.marginBottom = '14px';
  $('#reqLive').append(box);
  mountReviews(box, { service: 'blood', ref: r.id, key: saved.key, heading: 'How did it go?', limit: 0, formOpen: true });
}
// restore my request after a reload
const saved = JSON.parse(localStorage.getItem(REQ_KEY) || 'null');
if (saved?.id) {
  fetch(`/api/blood/requests/${saved.id}?key=${saved.key}`).then((r) => (r.ok ? r.json() : null)).then((r) => { if (r) showMine(r); else localStorage.removeItem(REQ_KEY); });
}

// ================= BLOOD BANKS =================
const STYLE = { dark: 'https://tiles.openfreemap.org/styles/dark', light: 'https://tiles.openfreemap.org/styles/positron' };
let map = null; const bankMarkers = new Map();
function ensureMap() {
  if (map || typeof maplibregl === 'undefined') { map?.resize(); return; }
  map = new maplibregl.Map({ container: 'map', style: STYLE[document.documentElement.dataset.theme] || STYLE.dark, center: [75.80, 26.88], zoom: 11.2, attributionControl: false, dragRotate: false });
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
  map.touchZoomRotate.disableRotation();
  for (const d of S.donors) {
    const el = document.createElement('div'); el.className = `donor-mk${d.eligible ? '' : ' off'}`; el.title = `Donor ${d.group} · ${d.area}`;
    new maplibregl.Marker({ element: el }).setLngLat([d.lng, d.lat]).addTo(map);
  }
  for (const b of S.banks) {
    const el = document.createElement('div'); el.className = 'bank-mk'; el.setAttribute('aria-label', b.name);
    const m = new maplibregl.Marker({ element: el }).setLngLat([b.lng, b.lat]).setPopup(new maplibregl.Popup({ offset: 18 }).setHTML(`<b>${esc(b.name)}</b><br><small>${esc(b.address)}</small>`)).addTo(map);
    el.addEventListener('click', () => document.querySelector(`[data-bank="${b.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
    bankMarkers.set(b.id, m);
  }
}
$('#bankGroups').innerHTML = `<button type="button" class="all" data-g="" aria-pressed="true">All groups</button>` + GROUPS.map((g) => `<button type="button" data-g="${g}" aria-pressed="false">${g}</button>`).join('');
$('#bankGroups').addEventListener('click', (e) => {
  const b = e.target.closest('[data-g]'); if (!b) return;
  S.bankGroup = b.dataset.g || null;
  $('#bankGroups').querySelectorAll('[data-g]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  renderBanks();
});
function renderBanks() {
  const g = S.bankGroup, here = S.need.loc;
  const list = S.banks.map((b) => ({ ...b, dist: here ? distanceKm(here.lat, here.lng, b.lat, b.lng) * 1000 : null, have: g ? CAN_RECEIVE[g].reduce((s, x) => s + (b.stock[x] || 0), 0) : b.total }))
    .filter((b) => !g || b.have > 0)
    .sort((a, b) => (a.dist ?? 0) - (b.dist ?? 0) || b.have - a.have);
  $('#bankList').innerHTML = list.length ? list.map((b) => `<li class="bank" data-bank="${b.id}">
      <h3>${esc(b.name)}${b.dist != null ? `<span class="km">${km(b.dist)}</span>` : ''}</h3>
      <span class="addr">${esc(b.address)}</span>
      <div class="tags"><span class="tag2">${esc(b.kind)}</span>${b.open_24x7 ? '<span class="tag2 ok">Open 24×7</span>' : '<span class="tag2">Call ahead</span>'}${g ? `<span class="tag2 bl">${b.have} units for ${esc(g)}</span>` : ''}</div>
      <div class="stock">${GROUPS.map((x) => `<span class="${(b.stock[x] || 0) === 0 ? 'zero' : ''}${g && CAN_RECEIVE[g].includes(x) ? ' hit' : ''}"><b>${b.stock[x] || 0}</b>${x}</span>`).join('')}</div>
      <div class="bacts"><a class="pri" href="tel:${esc(b.phone.replace(/\s/g, ''))}">Call (demo no.)</a><a href="${mapsLink(b.lat, b.lng)}" target="_blank" rel="noopener">Directions</a></div>
    </li>`).join('') : `<li class="muted">No blood bank shows stock for ${esc(g)} right now. Use "Need blood" to alert donors.</li>`;
}
renderBanks();

// ================= DONATE (walking blood bank) =================
async function renderDonor() {
  const token = localStorage.getItem(DONOR_KEY);
  if (token) {
    const me = await fetch(`/api/blood/donors/me?token=${token}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (me) { S.me = me; return donorCard(me); }
    localStorage.removeItem(DONOR_KEY);
  }
  $('#donorBox').innerHTML = `<form id="donorForm" novalidate style="display:flex;flex-direction:column;gap:12px">
      <label class="field">Your name<input name="name" maxlength="40" autocomplete="name" required /></label>
      <label class="field">Mobile number<input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="98765 43210" value="${esc(localStorage.getItem('evrs.myPhone') || '')}" /></label>
      <div class="field">Your blood group<div class="groups" id="donorGroups">${GROUPS.map((g) => `<button type="button" data-g="${g}" aria-pressed="false">${g}</button>`).join('')}</div></div>
      <label class="field">Area you live in<select name="area"><option value="">Choose your area</option>${S.areas.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select></label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field">Age<input name="age" type="number" inputmode="numeric" min="18" max="65" placeholder="18-65" /></label>
        <label class="field">Weight (kg)<input name="weight" type="number" inputmode="numeric" min="45" placeholder="45+" /></label>
      </div>
      <label class="field">Last donated (if ever)<input name="last" type="date" max="${new Date().toISOString().slice(0, 10)}" /></label>
      <label class="check"><input type="checkbox" name="consent" /> <span>I agree to get a text when someone near me needs my blood group. I can say no or leave any time. My name and number are never shown publicly.</span></label>
      <div class="alert" id="donorErr" role="alert"></div>
      <button class="send blood" type="submit"><span class="label">Join the walking blood bank</span><span class="spinner"></span></button>
    </form>`;
  let group = null;
  $('#donorGroups').addEventListener('click', (e) => { const b = e.target.closest('[data-g]'); if (!b) return; group = b.dataset.g; $('#donorGroups').querySelectorAll('[data-g]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); });
  $('#donorForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target, err = (m) => { $('#donorErr').innerHTML = m ? `<b>${esc(m)}</b>` : ''; };
    if (!group) return err('Choose your blood group.');
    const btn = f.querySelector('.send'); btn.classList.add('loading'); btn.disabled = true;
    try {
      const r = await fetch('/api/blood/donors', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: f.name.value, phone: f.phone.value, group, area: f.area.value, age: f.age.value, weight: f.weight.value, last_donated: f.last.value || null, consent: f.consent.checked }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Could not register');
      localStorage.setItem(DONOR_KEY, j.token);
      donorCard(j);
    } catch (ex) { err(ex.message); }
    finally { btn.classList.remove('loading'); btn.disabled = false; }
  });
}
function donorCard(me) {
  const wait = Math.max(0, 90 - me.days_since);
  $('#donorBox').innerHTML = `<div class="bank" style="gap:10px">
      <div class="req-head"><div class="req-group">${esc(me.group)}</div><div><h2 style="font-size:17px">You're a walking-blood-bank donor</h2><p>${esc(me.name)} · ${esc(me.area)} · ${esc(prettyPhone(me.phone))} · ID ${esc(me.id)}</p></div></div>
      <div class="tags">${me.available ? '<span class="tag2 ok">Available</span>' : '<span class="tag2">Paused</span>'}${me.eligible ? '<span class="tag2 ok">Can donate now</span>' : `<span class="tag2">Can donate again in ${wait} days</span>`}</div>
      <label class="check"><input type="checkbox" id="avail" ${me.available ? 'checked' : ''} /> <span>Text me when someone nearby needs ${esc(me.group)}-compatible blood</span></label>
      <label class="field">I donated on<input type="date" id="lastDon" value="${esc(me.last_donated || '')}" max="${new Date().toISOString().slice(0, 10)}" /></label>
      <button type="button" class="big-btn" id="leave" style="min-height:44px;font-size:14px">Leave the walking blood bank</button>
    </div>`;
  const upd = (body) => fetch('/api/blood/donors/me', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: localStorage.getItem(DONOR_KEY), ...body }) }).then((r) => r.json());
  $('#avail').onchange = async (e) => donorCard(await upd({ available: e.target.checked }));
  $('#lastDon').onchange = async (e) => { if (e.target.value) donorCard(await upd({ last_donated: e.target.value })); };
  $('#leave').onclick = async () => { if (!confirm('Remove yourself from the walking blood bank?')) return; await upd({ remove: true }); localStorage.removeItem(DONOR_KEY); renderDonor(); };
}
renderDonor();

// ================= a donor answering from their text message (/blood?r=B1&d=token) =================
const qs = new URLSearchParams(location.search);
if (qs.get('r') && qs.get('d')) {
  const rid = qs.get('r'), tok = qs.get('d');
  const box = $('#respond'); box.hidden = false;
  const show = (r, ans) => {
    const contact = r.contact || ans?.contact;
    const mineD = ans ? { status: ans.status } : r.me;
    box.innerHTML = `<section class="card req-card">
      <div class="req-head"><div class="req-group">${esc(r.group)}</div><div><h2>${mineD?.status === 'accepted' ? 'Thank you! You are coming' : `${esc(r.group)} blood needed`}</h2><p>${r.units} unit${r.units > 1 ? 's' : ''} · ${esc(r.urgency_label || '')} · ${esc(r.hospital || r.place || 'Jaipur')}</p></div></div>
      ${r.status !== 'open' ? '<p class="summary">This request is closed. Thank you for being ready to help.</p>'
        : mineD?.status === 'accepted' ? `<div class="bacts"><a class="pri" href="tel:${esc(contact?.phone || '')}">Call the family</a><a href="${mapsLink(contact?.lat, contact?.lng)}" target="_blank" rel="noopener">Directions</a></div>`
        : mineD?.status === 'declined' ? '<p class="summary">No problem. We have told them you cannot come this time.</p>'
        : `<p class="summary">Can you donate today? Only say yes if you are well, have not donated in the last 3 months, and can get there.</p>
           <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px"><button type="button" class="big-btn primary" data-ans="accept">Yes, I can come</button><button type="button" class="big-btn" data-ans="decline">Not this time</button></div>`}
    </section>`;
  };
  fetch(`/api/blood/requests/${rid}?d=${encodeURIComponent(tok)}`).then((r) => r.json()).then((r) => (r.error ? (box.innerHTML = `<div class="alert"><b>${esc(r.error)}</b></div>`) : show(r)));
  box.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ans]'); if (!b) return;
    const ans = await fetch(`/api/blood/requests/${rid}/respond`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tok, answer: b.dataset.ans }) }).then((r) => r.json());
    const r = await fetch(`/api/blood/requests/${rid}?d=${encodeURIComponent(tok)}`).then((x) => x.json());
    show(r, ans);
  });
}

// ================= live feed =================
function renderFeed(fresh) {
  const open = [...S.requests.values()].filter((r) => r.status === 'open').sort((a, b) => b.created_at - a.created_at);
  $('#feed').innerHTML = open.length ? open.slice(0, 12).map((r) => `<li class="${r.id === fresh ? 'new' : ''}"><span class="g">${esc(r.group)}</span><span class="t">${r.units} unit${r.units > 1 ? 's' : ''} · ${esc(r.hospital || r.place || 'Jaipur')}<small>${esc(r.urgency_label || '')} · ${ago(r.created_at)} · ${r.donors.length} donors alerted</small></span><span class="s">${r.accepted ? `${r.accepted} coming` : ''}</span></li>`).join('') : '<li class="muted">No open requests right now.</li>';
  stats();
}
renderFeed();
subscribe('blood', (m) => {
  const fresh = !S.requests.has(m.r.id);
  S.requests.set(m.r.id, m.r);
  renderFeed(fresh ? m.r.id : null);
  if (mine && m.r.id === mine.id) {
    const saved = JSON.parse(localStorage.getItem(REQ_KEY) || '{}');
    // public update lacks donor phone numbers: fetch the full version with my key
    fetch(`/api/blood/requests/${mine.id}?key=${saved.key}`).then((r) => r.json()).then((r) => { if (r.id) showMine(r); });
  }
});
subscribe('donor', (m) => {
  if (m.removed) S.donors = S.donors.filter((d) => d.id !== m.removed);
  else { const i = S.donors.findIndex((d) => d.id === m.donor.id); if (i >= 0) S.donors[i] = m.donor; else S.donors.push(m.donor); }
  stats();
});
subscribe('reset', () => { S.requests.clear(); renderFeed(); });

mountReviews($('#reviews'), { service: 'blood', heading: 'What people say about blood help' });
const start = location.hash.slice(1);
if (['need', 'banks', 'donate'].includes(start)) tab(start);
addEventListener('hashchange', () => { const h = location.hash.slice(1); if (['need', 'banks', 'donate'].includes(h)) { tab(h); scrollTo({ top: 0, behavior: 'smooth' }); } });

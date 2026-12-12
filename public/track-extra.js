// Tracking page extras: tell family & friends (live link) and rate the help (verified review).
// Only shown to someone who has the trip's tracking key (the caller, or family who got the link).
import { shareListHtml, normalisePhone } from './contacts.js';
import { mountReviews } from './reviews-ui.js';
import { subscribe } from './live.js';

const params = new URLSearchParams(location.search);
const id = params.get('id'), key = params.get('key');
const box = document.getElementById('trkExtra');
if (id && key && box) {
  box.innerHTML = `<div class="box" id="famBox">
      <h3><span aria-hidden="true">👪</span>Family & friends <small id="famSms"></small></h3>
      <p>Send the live tracking link to people who should know. They can watch the unit move in real time.</p>
      <div id="famList"></div>
      <form class="ct-add" id="famAdd" novalidate>
        <input name="name" maxlength="40" placeholder="Name" autocomplete="off" aria-label="Name" />
        <input name="phone" type="tel" inputmode="tel" placeholder="Mobile number" autocomplete="off" aria-label="Mobile number" />
        <button type="submit" style="grid-column:1 / -1">Send live link</button>
        <p class="ct-err" role="alert"></p>
      </form>
    </div>
    <div class="box" id="rateBox"></div>`;
  const load = () => fetch(`/api/dispatches/${encodeURIComponent(id)}/contacts?key=${encodeURIComponent(key)}`).then((r) => r.json()).then((j) => {
    if (j.error) { box.hidden = true; return; }
    document.getElementById('famList').innerHTML = j.family_share.length ? shareListHtml(j.family_share, { sms: j.sms }) : '';
    document.getElementById('famSms').textContent = j.sms ? 'texts sent automatically' : '';
  }).catch(() => {});
  load();
  document.getElementById('famAdd').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target, err = f.querySelector('.ct-err');
    const phone = normalisePhone(f.phone.value);
    if (!phone) { err.textContent = 'Enter a valid mobile number.'; return; }
    err.textContent = '';
    const r = await fetch(`/api/dispatches/${encodeURIComponent(id)}/contacts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, contacts: [{ name: f.name.value || 'Contact', phone }] }) });
    const j = await r.json();
    if (!r.ok) { err.textContent = j.error || 'Could not add'; return; }
    f.reset();
    document.getElementById('famList').innerHTML = shareListHtml(j.family_share, { sms: j.sms });
  });
  // text status changes (sending -> sent) arrive live with the trip
  subscribe('dispatch', (m) => { if (m.d?.id === id && m.d.family) load(); });
  mountReviews(document.getElementById('rateBox'), { ref: id, key, heading: 'Rate this help', limit: 3 });
}

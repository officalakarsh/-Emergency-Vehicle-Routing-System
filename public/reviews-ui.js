// "What people say": rating summary, latest reviews (live) and a write-a-review form.
// mountReviews(el, { service, ref, key, heading, limit })
//   service: show / write reviews for one service ('ambulance' | 'fire' | 'police' | 'blood' | 'app'); omit for all
//   ref + key: the trip / blood request this person used -> their review is marked "Verified"
import { subscribe } from './live.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SERVICES = { ambulance: 'Ambulance', fire: 'Fire', police: 'Police', blood: 'Blood', app: 'App' };
const stars = (n) => '★★★★★'.slice(0, n) + '☆☆☆☆☆'.slice(0, 5 - n);
function ago(t) {
  const s = Math.max(1, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

export function mountReviews(el, { service = null, ref = null, key = null, heading = 'What people say', limit = 8, formOpen = false } = {}) {
  let data = null;
  const doneKey = ref ? `evrs.reviewed.${ref}.${key}` : null;
  const posted = doneKey && localStorage.getItem(doneKey);
  el.classList.add('rv');
  el.innerHTML = `<div class="rv-head"><h2>${esc(heading)}</h2><button type="button" class="rv-write" ${posted ? 'hidden' : ''}>Write a review</button></div>
    <div class="rv-sum"></div>
    <form class="rv-form" ${formOpen && !posted ? '' : 'hidden'} novalidate>
      <div class="rv-stars" role="radiogroup" aria-label="Your rating">${[1, 2, 3, 4, 5].map((n) => `<button type="button" role="radio" aria-checked="false" data-n="${n}" aria-label="${n} star${n > 1 ? 's' : ''}">★</button>`).join('')}<span class="rv-sw"></span></div>
      ${service || ref ? '' : `<select name="service" aria-label="Which service">${Object.entries(SERVICES).map(([k, v]) => `<option value="${k}"${k === 'app' ? ' selected' : ''}>${v}</option>`).join('')}</select>`}
      <textarea name="text" maxlength="600" rows="3" placeholder="How was the help you got? (optional)"></textarea>
      <input name="name" maxlength="40" placeholder="Your name (optional)" autocomplete="name" />
      ${ref ? '<p class="rv-note">Your review is marked <b>Verified trip</b> because it comes from this request.</p>' : ''}
      <p class="rv-err" role="alert"></p>
      <div class="rv-acts"><button type="button" class="rv-cancel">Cancel</button><button type="submit" class="rv-send">Post review</button></div>
    </form>
    <ul class="rv-list" aria-live="polite"></ul>`;
  const form = el.querySelector('.rv-form');
  const WORD = ['', 'Very poor', 'Poor', 'Okay', 'Good', 'Excellent'];
  let rating = 0;
  const paint = (n) => form.querySelectorAll('[data-n]').forEach((b) => { b.classList.toggle('on', +b.dataset.n <= n); b.setAttribute('aria-checked', String(+b.dataset.n === rating)); });
  form.querySelector('.rv-stars').addEventListener('click', (e) => { const b = e.target.closest('[data-n]'); if (!b) return; rating = +b.dataset.n; paint(rating); form.querySelector('.rv-sw').textContent = WORD[rating]; });
  form.querySelector('.rv-stars').addEventListener('mouseover', (e) => { const b = e.target.closest('[data-n]'); if (b) paint(+b.dataset.n); });
  form.querySelector('.rv-stars').addEventListener('mouseleave', () => paint(rating));
  el.querySelector('.rv-write').onclick = () => { form.hidden = false; el.querySelector('.rv-write').hidden = true; form.querySelector('[data-n="5"]').focus(); };
  form.querySelector('.rv-cancel').onclick = () => { form.hidden = true; el.querySelector('.rv-write').hidden = !!(doneKey && localStorage.getItem(doneKey)); };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = form.querySelector('.rv-err');
    if (!rating) { err.textContent = 'Tap the stars to choose a rating.'; return; }
    const btn = form.querySelector('.rv-send'); btn.disabled = true; btn.textContent = 'Posting…';
    try {
      const r = await fetch('/api/reviews', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rating, text: form.text.value, name: form.name.value, service: service || form.service?.value || 'app', ref, key }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Could not post the review');
      if (doneKey) localStorage.setItem(doneKey, '1');
      form.hidden = true; form.reset(); rating = 0; paint(0);
      el.querySelector('.rv-write').hidden = !!ref;
      el.querySelector('.rv-sum').insertAdjacentHTML('afterend', '<p class="rv-thanks">Thank you! Your review is live.</p>');
      setTimeout(() => el.querySelector('.rv-thanks')?.remove(), 5000);
      add(j);
    } catch (ex) { err.textContent = ex.message; }
    finally { btn.disabled = false; btn.textContent = 'Post review'; }
  });

  const item = (r) => `<li data-id="${esc(r.id)}"><div class="rv-top"><span class="rv-s" aria-label="${r.rating} out of 5">${stars(r.rating)}</span>${r.verified ? '<span class="rv-ver" title="Written by someone who used this service">✓ Verified trip</span>' : ''}<span class="rv-svc">${esc(SERVICES[r.service] || r.service)}</span></div>
      ${r.text ? `<p>${esc(r.text)}</p>` : ''}<small>${esc(r.name)} · ${esc(ago(r.at))}</small></li>`;
  function renderSummary() {
    const s = el.querySelector('.rv-sum');
    if (!data?.count) { s.innerHTML = '<p class="rv-empty">No reviews yet. Be the first to tell others how it went.</p>'; return; }
    const max = Math.max(...data.stars, 1);
    s.innerHTML = `<div class="rv-avg"><b>${data.avg.toFixed(1)}</b><span class="rv-s">${stars(Math.round(data.avg))}</span><small>${data.count} review${data.count > 1 ? 's' : ''}${data.verified ? ` · ${data.verified} verified` : ''}</small></div>
      <div class="rv-bars">${data.stars.map((n, i) => `<div><span>${5 - i}★</span><i style="--w:${Math.round((n / max) * 100)}%"></i><em>${n}</em></div>`).join('')}</div>`;
  }
  const list = () => el.querySelector('.rv-list');
  function add(r) {
    if (service && r.service !== service) return;
    if (list().querySelector(`[data-id="${CSS.escape(r.id)}"]`)) return;
    data = data || { count: 0, avg: 0, verified: 0, stars: [0, 0, 0, 0, 0] };
    data.avg = (data.avg * data.count + r.rating) / (data.count + 1); data.count += 1; data.stars[5 - r.rating] += 1; if (r.verified) data.verified += 1;
    renderSummary();
    list().insertAdjacentHTML('afterbegin', item(r));
    list().firstElementChild.classList.add('rv-new');
    while (list().children.length > limit) list().lastElementChild.remove();
  }
  fetch(`/api/reviews?limit=${limit}${service ? `&service=${service}` : ''}`).then((r) => r.json()).then((j) => {
    data = j; renderSummary(); list().innerHTML = j.reviews.map(item).join('');
  }).catch(() => { el.querySelector('.rv-sum').innerHTML = '<p class="rv-empty">Reviews could not be loaded.</p>'; });
  subscribe('review', (m) => add(m.review));
}

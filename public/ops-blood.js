// Control room: blood banks on the map (own category, crimson drop), live blood requests and
// walking-blood-bank answers in the activity log, new public reviews, and the demo-contact share buttons.
import { subscribe } from './live.js';
import { shareListHtml, loadContacts, mountContactEditor, waLink } from './contacts.js';
import { addStrings, applyI18n } from './i18n.js';

addStrings('en', { 'legend.blood': 'Blood bank', 'menu.demo': 'Demo contacts', 'menu.demoDesc': 'These numbers get the live tracking link every time you dispatch a unit. Saved on this computer only.' });
addStrings('hi', { 'legend.blood': 'ब्लड बैंक', 'menu.demo': 'डेमो संपर्क', 'menu.demoDesc': 'हर बार यूनिट भेजने पर इन नंबरों को लाइव ट्रैकिंग लिंक मिलेगा। सिर्फ़ इसी कंप्यूटर पर सेव।' });

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const GROUPS = ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];
export const DEMO_KEY = 'evrs.demoContacts';
export const demoContacts = () => loadContacts(DEMO_KEY);

export function initBlood({ map, log, toast, $ }) {
  // ---- blood banks layer (DOM markers survive base-map style changes) ----
  const markers = [];
  const reqMarkers = new Map();
  fetch('/api/blood').then((r) => r.json()).then((j) => {
    for (const b of j.banks) {
      const el = document.createElement('div');
      el.className = 'blood-mk'; el.title = b.name; el.setAttribute('aria-label', b.name);
      const html = `<div class="bb-pop"><b>${esc(b.name)}</b><small>${esc(b.address)} · ${b.open_24x7 ? 'open 24×7' : 'call ahead'}</small>
        <div class="bb-stock">${GROUPS.map((g) => `<span class="${(b.stock[g] || 0) ? '' : 'z'}"><b>${b.stock[g] || 0}</b>${g}</span>`).join('')}</div>
        <small>${esc(b.phone)} (${esc(b.phone_note)}) · stock is demo data · <a href="/blood#banks" target="_blank">Blood desk ↗</a></small></div>`;
      markers.push(new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([b.lng, b.lat]).setPopup(new maplibregl.Popup({ offset: 22, maxWidth: '300px' }).setHTML(html)).addTo(map));
    }
    for (const r of j.requests) showRequest(r, false);
    log(`🩸 Blood service online: ${j.banks.length} blood banks, ${j.donors.filter((d) => d.eligible).length} walking-blood-bank donors ready`, 'ok');
  }).catch(() => {});

  function showRequest(r, announce = true) {
    let m = reqMarkers.get(r.id);
    if (r.status !== 'open') { m?.remove(); reqMarkers.delete(r.id); return; }
    if (!m) {
      const el = document.createElement('div'); el.className = 'blood-req-mk'; el.textContent = r.group;
      m = new maplibregl.Marker({ element: el }).setLngLat([r.lng, r.lat]).addTo(map);
      reqMarkers.set(r.id, m);
      if (announce) { log(`🩸 Blood needed: <b>${esc(r.group)} × ${r.units}</b> at ${esc(r.hospital || r.place || 'Jaipur')} · ${r.banks.length} banks with stock, ${r.donors.length} donors alerted`, 'warn'); toast(`Blood request: ${r.group} × ${r.units}`); }
    }
    m.setPopup(new maplibregl.Popup({ offset: 14 }).setHTML(`<div class="bb-pop"><b>${esc(r.group)} × ${r.units} · ${esc(r.urgency_label || '')}</b><small>${esc(r.hospital || r.place || '')}</small><small>${r.accepted} donor${r.accepted === 1 ? '' : 's'} coming · ${r.donors.filter((d) => d.status === 'alerted').length} still deciding</small></div>`));
  }
  const seenAccept = new Set();
  subscribe('blood', (msg) => {
    const r = msg.r;
    const isNew = !reqMarkers.has(r.id) && r.status === 'open';
    showRequest(r, isNew);
    for (const d of r.donors) if (d.status === 'accepted' && !seenAccept.has(r.id + d.id)) { seenAccept.add(r.id + d.id); log(`🩸 Donor ${esc(d.id)} (${esc(d.group)}, ${esc(d.area)}) is going to ${esc(r.hospital || r.place || 'the patient')} · ~${d.eta_min} min`, 'ok'); }
    if (r.status === 'fulfilled') log(`🩸 Blood arranged for ${esc(r.group)} request ${esc(r.id)}`, 'ok');
  });
  subscribe('review', (m) => log(`⭐ New ${m.review.verified ? 'verified ' : ''}review: ${'★'.repeat(m.review.rating)}${m.review.text ? ` "${esc(m.review.text.slice(0, 80))}${m.review.text.length > 80 ? '…' : ''}"` : ''}`, m.review.rating >= 4 ? 'ok' : 'warn'));
  subscribe('reset', () => { for (const m of reqMarkers.values()) m.remove(); reqMarkers.clear(); });

  // ---- legend ----
  const legend = document.querySelector('.legend');
  if (legend) {
    legend.insertAdjacentHTML('beforeend', '<span><i class="drop" style="--c:var(--blood)"></i><span data-i18n="legend.blood">Blood bank</span></span>');
    applyI18n(legend);
  }

  // ---- ⋮ menu: demo contacts (your friend's phone gets the live link on every dispatch) ----
  const menu = document.querySelector('#moreMenu');
  if (menu) {
    menu.insertAdjacentHTML('beforeend', `<div class="more-h demo-h"><span data-i18n="menu.demo">Demo contacts</span><small id="demoCnt"></small></div>
      <div class="demo-box"><p data-i18n="menu.demoDesc">These numbers get the live tracking link every time you dispatch a unit. Saved on this computer only.</p><div id="demoEditor"></div></div>`);
    const cnt = (l) => { $('#demoCnt').textContent = l.length ? `${l.length}` : ''; };
    const ed = mountContactEditor($('#demoEditor'), { key: DEMO_KEY, relations: [], placeholderName: "Friend's name", onChange: cnt });
    cnt(ed.get());
    // removing a contact re-draws the list: keep that click from counting as a click outside the menu
    menu.querySelector('.demo-box').addEventListener('click', (e) => e.stopPropagation());
    applyI18n(menu);
  }

  // after a dispatch: show who gets the live link (one-tap WhatsApp / SMS if the server can't text)
  function afterDispatch(d) {
    if (!d.family_share?.length) return;
    const sent = d.family_share.filter((c) => c.status === 'sent' || c.status === 'sending').length;
    log(`📲 Live link for <b>${esc(d.vehicle.callsign)}</b> → ${d.family_share.map((c) => esc(c.name)).join(', ')}${sent ? ' (texted)' : ''}`, 'ok');
    if (d.sms) return;
    // demo team member for this service (fire -> Anjali, ...): open WhatsApp with the live link straight away.
    // Browsers may block the new tab; the WhatsApp button in the box below still works then.
    const mate = d.family_share.find((c) => c.relation === 'team');
    let opened = false;
    if (mate) { try { const w = window.open(waLink(mate.phone, mate.message), '_blank'); if (w) { w.opener = null; opened = true; } } catch {} }
    if (mate) log(`💬 ${opened ? 'WhatsApp opened for' : 'Tap WhatsApp to send the link to'} <b>${esc(mate.name)}</b> (${esc(d.vehicle.type)} team)`, 'ok');
    const box = document.createElement('div');
    box.className = 'share-pop glass';
    box.innerHTML = `<div class="sp-h"><b>Send ${esc(d.vehicle.callsign)}'s live link</b><button type="button" aria-label="Close">✕</button></div>${shareListHtml(d.family_share, { sms: false })}`;
    box.querySelector('button').onclick = () => box.remove();
    document.querySelectorAll('.share-pop').forEach((x) => x.remove());
    document.querySelector('.stage')?.appendChild(box);
    setTimeout(() => box.remove(), 60000);
  }
  return { afterDispatch };
}

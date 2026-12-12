// Saved phone contacts (family on the SOS page, demo friends in the control room) and share links.
// Contacts stay on this device (localStorage); they are only sent with an emergency request.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function normalisePhone(raw) {
  const d = String(raw || '').replace(/[^\d+]/g, '');
  if (/^\+\d{8,15}$/.test(d)) return d;
  if (/^0?\d{10}$/.test(d)) return '+91' + d.slice(-10);
  if (/^91\d{10}$/.test(d)) return '+' + d;
  return null;
}
export const prettyPhone = (p) => (p && p.startsWith('+91') && p.length === 13 ? `+91 ${p.slice(3, 8)} ${p.slice(8)}` : p || '');
export const waLink = (phone, text) => `https://wa.me/${String(phone).replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
export const smsLink = (phone, text) => `sms:${phone}?body=${encodeURIComponent(text)}`;

export function loadContacts(key) { try { return JSON.parse(localStorage.getItem(key) || '[]').filter((c) => c && c.phone); } catch { return []; } }
export function saveContacts(key, list) { localStorage.setItem(key, JSON.stringify(list.slice(0, 5))); }

// Editable list: name + phone (+ relation). onChange(list) after every add / remove.
export function mountContactEditor(el, { key, relations = ['Mother', 'Father', 'Spouse', 'Brother', 'Sister', 'Son', 'Daughter', 'Friend', 'Neighbour'], placeholderName = 'Name', onChange, max = 5 } = {}) {
  let list = loadContacts(key);
  const render = () => {
    el.innerHTML = `<ul class="ct-list">${list.map((c, i) => `<li><span class="ct-av" aria-hidden="true">${esc((c.name || '?')[0].toUpperCase())}</span><span class="ct-txt"><b>${esc(c.name)}</b><small>${esc([c.relation, prettyPhone(c.phone)].filter(Boolean).join(' · '))}</small></span><button type="button" class="ct-del" data-i="${i}" aria-label="Remove ${esc(c.name)}">✕</button></li>`).join('')}</ul>
      ${list.length < max ? `<form class="ct-add" novalidate>
        <input name="name" maxlength="40" placeholder="${esc(placeholderName)}" autocomplete="off" aria-label="Contact name" />
        <input name="phone" type="tel" inputmode="tel" placeholder="Mobile number" autocomplete="off" aria-label="Mobile number" />
        ${relations.length ? `<select name="relation" aria-label="Relation"><option value="">Relation</option>${relations.map((r) => `<option>${esc(r)}</option>`).join('')}</select>` : ''}
        <button type="submit">Add</button>
        <p class="ct-err" role="alert"></p>
      </form>` : `<p class="ct-note">Up to ${max} contacts.</p>`}`;
  };
  el.addEventListener('click', (e) => {
    const b = e.target.closest('.ct-del'); if (!b) return;
    list.splice(+b.dataset.i, 1); saveContacts(key, list); render(); onChange?.(list);
  });
  el.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target, phone = normalisePhone(f.phone.value);
    const err = f.querySelector('.ct-err');
    if (!phone) { err.textContent = 'Enter a valid mobile number (10 digits, or with +country code).'; f.phone.focus(); return; }
    if (list.some((c) => c.phone === phone)) { err.textContent = 'This number is already in the list.'; return; }
    list.push({ name: f.name.value.trim().slice(0, 40) || 'Contact', phone, relation: f.relation?.value || null });
    saveContacts(key, list); render(); onChange?.(list);
    el.querySelector('.ct-add input[name="name"]')?.focus();
  });
  render();
  return { get: () => list.slice(), refresh: () => { list = loadContacts(key); render(); } };
}

// Status + one-tap buttons for each contact the server knows about.
// share: [{ name, relation, phone, status, message }] from the server. sms: whether the server texts by itself.
export function shareListHtml(share, { sms } = {}) {
  if (!share?.length) return '';
  const word = { sent: 'Text sent ✓', sending: 'Sending text…', failed: 'Text failed: send it yourself', share: 'Tap to send' };
  return `<ul class="ct-share">${share.map((c) => `<li>
      <span class="ct-av" aria-hidden="true">${esc((c.name || '?')[0].toUpperCase())}</span>
      <span class="ct-txt"><b>${esc(c.name)}</b><small>${esc(prettyPhone(c.phone))} · <span class="st st-${esc(c.status)}">${esc(word[c.status] || c.status)}</span></small></span>
      ${c.status === 'sent' ? '' : `<a class="ct-btn wa" href="${esc(waLink(c.phone, c.message))}" target="_blank" rel="noopener">WhatsApp</a><a class="ct-btn" href="${esc(smsLink(c.phone, c.message))}">SMS</a>`}
    </li>`).join('')}</ul>${sms ? '' : '<p class="ct-note">Each button opens WhatsApp or Messages with the live tracking link filled in. Press send.</p>'}`;
}

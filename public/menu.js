// ☰ menu: one tap to reach everything else. Team on WhatsApp (fire / ambulance / police, from
// data/team.json via /api/config), the services, the control-room apps and the emergency numbers.
// Any button with [data-menu-btn] opens it.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pretty = (p) => { const m = String(p).match(/^\+91(\d{5})(\d{5})$/); return m ? `+91 ${m[1]} ${m[2]}` : p; };
const wa = (p, text) => `https://wa.me/${String(p).replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;

const TEAM = [
  { key: 'fire', icon: '🚒', role: 'Fire' },
  { key: 'ambulance', icon: '🚑', role: 'Ambulance' },
  { key: 'police', icon: '🚓', role: 'Police' },
];
const LINKS = [
  ['Services', [
    ['/sos', '🆘', 'Report an emergency', 'Ambulance · fire · police'],
    ['/blood#need', '🩸', 'Need blood', 'Blood banks + donors near you'],
    ['/blood#banks', '🏥', 'Blood banks', '13 in Jaipur, on a map'],
    ['/blood#donate', '❤️', 'Become a donor', 'Walking blood bank'],
    ['/sos#reviews', '⭐', 'Reviews', 'What people say'],
  ]],
  ['Control room & crew', [
    ['/', '🗺️', 'Control room', 'Live 3D city map'],
    ['/driver', '🚑', 'Driver app', 'Crew navigation'],
    ['/hospital', '🏨', 'Hospital desk', 'Beds and arrivals'],
    ['/traffic', '🚦', 'Traffic control', 'Green corridors'],
    ['/history', '📋', 'Trip history', 'Completed trips'],
  ]],
];
const CALLS = [['112', 'Emergency'], ['108', 'Ambulance'], ['101', 'Fire'], ['100', 'Police'], ['104', 'Health / blood']];

let drawer, lastBtn;

function teamRows(team) {
  const rows = TEAM.filter((t) => team?.[t.key]).map((t) => {
    const m = team[t.key];
    const msg = `Hi ${m.name}, this is about the EVRS Jaipur ${t.role.toLowerCase()} team.`;
    return `<a class="nd-team" href="${esc(wa(m.phone, msg))}" target="_blank" rel="noopener">
      <span class="nd-ic" aria-hidden="true">${t.icon}</span>
      <span class="nd-txt"><b>${esc(t.role)} · ${esc(m.name)}</b><small>${esc(pretty(m.phone))}</small></span>
      <span class="nd-wa">WhatsApp</span></a>`;
  });
  return rows.length ? rows.join('') : '<p class="nd-empty">Team contacts load when you are online.</p>';
}

function build() {
  drawer = document.createElement('div');
  drawer.className = 'nav-drawer';
  drawer.hidden = true;
  const here = location.pathname.replace(/\/$/, '') || '/';
  drawer.innerHTML = `<div class="nd-scrim" data-close></div>
    <aside class="nd-panel" role="dialog" aria-modal="true" aria-label="Menu">
      <div class="nd-head"><b>EVRS Jaipur</b><button type="button" class="nd-x" data-close aria-label="Close menu">✕</button></div>
      <div class="nd-body">
        <h3>Talk to the team on WhatsApp</h3>
        <div class="nd-teams">${teamRows(cachedTeam())}</div>
        ${LINKS.map(([h, items]) => `<h3>${esc(h)}</h3><nav class="nd-links">${items.map(([href, ic, t, sub]) => {
          const cur = href.split('#')[0] === here && !href.includes('#');
          return `<a href="${href}"${cur ? ' aria-current="page"' : ''}><span class="nd-ic" aria-hidden="true">${ic}</span><span class="nd-txt"><b>${esc(t)}</b><small>${esc(sub)}</small></span></a>`;
        }).join('')}</nav>`).join('')}
        <h3>Emergency numbers</h3>
        <div class="nd-calls">${CALLS.map(([n, w]) => `<a href="tel:${n}"><b>${n}</b><small>${w}</small></a>`).join('')}</div>
      </div>
    </aside>`;
  document.body.appendChild(drawer);
  drawer.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) return close();
    const a = e.target.closest('a');
    if (a && !a.target) close(false);   // same-page links (e.g. /blood#banks) close the menu
  });
  fetch('/api/config').then((r) => r.json()).then((c) => {
    if (!c.team) return;
    try { localStorage.setItem('evrs.team', JSON.stringify(c.team)); } catch {}
    drawer.querySelector('.nd-teams').innerHTML = teamRows(c.team);
  }).catch(() => {});
}
function cachedTeam() { try { return JSON.parse(localStorage.getItem('evrs.team') || 'null'); } catch { return null; } }

function open(btn) {
  if (!drawer) build();
  lastBtn = btn;
  drawer.hidden = false;
  requestAnimationFrame(() => drawer.classList.add('open'));
  document.querySelectorAll('[data-menu-btn]').forEach((b) => b.setAttribute('aria-expanded', 'true'));
  drawer.querySelector('.nd-x').focus();
}
function close(refocus = true) {
  if (!drawer || drawer.hidden) return;
  drawer.classList.remove('open');
  document.querySelectorAll('[data-menu-btn]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  setTimeout(() => { drawer.hidden = true; }, 220);
  if (refocus) lastBtn?.focus();
}

document.querySelectorAll('[data-menu-btn]').forEach((b) => {
  b.setAttribute('aria-expanded', 'false');
  b.setAttribute('aria-haspopup', 'dialog');
  b.addEventListener('click', () => open(b));
});
addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

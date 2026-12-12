// Installable app support, loaded by every page:
//   - registers the service worker (sw.js)
//   - "Install app": any element with [data-install] is shown when the browser can install, and installs on click
//   - pages whose <script src="pwa.js" data-banner> asks for it get an install banner (phones: driver, SOS);
//     on iPhone/iPad, which has no install prompt, the banner explains "Share → Add to Home Screen"
//   - a small "Offline" pill while the network is gone
const me = document.querySelector('script[src$="pwa.js"]');
const BANNER = !!me?.hasAttribute('data-banner');
const DISMISS_KEY = 'evrs.installDismissed';
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const STR = {
  en: { install: 'Install app', installT: 'Install EVRS on this device', installD: 'Opens full screen from your home screen, even on a weak network.', later: 'Not now', iosT: 'Add EVRS to your Home Screen', iosD: 'Tap the Share button {share} then “Add to Home Screen”.', offline: 'Offline · live updates paused', online: 'Back online' },
  hi: { install: 'ऐप इंस्टॉल करें', installT: 'इस डिवाइस पर EVRS इंस्टॉल करें', installD: 'होम स्क्रीन से फ़ुल स्क्रीन खुलेगा, कमज़ोर नेटवर्क पर भी।', later: 'अभी नहीं', iosT: 'EVRS को होम स्क्रीन पर जोड़ें', iosD: 'शेयर बटन {share} दबाएँ, फिर “Add to Home Screen”।', offline: 'ऑफ़लाइन · लाइव अपडेट रुके हैं', online: 'फिर से ऑनलाइन' },
};
const s = (k) => (STR[localStorage.getItem('evrs-lang')] || STR.en)[k] || STR.en[k];
const SHARE_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px"><path d="M12 3v12M8 7l4-4 4 4M5 11v9h14v-9"/></svg>';

// ---- service worker ----
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('Service worker not registered:', e)));
}

// ---- styles (pages use different stylesheets, so these are self-contained) ----
const css = document.createElement('style');
css.textContent = `
.pwa-pill { position: fixed; left: 50%; top: max(10px, env(safe-area-inset-top)); transform: translateX(-50%); z-index: 9999; padding: 6px 12px; border-radius: 99px; font: 600 12px/1.2 system-ui, "Segoe UI", sans-serif; letter-spacing: .02em; color: #0b0e12; background: #ffb020; box-shadow: 0 6px 20px rgba(0,0,0,.35); pointer-events: none; transition: opacity .3s; }
.pwa-pill.ok { background: #d4ff3a; }
.pwa-pill.gone { opacity: 0; }
.pwa-banner { position: fixed; left: 12px; right: 12px; bottom: max(12px, env(safe-area-inset-bottom)); z-index: 9998; margin: 0 auto; max-width: 440px; display: grid; grid-template-columns: 44px 1fr; gap: 4px 12px; align-items: center; padding: 14px; border-radius: 6px; background: #0d1014; color: #e9edf2; border: 1px solid rgba(196,220,255,.18); border-top: 3px solid #d4ff3a; box-shadow: 0 18px 50px rgba(0,0,0,.5); font: 14px/1.4 system-ui, "Segoe UI", sans-serif; animation: pwa-up .35s cubic-bezier(.2,.8,.2,1); }
.pwa-banner.top { bottom: auto; top: calc(88px + env(safe-area-inset-top)); border-top-width: 1px; border-bottom: 3px solid #d4ff3a; }
.pwa-banner img { width: 44px; height: 44px; border-radius: 10px; grid-row: span 2; }
.pwa-banner b { font-size: 14.5px; }
.pwa-banner p { margin: 0; color: #9aa4b2; font-size: 12.5px; }
.pwa-banner .acts { grid-column: 1 / -1; display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }
.pwa-banner button { border: 0; border-radius: 3px; padding: 9px 14px; font: 700 13px system-ui, sans-serif; cursor: pointer; }
.pwa-banner .go { background: #d4ff3a; color: #0b0e12; }
.pwa-banner .no { background: transparent; color: #9aa4b2; }
@keyframes pwa-up { from { transform: translateY(20px); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .pwa-banner { animation: none; } }
`;
document.head.appendChild(css);

// ---- install ----
let deferred = null;
const installEls = () => document.querySelectorAll('[data-install]');
function syncInstallEls() { installEls().forEach((el) => { el.hidden = !deferred || standalone; }); }
async function install() {
  if (!deferred) return false;
  const prompt = deferred; deferred = null; syncInstallEls();
  prompt.prompt();
  const { outcome } = await prompt.userChoice;
  removeBanner();
  return outcome === 'accepted';
}
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();             // we show our own button / banner instead of the mini-infobar
  deferred = e;
  syncInstallEls();
  if (BANNER) setTimeout(() => showBanner('prompt'), 2500);
});
addEventListener('appinstalled', () => { deferred = null; syncInstallEls(); removeBanner(); });
document.addEventListener('click', (e) => { if (e.target.closest('[data-install]')) install(); });
document.addEventListener('DOMContentLoaded', syncInstallEls);
syncInstallEls();

function iconHref() { return document.querySelector('link[rel="apple-touch-icon"]')?.href || '/icons/control-192.png'; }
function removeBanner() { document.querySelector('.pwa-banner')?.remove(); }
function showBanner(kind) {
  if (standalone || document.querySelector('.pwa-banner')) return;
  if (document.querySelector('.gate:not(.hidden)')) { setTimeout(() => showBanner(kind), 4000); return; }   // never cover the sign-in screen
  if (Date.now() - Number(localStorage.getItem(DISMISS_KEY) || 0) < 7 * 864e5) return;   // asked again after a week
  if (kind === 'prompt' && !deferred) return;
  const b = document.createElement('div');
  // map pages (driver, tracking): the bottom belongs to the sheet and its buttons, so the banner goes on top
  b.className = 'pwa-banner' + (document.querySelector('.sheet') ? ' top' : ''); b.setAttribute('role', 'dialog'); b.setAttribute('aria-label', s(kind === 'ios' ? 'iosT' : 'installT'));
  b.innerHTML = `<img src="${iconHref()}" alt="" /><b>${s(kind === 'ios' ? 'iosT' : 'installT')}</b>
    <p>${kind === 'ios' ? s('iosD').replace('{share}', SHARE_ICON) : s('installD')}</p>
    <div class="acts"><button type="button" class="no">${s('later')}</button>${kind === 'ios' ? '' : `<button type="button" class="go">${s('install')}</button>`}</div>`;
  b.querySelector('.no').onclick = () => { localStorage.setItem(DISMISS_KEY, String(Date.now())); removeBanner(); };
  b.querySelector('.go')?.addEventListener('click', install);
  document.body.appendChild(b);
}
if (BANNER && ios && !standalone) setTimeout(() => showBanner('ios'), 3000);

// ---- offline pill ----
let pill = null, pillTimer = null;
function netState() {
  clearTimeout(pillTimer);
  if (!navigator.onLine) {
    pill ||= document.body.appendChild(Object.assign(document.createElement('div'), { className: 'pwa-pill' }));
    pill.setAttribute('role', 'status');
    pill.className = 'pwa-pill'; pill.textContent = s('offline');
  } else if (pill) {
    pill.className = 'pwa-pill ok'; pill.textContent = s('online');
    pillTimer = setTimeout(() => { pill.classList.add('gone'); }, 2500);
  }
}
addEventListener('online', netState);
addEventListener('offline', netState);
if (!navigator.onLine) addEventListener('DOMContentLoaded', netState);

export { install };

// ---- map pages: track the bottom sheet's height so floating buttons can sit just above it ----
function watchSheet() {
  const sheet = document.querySelector('.sheet');
  if (!sheet || !('ResizeObserver' in window)) return;
  const set = () => document.documentElement.style.setProperty('--sheet-h', `${Math.round(sheet.getBoundingClientRect().height)}px`);
  new ResizeObserver(set).observe(sheet);
  addEventListener('resize', set);
  set();
}
if (document.readyState === 'loading') addEventListener('DOMContentLoaded', watchSheet); else watchSheet();

// Crew sign-in for the driver app (/driver): ambulance drivers, police and fire crews.
// Google, Apple, email + password (sign up, verify, forgot password), phone + SMS OTP, or name + crew PIN.
// The control-room pages are open and do not use this.
import { t as tr, applyI18n, onLangChange, addStrings } from './i18n.js';

const TOKEN_KEY = 'evrs.crewToken';
export const crewHeaders = () => { const t = localStorage.getItem(TOKEN_KEY); return t ? { 'X-Dispatcher-Token': t } : {}; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = (path, opts = {}) => fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...crewHeaders(), ...(opts.headers || {}) } })
  .then(async (r) => { const b = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(b.error || `Request failed (${r.status})`), { status: r.status, code: b.code }); return b; });

// sign-in screen text (English + Hindi; other languages fall back to English)
addStrings('en', {
  'auth.google': 'Continue with Google', 'auth.apple': 'Continue with Apple', 'auth.or': 'or',
  'auth.email': 'Email', 'auth.phone': 'Phone', 'auth.show': 'Show password',
  'auth.createH': 'Create your account', 'auth.resetH': 'Reset your password', 'auth.resetDesc': 'We’ll email you a link to choose a new password.',
  'auth.emailL': 'Email address', 'auth.password': 'Password', 'auth.confirm': 'Confirm password',
  'auth.forgot': 'Forgot password?', 'auth.create': 'Create account', 'auth.sendLink': 'Send reset link',
  'auth.new': 'New here?', 'auth.back': '← Back to sign in',
  'auth.mobile': 'Mobile number', 'auth.smsNote': 'We’ll text you a 6-digit code. Other countries: type the number with +code.',
  'auth.code': '6-digit code', 'auth.sendCode': 'Send code', 'auth.verify': 'Verify & sign in', 'auth.change': 'Change number',
  'auth.resend': 'Resend code', 'auth.resendIn': 'Resend code in {s}s', 'auth.sentTo': 'Code sent to {n}.', 'auth.codeResent': 'New code sent.',
  'auth.resendVerify': 'Resend verification email', 'auth.verifySent': 'Account created. Open the link we emailed you, then sign in.',
  'auth.resetSent': 'If {e} has an account, a reset link is on its way. Check spam too.', 'auth.mismatch': 'The two passwords don’t match.',
  'auth.whoTitle': 'Signed in · tap to sign out',
  'crew.title': 'Crew sign-in', 'crew.desc': 'For ambulance, fire and police crews. Sign in to get jobs and share your location with the control room.', 'crew.signOutQ': 'Sign out of EVRS Driver?',
});
addStrings('hi', {
  'auth.google': 'Google से जारी रखें', 'auth.apple': 'Apple से जारी रखें', 'auth.or': 'या',
  'auth.email': 'ईमेल', 'auth.phone': 'फ़ोन', 'auth.show': 'पासवर्ड दिखाएँ',
  'auth.createH': 'अपना खाता बनाएँ', 'auth.resetH': 'पासवर्ड रीसेट करें', 'auth.resetDesc': 'नया पासवर्ड चुनने के लिए हम आपको एक लिंक ईमेल करेंगे।',
  'auth.emailL': 'ईमेल पता', 'auth.password': 'पासवर्ड', 'auth.confirm': 'पासवर्ड दोबारा लिखें',
  'auth.forgot': 'पासवर्ड भूल गए?', 'auth.create': 'खाता बनाएँ', 'auth.sendLink': 'रीसेट लिंक भेजें',
  'auth.new': 'नए हैं?', 'auth.back': '← साइन इन पर वापस',
  'auth.mobile': 'मोबाइल नंबर', 'auth.smsNote': 'हम आपको 6 अंकों का कोड SMS करेंगे। दूसरे देश: नंबर +कोड के साथ लिखें।',
  'auth.code': '6 अंकों का कोड', 'auth.sendCode': 'कोड भेजें', 'auth.verify': 'पुष्टि करें और साइन इन करें', 'auth.change': 'नंबर बदलें',
  'auth.resend': 'कोड फिर भेजें', 'auth.resendIn': '{s} सेकंड में कोड फिर भेजें', 'auth.sentTo': 'कोड {n} पर भेजा गया।', 'auth.codeResent': 'नया कोड भेजा गया।',
  'auth.resendVerify': 'पुष्टि ईमेल फिर भेजें', 'auth.verifySent': 'खाता बन गया। ईमेल में आया लिंक खोलें, फिर साइन इन करें।',
  'auth.resetSent': 'अगर {e} का खाता है, तो रीसेट लिंक भेज दिया गया है। स्पैम भी देखें।', 'auth.mismatch': 'दोनों पासवर्ड मेल नहीं खाते।',
  'auth.whoTitle': 'साइन इन · साइन आउट के लिए टैप करें',
  'crew.title': 'क्रू साइन-इन', 'crew.desc': 'एम्बुलेंस, फ़ायर और पुलिस क्रू के लिए। काम पाने और कंट्रोल रूम से अपनी लोकेशन साझा करने के लिए साइन इन करें।', 'crew.signOutQ': 'EVRS Driver से साइन आउट करें?',
});

// Shows the sign-in screen until a crew member is signed in.
// chip: optional button that shows the signed-in name and signs out when tapped.
// Returns { ready: Promise<name> (first sign-in), signOut() }.
export function mountCrewSignIn({ chip = null, onSignedIn, onSignedOut } = {}) {
  const who = chip;
  let resolveFirst; const first = new Promise((r) => { resolveFirst = r; });
  const gate = document.createElement('div');
  gate.className = 'gate hidden';
  const eye = '<button type="button" class="peek" data-peek data-i18n-title="auth.show">◉</button>';
  gate.innerHTML = `<div class="gate-card" role="dialog" aria-modal="true" aria-labelledby="gateTitle">
      <div class="gate-mark" aria-hidden="true"></div>
      <h2 id="gateTitle" data-i18n="crew.title">Crew sign-in</h2>
      <p class="muted" data-i18n="crew.desc">For ambulance, fire and police crews. Sign in to get jobs and share your location with the control room.</p>
      <div class="sso">
        <button type="button" class="sso-btn" data-sso="google"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.2-2.1 3.5-5.1 3.5-8.8z"/><path fill="#34A853" d="M12 24c3.2 0 6-1.1 7.9-2.9l-3.9-3c-1 .7-2.4 1.1-4 1.1-3.1 0-5.7-2.1-6.7-4.9H1.3v3.1A12 12 0 0 0 12 24z"/><path fill="#FBBC05" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.6h-4a12 12 0 0 0 0 10.8l4-3.1z"/><path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.3 6.6l4 3.1C6.3 6.9 8.9 4.8 12 4.8z"/></svg><span data-i18n="auth.google">Continue with Google</span></button>
        <button type="button" class="sso-btn" data-sso="apple"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.4 12.6c0-2.6 2.1-3.8 2.2-3.9-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.4-.9-1.7 0-3.3 1-4.2 2.6-1.8 3.1-.5 7.7 1.3 10.2.8 1.2 1.8 2.6 3.1 2.5 1.3 0 1.7-.8 3.3-.8 1.5 0 1.9.8 3.3.8 1.4 0 2.2-1.2 3-2.5.9-1.4 1.3-2.8 1.3-2.9 0 0-2.6-1-2.6-4zM13.9 4.9c.7-.8 1.2-2 1-3.1-1 0-2.2.7-2.9 1.5-.6.7-1.2 1.9-1 3 1.1.1 2.2-.6 2.9-1.4z"/></svg><span data-i18n="auth.apple">Continue with Apple</span></button>
      </div>
      <div class="or"><span data-i18n="auth.or">or</span></div>
      <div class="gate-tabs" role="tablist">
        <button type="button" role="tab" data-tab="email" data-i18n="auth.email">Email</button>
        <button type="button" role="tab" data-tab="phone" data-i18n="auth.phone">Phone</button>
        <button type="button" role="tab" data-tab="pin" data-i18n="gate.pin">PIN</button>
      </div>

      <form class="pane" data-pane="email" data-mode="signin" novalidate>
        <p class="pane-h" data-show="signup" data-i18n="auth.createH">Create your account</p>
        <p class="pane-h" data-show="reset" data-i18n="auth.resetH">Reset your password</p>
        <p class="muted small" data-show="reset" data-i18n="auth.resetDesc">We’ll email you a link to choose a new password.</p>
        <label data-show="signup"><span data-i18n="gate.name">Your name</span><input name="dname" maxlength="40" autocomplete="name" placeholder="e.g. Priya Sharma" /></label>
        <label><span data-i18n="auth.emailL">Email address</span><input name="email" type="email" autocomplete="username" inputmode="email" placeholder="you@example.com" /></label>
        <label data-show="signin signup"><span data-i18n="auth.password">Password</span><span class="pw"><input name="password" type="password" autocomplete="current-password" minlength="6" placeholder="••••••••" />${eye}</span></label>
        <label data-show="signup"><span data-i18n="auth.confirm">Confirm password</span><span class="pw"><input name="password2" type="password" autocomplete="new-password" minlength="6" placeholder="••••••••" />${eye}</span></label>
        <button type="button" class="link right" data-show="signin" data-mode-to="reset" data-i18n="auth.forgot">Forgot password?</button>
        <button class="primary" type="submit" data-show="signin" data-i18n="gate.signin">Sign in</button>
        <button class="primary" type="submit" data-show="signup" data-i18n="auth.create">Create account</button>
        <button class="primary" type="submit" data-show="reset" data-i18n="auth.sendLink">Send reset link</button>
        <p class="switch" data-show="signin"><span data-i18n="auth.new">New here?</span> <button type="button" class="link" data-mode-to="signup" data-i18n="auth.create">Create account</button></p>
        <p class="switch" data-show="signup reset"><button type="button" class="link" data-mode-to="signin" data-i18n="auth.back">← Back to sign in</button></p>
      </form>

      <form class="pane" data-pane="phone" data-step="number" novalidate>
        <label data-show="number"><span data-i18n="auth.mobile">Mobile number</span><span class="tel"><b>+91</b><input name="phone" type="tel" autocomplete="tel" inputmode="tel" placeholder="98765 43210" /></span></label>
        <p class="muted small" data-show="number" data-i18n="auth.smsNote">We’ll text you a 6-digit code. Other countries: type the number with +code.</p>
        <p class="muted small" data-show="code" data-k="sentTo"></p>
        <label data-show="code"><span data-i18n="auth.code">6-digit code</span><input name="otp" class="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="\\d{6}" placeholder="______" /></label>
        <button class="primary" type="submit" data-show="number" data-i18n="auth.sendCode">Send code</button>
        <button class="primary" type="submit" data-show="code" data-i18n="auth.verify">Verify &amp; sign in</button>
        <p class="switch" data-show="code"><button type="button" class="link" data-resend></button> · <button type="button" class="link" data-change data-i18n="auth.change">Change number</button></p>
        <div class="recaptcha"></div>
      </form>

      <form class="pane" data-pane="pin" autocomplete="off">
        <label><span data-i18n="gate.name">Your name</span><input name="name" required maxlength="40" placeholder="e.g. Ramesh Meena" /></label>
        <label><span data-i18n="gate.pin">PIN</span><input name="pin" required inputmode="numeric" type="password" placeholder="••••" /></label>
        <button class="primary" type="submit" data-i18n="gate.signin">Sign in</button>
        <p class="gate-hint muted"></p>
      </form>

      <div class="gate-err" role="alert" aria-live="assertive"></div>
      <div class="gate-ok" role="status" aria-live="polite"></div>
    </div>`;
  document.body.appendChild(gate);
  applyI18n(gate);
  const g = (s) => gate.querySelector(s);
  const err = (m) => { g('.gate-err').textContent = m || ''; if (m) g('.gate-ok').textContent = ''; };
  const ok = (m) => { g('.gate-ok').textContent = m || ''; if (m) g('.gate-err').textContent = ''; };
  const showFor = (form, key, val) => form.querySelectorAll('[data-show]').forEach((el) => { el.hidden = !el.dataset.show.split(' ').includes(val); });

  // tabs
  const TAB_KEY = 'evrs.signinTab';
  function tab(name) {
    gate.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
    gate.querySelectorAll('.pane').forEach((p) => { p.hidden = p.dataset.pane !== name; });
    localStorage.setItem(TAB_KEY, name); err(''); ok('');
    setTimeout(() => [...gate.querySelectorAll(`.pane[data-pane="${name}"] input`)].find((i) => i.offsetParent)?.focus(), 30);
  }
  gate.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => tab(b.dataset.tab)));

  // email modes: signin / signup / reset
  const emailForm = g('[data-pane="email"]');
  function emailMode(m) {
    emailForm.dataset.mode = m; showFor(emailForm, 'mode', m); err(''); ok('');
    emailForm.password.autocomplete = m === 'signup' ? 'new-password' : 'current-password';
  }
  emailForm.addEventListener('click', (e) => { const b = e.target.closest('[data-mode-to]'); if (b) emailMode(b.dataset.modeTo); });
  emailMode('signin');
  gate.addEventListener('click', (e) => {
    const b = e.target.closest('[data-peek]'); if (!b) return;
    const inp = b.parentElement.querySelector('input'); inp.type = inp.type === 'password' ? 'text' : 'password';
    b.classList.toggle('on', inp.type === 'text');
  });

  // phone steps: number / code
  const phoneForm = g('[data-pane="phone"]');
  let otp = null, resendAt = 0, resendTimer = null;
  function phoneStep(s) { phoneForm.dataset.step = s; showFor(phoneForm, 'step', s); }
  phoneStep('number');
  function tickResend() {
    const b = phoneForm.querySelector('[data-resend]');
    const left = Math.ceil((resendAt - Date.now()) / 1000);
    b.disabled = left > 0;
    b.textContent = left > 0 ? tr('auth.resendIn', { s: left }) : tr('auth.resend');
    if (left <= 0) { clearInterval(resendTimer); resendTimer = null; }
  }
  async function sendCode() {
    const auth = await import('./auth.js');
    const r = await auth.sendOtp(phoneForm.phone.value, phoneForm.querySelector('.recaptcha'));
    otp = r;
    phoneForm.querySelector('[data-k="sentTo"]').textContent = tr('auth.sentTo', { n: r.number });
    phoneStep('code'); phoneForm.otp.value = ''; setTimeout(() => phoneForm.otp.focus(), 30);
    resendAt = Date.now() + 30000; clearInterval(resendTimer); resendTimer = setInterval(tickResend, 1000); tickResend();
  }
  phoneForm.querySelector('[data-change]').onclick = () => { otp = null; phoneStep('number'); err(''); ok(''); phoneForm.phone.focus(); };
  phoneForm.querySelector('[data-resend]').onclick = () => busy(phoneForm, async () => { await sendCode(); ok(tr('auth.codeResent')); });

  // a spinner state on whatever was clicked, and one error line for all methods
  let working = false;
  async function busy(el, fn) {
    if (working) return; working = true;
    gate.classList.add('busy'); el.setAttribute?.('aria-busy', 'true'); err('');
    try { await fn(); } catch (e) {
      const auth = await import('./auth.js').catch(() => null);
      if (e.code === 'email-unverified') { err(e.message); showResendVerify(true); }
      else err(e.status ? e.message : (auth ? auth.friendly(e) : e.message));
    } finally { working = false; gate.classList.remove('busy'); el.removeAttribute?.('aria-busy'); }
  }
  // the Firebase user is exchanged for a dispatcher session on our server
  async function finishFirebase(user) {
    if (!user) return;
    const auth = await import('./auth.js');
    const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ idToken: await auth.idToken(user) }) })
      .catch((e) => { if (e.code !== 'email-unverified') auth.signOutFirebase(); throw e; });
    signedIn(r);
  }
  function signedIn(r) {
    localStorage.setItem(TOKEN_KEY, r.token); setWho(r.name);
    gate.classList.add('hidden'); err(''); ok(''); showResendVerify(false);
    onSignedIn?.(r.name); resolveFirst(r.name);
  }
  function showResendVerify(on) {
    let b = g('[data-reverify]');
    if (!b && on) {
      b = Object.assign(document.createElement('button'), { type: 'button', className: 'link' }); b.dataset.reverify = '';
      b.textContent = tr('auth.resendVerify');
      b.onclick = () => busy(b, async () => { await (await import('./auth.js')).resendVerification(); ok(tr('auth.verifySent')); });
      g('.gate-err').after(b);
    }
    if (b) b.hidden = !on;
  }

  gate.querySelectorAll('[data-sso]').forEach((b) => b.addEventListener('click', () => busy(b, async () => {
    const auth = await import('./auth.js');
    await finishFirebase(await (b.dataset.sso === 'apple' ? auth.signInApple() : auth.signInGoogle()));
  })));

  emailForm.addEventListener('submit', (ev) => { ev.preventDefault(); busy(emailForm, async () => {
    const auth = await import('./auth.js');
    const f = emailForm, m = f.dataset.mode, email = f.email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw { code: 'auth/invalid-email' };
    if (m === 'reset') { await auth.resetPassword(email); ok(tr('auth.resetSent', { e: email })); return; }
    if (f.password.value.length < 6) throw { code: m === 'signup' ? 'auth/weak-password' : 'auth/missing-password' };
    if (m === 'signup') {
      if (f.password.value !== f.password2.value) throw new Error(tr('auth.mismatch'));
      await auth.signUpEmail(f.dname.value, email, f.password.value);
      emailMode('signin'); ok(tr('auth.verifySent')); showResendVerify(true);
      return;
    }
    await finishFirebase(await auth.signInEmail(email, f.password.value));
  }); });

  phoneForm.addEventListener('submit', (ev) => { ev.preventDefault(); busy(phoneForm, async () => {
    if (phoneForm.dataset.step === 'number') return sendCode();
    const code = phoneForm.otp.value.replace(/\D/g, '');
    if (code.length !== 6) throw { code: 'auth/missing-verification-code' };
    await finishFirebase(await otp.confirm(code));
    clearInterval(resendTimer); otp = null; phoneStep('number');
  }); });
  phoneForm.otp.addEventListener('input', () => { phoneForm.otp.value = phoneForm.otp.value.replace(/\D/g, '').slice(0, 6); if (phoneForm.otp.value.length === 6) phoneForm.requestSubmit(); });

  g('[data-pane="pin"]').addEventListener('submit', (ev) => { ev.preventDefault(); busy(ev.target, async () => {
    const f = new FormData(ev.target);
    signedIn(await api('/api/login', { method: 'POST', body: JSON.stringify({ name: f.get('name'), pin: f.get('pin') }) }));
  }); });

  let whoName = null;
  const setWho = (name) => { whoName = name; if (!who) return; who.textContent = name ? name : tr('gate.signin'); who.classList.toggle('on', !!name); who.title = tr('auth.whoTitle'); };
  onLangChange(() => { setWho(whoName); if (resendTimer) tickResend(); });
  async function checkLogin() {
    const s = await api('/api/login').catch(() => ({}));
    g('.gate-hint').textContent = s.demoPin ? `Demo PIN: ${s.demoPin}` : '';
    if (s.name) { setWho(s.name); onSignedIn?.(s.name); resolveFirst(s.name); return; }
    localStorage.removeItem(TOKEN_KEY); setWho(null);
    gate.classList.remove('hidden');
    tab(localStorage.getItem(TAB_KEY) || (s.demoPin ? 'pin' : 'email'));
    // coming back from a Google/Apple redirect sign-in (phones block popups)
    const auth = await import('./auth.js');
    busy(gate, async () => finishFirebase(await auth.redirectResult()));
  }
  async function signOut() {
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    localStorage.removeItem(TOKEN_KEY);
    (await import('./auth.js')).signOutFirebase();
    onSignedOut?.();
    checkLogin();
  }
  if (who) who.onclick = () => { if (confirm(tr('crew.signOutQ'))) signOut(); };
  checkLogin();
  return { ready: first, signOut };

}

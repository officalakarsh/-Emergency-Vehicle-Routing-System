// Dispatcher sign-in with Firebase Authentication: Google, Apple, email + password
// (with sign-up, email verification and password reset) and phone number + SMS OTP.
// The Firebase SDK is only downloaded when someone actually picks one of these methods.
// It runs as its own Firebase app ("evrs-auth"), so it never touches the realtime-tracking login in rt.js.
import { firebaseConfig } from './firebase-config.js';

const V = '10.12.2';
const REDIRECT_FLAG = 'evrs.authRedirect';
let fb = null;

async function load() {
  if (fb) return fb;
  const [appMod, authMod] = await Promise.all([
    import(`https://www.gstatic.com/firebasejs/${V}/firebase-app.js`),
    import(`https://www.gstatic.com/firebasejs/${V}/firebase-auth.js`),
  ]).catch(() => { throw codeErr('network-request-failed'); });
  const app = appMod.getApps().find((a) => a.name === 'evrs-auth') || appMod.initializeApp(firebaseConfig, 'evrs-auth');
  const auth = authMod.getAuth(app);
  auth.useDeviceLanguage();   // OTP SMS and reset emails in the browser's language
  fb = { ...authMod, auth };
  return fb;
}
const codeErr = (code) => Object.assign(new Error(code), { code: `auth/${code}` });

// ---- Google / Apple ----
async function popup(makeProvider) {
  const f = await load();
  const provider = makeProvider(f);
  try {
    return (await f.signInWithPopup(f.auth, provider)).user;
  } catch (e) {
    // popups are often blocked on phones: fall back to a full-page redirect
    if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') {
      sessionStorage.setItem(REDIRECT_FLAG, '1');
      await f.signInWithRedirect(f.auth, provider);
      return null;
    }
    throw e;
  }
}
export const signInGoogle = () => popup((f) => { const p = new f.GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' }); return p; });
export const signInApple = () => popup((f) => { const p = new f.OAuthProvider('apple.com'); p.addScope('email'); p.addScope('name'); return p; });

// after a redirect sign-in the page reloads: pick the result up (only loads Firebase if a redirect was started)
export async function redirectResult() {
  if (!sessionStorage.getItem(REDIRECT_FLAG)) return null;
  sessionStorage.removeItem(REDIRECT_FLAG);
  const f = await load();
  return (await f.getRedirectResult(f.auth))?.user || null;
}

// ---- email + password ----
export async function signInEmail(email, password) {
  const f = await load();
  return (await f.signInWithEmailAndPassword(f.auth, email.trim(), password)).user;
}
export async function signUpEmail(name, email, password) {
  const f = await load();
  const { user } = await f.createUserWithEmailAndPassword(f.auth, email.trim(), password);
  if (name) await f.updateProfile(user, { displayName: name.trim().slice(0, 40) });
  await f.sendEmailVerification(user, { url: location.origin + '/' });
  return user;
}
export async function resendVerification() {
  const f = await load();
  if (!f.auth.currentUser) throw codeErr('user-token-expired');
  await f.sendEmailVerification(f.auth.currentUser, { url: location.origin + '/' });
}
export async function resetPassword(email) {
  const f = await load();
  await f.sendPasswordResetEmail(f.auth, email.trim(), { url: location.origin + '/' });
}

// ---- phone + SMS OTP ----
let verifier = null;
// Indian numbers can be typed as 10 digits; anything else needs a +country code
export function normalisePhone(raw) {
  const d = String(raw || '').replace(/[^\d+]/g, '');
  if (/^\+\d{8,15}$/.test(d)) return d;
  if (/^0?\d{10}$/.test(d)) return '+91' + d.slice(-10);
  if (/^91\d{10}$/.test(d)) return '+' + d;
  return null;
}
export async function sendOtp(phone, recaptchaHost) {
  const f = await load();
  const number = normalisePhone(phone);
  if (!number) throw codeErr('invalid-phone-number');
  try { verifier?.clear(); } catch {}
  recaptchaHost.innerHTML = '';
  verifier = new f.RecaptchaVerifier(f.auth, recaptchaHost, { size: 'invisible' });
  try {
    const confirmation = await f.signInWithPhoneNumber(f.auth, number, verifier);
    return { number, confirm: async (code) => (await confirmation.confirm(String(code).trim())).user };
  } catch (e) {
    try { verifier.clear(); } catch {}
    verifier = null;
    throw e;
  }
}

// ---- session ----
export async function idToken(user) { return user.getIdToken(true); }
export async function signOutFirebase() {
  if (!fb) return;
  try { await fb.signOut(fb.auth); } catch {}
}

// Human wording for Firebase error codes (the raw codes mean nothing to a dispatcher)
const MESSAGES = {
  'configuration-not-found': 'This sign-in method is not switched on yet. An admin must enable it in Firebase → Authentication.',
  'operation-not-allowed': 'This sign-in method is not switched on yet. An admin must enable it in Firebase → Authentication.',
  'admin-restricted-operation': 'New accounts are switched off. Ask an admin to add you.',
  'unauthorized-domain': 'This website is not on Firebase’s list of allowed domains yet. An admin must add it under Authentication → Settings.',
  'popup-closed-by-user': 'The sign-in window was closed before finishing.',
  'cancelled-popup-request': 'The sign-in window was closed before finishing.',
  'user-cancelled': 'Sign-in was cancelled.',
  'account-exists-with-different-credential': 'This email already uses a different sign-in method. Use that one instead.',
  'invalid-credential': 'Wrong email or password.',
  'invalid-login-credentials': 'Wrong email or password.',
  'wrong-password': 'Wrong email or password.',
  'user-not-found': 'Wrong email or password.',
  'invalid-email': 'That email address doesn’t look right.',
  'missing-email': 'Enter your email address.',
  'email-already-in-use': 'An account with this email already exists. Sign in, or reset the password.',
  'weak-password': 'Use a password with at least 6 characters.',
  'missing-password': 'Enter your password.',
  'user-disabled': 'This account has been disabled.',
  'too-many-requests': 'Too many tries. Wait a few minutes and try again.',
  'invalid-phone-number': 'Enter a valid mobile number, e.g. 98765 43210 or +91 98765 43210.',
  'missing-phone-number': 'Enter your mobile number.',
  'quota-exceeded': 'SMS limit reached for today. Try email or Google instead.',
  'billing-not-enabled': 'SMS sign-in needs the Firebase Blaze plan. Use another method for now.',
  'invalid-verification-code': 'That code is wrong. Check the SMS and try again.',
  'code-expired': 'That code has expired. Tap “Resend code”.',
  'missing-verification-code': 'Enter the 6-digit code.',
  'captcha-check-failed': 'The robot check failed. Try again.',
  'invalid-app-credential': 'The robot check failed. Reload the page and try again.',
  'network-request-failed': 'Can’t reach the sign-in service. Check your internet connection.',
  'user-token-expired': 'Please sign in again.',
  'internal-error': 'The sign-in service had a problem. Try again.',
};
export function friendly(e) {
  const code = String(e?.code || '').replace(/^auth\//, '');
  return MESSAGES[code] || e?.message?.replace(/^Firebase: /, '').replace(/\s*\(auth\/[\w-]+\)\.?$/, '') || 'Sign-in failed. Try again.';
}

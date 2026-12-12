// Browser GPS helpers shared by the dashboards (3D + classic) and the caller tracking page.
// Everything here talks like a person: addresses instead of coordinates, accuracy in words,
// and step-by-step help when location doesn't work.

export const CITY = { name: 'Jaipur', lat: 26.893, lng: 75.795, radiusKm: 40 };

export function distanceKm(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lng2 - lng1) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

// ---------- words ----------
export const distanceWords = (m) => (m < 1000 ? `${Math.max(5, Math.round(m / 5) * 5)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`);

export function agoWords(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 6) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

// How much to trust a fix, in plain words. level: good | ok | rough | poor
export function accuracyInfo(m) {
  if (m == null) return { level: 'ok', label: 'Location found', hint: '' };
  if (m <= 20) return { level: 'good', label: `Pinpoint · within ${distanceWords(m)}`, hint: '' };
  if (m <= 100) return { level: 'ok', label: `Good · within ${distanceWords(m)}`, hint: '' };
  if (m <= 1000) return { level: 'rough', label: `Rough · within ${distanceWords(m)}`, hint: 'Probably Wi-Fi location. Drag the pin to the exact spot if you know it.' };
  return { level: 'poor', label: `Approximate · within ${distanceWords(m)}`, hint: 'This device is guessing from its network. Confirm the address with the caller and drag the pin.' };
}

// ---------- addresses ----------
const addrCache = new Map();
export async function placeName(lat, lng) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  if (!addrCache.has(key)) {
    addrCache.set(key, fetch(`/api/reverse?lat=${lat}&lng=${lng}`, { signal: AbortSignal.timeout(9000) })
      .then((r) => (r.ok ? r.json() : {})).then((j) => j.short || null).catch(() => { addrCache.delete(key); return null; }));
  }
  return addrCache.get(key);
}

// ---------- permission + errors ----------
export async function permissionState() {
  try { return (await navigator.permissions.query({ name: 'geolocation' })).state; } catch { return 'unknown'; }
}

// Friendly, actionable help for every way geolocation can fail.
export function gpsHelp(err) {
  const isPhone = /Android|iPhone|iPad/i.test(navigator.userAgent);
  if (err?.code === 'insecure') return {
    title: 'Location needs a secure link',
    steps: ['Browsers only share location on https:// pages or on localhost.', isPhone ? 'Open the https link you were sent (not an http://192.168… address).' : 'Open http://localhost:3000 on this computer.'],
  };
  if (err?.code === 'unsupported') return { title: "This browser can't share location", steps: ['Try Chrome, Edge, Safari or Firefox.'] };
  if (err?.code === 1) return {
    title: 'Location is turned off for this site',
    steps: isPhone
      ? ['Tap the ⓘ or lock icon next to the address.', 'Set Location to Allow.', 'Come back here and tap the button again.']
      : ['Click the lock or ⓘ icon at the left of the address bar.', 'Set Location to Allow.', 'Click the location button again.'],
  };
  if (err?.code === 2) return {
    title: "Your device couldn't find where it is",
    steps: isPhone
      ? ['Swipe down and turn on Location / GPS.', 'Step outside or near a window for a better signal.']
      : ['Open Windows Settings → Privacy & security → Location.', "Turn on Location services and 'Let apps access your location'.", 'Make sure Wi-Fi is on (laptops locate themselves from nearby Wi-Fi).'],
  };
  if (err?.code === 3) return { title: 'Finding your location is taking too long', steps: ['Move near a window or outside.', 'Check Location is on, then try again.'] };
  return { title: "Couldn't get your location", steps: ['Try again in a moment, or search the address instead.'] };
}
export const gpsErrorMessage = (err) => { const h = gpsHelp(err); return `${h.title}. ${h.steps.join(' ')}`; };

// ---------- one-shot location ----------
// Tries precise GPS first, then Wi-Fi/network location (what most laptops have).
export function getCurrentLocation() {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject({ code: 'unsupported' });
    if (!window.isSecureContext) return reject({ code: 'insecure' });
    const ok = (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Math.round(p.coords.accuracy), ts: p.timestamp || Date.now() });
    navigator.geolocation.getCurrentPosition(ok, (err) => {
      if (err.code === 1) return reject(err);                 // denied: retrying won't help
      navigator.geolocation.getCurrentPosition(ok, reject, { enableHighAccuracy: false, timeout: 15000, maximumAge: 30000 });
    }, { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 });
  });
}

// ---------- shared UI bits ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function helpCardHtml(err, { retryLabel = 'Try again' } = {}) {
  const h = gpsHelp(err);
  return `<div class="gps-help" role="alert">
    <b>${esc(h.title)}</b>
    <ol>${h.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
    <div class="gps-help-acts"><button type="button" data-gps="retry">${esc(retryLabel)}</button><button type="button" data-gps="dismiss">Dismiss</button></div>
  </div>`;
}

// Text messages to family / emergency contacts and walking-blood-bank donors.
//
// Real SMS needs an SMS provider. If these environment variables are set, messages go out
// automatically through Twilio (https://www.twilio.com, free trial can text numbers you verify):
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM (the Twilio number, e.g. +12025550123)
// Without them nothing is sent from the server: the pages show one-tap WhatsApp / SMS buttons
// with the live tracking link filled in, so the person sends it from their own phone.
//
// DEMO_CONTACTS (optional): "Name:+919876543210,Other:+91..." are added to every dispatch, so a
// friend's phone gets the live link each time you send an ambulance, fire engine or police unit.

const SID = process.env.TWILIO_ACCOUNT_SID || null;
const TOKEN = process.env.TWILIO_AUTH_TOKEN || null;
const FROM = process.env.TWILIO_FROM || null;
const smsEnabled = !!(SID && TOKEN && FROM);

// +91 for 10-digit Indian numbers; null if it doesn't look like a phone number
function normalisePhone(raw) {
  const d = String(raw || '').replace(/[^\d+]/g, '');
  if (/^\+\d{8,15}$/.test(d)) return d;
  if (/^0?\d{10}$/.test(d)) return '+91' + d.slice(-10);
  if (/^91\d{10}$/.test(d)) return '+' + d;
  return null;
}
// what other people may see: +91 98•••••210
const maskPhone = (p) => (p ? p.slice(0, 5) + '•'.repeat(Math.max(0, p.length - 8)) + p.slice(-3) : '');

// up to 5 { name, phone } with valid numbers, duplicates removed
function cleanContacts(list, max = 5) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).map((c) => ({
    name: String(c?.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) || 'Contact',
    phone: normalisePhone(c?.phone),
    relation: String(c?.relation || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 30) || null,
  })).filter((c) => c.phone && !seen.has(c.phone) && seen.add(c.phone)).slice(0, max);
}
const demoContacts = () => cleanContacts((process.env.DEMO_CONTACTS || '').split(',').map((s) => { const [name, phone] = s.split(':'); return { name, phone, relation: 'demo' }; }), 10);

async function sendSms(to, body) {
  if (!smsEnabled) return { status: 'manual' };
  try {
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${SID}:${TOKEN}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: to, From: FROM, Body: body.slice(0, 600) }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.warn('SMS failed:', j.code, j.message); return { status: 'failed', error: j.message || `HTTP ${r.status}` }; }
    return { status: 'sent', sid: j.sid };
  } catch (e) {
    console.warn('SMS failed:', e.message);
    return { status: 'failed', error: e.message };
  }
}

module.exports = { smsEnabled, normalisePhone, maskPhone, cleanContacts, demoContacts, sendSms };

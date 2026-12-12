// Blood service: Jaipur blood banks + the "walking blood bank" (volunteer donors on call).
//
//   GET  /api/blood                          banks with stock, donors on the map, open requests
//   POST /api/blood/requests                 ask for blood: nearest banks with matching stock + alert nearby donors
//   GET  /api/blood/requests/:id             live status (with ?key= the requester also sees donor contacts)
//   POST /api/blood/requests/:id/respond     a registered donor accepts / declines (link from their SMS)
//   POST /api/blood/requests/:id/close       requester: fulfilled / cancelled
//   POST /api/blood/donors                   join the walking blood bank
//   GET  /api/blood/donors/me?token=         a donor's own record;  POST /api/blood/donors/me  {token, available | remove}
//
// Bank names and places are real Jaipur blood banks; their stock and phone numbers are DEMO data.
// The 40 "V-0xx" volunteers are demo donors that answer automatically, so the flow can be shown live.
// People who register are real: they are texted when SMS is set up (see notify.js), and never shown by name or number.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const GROUPS = ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];
// who can give red cells to whom
const CAN_RECEIVE = {
  'O-': ['O-'], 'O+': ['O+', 'O-'], 'A-': ['A-', 'O-'], 'A+': ['A+', 'A-', 'O+', 'O-'],
  'B-': ['B-', 'O-'], 'B+': ['B+', 'B-', 'O+', 'O-'], 'AB-': ['AB-', 'A-', 'B-', 'O-'], 'AB+': GROUPS,
};
const DONOR_GAP_DAYS = 90;          // whole blood: at least 3 months between donations
const DONOR_RADIUS_M = 15000;
const REQUEST_TTL_MS = 6 * 3600e3;
const URGENCY = { emergency: 'Emergency (now)', today: 'Within today', planned: 'Planned (surgery / transfusion)' };

function createBlood({ dataDir, broadcast, haversine, notify }) {
  const banks = JSON.parse(fs.readFileSync(path.join(dataDir, 'bloodbanks.json'), 'utf8'));
  const demoDonors = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'donors.json'), 'utf8')).map((d) => ({ ...d, name: `Volunteer ${d.id}` }));
  const REG_FILE = path.join(dataDir, 'donors-registered.json');
  let registered = [];
  try { registered = JSON.parse(fs.readFileSync(REG_FILE, 'utf8')); } catch { /* none yet */ }
  const saveRegistered = () => fs.writeFile(REG_FILE, JSON.stringify(registered, null, 1), () => {});
  const areas = JSON.parse(fs.readFileSync(path.join(dataDir, 'areas.json'), 'utf8'));
  let demo = demoDonors();
  let requests = [];
  let seq = 1;
  const timers = new Set();
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };

  const allDonors = () => [...demo, ...registered];
  const daysSince = (d) => (d.last_donated ? Math.floor((Date.now() - Date.parse(d.last_donated)) / 864e5) : (d.last_donated_days ?? 999));
  const eligible = (d) => d.available && daysSince(d) >= DONOR_GAP_DAYS;
  const round = (x) => Math.round(x * 1000) / 1000;   // ~100 m: never show a volunteer's exact home

  const publicDonor = (d) => ({ id: d.id, group: d.group, area: d.area, lat: round(d.lat), lng: round(d.lng), available: !!d.available, eligible: eligible(d), demo: !!d.demo });
  const publicBank = (b) => ({ ...b, total: GROUPS.reduce((s, g) => s + (b.stock[g] || 0), 0) });
  function publicRequest(r, withKey = false) {
    return {
      id: r.id, group: r.group, units: r.units, urgency: r.urgency, urgency_label: URGENCY[r.urgency],
      place: r.place, hospital: r.hospital, lat: round(r.lat), lng: round(r.lng),
      status: r.status, created_at: r.created_at, updated_at: r.updated_at,
      accepted: r.donors.filter((x) => x.status === 'accepted').length,
      banks: r.banks,
      donors: r.donors.map((x) => ({
        id: x.id, group: x.group, area: x.area, distance_m: x.distance_m, eta_min: x.eta_min, status: x.status, demo: x.demo, at: x.at,
        ...(withKey && x.status === 'accepted' ? { name: x.name, phone: x.phone || null } : {}),
      })),
      timeline: r.timeline,
      ...(withKey ? { patient: r.patient, phone: r.phone } : {}),
    };
  }
  const push = (r) => { r.updated_at = Date.now(); broadcast({ type: 'blood', r: publicRequest(r) }); };
  const note = (r, text) => { r.timeline.push({ at: Date.now(), text }); };

  function expire() {
    for (const r of requests) if (r.status === 'open' && Date.now() - r.created_at > REQUEST_TTL_MS) { r.status = 'expired'; note(r, 'Request expired after 6 hours'); push(r); }
    requests = requests.slice(0, 60);
  }

  // demo volunteers answer by themselves: most say yes, some can't, a few don't pick up
  function simulateDemo(r, x) {
    const think = 4000 + Math.random() * 14000;
    later(think, () => {
      if (r.status !== 'open' || x.status !== 'alerted') return;
      const roll = Math.random();
      x.at = Date.now();
      if (roll < 0.62) {
        x.status = 'accepted';
        note(r, `${x.name} (${x.group}, ${x.area}) is coming · about ${x.eta_min} min`);
        enoughCheck(r);
      } else if (roll < 0.85) { x.status = 'declined'; note(r, `${x.name} can't donate right now`); }
      else { x.status = 'no_answer'; }
      push(r);
    });
  }

  // once enough donors said yes, the others are told they are not needed
  function enoughCheck(r) {
    if (r.donors.filter((y) => y.status === 'accepted').length < r.units) return;
    let n = 0;
    for (const y of r.donors) if (y.status === 'alerted') { y.status = 'not_needed'; y.at = Date.now(); n++; }
    note(r, `Enough donors are coming for ${r.units} unit${r.units > 1 ? 's' : ''}${n ? ` · ${n} other${n > 1 ? 's' : ''} told they're not needed` : ''}`);
  }

  async function createRequest(b, baseUrl) {
    const group = String(b.group || '').toUpperCase().replace(/\s/g, '');
    if (!GROUPS.includes(group)) throw Object.assign(new Error('Choose the blood group'), { status: 400 });
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw Object.assign(new Error('Set the location (hospital or where you are)'), { status: 400 });
    if (!banks.some((bk) => haversine({ lat, lng }, bk) < 60000)) throw Object.assign(new Error('That place is outside the Jaipur service area'), { status: 400 });
    const phone = notify.normalisePhone(b.phone);
    if (!phone) throw Object.assign(new Error('Enter a phone number donors can call'), { status: 400 });
    const units = Math.min(6, Math.max(1, Math.round(Number(b.units) || 1)));
    const urgency = URGENCY[b.urgency] ? b.urgency : 'emergency';
    const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n) || null;
    const here = { lat, lng };
    const ok = CAN_RECEIVE[group];

    const matchBanks = banks
      .map((bk) => ({ id: bk.id, name: bk.name, address: bk.address, lat: bk.lat, lng: bk.lng, phone: bk.phone, phone_note: bk.phone_note, open_24x7: bk.open_24x7,
        exact: bk.stock[group] || 0, compatible: ok.reduce((s, g) => s + (bk.stock[g] || 0), 0), distance_m: Math.round(haversine(here, bk)) }))
      .filter((bk) => bk.compatible > 0)
      .sort((x, y) => (y.exact >= units) - (x.exact >= units) || x.distance_m - y.distance_m)
      .slice(0, 5);

    const r = {
      id: `B${seq++}`, key: crypto.randomBytes(6).toString('hex'),
      group, units, urgency, lat, lng,
      place: clean(b.place, 120), hospital: clean(b.hospital, 80), patient: clean(b.patient, 60), phone,
      status: 'open', created_at: Date.now(), updated_at: Date.now(),
      banks: matchBanks, donors: [], timeline: [],
    };
    note(r, `Request for ${units} unit${units > 1 ? 's' : ''} of ${group} · ${URGENCY[urgency]}`);
    note(r, matchBanks.length ? `${matchBanks.length} blood bank${matchBanks.length > 1 ? 's' : ''} nearby have compatible stock` : 'No blood bank nearby shows compatible stock: donors are the best hope');

    // walking blood bank: nearest eligible compatible donors (exact group first)
    const pool = allDonors()
      .filter((d) => ok.includes(d.group) && eligible(d))
      .map((d) => ({ d, m: haversine(here, d) }))
      .filter((x) => x.m <= DONOR_RADIUS_M)
      .sort((x, y) => (y.d.group === group) - (x.d.group === group) || x.m - y.m)
      .slice(0, Math.min(8, units * 3 + 2));
    r.donors = pool.map(({ d, m }) => ({
      id: d.id, name: d.demo ? `Volunteer ${d.id}` : d.name, group: d.group, area: d.area, demo: !!d.demo,
      phone: d.demo ? null : d.phone, token: d.demo ? null : d.token,
      distance_m: Math.round(m), eta_min: Math.max(5, Math.round((m * 1.35) / 1000 / 22 * 60) + 4),   // ~22 km/h in city traffic + getting ready
      status: 'alerted', at: Date.now(),
    }));
    note(r, r.donors.length ? `${r.donors.length} walking-blood-bank donor${r.donors.length > 1 ? 's' : ''} within 15 km alerted` : 'No eligible donor within 15 km right now');
    requests.unshift(r);
    expire();
    push(r);

    for (const x of r.donors) {
      if (x.demo) simulateDemo(r, x);
      else {
        const link = `${baseUrl}/blood?r=${r.id}&d=${x.token}`;
        notify.sendSms(x.phone, `EVRS Jaipur walking blood bank: ${group} blood needed (${units} unit${units > 1 ? 's' : ''}, ${URGENCY[urgency]}) near ${r.hospital || r.place || 'Jaipur'}. Can you donate? Answer here: ${link}`)
          .then((s) => { x.sms = s.status; if (s.status === 'sent') { note(r, `${x.name.split(' ')[0]} (${x.group}) texted`); push(r); } });
      }
    }
    return r;
  }

  function registerDonor(b) {
    const group = String(b.group || '').toUpperCase().replace(/\s/g, '');
    if (!GROUPS.includes(group)) throw Object.assign(new Error('Choose your blood group'), { status: 400 });
    const phone = notify.normalisePhone(b.phone);
    if (!phone) throw Object.assign(new Error('Enter a valid mobile number'), { status: 400 });
    const name = String(b.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
    if (!name) throw Object.assign(new Error('Enter your name'), { status: 400 });
    if (!b.consent) throw Object.assign(new Error('Please agree to be contacted when blood is needed'), { status: 400 });
    const area = areas.find((a) => a.id === b.area || a.name === b.area);
    if (!area) throw Object.assign(new Error('Choose your area'), { status: 400 });
    const age = Number(b.age);
    if (!(age >= 18 && age <= 65)) throw Object.assign(new Error('Donors must be 18 to 65 years old'), { status: 400 });
    if (Number(b.weight) && Number(b.weight) < 45) throw Object.assign(new Error('Donors must weigh at least 45 kg'), { status: 400 });
    const last = b.last_donated && !Number.isNaN(Date.parse(b.last_donated)) ? new Date(b.last_donated).toISOString().slice(0, 10) : null;
    const existing = registered.find((d) => d.phone === phone);
    const d = existing || { id: `V-${100 + registered.length + 1}`, token: crypto.randomBytes(12).toString('hex'), joined: new Date().toISOString() };
    Object.assign(d, { name, phone, group, area: area.name, lat: area.lat, lng: area.lng, last_donated: last, available: true, demo: false });
    if (!existing) registered.push(d);
    saveRegistered();
    broadcast({ type: 'donor', donor: publicDonor(d) });
    return d;
  }
  const own = (d) => ({ id: d.id, name: d.name, phone: d.phone, group: d.group, area: d.area, available: d.available, last_donated: d.last_donated, eligible: eligible(d), days_since: daysSince(d), token: d.token });

  async function handle(req, res, p, url, { send, readBody, baseUrl }) {
    if (!p.startsWith('/api/blood')) return false;
    expire();
    if (req.method === 'GET' && p === '/api/blood') {
      const donors = allDonors().map(publicDonor);
      const byGroup = Object.fromEntries(GROUPS.map((g) => [g, donors.filter((d) => d.group === g && d.eligible).length]));
      send(res, 200, { groups: GROUPS, banks: banks.map(publicBank), donors, donors_ready: byGroup, requests: requests.filter((r) => r.status === 'open').map((r) => publicRequest(r)), sms: notify.smsEnabled });
      return true;
    }
    if (req.method === 'POST' && p === '/api/blood/requests') {
      const r = await createRequest(await readBody(req), baseUrl);
      send(res, 201, { ...publicRequest(r, true), key: r.key });
      return true;
    }
    const m = p.match(/^\/api\/blood\/requests\/(B\d+)(?:\/(respond|close))?$/);
    if (m) {
      const r = requests.find((x) => x.id === m[1]);
      if (!r) { send(res, 404, { error: 'This blood request is no longer active' }); return true; }
      if (req.method === 'GET' && !m[2]) {
        const key = url.searchParams.get('key'), token = url.searchParams.get('d');
        const donor = token && r.donors.find((x) => x.token && x.token === token);
        send(res, 200, { ...publicRequest(r, key === r.key), ...(donor ? { me: { id: donor.id, status: donor.status }, contact: { hospital: r.hospital, place: r.place, phone: r.phone, lat: r.lat, lng: r.lng } } : {}) });
        return true;
      }
      const b = await readBody(req);
      if (req.method === 'POST' && m[2] === 'respond') {
        const x = r.donors.find((y) => y.token && y.token === b.token);
        if (!x) { send(res, 403, { error: 'This link is not valid for this request' }); return true; }
        if (r.status !== 'open') { send(res, 409, { error: 'This request is already closed. Thank you!' }); return true; }
        x.status = b.answer === 'accept' ? 'accepted' : 'declined'; x.at = Date.now();
        note(r, x.status === 'accepted' ? `${x.name.split(' ')[0]} (${x.group}, ${x.area}) is coming` : `${x.name.split(' ')[0]} can't donate right now`);
        if (x.status === 'accepted') enoughCheck(r);
        push(r);
        send(res, 200, { ok: true, status: x.status, contact: x.status === 'accepted' ? { hospital: r.hospital, place: r.place, phone: r.phone, lat: r.lat, lng: r.lng } : null });
        return true;
      }
      if (req.method === 'POST' && m[2] === 'close') {
        if (b.key !== r.key) { send(res, 403, { error: 'Only the person who asked can close this request' }); return true; }
        r.status = b.outcome === 'fulfilled' ? 'fulfilled' : 'cancelled';
        note(r, r.status === 'fulfilled' ? 'Blood arranged · request closed' : 'Request cancelled');
        push(r);
        send(res, 200, publicRequest(r, true));
        return true;
      }
    }
    if (req.method === 'POST' && p === '/api/blood/donors') {
      send(res, 201, own(registerDonor(await readBody(req))));
      return true;
    }
    if (p === '/api/blood/donors/me') {
      const token = req.method === 'GET' ? url.searchParams.get('token') : (await readBody(req).then((b) => (req.body = b, b.token)));
      const d = registered.find((x) => x.token === token);
      if (!d) { send(res, 404, { error: 'Donor not found' }); return true; }
      if (req.method === 'POST') {
        const b = req.body;
        if (b.remove) { registered = registered.filter((x) => x !== d); saveRegistered(); broadcast({ type: 'donor', removed: d.id }); send(res, 200, { removed: true }); return true; }
        if (typeof b.available === 'boolean') d.available = b.available;
        if (b.last_donated && !Number.isNaN(Date.parse(b.last_donated))) d.last_donated = new Date(b.last_donated).toISOString().slice(0, 10);
        saveRegistered();
        broadcast({ type: 'donor', donor: publicDonor(d) });
      }
      send(res, 200, own(d));
      return true;
    }
    send(res, 404, { error: 'Not found' });
    return true;
  }

  function reset() {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    requests = []; seq = 1; demo = demoDonors();
  }
  return { handle, reset, findRequest: (id) => requests.find((r) => r.id === id) };
}

module.exports = { createBlood, GROUPS, CAN_RECEIVE };

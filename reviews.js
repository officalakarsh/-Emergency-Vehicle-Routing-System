// People's reviews of the service: star rating + comment.
//   GET  /api/reviews?service=&limit=   summary (average, count per service) + latest reviews
//   POST /api/reviews                   { rating 1-5, text, name, service, ref?, key? }
// A review that comes with a trip's tracking key (or a blood request's key) is marked "verified":
// it was written by someone who really used the service. One verified review per trip.
// No reviews are made up: the list starts empty.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SERVICES = { ambulance: 'Ambulance', fire: 'Fire', police: 'Police', blood: 'Blood', app: 'App' };

function createReviews({ dataDir, broadcast, verify }) {
  const FILE = path.join(dataDir, 'reviews.json');
  let reviews = [];
  try { reviews = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* none yet */ }
  const save = () => fs.writeFile(FILE, JSON.stringify(reviews.slice(0, 2000), null, 1), () => {});
  const recent = new Map();   // ip -> [timestamps] (simple spam guard)

  const pub = ({ ip, ref, ...r }) => r;   // the ref holds the trip's key: never shown
  function summary(service) {
    const list = service ? reviews.filter((r) => r.service === service) : reviews;
    const avg = (l) => (l.length ? Math.round((l.reduce((s, r) => s + r.rating, 0) / l.length) * 10) / 10 : null);
    const by = Object.fromEntries(Object.keys(SERVICES).map((s) => { const l = reviews.filter((r) => r.service === s); return [s, { count: l.length, avg: avg(l) }]; }));
    return { count: list.length, avg: avg(list), verified: list.filter((r) => r.verified).length, by_service: by, stars: [5, 4, 3, 2, 1].map((n) => list.filter((r) => r.rating === n).length) };
  }

  async function handle(req, res, p, url, { send, readBody }) {
    if (p !== '/api/reviews') return false;
    if (req.method === 'GET') {
      const service = SERVICES[url.searchParams.get('service')] ? url.searchParams.get('service') : null;
      const limit = Math.min(100, +url.searchParams.get('limit') || 20);
      send(res, 200, { ...summary(service), services: SERVICES, reviews: (service ? reviews.filter((r) => r.service === service) : reviews).slice(0, limit).map(pub) });
      return true;
    }
    if (req.method === 'POST') {
      const b = await readBody(req);
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const now = Date.now();
      const mine = (recent.get(ip) || []).filter((t) => now - t < 10 * 60e3);
      if (mine.length >= 5) { send(res, 429, { error: 'Thanks! You have posted a few reviews already. Try again in a few minutes.' }); return true; }
      const rating = Math.round(Number(b.rating));
      if (!(rating >= 1 && rating <= 5)) { send(res, 400, { error: 'Choose 1 to 5 stars' }); return true; }
      const text = String(b.text || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 600);
      const name = String(b.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) || 'Anonymous';
      const service = SERVICES[b.service] ? b.service : 'app';
      let verified = false, ref = null;
      if (b.ref && b.key) {
        const v = verify(String(b.ref), String(b.key));
        if (v) {
          ref = v.ref || String(b.ref);
          if (reviews.some((r) => r.ref === ref)) { send(res, 409, { error: 'This trip already has a review. Thank you!' }); return true; }
          verified = true;
          if (v.service) b.service = v.service;
        }
      }
      const r = { id: crypto.randomBytes(5).toString('hex'), rating, text, name, service: verified && SERVICES[b.service] ? b.service : service, verified, ref, at: now, ip };
      reviews.unshift(r);
      mine.push(now); recent.set(ip, mine);
      save();
      broadcast({ type: 'review', review: pub(r), summary: summary() });
      send(res, 201, pub(r));
      return true;
    }
    return false;
  }
  return { handle, summary };
}

module.exports = { createReviews, SERVICES };

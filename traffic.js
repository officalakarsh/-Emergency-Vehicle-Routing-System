// Traffic intelligence + green corridor helpers (no external dependencies).
//
// Congestion is a SIMULATED model: known Jaipur choke points (data/traffic.json) whose level
// follows the time of day (peaks 9-11 and 17-20 IST) with some randomness, plus jams the
// dispatcher reports by hand. There is no free live-traffic feed for Jaipur; if one is
// available later, replace levels() with it and the routing below keeps working.
//
// Green corridor: real junctions (OpenStreetMap traffic signals + named circles,
// data/signals.json) that lie on a unit's route, in the order the unit reaches them.

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
function meters(a, b) {   // [lng, lat] points
  const dLat = rad(b[1] - a[1]), dLng = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// distance from point p to segment a-b (flat-earth, fine at city scale), plus where along it
function toSegment(p, a, b) {
  const kx = 111320 * Math.cos(rad(p[1])), ky = 110540;
  const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky, bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
  const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return { d: Math.hypot(ax + dx * t, ay + dy * t), t };
}
// closest approach of a polyline to a point: distance and metres along the line
function closest(coords, p) {
  let best = { d: Infinity, at: 0, i: 0 }, run = 0;
  for (let i = 1; i < coords.length; i++) {
    const seg = meters(coords[i - 1], coords[i]);
    const s = toSegment(p, coords[i - 1], coords[i]);
    if (s.d < best.d) best = { d: s.d, at: run + s.t * seg, i };
    run += seg;
  }
  return best;
}
const lengthOf = (coords) => coords.reduce((m, c, i) => (i ? m + meters(coords[i - 1], c) : 0), 0);

function createTraffic(hotspots, junctions) {
  const jams = [];   // dispatcher-reported: { id, name, lat, lng, radius_m, until, level }
  let snapshot = null, snapAt = 0;

  // IST hour -> rush 0..1 (peaks around 10:00 and 18:30)
  function rush(now = new Date()) {
    const h = (now.getUTCHours() + 5.5 + now.getUTCMinutes() / 60) % 24;
    const peak = (c, w) => Math.exp(-(((h - c) / w) ** 2));
    return Math.max(peak(10, 1.6), peak(18.5, 2));   // 0 = quiet, 1 = peak hour
  }
  const word = (x) => (x >= 0.66 ? 'heavy' : x >= 0.4 ? 'moderate' : 'free');

  function levels() {
    if (!snapshot || Date.now() - snapAt > 60000) {   // traffic "changes" once a minute
      const r = rush();
      snapshot = hotspots.map((h) => {
        // busiest junctions stay moderate even off-peak; most turn heavy at rush hour
        const x = Math.max(0, Math.min(1, h.base * (0.75 + 0.55 * r) + (Math.random() - 0.5) * 0.2));
        return { ...h, level: +x.toFixed(2), state: word(x), delay_s: Math.round(h.max_delay_s * Math.max(0, x - 0.3) / 0.7), kind: 'hotspot' };
      });
      snapAt = Date.now();
    }
    const now = Date.now();
    for (let i = jams.length - 1; i >= 0; i--) if (jams[i].until < now) jams.splice(i, 1);
    return [...snapshot, ...jams.map((j) => ({ ...j, level: 1, state: 'heavy', delay_s: j.delay_s, kind: 'jam' }))];
  }

  function addJam({ lat, lng, name, minutes = 20, radius_m = 220 }) {
    const j = { id: `JAM${Date.now().toString(36)}`, name: name || 'Reported jam', lat, lng, radius_m, delay_s: 420, until: Date.now() + minutes * 60000 };
    jams.push(j);
    return j;
  }
  const clearJams = () => { jams.length = 0; snapshot = null; };

  // which congested spots a route goes through, and how much time they add
  function routeDelay(coords) {
    const hits = [];
    for (const h of levels()) {
      if (h.state === 'free') continue;
      const c = closest(coords, [h.lng, h.lat]);
      if (c.d <= h.radius_m) hits.push({ id: h.id, name: h.name, state: h.state, kind: h.kind, delay_s: h.delay_s, at_m: Math.round(c.at), lat: h.lat, lng: h.lng, radius_m: h.radius_m });
    }
    hits.sort((a, b) => a.at_m - b.at_m);
    return { delay_s: hits.reduce((s, h) => s + h.delay_s, 0), hits };
  }

  // junctions on the route (within 35 m), in travel order -> green-corridor plan
  function corridor(coords) {
    const out = [];
    for (const j of junctions) {
      const c = closest(coords, [j.lng, j.lat]);
      if (c.d <= 35) out.push({ id: j.id, name: j.name, kind: j.kind, lat: j.lat, lng: j.lng, at_m: Math.round(c.at) });
    }
    out.sort((a, b) => a.at_m - b.at_m);
    // two OSM signals a few metres apart are one junction for the driver
    return out.filter((j, i) => i === 0 || j.at_m - out[i - 1].at_m > 80);
  }

  // part of a route still ahead of a point
  function remainingFrom(coords, p) {
    const c = closest(coords, p);
    return [p, ...coords.slice(c.i)];
  }

  // two detour waypoints that skirt a congested spot (left and right of the travel direction)
  function detourPoints(from, to, spot) {
    const kx = 111320 * Math.cos(rad(spot.lat)), ky = 110540;
    const dx = (to.lng - from.lng) * kx, dy = (to.lat - from.lat) * ky, len = Math.hypot(dx, dy) || 1;
    const off = spot.radius_m + 650;
    const nx = (-dy / len) * off, ny = (dx / len) * off;
    return [1, -1].map((s) => ({ lat: spot.lat + (s * ny) / ky, lng: spot.lng + (s * nx) / kx }));
  }

  return { levels, addJam, clearJams, routeDelay, corridor, remainingFrom, detourPoints, lengthOf, closest, rush };
}

module.exports = { createTraffic, meters };

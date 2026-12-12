// One shared live connection per page (Server-Sent Events from /api/rt/stream).
// subscribe('blood', fn) -> fn(msg) for every message of that type; returns an unsubscribe function.
let es = null;
const subs = new Map();
const statusFns = new Set();

function open() {
  if (es) return;
  es = new EventSource('/api/rt/stream');
  es.onmessage = (e) => {
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    for (const fn of subs.get(msg.type) || []) { try { fn(msg); } catch (err) { console.error(err); } }
    for (const fn of subs.get('*') || []) { try { fn(msg); } catch (err) { console.error(err); } }
  };
  es.onopen = () => statusFns.forEach((f) => f(true));
  es.onerror = () => statusFns.forEach((f) => f(es.readyState === EventSource.OPEN));
}
export function subscribe(type, fn) {
  open();
  if (!subs.has(type)) subs.set(type, new Set());
  subs.get(type).add(fn);
  return () => subs.get(type).delete(fn);
}
// onStatus(fn): fn(connected: boolean) when the live connection opens or drops
export function onStatus(fn) { open(); statusFns.add(fn); fn(es.readyState === EventSource.OPEN); }

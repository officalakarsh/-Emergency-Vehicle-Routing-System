// EVRS · Trip history (/history): completed trips, planned vs actual, live-appended.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TYPE_LABEL = { cardiac: 'Cardiac', trauma: 'Trauma', accident: 'Accident', medical: 'Medical', burns: 'Burns', fire: 'Fire', crime: 'Crime' };
const typeLabel = (t) => TYPE_LABEL[t] || (t ? String(t)[0].toUpperCase() + String(t).slice(1) : 'Unknown');

$('#themeBtn').onclick = () => {
  const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  localStorage.setItem('evrs-theme', t);
};

let trips = [];
const newIds = new WeakSet();

function dur(s) {
  if (s == null || !Number.isFinite(s)) return '–';
  s = Math.round(s);
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(sec).padStart(2, '0')}s`;
}
function when(iso) {
  const d = new Date(iso);
  if (Number.isNaN(+d)) return '–';
  const today = new Date().toDateString() === d.toDateString();
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return today ? t : `${d.toLocaleDateString([], { day: '2-digit', month: 'short' })} ${t}`;
}
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const avoidedTraffic = (t) => (t.traffic?.avoided?.length || 0) > 0 || (t.traffic?.reroutes || 0) > 0;

function filtered() {
  const f = $('#typeFilter').value;
  return f ? trips.filter((t) => t.incident?.type === f) : trips;
}

function renderFilter() {
  const sel = $('#typeFilter');
  const cur = sel.value;
  const types = [...new Set([...Object.keys(TYPE_LABEL), ...trips.map((t) => t.incident?.type).filter(Boolean)])];
  sel.innerHTML = '<option value="">All incident types</option>' + types.map((t) => {
    const n = trips.filter((x) => x.incident?.type === t).length;
    return `<option value="${esc(t)}"${t === cur ? ' selected' : ''}>${esc(typeLabel(t))} (${n})</option>`;
  }).join('');
}

function render() {
  const list = filtered();
  const resp = list.map((t) => t.actual?.response_s).filter((x) => Number.isFinite(x) && x > 0);
  const tot = list.map((t) => t.actual?.total_s).filter((x) => Number.isFinite(x) && x > 0);
  $('#kTrips').textContent = list.length;
  $('#kResp').textContent = resp.length ? dur(avg(resp)) : '–';
  $('#kTotal').textContent = tot.length ? dur(avg(tot)) : '–';
  $('#kAvoid').textContent = list.filter(avoidedTraffic).length;
  $('#shown').textContent = list.length === trips.length ? `${trips.length} trips` : `${list.length} of ${trips.length} trips`;

  if (!list.length) {
    $('#rows').innerHTML = `<tr><td colspan="10" class="empty">${trips.length ? 'No trips of this type.' : 'No completed trips yet. Finished dispatches appear here automatically.'}</td></tr>`;
    return;
  }
  $('#rows').innerHTML = list.map((t) => {
    const sev = Number(t.incident?.severity) || 0;
    const planned = t.planned?.to_scene_s;
    const actual = t.actual?.response_s;
    const hasActual = Number.isFinite(actual) && actual > 0;
    const cls = hasActual && Number.isFinite(planned) ? (actual <= planned ? 't-ok' : 't-warn') : '';
    const avoided = t.traffic?.avoided || [];
    const reroutes = t.traffic?.reroutes || 0;
    const traffic = avoided.length || reroutes
      ? `${avoided.length ? `Avoided ${esc(avoided.join(', '))}` : ''}${avoided.length && reroutes ? '<br>' : ''}${reroutes ? `${reroutes} reroute${reroutes > 1 ? 's' : ''}` : ''}`
      : '<span class="muted">—</span>';
    const src = t.incident?.source || 'dispatcher';
    return `<tr class="${newIds.has(t) ? 'new' : ''}">
      <td data-l="Completed" class="nowrap mono">${esc(when(t.completed_at))}<div class="small">${esc(t.id)}</div></td>
      <td data-l="Incident" class="nowrap"><b>${esc(typeLabel(t.incident?.type))}</b> <span class="sev s${sev}">SEV ${sev || '?'}</span></td>
      <td data-l="Address">${esc(t.incident?.address || '—')}</td>
      <td data-l="Unit"><b class="mono">${esc(t.unit?.callsign || '—')}</b><div class="small">${esc(t.unit?.driver || '')}</div></td>
      <td data-l="Hospital">${t.hospital ? esc(t.hospital.name) : '<span class="muted">—</span>'}${t.hospital_ack ? '<div class="small">acknowledged</div>' : ''}</td>
      <td data-l="Response" class="nowrap"><span class="mono">${esc(dur(planned))}</span> / <span class="${cls}">${hasActual ? esc(dur(actual)) : '–'}</span></td>
      <td data-l="Total" class="nowrap mono">${esc(dur(t.actual?.total_s))}</td>
      <td data-l="Traffic">${traffic}</td>
      <td data-l="Corridor" class="nowrap">${Number(t.corridor?.greened) || 0} / ${Number(t.corridor?.junctions) || 0} <span class="small">greened</span></td>
      <td data-l="Source"><span class="badge ${src === 'citizen' ? 'info' : ''}">${esc(src.toUpperCase())}</span></td>
    </tr>`;
  }).join('');
}

async function load() {
  try {
    const r = await fetch('/api/history?limit=200');
    trips = r.ok ? await r.json() : [];
  } catch { trips = []; }
  renderFilter();
  render();
}

$('#typeFilter').onchange = render;

// ---------- CSV ----------
$('#csvBtn').onclick = () => {
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@]/.test(s)) s = `'${s}`;   // keep spreadsheets from running formulas
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['id', 'completed_at', 'type', 'severity', 'address', 'source', 'unit', 'driver', 'hospital', 'planned_to_scene_s', 'planned_to_hospital_s', 'distance_m', 'actual_response_s', 'actual_total_s', 'response_on_time', 'traffic_avoided', 'reroutes', 'junctions', 'greened', 'hospital_ack'];
  const rows = filtered().map((t) => [
    t.id, t.completed_at, t.incident?.type, t.incident?.severity, t.incident?.address, t.incident?.source,
    t.unit?.callsign, t.unit?.driver, t.hospital?.name, t.planned?.to_scene_s, t.planned?.to_hospital_s, t.planned?.distance_m,
    t.actual?.response_s, t.actual?.total_s,
    Number.isFinite(t.actual?.response_s) && Number.isFinite(t.planned?.to_scene_s) ? (t.actual.response_s <= t.planned.to_scene_s ? 'yes' : 'no') : '',
    (t.traffic?.avoided || []).join('; '), t.traffic?.reroutes, t.corridor?.junctions, t.corridor?.greened, t.hospital_ack,
  ]);
  const csv = [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `evrs-trips-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

// ---------- live ----------
function setConn(ok) {
  $('#conn').className = `badge ${ok ? 'ok live' : 'warn'}`;
  $('#conn').innerHTML = `<i></i>${ok ? 'LIVE' : 'RECONNECTING'}`;
}
const es = new EventSource('/api/rt/stream');
es.onopen = () => setConn(true);
es.onerror = () => setConn(false);
es.onmessage = (m) => {
  let msg; try { msg = JSON.parse(m.data); } catch { return; }
  if (msg.type === 'history' && msg.record?.id) {
    trips = [msg.record, ...trips.filter((t) => !(t.id === msg.record.id && t.completed_at === msg.record.completed_at))];
    newIds.add(msg.record);
    const rec = msg.record; setTimeout(() => newIds.delete(rec), 3000);
    renderFilter();
    render();
  } else if (msg.type === 'reset') {
    load();
  }
};

load();

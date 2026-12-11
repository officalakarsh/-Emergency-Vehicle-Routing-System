// Base map with automatic provider fallback (no API key needed).
// Optional: paste a free MapTiler key (https://cloud.maptiler.com) to use it first.
export const MAPTILER_KEY = '';

const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const PROVIDERS = [
  MAPTILER_KEY && { url: `https://api.maptiler.com/maps/streets-v2-dark/{z}/{x}/{y}.png?key=${MAPTILER_KEY}`, attr: '&copy; MapTiler ' + OSM_ATTR, dark: false },
  { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: OSM_ATTR, dark: true },
  { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', attr: 'Tiles &copy; Esri', dark: true },
  { url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', attr: OSM_ATTR + ', HOT', dark: true },
].filter(Boolean);

export function addBaseMap(map) {
  let idx = 0, layer = null;
  function use(i) {
    if (layer) map.removeLayer(layer);
    const p = PROVIDERS[i];
    let errors = 0, loaded = 0;
    layer = L.tileLayer(p.url, { maxZoom: 19, className: p.dark ? 'dark-tiles' : '', attribution: `${p.attr} · Routing: OSRM` });
    layer.on('tileload', () => { loaded++; });
    layer.on('tileerror', () => {
      errors++;
      if (errors >= 4 && loaded < errors && idx < PROVIDERS.length - 1) {
        idx++; console.warn('Map tiles failing, switching provider to', PROVIDERS[idx].url);
        use(idx);
      }
    });
    layer.addTo(map).bringToBack();
  }
  use(0);
}

// [lng,lat] GeoJSON coordinates -> Leaflet [lat,lng]
export const toLatLngs = (coords) => (coords || []).map(([lng, lat]) => [lat, lng]);

// position along a polyline (Leaflet latlngs) at fraction p
export function makeLeg(latlngs, map) {
  const cum = [0];
  for (let i = 1; i < latlngs.length; i++) cum.push(cum[i - 1] + map.distance(latlngs[i - 1], latlngs[i]));
  const total = cum[cum.length - 1] || 1;
  return {
    total,
    at(p) {
      const target = Math.max(0, Math.min(1, p)) * total;
      const i = cum.findIndex((c) => c >= target);
      if (i <= 0) return latlngs[0];
      const t = (target - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
      const [a, b] = [latlngs[i - 1], latlngs[i]];
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    },
  };
}

export const ICON = { ambulance: '🚑', fire: '🚒', police: '🚓' };
export const TYPE_LABEL = { cardiac: 'Cardiac', trauma: 'Trauma', accident: 'Accident', medical: 'Medical', burns: 'Burns', fire: 'Fire', crime: 'Crime' };
export const fmtMin = (s) => (s == null ? '–' : s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.max(1, Math.round(s / 60))} min`);
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Shared MapLibre GL JS navigation & smooth vehicle animation helpers
// Used by both the Driver Navigation app (/driver) and User Tracking app (/track).

const R = 6371000;
const RAD = Math.PI / 180;
const STYLE_DARK = 'https://tiles.openfreemap.org/styles/dark';

const rasterDarkStyle = () => ({
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    },
  },
  layers: [
    { id: 'bg', type: 'background', paint: { 'background-color': '#0b0f17' } },
    {
      id: 'osm',
      type: 'raster',
      source: 'osm',
      paint: { 'raster-saturation': -0.9, 'raster-brightness-max': 0.45, 'raster-contrast': 0.2 },
    },
  ],
});

export function haversineMeters([lng1, lat1], [lng2, lat2]) {
  const dLat = (lat2 - lat1) * RAD;
  const dLng = (lng2 - lng1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function calcBearing([lng1, lat1], [lng2, lat2]) {
  const y = Math.sin((lng2 - lng1) * RAD) * Math.cos(lat2 * RAD);
  const x = Math.cos(lat1 * RAD) * Math.sin(lat2 * RAD) - Math.sin(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.cos((lng2 - lng1) * RAD);
  return ((Math.atan2(y, x) / RAD) + 360) % 360;
}

export function lerpAngle(fromDeg, toDeg, t) {
  const diff = ((toDeg - fromDeg + 540) % 360) - 180;
  return (fromDeg + diff * t + 360) % 360;
}

export function angleDiff(a, b) {
  return Math.abs(((b - a + 540) % 360) - 180);
}

// Project a point [lng, lat] onto a GeoJSON LineString coordinates array [[lng, lat], ...]
// Returns { distanceM, remainingM, totalM, progress, snappedLngLat }
export function projectOnRoute(pt, coords) {
  if (!coords || coords.length < 2) return null;
  const cosLat = Math.cos(pt[1] * RAD);
  const toXY = ([lng, lat]) => [lng * 111320 * cosLat, lat * 110540];
  const p = toXY(pt);

  let totalM = 0;
  const segLens = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const len = haversineMeters(coords[i], coords[i + 1]);
    segLens.push(len);
    totalM += len;
  }
  if (totalM <= 0) return null;

  let bestDist = Infinity;
  let bestSeg = 0;
  let bestT = 0;
  let cumBeforeBest = 0;
  let runningCum = 0;

  for (let i = 0; i < coords.length - 1; i++) {
    const a = toXY(coords[i]);
    const b = toXY(coords[i + 1]);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq)) : 0;
    const px = a[0] + dx * t;
    const py = a[1] + dy * t;
    const d = Math.hypot(p[0] - px, p[1] - py);
    if (d < bestDist) {
      bestDist = d;
      bestSeg = i;
      bestT = t;
      cumBeforeBest = runningCum;
    }
    runningCum += segLens[i];
  }

  const coveredM = cumBeforeBest + segLens[bestSeg] * bestT;
  const remainingM = Math.max(0, totalM - coveredM);
  const a = coords[bestSeg], b = coords[bestSeg + 1];
  return {
    distanceM: bestDist,
    remainingM,
    totalM,
    progress: Math.max(0, Math.min(1, coveredM / totalM)),
    snappedLngLat: [a[0] + (b[0] - a[0]) * bestT, a[1] + (b[1] - a[1]) * bestT],
  };
}

export function createNavMap(containerId, { center = [75.795, 26.893], zoom = 13, onReady } = {}) {
  const map = new maplibregl.Map({
    container: containerId,
    style: STYLE_DARK,
    center,
    zoom,
    pitch: 0,
    bearing: 0,
    maxPitch: 65,
    attributionControl: false,
    antialias: true,
    fadeDuration: 120,
  });
  map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Routing: OSRM' }), 'bottom-left');

  let styleReady = false;
  let everLoaded = false;
  let raster = false;
  let vecErrors = 0;

  let activeRoute = null;     // { coords, color, progress }
  let secondaryRoute = null;  // { coords, color }

  function useRaster(why) {
    if (raster) return;
    raster = true;
    styleReady = false;
    console.warn('Vector tiles unavailable, switching to OSM dark raster:', why);
    map.setStyle(rasterDarkStyle(), { diff: false });
  }

  map.on('error', (e) => {
    if (raster) return;
    if (!everLoaded) return useRaster(e.error?.message || 'style failed');
    if (e.sourceId === 'openmaptiles' && ++vecErrors >= 8) useRaster('tiles failing');
  });
  setTimeout(() => { if (!everLoaded) useRaster('style timeout'); }, 8000);

  function ensureLayers() {
    styleReady = everLoaded = true;
    const firstLabel = map.getStyle().layers?.find((l) => l.type === 'symbol')?.id;
    if (map.getSource('openmaptiles') && !map.getLayer('nav-buildings')) {
      try {
        map.addLayer({
          id: 'nav-buildings',
          type: 'fill-extrusion',
          source: 'openmaptiles',
          'source-layer': 'building',
          minzoom: 14.5,
          paint: {
            'fill-extrusion-color': '#181e2c',
            'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 14.5, 0, 16, ['coalesce', ['get', 'render_height'], 8]],
            'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
            'fill-extrusion-opacity': 0.72,
          },
        }, firstLabel);
      } catch {}
    }

    if (!map.getSource('nav-route-next')) {
      map.addSource('nav-route-next', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({
        id: 'nav-route-next-line',
        type: 'line',
        source: 'nav-route-next',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#4da3ff', 'line-width': 3.5, 'line-opacity': 0.55, 'line-dasharray': [1.5, 1.5] },
      });
    }

    if (!map.getSource('nav-route')) {
      map.addSource('nav-route', {
        type: 'geojson',
        lineMetrics: true,
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'nav-route-glow',
        type: 'line',
        source: 'nav-route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ff4d5e', 'line-width': 16, 'line-blur': 10, 'line-opacity': 0.35 },
      });
      map.addLayer({
        id: 'nav-route-line',
        type: 'line',
        source: 'nav-route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ff4d5e', 'line-width': 6 },
      });
    }

    if (activeRoute) applyRoute(activeRoute.coords, activeRoute.color, activeRoute.progress);
    if (secondaryRoute) applySecondaryRoute(secondaryRoute.coords, secondaryRoute.color);
    onReady?.();
  }

  map.on('style.load', ensureLayers);
  if (map.style && map.style._loaded) ensureLayers();

  function progressGrad(color, p) {
    const dim = 'rgba(255, 255, 255, 0.22)';
    if (p <= 0.01) return ['interpolate', ['linear'], ['line-progress'], 0, color, 1, color];
    if (p >= 0.99) return ['interpolate', ['linear'], ['line-progress'], 0, dim, 1, dim];
    return ['step', ['line-progress'], dim, p, color];
  }

  function applyRoute(coords, color = '#ff4d5e', progress = 0) {
    activeRoute = coords && coords.length >= 2 ? { coords, color, progress } : null;
    if (!styleReady || !map.getSource('nav-route')) return;
    const src = map.getSource('nav-route');
    if (!activeRoute) {
      src.setData({ type: 'FeatureCollection', features: [] });
      return;
    }
    src.setData({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: coords },
    });
    map.setPaintProperty('nav-route-glow', 'line-color', color);
    map.setPaintProperty('nav-route-line', 'line-gradient', progressGrad(color, progress));
  }

  function updateProgress(progress) {
    if (!activeRoute) return;
    activeRoute.progress = progress;
    if (!styleReady || !map.getLayer('nav-route-line')) return;
    map.setPaintProperty('nav-route-line', 'line-gradient', progressGrad(activeRoute.color, progress));
  }

  function applySecondaryRoute(coords, color = '#4da3ff') {
    secondaryRoute = coords && coords.length >= 2 ? { coords, color } : null;
    if (!styleReady || !map.getSource('nav-route-next')) return;
    const src = map.getSource('nav-route-next');
    if (!secondaryRoute) {
      src.setData({ type: 'FeatureCollection', features: [] });
      return;
    }
    src.setData({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: coords },
    });
    map.setPaintProperty('nav-route-next-line', 'line-color', color);
  }

  function fitRoute(coords, bottomPad = 240) {
    if (!coords || !coords.length) return;
    const b = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
    map.fitBounds(b, { padding: { top: 90, bottom: bottomPad, left: 40, right: 40 }, maxZoom: 16.2, duration: 750 });
  }

  return {
    map,
    setRoute: applyRoute,
    updateProgress,
    setSecondaryRoute: applySecondaryRoute,
    fitRoute,
    isReady: () => styleReady,
  };
}

// Smooth 60fps interpolated vehicle marker (position + heading rotation)
export function createVehicleAnimator(map, { type = 'ambulance', color = '#ff4d5e' } = {}) {
  const el = document.createElement('div');
  el.className = 'nav-veh';
  el.style.setProperty('--vc', color);
  el.innerHTML = `
    <span class="nav-halo"></span>
    <span class="nav-puck">
      <svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
        <path d="M18 3 L30 29 L18 23.5 L6 29 Z" fill="currentColor" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round"/>
      </svg>
    </span>`;

  const marker = new maplibregl.Marker({
    element: el,
    rotationAlignment: 'map',
    pitchAlignment: 'map',
    anchor: 'center',
  });

  let added = false;
  let lastTs = 0;
  let curPos = null;       // [lng, lat]
  let curHeading = 0;
  let anim = null;         // { fromPos, toPos, fromH, toH, t0, dur }
  let offline = false;

  function renderFrame(now) {
    if (anim) {
      const k = Math.min(1, (now - anim.t0) / anim.dur);
      // slight ease-out for silky deceleration between fixes
      const e = 1 - (1 - k) * (1 - k);
      curPos = [
        anim.fromPos[0] + (anim.toPos[0] - anim.fromPos[0]) * e,
        anim.fromPos[1] + (anim.toPos[1] - anim.fromPos[1]) * e,
      ];
      curHeading = lerpAngle(anim.fromH, anim.toH, e);
      marker.setLngLat(curPos);
      marker.setRotation(curHeading);
      if (k >= 1) anim = null;
    }
    requestAnimationFrame(renderFrame);
  }
  requestAnimationFrame(renderFrame);

  return {
    marker,
    setColor(c) { el.style.setProperty('--vc', c); },
    setOffline(isOff) {
      offline = !!isOff;
      el.classList.toggle('offline', offline);
    },
    push(lng, lat, heading, speed, ts = Date.now()) {
      if (typeof lng !== 'number' || typeof lat !== 'number') return null;
      if (lastTs && ts < lastTs) return null;    // ignore stale update

      const prevPos = curPos;
      const movedM = prevPos ? haversineMeters(prevPos, [lng, lat]) : 0;
      let nextHeading = curHeading;

      if (typeof heading === 'number' && Number.isFinite(heading) && (speed == null || speed > 1.5)) {
        nextHeading = heading;
      } else if (prevPos && movedM > 3) {
        nextHeading = calcBearing(prevPos, [lng, lat]);
      }

      const elapsed = lastTs ? ts - lastTs : 900;
      lastTs = ts;

      if (!added) {
        curPos = [lng, lat];
        curHeading = nextHeading;
        marker.setLngLat(curPos).setRotation(curHeading).addTo(map);
        added = true;
      } else {
        anim = {
          fromPos: curPos ? [...curPos] : [lng, lat],
          toPos: [lng, lat],
          fromH: curHeading,
          toH: nextHeading,
          t0: performance.now(),
          dur: Math.max(400, Math.min(1200, elapsed)),
        };
      }
      return { lng, lat, heading: nextHeading, movedM };
    },
    getState() {
      return { pos: curPos, heading: curHeading, hasPosition: added, lastTs };
    },
  };
}

export function makePinMarker(map, cls, label) {
  const el = document.createElement('div');
  el.className = `nav-pin ${cls}`;
  el.textContent = label;
  return new maplibregl.Marker({ element: el, anchor: 'center' });
}

export function makeUserMarker(map) {
  const el = document.createElement('div');
  el.className = 'nav-user';
  return new maplibregl.Marker({ element: el, anchor: 'center' });
}

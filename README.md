# Emergency Vehicle Routing System (EVRS)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/officalakarsh/-Emergency-Vehicle-Routing-System)

Runs anywhere Node 18+ runs: `node server.js` (port `PORT`, default 3000). It needs a Node host (Render, Railway, Fly.io, a VPS); static hosts like Netlify or GitHub Pages can't run the API and live tracking.

Click the map to report an emergency. EVRS takes the 5 nearest free units, asks a routing engine (OSRM) for the **real road travel time** of each, dispatches the fastest one, picks the best hospital (free beds + needed speciality + lowest ETA), and animates the unit to the scene and then to the hospital.

## Run it

Requires Node.js 18 or newer. No `npm install` needed (zero dependencies).

```bash
node server.js
# open http://localhost:3000
```

## Live GPS tracking (like delivery apps)

| Page | Who | What it does |
| --- | --- | --- |
| `/` | Control room | Minimal console beside a **3D map** (extruded buildings, hospital pillars whose height = free beds, glowing routes that fade behind the unit, light/dark theme, 2D/3D toggle, follow camera). Switches to the driver's real GPS when the driver app is online |
| `/classic` | Control room (2D) | The original Leaflet dashboard. `/` falls back to it automatically if the browser has no WebGL |
| `/driver` | Ambulance driver (phone) | Start shift, shares GPS every 2 s, receives jobs, route + Google Maps navigation, Arrived / To hospital / Handed over buttons. **Demo mode** drives the route without moving. |
| `/track?id=D1` | Caller / family | Live map of the assigned unit, ETA, progress steps, driver name |

Realtime backend: **Firebase Realtime Database** if `public/firebase-config.js` has your config, otherwise **local mode** (the Node server streams updates with Server-Sent Events). Same pages, same data model:

```
vehicles/{id}/live   { lat, lng, heading, speed, accuracy, source: 'gps'|'sim', ts }
dispatches/{id}      { status, eta_s, route_scene, route_hospital, driver, incident, hospital, ... }
```

Phones only share GPS on **https** pages, so open the driver app through a public https link (e.g. a Cloudflare tunnel: `cloudflared tunnel --url http://localhost:3000`, then start the server with `PUBLIC_URL=<that link>` so tracking links use it).

## Crew sign-in (driver app)

The control-room pages are open: anyone with the link can use them. Sign-in is only for **crews** (ambulance drivers, police, fire crews) on the driver app `/driver`, before they can take a unit, get jobs and share GPS. Five ways:

| Method | Notes |
| --- | --- |
| **Google** | One tap. Falls back to a full-page redirect where popups are blocked (phones). |
| **Apple** | Same flow. Needs an Apple Developer account to set up. |
| **Email + password** | Create account (sends a verification email), sign in, **forgot password** (sends a reset link), resend verification. Unverified emails cannot dispatch. |
| **Phone + SMS OTP** | 10-digit Indian numbers get +91 automatically. 6-digit code, auto-submit, resend after 30 s, change number. |
| **PIN** | Name + crew PIN. Set `CREW_PIN` (the older `DISPATCH_PIN` also works); without it the demo PIN `1080` works. |

The first four use **Firebase Authentication**: the browser signs in with Firebase, then the server checks the Firebase ID token itself (Google's signing keys, audience, issuer, expiry) before it opens a crew session. Tapping the name in the driver app signs out and takes the unit offline. No extra packages.

Setup in the [Firebase console](https://console.firebase.google.com/) → your project → **Authentication**:

1. **Get started**, then on **Sign-in method** enable *Google*, *Email/Password*, *Phone* and *Apple* (Apple needs a Services ID and key from developer.apple.com).
2. **Settings → Authorized domains**: add your live domain, e.g. `evrs-jaipur.onrender.com`.
3. Phone SMS needs the Blaze (pay-as-you-go) plan for real numbers; on the free plan add *test phone numbers* with fixed codes.

Environment variables:

| Variable | What it does |
| --- | --- |
| `CREW_PIN` | Crew PIN for the PIN tab (`DISPATCH_PIN` is read too, for older setups). Unset = demo PIN `1080`, shown on the sign-in card. |
| `CREW_ALLOW` | Optional (`DISPATCHER_ALLOW` is read too). Which crew accounts may sign in with Google/Apple/email/phone: comma-separated emails, `@domain` entries or `+91…` numbers, e.g. `@jaipurhealth.in,+919876543210`. Unset = any verified account. |
| `FIREBASE_PROJECT_ID` | Optional. Defaults to the `projectId` in `public/firebase-config.js`. |

## How it works

```
Browser (Leaflet map + panel)
   │  POST /api/dispatch {lat, lng, type, severity}
   ▼
server.js
   1. 5 nearest available units of the right type (straight line)
   2. OSRM /table  -> real road ETA for each  -> pick the lowest
   3. Hospital: free beds + speciality, OSRM /table from scene -> lowest ETA
   4. OSRM /route  -> route geometry to scene and to hospital
   5. Returns the decision + candidates (shown in "Why this unit?")
   ▼
Browser draws routes, animates the unit, counts down the ETA
```

If OSRM is unreachable, the server falls back to estimated ETAs (straight line × 1.35 at 30 km/h) so dispatch never fails.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/state` | Stations, vehicles, hospitals |
| GET | `/api/vehicles?status=&type=` | Vehicles, optional filters |
| GET | `/api/hospitals` | Hospitals with free beds |
| GET | `/api/dispatches?active=true` | Dispatches (optionally only active) |
| POST | `/api/dispatch` | Body `{ lat, lng, type, severity, address? }`; returns the dispatch decision |
| POST | `/api/dispatches/:id/complete` | Unit becomes available at the hospital |
| GET | `/api/geocode?q=` | Address search (Nominatim, bounded to the city) |
| POST | `/api/reset` | Reload the dummy data |

Incident types: `cardiac`, `trauma`, `accident`, `medical`, `burns` (ambulance + hospital), `fire` (fire unit), `crime` (police).

## Dummy database

`data/stations.json`, `data/vehicles.json`, `data/hospitals.json`, loaded into memory at start (Jaipur). Hospitals, police stations and the Khatipura Road fire station use their real OpenStreetMap locations; the other fire stations sit in the areas that have one (approximate points), and ambulance bases are placed at government hospitals. Bed counts, vehicles and drivers are demo values. Edit the files to change the city.

`data/areas.json` lists 39 Jaipur localities (Walled City, C-Scheme, Mansarovar, Vaishali Nagar, Malviya Nagar, Jagatpura, Sitapura, Sanganer, Amer, …) grouped by zone, with centres taken from OpenStreetMap. They power the "Jump to an area" list, the area names on both maps (`GET /api/areas`), and instant matches in address search.

## Map and data services

- 3D map: MapLibre GL JS (bundled in `public/vendor/maplibre`), vector tiles from OpenFreeMap (no API key). If they fail to load, the map switches to OpenStreetMap raster tiles.
- Map tiles: © OpenStreetMap contributors, © CARTO
- Routing: OSRM public demo server (`router.project-osrm.org`). Set `OSRM_URL` to use your own.
- Geocoding: Nominatim (OpenStreetMap)

## Future work

PostgreSQL + PostGIS, live GPS from driver phones over WebSockets, live traffic (TomTom / HERE), re-routing when a unit leaves its route, hospital and driver apps, SMS alerts, traffic-signal pre-emption.

## Install as an app (PWA)

Every page can be installed from the browser ("Install app" in the ⋮ menu, the install banner on phones, or **Share → Add to Home Screen** on iPhone). Three separate apps:

| App | Opens | Icon |
| --- | --- | --- |
| EVRS Control | `/` (shortcuts: Classic, Hospital, Traffic, History) | lime cross |
| EVRS Driver | `/driver` | red cross |
| Jaipur SOS | `/sos` | red SOS |

The service worker (`public/sw.js`) keeps pages, app files and the map tiles you have already viewed, so the apps open on a weak or lost connection. Live data (`/api/*`) is never cached. With no connection and no saved copy you get an offline page with 112 / 108 call buttons. Installing needs https (or localhost). Icons are in `public/icons/`.

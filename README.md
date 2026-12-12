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
| `LIVE_SIM` | `0` turns off the "live city" simulation (police patrols every 3 s, hospital admissions/discharges every ~7 s). The 2 s live pulse (KPIs + clock) always runs. |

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
| GET / POST | `/api/dispatches/:id/contacts?key=` | Family & friends who get the live tracking link (needs the trip's tracking key) |
| GET | `/api/blood` | Blood banks, ready donors, open blood requests |
| POST | `/api/blood/requests` | Body `{ group, units, urgency, lat, lng, hospital?, patient?, phone }`; returns matching banks and alerted donors, plus a private `key` |
| GET | `/api/blood/requests/:id?key=` | Live request status (donors who accepted, with phone numbers) |
| POST | `/api/blood/requests/:id/respond` | A donor answers `{ token, answer: "yes" \| "no" }` |
| POST | `/api/blood/requests/:id/close` | `{ key, outcome: "fulfilled" \| "cancelled" }` |
| POST | `/api/blood/donors` | Register as a walking blood bank volunteer (18–65, consent required) |
| GET / POST | `/api/blood/donors/me?token=` | Pause / resume, set last donation date, leave |
| GET / POST | `/api/reviews?service=` | Public reviews; a review with a trip or blood request key is marked verified |
| GET | `/api/rt/stream` | Server-sent events: every dispatch, unit move, blood request, donor reply and review |
| POST | `/api/reset` | Reload the dummy data |

Incident types: `cardiac`, `trauma`, `accident`, `medical`, `burns` (ambulance + hospital), `fire` (fire unit), `crime` (police).

## Family & demo contacts (live link by SMS / WhatsApp)

- **Callers** (`/sos`): open *Family to inform*, add up to 5 numbers. They're saved on the phone only. When help is sent, each one gets the live tracking link.
- **During a trip** (`/track`): the *Family & friends* box adds more people mid-trip.
- **Control room demo**: ⋮ menu → **Demo contacts**. Add a friend's number and every ambulance / police / fire unit you dispatch sends them the live link, so they can watch the vehicle move in real time. You can also set them on the server with the env var `DEMO_CONTACTS="Rahul:+919876543210,Priya:+919812345678"` (never commit real numbers).

- **Team per service** (`data/team.json`): one person each for fire, ambulance and police. Every trip of that type adds them to the share list, and on the control room WhatsApp opens straight away with the live link (if the browser blocks the new tab, tap the WhatsApp button that pops up). The same people are in the ☰ menu under *Talk to the team on WhatsApp*.

**Menu (☰)** on the control room, SOS, blood and tracking pages: the team on WhatsApp, every service (SOS, need blood, blood banks, donate, reviews), the control-room apps and the emergency numbers 112 / 108 / 101 / 100 / 104.

**Sending.** If `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_FROM` are set, the server texts the link automatically (a Twilio trial account can only text numbers you have verified). Without them, the page shows one-tap **WhatsApp** and **SMS** buttons with the message and link already filled in. Numbers stay on the server for the trip only and are masked in everything sent to other screens.

## Blood service (`/blood`)

A separate service, next to Emergency on the SOS app (tabs at the top), with its own layer on the control-room map.

- **Need blood**: pick the group, units and urgency, then your location. The request goes live and shows the nearest blood banks that hold compatible blood (exact group first), with call and directions buttons. Nearby **walking blood bank** volunteers of a compatible group are alerted at the same time, and their replies appear live. Mark it *Blood arranged* when done. Requests close by themselves after 6 hours.
- **Blood banks**: 13 Jaipur blood banks (SMS, Mahila Chikitsalaya, Santokba Durlabhji, Swasthya Kalyan, Narayana, Fortis, EHCC, Manipal, Mahatma Gandhi, Rukmani Birla, Jaipuria, …) on a map, filterable by group.
- **Donate**: register as a volunteer (18–65 years, ≥ 45 kg, 90 days between donations). Pause or leave at any time. Registered donors get a text (or a share link) with a page to answer *I can come* / *Can't*.

`data/bloodbanks.json`: locations are real. **Phone numbers and stock levels are demo values**; check real availability on e-RaktKosh or call 104. `data/donors.json`: 40 demo volunteers that answer automatically so the demo works. Real sign-ups go to `data/donors-registered.json`.

## Reviews

The SOS, tracking and blood pages show ratings and reviews that update live. After a trip (or a blood request) the person can rate it from the tracking page, and that review gets a **✓ Verified trip** badge. One review per trip, 5 per 10 minutes per device. Stored in `data/reviews.json`. The list starts empty: no made-up reviews.

> On Render's free plan the disk is reset on each deploy, so registered donors and reviews are cleared then. Attach a disk or a database to keep them.

## Dummy database

`data/stations.json`, `data/vehicles.json`, `data/hospitals.json`, loaded into memory at start (Jaipur). Hospitals, police stations and the Khatipura Road fire station use their real OpenStreetMap locations; the other fire stations sit in the areas that have one (approximate points), and ambulance bases are placed at government hospitals. Bed counts, vehicles and drivers are demo values. Edit the files to change the city.

`data/areas.json` lists 39 Jaipur localities (Walled City, C-Scheme, Mansarovar, Vaishali Nagar, Malviya Nagar, Jagatpura, Sitapura, Sanganer, Amer, …) grouped by zone, with centres taken from OpenStreetMap. They power the "Jump to an area" list, the area names on both maps (`GET /api/areas`), and instant matches in address search.

## Map and data services

- 3D map: MapLibre GL JS (bundled in `public/vendor/maplibre`), vector tiles from OpenFreeMap (no API key). If they fail to load, the map switches to OpenStreetMap raster tiles.
- Map tiles: © OpenStreetMap contributors, © CARTO
- Routing: OSRM public demo server (`router.project-osrm.org`). Set `OSRM_URL` to use your own.
- Geocoding: Nominatim (OpenStreetMap)

## Future work

PostgreSQL + PostGIS, live traffic (TomTom / HERE), re-routing when a unit leaves its route, real blood bank stock from e-RaktKosh, traffic-signal pre-emption.

## Install as an app (PWA)

Every page can be installed from the browser ("Install app" in the ⋮ menu, the install banner on phones, or **Share → Add to Home Screen** on iPhone). Three separate apps:

| App | Opens | Icon |
| --- | --- | --- |
| EVRS Control | `/` (shortcuts: Classic, Hospital, Traffic, History) | lime cross |
| EVRS Driver | `/driver` | red cross |
| Jaipur SOS | `/sos` | red SOS |

The SOS app has shortcuts for **Need blood** and **Donate blood**. On Android the map buttons sit just above the bottom panel and move with it, so they stay easy to reach.

The service worker (`public/sw.js`) keeps pages, app files and the map tiles you have already viewed, so the apps open on a weak or lost connection. Live data (`/api/*`) is never cached. With no connection and no saved copy you get an offline page with 112 / 108 call buttons. Installing needs https (or localhost). Icons are in `public/icons/`.

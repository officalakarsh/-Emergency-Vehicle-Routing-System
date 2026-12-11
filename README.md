# Emergency Vehicle Routing System (EVRS)

Click the map to report an emergency. EVRS takes the 5 nearest free units, asks a routing engine (OSRM) for the **real road travel time** of each, dispatches the fastest one, picks the best hospital (free beds + needed speciality + lowest ETA), and animates the unit to the scene and then to the hospital.

## Run it

Requires Node.js 18 or newer. No `npm install` needed (zero dependencies).

```bash
node server.js
# open http://localhost:3000
```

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

`data/stations.json`, `data/vehicles.json`, `data/hospitals.json`, loaded into memory at start (Bengaluru coordinates). Edit them to change the city.

## Map and data services

- Map tiles: © OpenStreetMap contributors, © CARTO
- Routing: OSRM public demo server (`router.project-osrm.org`). Set `OSRM_URL` to use your own.
- Geocoding: Nominatim (OpenStreetMap)

## Future work

PostgreSQL + PostGIS, live GPS from driver phones over WebSockets, live traffic (TomTom / HERE), re-routing when a unit leaves its route, hospital and driver apps, SMS alerts, traffic-signal pre-emption.

# Okemo 3D map

An interactive 3D map of Okemo Mountain (Ludlow, Vermont) built only from raw public data, plus my own GPS ski days.
Version 1 is a MapLibre GL JS page. Later versions may move to three.js and add run replay and stats.

No Okemo trail-map art or logos are used.

## v2: low-poly game view (`web/v2.html`)

A stylized three.js version: the mountain is cropped to the ski area and shown as a floating
low-poly board, height exaggerated (1.8x by default, slider 1-3x), runs drawn as white snow with a
thin difficulty stripe down the middle (dashed for glades, double stripe for expert), about 47k
instanced pine trees in the woods, static lifts with towers, cables and terminals, floating
trail and lift names, a minimap and camera presets. No animation yet.

```bash
python prep/prep_v2.py     # ~15 s, needs data/dem_okemo_2m_utm18n.tif and web/data/*.geojson
cd web && python -m http.server 8000
# open http://localhost:8000/v2.html
```

Outputs in `web/data/v2/`: `heights.bin` (low-poly height grid), `inside.bin` (crop mask),
`surface.png` (painted ground, used from afar and for the minimap), `floor.png` (forest floor only),
`sdf_a/b/c.png` (distance fields to trail edges, stripes and lift lines, so the shader draws them sharp up close),
`trees.bin`, `scene.json` (lifts, trail centerlines, labels).
Trail widths, stripe width, tree spacing and colors are the `GUESS` constants at the top of
`prep/prep_v2.py`. Runs are drawn wider than life (30-42 m) so little skiers fit later.

## Data

| What | Source | License |
|---|---|---|
| Terrain | USGS 3D Elevation Program 1 m bare-earth DEM, Vermont statewide 2023 lidar (`VT_Statewide_A23`) | Public domain |
| Runs and lifts | OpenStreetMap (`piste:type=downhill`, `aerialway=*`) via Overpass | © OpenStreetMap contributors, ODbL |
| My ski days | Slopes app GPX exports (raw GPS) | Mine |
| Satellite layer (optional toggle) | Esri World Imagery, loaded live in the browser | Esri terms, prototype only |

## Run it

```bash
# 1. Python 3.11+ environment
python -m venv .venv
.venv\Scripts\activate            # Windows  (macOS/Linux: source .venv/bin/activate)
pip install -r prep/requirements.txt

# 2. Build the data (about 3 minutes, downloads ~50 MB of lidar)
python prep/prep_data.py

# 3. Serve the page (it needs a local web server, not file://)
cd web
python -m http.server 8000
# open http://localhost:8000
```

Useful flags for `prep/prep_data.py`:

- `--skip-terrain` re-runs only OpenStreetMap and GPS (reuses `data/dem_okemo_2m_utm18n.tif`)
- `--skip-osm` terrain and GPS only
- `--refresh-osm` ignore the cached `data/osm_raw.json`
- `--osm-file export.json` use an Overpass JSON export you saved yourself
- `--gpx folder` drape GPX files from another folder (default `gpx/raw`)

## Outputs (reusable for later versions)

```
data/dem_okemo_2m_utm18n.tif      2 m DEM, EPSG:26918 (UTM 18N), meters, NAVD88. Not committed (37 MB).
web/data/terrain/{z}/{x}/{y}.png   Terrain-RGB tiles (Mapbox encoding), zoom 10–16.
web/data/trails.geojson            Runs as 3D lines [lon, lat, lidar_elev_m] + length, vertical, avg/max grade.
web/data/lifts.geojson             Lifts as 3D lines (ground under the cable), oriented bottom → top.
web/data/meta.json                 Bounds, summit, zoom range, sources.
web/data/tracks/*.geojson          Each GPS day: a "full" feature with per-point times (for replay),
                                   then one feature per run / lift ride / idle stretch with stats.
web/data/tracks/index.json         Day list with run count, vertical and top speed.
```

GPS tracks use the phone only for horizontal position. Elevation comes from the lidar, which removes the
phone's altitude drift (the phone altitude is kept in `gps_ele_m` for reference).

## Guesses to check (marked `GUESS` in the code)

- Map area: the default box covers the main mountain, Solitude, South Face and Jackson Gore. With OSM data the
  area is recomputed from the actual runs and lifts plus ~700 m.
- GPS points with Slopes horizontal accuracy worse than 25 m are dropped (about 3% of points).
- Run vs lift detection uses the lidar elevation trend: climbing faster than 0.4 m/s for 45 s or more is a
  lift ride, descending faster than 0.25 m/s is skiing, and stops under 5 min inside a run stay part of it.
  A lift transfer or a long flat traverse can still be split or mislabeled.
- Difficulty colors map OSM `piste:difficulty` to North American symbols:
  novice/easy → green, intermediate → blue, advanced → black, expert/freeride/extreme → double black.
- Satellite imagery is Esri's live tiles. Before publishing anything, swap them for NAIP imagery we tile ourselves.
- Labels use the MapLibre demo font server.

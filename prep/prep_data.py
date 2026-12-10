#!/usr/bin/env python3
"""
Okemo 3D map, v1 data prep.

Builds web-ready, reusable data from raw public sources:

  * USGS 3DEP 1 m lidar DEM (Vermont statewide 2023 collection), read straight
    from the Cloud Optimized GeoTIFFs on the USGS bucket (only the window we need).
  * OpenStreetMap ski runs (piste:type=*) and lifts (aerialway=*) via Overpass.

Outputs (paths relative to the repo root):

  data/dem_okemo_2m_utm18n.tif   2 m bare-earth DEM, EPSG:26918 (meters). Reusable for three.js / GPS draping.
  web/data/terrain/{z}/{x}/{y}.png  Terrain-RGB tiles (Mapbox encoding) for MapLibre raster-dem.
  web/data/trails.geojson         Runs, with 3D coords (lon, lat, elev_m) and per-run stats.
  web/data/lifts.geojson          Lifts, with 3D coords (ground elevation under the line) and stats.
  web/data/meta.json              Bounds, center, zoom range, summit/base elevations, sources.
  web/data/tracks/*.geojson       GPS tracks from gpx/raw/*.gpx, draped on the lidar, split into runs and lift rides.

Usage:
  python prep/prep_data.py                 # everything
  python prep/prep_data.py --skip-osm      # terrain only (reuse existing trails/lifts)
  python prep/prep_data.py --skip-terrain  # OSM only (needs data/dem_okemo_2m_utm18n.tif)
  python prep/prep_data.py --gpx path/to/gpx_folder   # default is gpx/raw

Only raw data is used. Nothing here copies Okemo's illustrated trail map or logos.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np
import rasterio
import requests
from PIL import Image
from pyproj import Transformer
from rasterio.enums import Resampling
from rasterio.merge import merge
from rasterio.transform import from_bounds
from rasterio.warp import reproject

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
WEB_DATA = ROOT / "web" / "data"
DEM_PATH = DATA_DIR / "dem_okemo_2m_utm18n.tif"
OSM_CACHE = DATA_DIR / "osm_raw.json"

# GUESS: default area around Okemo (main mountain, Solitude, South Face, Jackson Gore).
# If OSM data is available the area is recomputed from the actual runs and lifts plus a buffer.
DEFAULT_BBOX = (-72.790, 43.372, -72.700, 43.436)  # west, south, east, north (covers Jackson Gore)
SEARCH_BBOX = (-72.82, 43.35, -72.68, 43.44)       # where we look for Okemo's runs/lifts in OSM
BUFFER_DEG = 0.008                                 # ~650-900 m of margin around the ski area

DETAIL_RES = 2.0        # m, detail DEM (overview level 2 of the 1 m product)
CONTEXT_RES = 16.0      # m, surrounding hills for low zooms
MINZOOM, MAXZOOM = 10, 16
TILE = 256

TNM_API = "https://tnmaccess.nationalmap.gov/api/v1/products"
DEM_DATASET = "Digital Elevation Model (DEM) 1 meter"
PREFERRED_PROJECT = "VT_Statewide_A23"   # newest Vermont collection on 3DEP as of Dec 2026
OVERPASS_URL = "https://overpass-api.de/api/interpreter"
UA = {"User-Agent": "okemo-3d-map-prep/0.1 (personal hobby project)"}

os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
os.environ.setdefault("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", ".tif")
os.environ.setdefault("GDAL_HTTP_MULTIRANGE", "YES")
os.environ.setdefault("GDAL_HTTP_MERGE_CONSECUTIVE_RANGES", "YES")


def log(*a):
    print("[prep]", *a, flush=True)


# --------------------------------------------------------------------------- OSM
def fetch_osm(force: bool = False) -> dict:
    if OSM_CACHE.exists() and not force:
        log(f"using cached OSM data {OSM_CACHE}")
        return json.loads(OSM_CACHE.read_text())
    w, s, e, n = SEARCH_BBOX
    bb = f"{s},{w},{n},{e}"
    q = f"""[out:json][timeout:90];
(
  way["piste:type"="downhill"]({bb});
  relation["piste:type"="downhill"]({bb});
  way["aerialway"]({bb});
  way["landuse"="winter_sports"]({bb});
);
out geom;"""
    last = None
    for attempt in range(3):
        try:
            log("querying Overpass ...")
            r = requests.post(OVERPASS_URL, data={"data": q}, headers=UA, timeout=180)
            r.raise_for_status()
            data = r.json()
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            OSM_CACHE.write_text(json.dumps(data))
            return data
        except Exception as ex:  # noqa: BLE001
            last = ex
            log(f"Overpass attempt {attempt + 1} failed: {ex}")
            time.sleep(10 * (attempt + 1))
    raise RuntimeError(f"Overpass failed: {last}")


DIFFICULTY_CLASS = {
    # OSM piste:difficulty -> North American rating used for colors
    "novice": "green", "easy": "green",
    "intermediate": "blue",
    "advanced": "black",
    "expert": "double_black", "extreme": "double_black", "freeride": "double_black",
}


def _ring(geom):
    return [(p["lon"], p["lat"]) for p in geom]


def osm_to_features(osm: dict):
    """Turn Overpass 'out geom' elements into (trails, lifts, ski_areas) GeoJSON features (2D)."""
    trails, lifts, areas = [], [], []
    for el in osm.get("elements", []):
        tags = el.get("tags", {})
        if el["type"] == "way":
            coords = _ring(el.get("geometry", []))
            if len(coords) < 2:
                continue
            closed = coords[0] == coords[-1] and len(coords) >= 4
            if "aerialway" in tags:
                if tags["aerialway"] in ("station", "pylon", "goods", "zip_line"):
                    continue
                lifts.append({"type": "Feature", "id": f"way/{el['id']}",
                              "geometry": {"type": "LineString", "coordinates": coords},
                              "properties": lift_props(tags)})
            elif tags.get("piste:type") == "downhill":
                # Closed piste ways are areas (glades, open slopes) unless tagged area=no.
                is_area = closed and tags.get("area") != "no"
                geom = ({"type": "Polygon", "coordinates": [coords]} if is_area
                        else {"type": "LineString", "coordinates": coords})
                trails.append({"type": "Feature", "id": f"way/{el['id']}", "geometry": geom,
                               "properties": trail_props(tags)})
            elif tags.get("landuse") == "winter_sports" and closed:
                areas.append({"type": "Feature", "id": f"way/{el['id']}",
                              "geometry": {"type": "Polygon", "coordinates": [coords]},
                              "properties": {"name": tags.get("name")}})
        elif el["type"] == "relation" and tags.get("piste:type") == "downhill":
            # Route relations group several ways into one named run. Keep the parts as a MultiLineString.
            parts = [_ring(m["geometry"]) for m in el.get("members", [])
                     if m.get("type") == "way" and m.get("geometry")]
            parts = [p for p in parts if len(p) >= 2]
            if parts:
                trails.append({"type": "Feature", "id": f"relation/{el['id']}",
                               "geometry": {"type": "MultiLineString", "coordinates": parts},
                               "properties": trail_props(tags)})
    return trails, lifts, areas


def trail_props(tags):
    diff = tags.get("piste:difficulty")
    gladed = tags.get("gladed") == "yes" or tags.get("piste:grooming") == "backcountry" \
        or tags.get("natural") == "wood"
    return {
        "name": tags.get("piste:name") or tags.get("name"),
        "difficulty_osm": diff,
        "difficulty": DIFFICULTY_CLASS.get(diff or "", "unknown"),
        "grooming": tags.get("piste:grooming"),
        "gladed": bool(gladed),
        "park": "park" in (tags.get("name", "") + tags.get("piste:name", "")).lower(),
        "lit": tags.get("piste:lit") == "yes" or tags.get("lit") == "yes",
    }


def lift_props(tags):
    return {
        "name": tags.get("name"),
        "aerialway": tags.get("aerialway"),
        "occupancy": tags.get("aerialway:occupancy"),
        "capacity": tags.get("aerialway:capacity"),
        "duration_min": tags.get("aerialway:duration"),
        "bubble": tags.get("aerialway:bubble") == "yes",
        "heating": tags.get("aerialway:heating") == "yes",
    }


def bbox_from_features(features, buffer=BUFFER_DEG):
    xs, ys = [], []
    for f in features:
        for x, y in iter_coords(f["geometry"]):
            xs.append(x)
            ys.append(y)
    if not xs:
        return None
    return (min(xs) - buffer, min(ys) - buffer * 0.75, max(xs) + buffer, max(ys) + buffer * 0.75)


def iter_coords(g):
    t, c = g["type"], g["coordinates"]
    if t == "LineString":
        yield from c
    elif t in ("MultiLineString", "Polygon"):
        for part in c:
            yield from part
    elif t == "MultiPolygon":
        for poly in c:
            for ring in poly:
                yield from ring


# --------------------------------------------------------------------------- DEM
def find_dem_tiles(bbox) -> list[str]:
    w, s, e, n = bbox
    params = {"datasets": DEM_DATASET, "bbox": f"{w},{s},{e},{n}", "prodFormats": "GeoTIFF", "max": 100}
    r = requests.get(TNM_API, params=params, headers=UA, timeout=60)
    r.raise_for_status()
    items = r.json().get("items", [])
    urls = [i["downloadURL"] for i in items if PREFERRED_PROJECT in i["downloadURL"]]
    if not urls:  # fall back to whatever is newest
        log("preferred lidar project not found; using all 1 m tiles returned")
        urls = [i["downloadURL"] for i in items]
    log(f"{len(urls)} lidar tiles intersect the area")
    return urls


def read_dem(urls, bbox_lonlat, res, crs="EPSG:26918"):
    """Mosaic the COG tiles over bbox at the given resolution (GDAL uses the COG overviews)."""
    to_utm = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    w, s, e, n = bbox_lonlat
    xs, ys = to_utm.transform([w, e, w, e], [s, s, n, n])
    bounds = (math.floor(min(xs) / res) * res, math.floor(min(ys) / res) * res,
              math.ceil(max(xs) / res) * res, math.ceil(max(ys) / res) * res)
    srcs = [rasterio.open("/vsicurl/" + u) for u in urls]
    try:
        # Keep only tiles that overlap (TNM bbox search is generous).
        srcs = [s_ for s_ in srcs if not (s_.bounds.right < bounds[0] or s_.bounds.left > bounds[2]
                                         or s_.bounds.top < bounds[1] or s_.bounds.bottom > bounds[3])]
        arr, transform = merge(srcs, bounds=bounds, res=res, nodata=-9999.0,
                               resampling=Resampling.average)
    finally:
        for s_ in srcs:
            s_.close()
    dem = arr[0].astype(np.float32)
    dem[dem < -1000] = np.nan
    return dem, transform, crs


def fill_nan(a):
    """Fill gaps (water, tile seams) with nearest valid neighbor, iteratively."""
    a = a.copy()
    mask = np.isnan(a)
    if not mask.any():
        return a
    from scipy import ndimage  # optional dependency, only used when there are holes
    idx = ndimage.distance_transform_edt(mask, return_distances=False, return_indices=True)
    return a[tuple(idx)]


def write_geotiff(path, dem, transform, crs):
    path.parent.mkdir(parents=True, exist_ok=True)
    with rasterio.open(path, "w", driver="GTiff", height=dem.shape[0], width=dem.shape[1], count=1,
                       dtype="float32", crs=crs, transform=transform, nodata=np.nan,
                       compress="deflate", predictor=3, tiled=True, blockxsize=512, blockysize=512) as dst:
        dst.write(dem, 1)
        dst.build_overviews([2, 4, 8, 16], Resampling.average)
        dst.update_tags(SOURCE="USGS 3DEP 1 m DEM, " + PREFERRED_PROJECT, UNITS="meters", VERTICAL="NAVD88")


# --------------------------------------------------------------------------- terrain tiles
R_EARTH = 6378137.0
ORIGIN = math.pi * R_EARTH


def lonlat_to_tile(lon, lat, z):
    n = 2 ** z
    x = (lon + 180.0) / 360.0 * n
    y = (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n
    return x, y


def tile_bounds_3857(x, y, z):
    size = 2 * ORIGIN / 2 ** z
    minx = -ORIGIN + x * size
    maxy = ORIGIN - y * size
    return minx, maxy - size, minx + size, maxy


def encode_terrain_rgb(h):
    v = np.clip(np.round((h + 10000.0) * 10.0), 0, 2 ** 24 - 1).astype(np.uint32)
    rgb = np.stack([(v >> 16) & 255, (v >> 8) & 255, v & 255], axis=-1).astype(np.uint8)
    return rgb


def make_terrain_tiles(detail, context, out_dir, bbox_view, bbox_context):
    """detail/context are (array, transform, crs). Writes Terrain-RGB PNG tiles."""
    out_dir.mkdir(parents=True, exist_ok=True)
    count = 0
    for z in range(MINZOOM, MAXZOOM + 1):
        # High zooms only where we have detail; low zooms over the full context area.
        bb = bbox_view if z >= 14 else bbox_context
        x0, y0 = lonlat_to_tile(bb[0], bb[3], z)
        x1, y1 = lonlat_to_tile(bb[2], bb[1], z)
        for tx in range(int(x0), int(x1) + 1):
            for ty in range(int(y0), int(y1) + 1):
                b = tile_bounds_3857(tx, ty, z)
                dst_t = from_bounds(*b, TILE, TILE)
                out = np.full((TILE, TILE), np.nan, np.float32)
                for arr, tr, crs, rs in ((context[0], context[1], context[2], Resampling.bilinear),
                                         (detail[0], detail[1], detail[2],
                                          Resampling.average if z < 15 else Resampling.bilinear)):
                    tmp = np.full((TILE, TILE), np.nan, np.float32)
                    reproject(arr, tmp, src_transform=tr, src_crs=crs, src_nodata=np.nan,
                              dst_transform=dst_t, dst_crs="EPSG:3857", dst_nodata=np.nan, resampling=rs)
                    ok = ~np.isnan(tmp)
                    out[ok] = tmp[ok]
                if np.isnan(out).all():
                    continue
                if np.isnan(out).any():
                    out[np.isnan(out)] = np.nanmin(out)  # GUESS: flat fill past the data edge
                p = out_dir / str(z) / str(tx)
                p.mkdir(parents=True, exist_ok=True)
                Image.fromarray(encode_terrain_rgb(out), "RGB").save(p / f"{ty}.png", optimize=True)
                count += 1
        log(f"zoom {z}: tiles so far {count}")
    return count


# --------------------------------------------------------------------------- draping + stats
class Sampler:
    def __init__(self, dem, transform, crs):
        self.dem, self.inv = dem, ~transform
        self.fwd = Transformer.from_crs("EPSG:4326", crs, always_xy=True)

    def utm(self, lon, lat):
        return self.fwd.transform(lon, lat)

    def elev_xy(self, x, y):
        c, r = self.inv * (x, y)
        c, r = c - 0.5, r - 0.5
        h, w = self.dem.shape
        c0, r0 = int(math.floor(c)), int(math.floor(r))
        if c0 < 0 or r0 < 0 or c0 + 1 >= w or r0 + 1 >= h:
            return None
        fx, fy = c - c0, r - r0
        q = self.dem[r0:r0 + 2, c0:c0 + 2]
        v = (q[0, 0] * (1 - fx) * (1 - fy) + q[0, 1] * fx * (1 - fy)
             + q[1, 0] * (1 - fx) * fy + q[1, 1] * fx * fy)
        return None if np.isnan(v) else float(v)


def drape_line(coords, smp: Sampler, step=10.0):
    """Densify a lon/lat line to ~step m and add lidar ground elevation (m) as 3rd coordinate."""
    to_ll = Transformer.from_crs(smp.fwd.target_crs, "EPSG:4326", always_xy=True)
    pts = [smp.utm(x, y) for x, y in coords]
    out_xy = []
    for (ax, ay), (bx, by) in zip(pts[:-1], pts[1:]):
        d = math.hypot(bx - ax, by - ay)
        n = max(1, int(d // step))
        for i in range(n):
            t = i / n
            out_xy.append((ax + (bx - ax) * t, ay + (by - ay) * t))
    out_xy.append(pts[-1])
    res = []
    for x, y in out_xy:
        lon, lat = to_ll.transform(x, y)
        z = smp.elev_xy(x, y)
        res.append([round(lon, 7), round(lat, 7), None if z is None else round(z, 1)])
    return res, out_xy


def line_stats(xyz_utm):
    """xyz_utm: list of (x, y, z). Returns length, drop, grades."""
    pts = [p for p in xyz_utm if p[2] is not None]
    if len(pts) < 2:
        return {}
    length = 0.0
    grades = []
    for (ax, ay, az), (bx, by, bz) in zip(pts[:-1], pts[1:]):
        d = math.hypot(bx - ax, by - ay)
        length += d
        if d > 0:
            grades.append(abs(bz - az) / d)
    zs = [p[2] for p in pts]
    # Max grade over ~30 m windows is less noisy than per-segment.
    win = []
    acc_d, j = 0.0, 0
    cum = [0.0]
    for (ax, ay, _), (bx, by, _) in zip(pts[:-1], pts[1:]):
        cum.append(cum[-1] + math.hypot(bx - ax, by - ay))
    for i in range(len(pts)):
        while j < len(pts) - 1 and cum[j] - cum[i] < 30:
            j += 1
        if cum[j] - cum[i] >= 20:
            win.append(abs(pts[j][2] - pts[i][2]) / (cum[j] - cum[i]))
    return {
        "length_m": round(length, 1),
        "top_elev_m": round(max(zs), 1),
        "bottom_elev_m": round(min(zs), 1),
        "vertical_m": round(max(zs) - min(zs), 1),
        "avg_grade_pct": round(100 * (max(zs) - min(zs)) / length, 1) if length else None,
        "max_grade_pct": round(100 * max(win), 1) if win else None,
    }


def drape_feature(f, smp):
    g = f["geometry"]
    t = g["type"]
    if t == "LineString":
        c3, xy = drape_line(g["coordinates"], smp)
        g = {"type": "LineString", "coordinates": c3}
        stats = line_stats([(x, y, c[2]) for (x, y), c in zip(xy, c3)])
    elif t == "MultiLineString":
        parts, stats_parts = [], []
        for part in g["coordinates"]:
            c3, xy = drape_line(part, smp)
            parts.append(c3)
            stats_parts.append(line_stats([(x, y, c[2]) for (x, y), c in zip(xy, c3)]))
        g = {"type": "MultiLineString", "coordinates": parts}
        sp = [s for s in stats_parts if s]
        stats = {}
        if sp:
            stats = {"length_m": round(sum(s["length_m"] for s in sp), 1),
                     "top_elev_m": max(s["top_elev_m"] for s in sp),
                     "bottom_elev_m": min(s["bottom_elev_m"] for s in sp)}
            stats["vertical_m"] = round(stats["top_elev_m"] - stats["bottom_elev_m"], 1)
            stats["max_grade_pct"] = max((s["max_grade_pct"] or 0) for s in sp)
    elif t == "Polygon":
        rings = []
        for ring in g["coordinates"]:
            rings.append([[x, y, (lambda z: None if z is None else round(z, 1))(smp.elev_xy(*smp.utm(x, y)))]
                          for x, y in ring])
        g = {"type": "Polygon", "coordinates": rings}
        zs = [c[2] for c in rings[0] if c[2] is not None]
        stats = {"top_elev_m": max(zs), "bottom_elev_m": min(zs),
                 "vertical_m": round(max(zs) - min(zs), 1)} if zs else {}
    else:
        stats = {}
    props = dict(f["properties"])
    props.update(stats)
    return {"type": "Feature", "id": f["id"], "geometry": g, "properties": props}


def orient_lift(f):
    """Make lift lines run bottom -> top (handy for later GPS lift detection)."""
    c = f["geometry"]["coordinates"]
    if f["geometry"]["type"] == "LineString" and c[0][2] is not None and c[-1][2] is not None \
            and c[0][2] > c[-1][2]:
        f["geometry"]["coordinates"] = c[::-1]
    return f


# --------------------------------------------------------------------------- GPX
GPX_DIR = ROOT / "gpx" / "raw"
MAX_H_ACCURACY_M = 25.0   # GUESS: drop fixes Slopes reports as worse than 25 m (about 1-2% of points)
LIFT_VZ = 0.4             # m/s sustained climb on lidar elevation -> riding a lift
RUN_VZ = -0.25            # m/s sustained descent -> skiing
MIN_SEG_S = 45            # shorter wiggles are merged into their neighbors


def read_gpx(path: Path):
    """Slopes GPX 1.1 -> list of dicts. Keeps horizontal accuracy from the slopes: extension."""
    root = ET.parse(path).getroot()
    gns = root.tag.split("}")[0].strip("{")
    ns = {"g": gns, "s": "http://getslopes.com/xmlschemas/v1"}
    name_el = root.find(".//g:trk/g:name", ns)
    pts = []
    for tp in root.iterfind(".//g:trkpt", ns):
        t = tp.find("g:time", ns)
        e = tp.find("g:ele", ns)
        a = tp.find(".//s:accuracy_horizontal", ns)
        pts.append({"lon": float(tp.get("lon")), "lat": float(tp.get("lat")),
                    "time": t.text if t is not None else None,
                    "gps_ele": float(e.text) if e is not None else None,
                    "acc": float(a.text) if a is not None else None})
    return (name_el.text if name_el is not None else path.stem), pts


def _parse_time(t):
    from datetime import datetime
    return datetime.fromisoformat(t.replace("Z", "+00:00")).timestamp()


def clean_points(pts):
    out, last_t = [], None
    for q in pts:
        if q["time"] is None:
            continue
        if q["acc"] is not None and q["acc"] > MAX_H_ACCURACY_M:
            continue
        ts = _parse_time(q["time"])
        if last_t is not None and ts <= last_t:   # duplicate timestamps
            continue
        q = dict(q, ts=ts)
        out.append(q)
        last_t = ts
    return out


def classify(ts, z):
    """Label each point lift / run / idle from the lidar elevation trend over a +-15 s window."""
    ts, z = np.asarray(ts), np.asarray(z, dtype=float)
    n = len(ts)
    modes = []
    j0 = j1 = 0
    for i in range(n):
        while ts[i] - ts[j0] > 15:
            j0 += 1
        while j1 < n - 1 and ts[j1 + 1] - ts[i] <= 15:
            j1 += 1
        dt = ts[j1] - ts[j0]
        vz = (z[j1] - z[j0]) / dt if dt > 0 else 0.0
        modes.append("lift" if vz > LIFT_VZ else "run" if vz < RUN_VZ else "idle")
    # Merge short segments into the previous one (repeat until stable).
    for _ in range(5):
        segs = _segments(modes)
        changed = False
        for k, (a, b, m) in enumerate(segs):
            if ts[b] - ts[a] < MIN_SEG_S and len(segs) > 1:
                fill = segs[k - 1][2] if k > 0 else segs[k + 1][2]
                if fill != m:
                    modes[a:b + 1] = [fill] * (b - a + 1)
                    changed = True
        if not changed:
            break
    # A stop mid-run (idle between two run segments, no lift in between) is still the same run.
    segs = _segments(modes)
    for k in range(1, len(segs) - 1):
        a, b, m = segs[k]
        if m == "idle" and segs[k - 1][2] == "run" and segs[k + 1][2] == "run" and ts[b] - ts[a] < 300:
            modes[a:b + 1] = ["run"] * (b - a + 1)
    return modes


def _segments(modes):
    segs, a = [], 0
    for i in range(1, len(modes) + 1):
        if i == len(modes) or modes[i] != modes[a]:
            segs.append((a, i - 1, modes[a]))
            a = i
    return segs


def drape_gpx(gpx_dir: Path, smp: Sampler, out_dir: Path):
    """Horizontal position from GPS, elevation from lidar (GPS altitude kept only for reference)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    index = []
    files = sorted(gpx_dir.glob("*.gpx"))
    for p in files:
        title, raw = read_gpx(p)
        pts = clean_points(raw)
        rows = []
        for q in pts:
            x, y = smp.utm(q["lon"], q["lat"])
            z = smp.elev_xy(x, y)
            if z is not None:
                rows.append((q, x, y, z))
        if len(rows) < 10:
            log(f"track {p.name}: too few usable points, skipped")
            continue
        ts = [r[0]["ts"] for r in rows]
        zs = [r[3] for r in rows]
        modes = classify(ts, zs)
        feats = []
        n_runs = n_lifts = 0
        total_vert = 0.0
        top_speed = 0.0
        for a, b, m in _segments(modes):
            if b - a < 1:
                continue
            seg = rows[a:b + 1]
            coords = [[round(r[0]["lon"], 7), round(r[0]["lat"], 7), round(r[3], 1)] for r in seg]
            st = line_stats([(r[1], r[2], r[3]) for r in seg])
            dur = seg[-1][0]["ts"] - seg[0][0]["ts"]
            # Speed: 3D distance over ~5 s, from GPS horizontal + lidar vertical.
            vmax = 0.0
            k0 = 0
            for k in range(len(seg)):
                while seg[k][0]["ts"] - seg[k0][0]["ts"] > 5:
                    k0 += 1
                dt = seg[k][0]["ts"] - seg[k0][0]["ts"]
                if dt >= 3:
                    d = math.dist(seg[k][1:4], seg[k0][1:4])
                    vmax = max(vmax, d / dt)
            props = {"mode": m, "start": seg[0][0]["time"], "end": seg[-1][0]["time"],
                     "duration_s": round(dur), **st, "max_speed_mph": round(vmax * 2.23694, 1)}
            if m == "run":
                n_runs += 1
                props["run_number"] = n_runs
                total_vert += st.get("vertical_m", 0)
                top_speed = max(top_speed, vmax)
            elif m == "lift":
                n_lifts += 1
            feats.append({"type": "Feature", "geometry": {"type": "LineString", "coordinates": coords},
                          "properties": props})
        # Full track with per-point times, for replay later (v3).
        full = {"type": "Feature", "geometry": {"type": "LineString", "coordinates":
                [[round(r[0]["lon"], 7), round(r[0]["lat"], 7), round(r[3], 1)] for r in rows]},
                "properties": {"mode": "full", "t": [round(t - ts[0], 1) for t in ts],
                               "start": rows[0][0]["time"], "gps_ele_m": [r[0]["gps_ele"] for r in rows],
                               "elevation_source": "lidar (USGS 3DEP 1 m, sampled at 2 m)"}}
        slug = "".join(ch if ch.isalnum() else "-" for ch in p.stem.lower()).strip("-")
        while "--" in slug:
            slug = slug.replace("--", "-")
        (out_dir / f"{slug}.geojson").write_text(json.dumps({"type": "FeatureCollection",
                                                             "features": [full] + feats}))
        entry = {"file": f"tracks/{slug}.geojson", "title": title.split(" - ")[0],
                 "session": None, "start": rows[0][0]["time"], "end": rows[-1][0]["time"],
                 "points": len(rows), "dropped_points": len(raw) - len(rows),
                 "runs": n_runs, "lift_rides": n_lifts, "vertical_m": round(total_vert),
                 "top_speed_mph": round(top_speed * 2.23694, 1)}
        index.append(entry)
        log(f"track {p.name}: {len(rows)} pts ({entry['dropped_points']} dropped), "
            f"{n_runs} runs, {n_lifts} lift rides, {round(total_vert * 3.28084):,} ft skied")
    index.sort(key=lambda e: e["start"])
    # Days with more than one Slopes recording (morning / afternoon) get session numbers by start time.
    by_day = {}
    for e in index:
        by_day.setdefault(e["title"], []).append(e)
    for day in by_day.values():
        if len(day) > 1:
            for k, e in enumerate(day, 1):
                e["session"] = k
    (out_dir / "index.json").write_text(json.dumps(index, indent=1))


# --------------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--skip-osm", action="store_true")
    ap.add_argument("--skip-terrain", action="store_true")
    ap.add_argument("--refresh-osm", action="store_true", help="ignore data/osm_raw.json cache")
    ap.add_argument("--osm-file", type=Path, help="use an Overpass JSON export instead of querying")
    ap.add_argument("--gpx", type=Path, default=GPX_DIR, help="folder of .gpx files to drape (default gpx/raw)")
    args = ap.parse_args()

    WEB_DATA.mkdir(parents=True, exist_ok=True)

    trails = lifts = areas = None
    bbox = DEFAULT_BBOX
    if not args.skip_osm:
        try:
            osm = json.loads(args.osm_file.read_text()) if args.osm_file else fetch_osm(args.refresh_osm)
            trails, lifts, areas = osm_to_features(osm)
            log(f"OSM: {len(trails)} runs, {len(lifts)} lifts, {len(areas)} ski-area outlines")
            found = bbox_from_features(trails + lifts)
            if found:
                bbox = found
        except Exception as ex:  # noqa: BLE001
            log(f"WARNING: OSM step failed ({ex}). Continuing with terrain only and the default area.")
    elif (WEB_DATA / "meta.json").exists():
        bbox = tuple(json.loads((WEB_DATA / "meta.json").read_text())["bounds"])
    log("view bbox (lon/lat):", [round(v, 4) for v in bbox])

    # Context area: ~6 km beyond the ski area for distant hills at low zooms.
    ctx_bbox = (bbox[0] - 0.08, bbox[1] - 0.06, bbox[2] + 0.08, bbox[3] + 0.06)

    if not args.skip_terrain or not DEM_PATH.exists():
        urls = find_dem_tiles(ctx_bbox)
        log("reading detail DEM at 2 m (this downloads ~30-60 MB of lidar) ...")
        detail, d_tr, crs = read_dem(urls, bbox, DETAIL_RES)
        detail = fill_nan(detail)
        write_geotiff(DEM_PATH, detail, d_tr, crs)
        log(f"wrote {DEM_PATH} {detail.shape}, elev {np.nanmin(detail):.0f}-{np.nanmax(detail):.0f} m")
        log("reading context DEM at 16 m ...")
        context, c_tr, _ = read_dem(urls, ctx_bbox, CONTEXT_RES)
        context = fill_nan(context)
        n = make_terrain_tiles((detail, d_tr, crs), (context, c_tr, crs), WEB_DATA / "terrain", bbox, ctx_bbox)
        log(f"wrote {n} terrain tiles")
    else:
        with rasterio.open(DEM_PATH) as src:
            detail, d_tr, crs = src.read(1), src.transform, src.crs.to_string()

    smp = Sampler(detail, d_tr, crs)
    meta_extra = {}
    if trails is not None:
        t3 = [drape_feature(f, smp) for f in trails]
        l3 = [orient_lift(drape_feature(f, smp)) for f in lifts]
        (WEB_DATA / "trails.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": t3}))
        (WEB_DATA / "lifts.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": l3}))
        (WEB_DATA / "ski_area.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": areas}))
        meta_extra["counts"] = {"runs": len(t3), "lifts": len(l3)}
        log("wrote trails.geojson, lifts.geojson, ski_area.geojson")

    if args.gpx and args.gpx.exists() and any(args.gpx.glob("*.gpx")):
        drape_gpx(args.gpx, smp, WEB_DATA / "tracks")

    # Summit = highest DEM cell inside the view bbox.
    r, c = np.unravel_index(np.nanargmax(detail), detail.shape)
    sx, sy = d_tr * (c + 0.5, r + 0.5)
    slon, slat = Transformer.from_crs(crs, "EPSG:4326", always_xy=True).transform(sx, sy)
    meta = {
        "name": "Okemo Mountain (raw data prototype)",
        "bounds": [round(v, 5) for v in bbox],
        "context_bounds": [round(v, 5) for v in ctx_bbox],
        "center": [round((bbox[0] + bbox[2]) / 2, 5), round((bbox[1] + bbox[3]) / 2, 5)],
        "summit": {"lon": round(slon, 5), "lat": round(slat, 5), "elev_m": round(float(detail[r, c]), 1)},
        "min_elev_m": round(float(np.nanmin(detail)), 1),
        "terrain": {"tiles": "data/terrain/{z}/{x}/{y}.png", "encoding": "mapbox",
                    "minzoom": MINZOOM, "maxzoom": MAXZOOM, "tileSize": TILE},
        "dem_geotiff": str(DEM_PATH.relative_to(ROOT)).replace("\\", "/"),
        "crs_dem": crs,
        "vertical_datum": "NAVD88 (meters)",
        "sources": [
            "Elevation: USGS 3D Elevation Program 1 m DEM, " + PREFERRED_PROJECT + " (public domain)",
            "Runs and lifts: (c) OpenStreetMap contributors, ODbL",
        ],
        "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        **meta_extra,
    }
    (WEB_DATA / "meta.json").write_text(json.dumps(meta, indent=1))
    log("wrote meta.json; done.")


if __name__ == "__main__":
    sys.exit(main())

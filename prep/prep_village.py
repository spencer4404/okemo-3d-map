#!/usr/bin/env python3
"""
Okemo 3D map: buildings, roads and place names around the mountain, for the v2 villages.

Reads Overture Maps (https://overturemaps.org) straight from its public S3 bucket, so it works
where the Overpass API is blocked. Overture's buildings merge OpenStreetMap, Esri Community Maps
and Microsoft ML footprints, and many come with a height.

Writes web/data/village.geojson (WGS84):
  kind=building  Polygon, with height_m, floors, name, class, roof_shape when known
  kind=road      LineString, with class (residential, service, primary, ...) and name
  kind=place     Point, with name and category (lodges, inns, the resort's villages)

prep_v2.py then crops the board to include the base villages and hands the buildings and
roads to the 3D page.

Usage:
  python prep/prep_village.py
  python prep/prep_village.py --release 2026-11-18.0
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import pyarrow.compute as pc
import pyarrow.dataset as ds
import pyarrow.fs as pfs
from shapely import wkb
from shapely.geometry import mapping

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "web" / "data" / "village.geojson"
BUCKET = "overturemaps-us-west-2/release"
# The lidar DEM's extent (prep_data.py), in WGS84: nothing outside it can sit on the board.
BBOX = (-72.7924, 43.3702, -72.6975, 43.4378)  # west, south, east, north
ROAD_CLASSES = {"motorway", "trunk", "primary", "secondary", "tertiary", "residential",
                "unclassified", "service", "living_street", "track"}


def latest_release(fs):
    rel = [i.base_name for i in fs.get_file_info(pfs.FileSelector(BUCKET)) if i.type == pfs.FileType.Directory]
    return sorted(rel)[-1]


def read(fs, release, theme, kind, bbox):
    w, s, e, n = bbox
    d = ds.dataset(f"{BUCKET}/{release}/theme={theme}/type={kind}/", filesystem=fs, format="parquet")
    f = ((pc.field("bbox", "xmin") < e) & (pc.field("bbox", "xmax") > w)
         & (pc.field("bbox", "ymin") < n) & (pc.field("bbox", "ymax") > s))
    return d.to_table(filter=f).to_pylist()


def rounded(geom):
    """GeoJSON geometry with coordinates rounded to ~10 cm."""
    def r(c):
        return [r(x) for x in c] if isinstance(c[0], (list, tuple)) else [round(c[0], 6), round(c[1], 6)]
    g = mapping(geom)
    return {"type": g["type"], "coordinates": r(g["coordinates"])}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--release", help="Overture release, e.g. 2026-11-18.0 (default: newest)")
    args = ap.parse_args()
    fs = pfs.S3FileSystem(anonymous=True, region="us-west-2")
    release = args.release or latest_release(fs)
    print(f"[village] Overture release {release}")

    feats = []
    for b in read(fs, release, "buildings", "building", BBOX):
        g = wkb.loads(b["geometry"])
        if b.get("is_underground"):
            continue
        for poly in getattr(g, "geoms", [g]):
            feats.append({"type": "Feature", "geometry": rounded(poly), "properties": {
                "kind": "building", "height_m": b.get("height"), "floors": b.get("num_floors"),
                "name": (b.get("names") or {}).get("primary"), "class": b.get("class") or b.get("subtype"),
                "roof_shape": b.get("roof_shape"), "source": (b.get("sources") or [{}])[0].get("dataset"),
            }})
    nb = len(feats)
    for r in read(fs, release, "transportation", "segment", BBOX):
        if r.get("subtype") != "road" or r.get("class") not in ROAD_CLASSES:
            continue
        feats.append({"type": "Feature", "geometry": rounded(wkb.loads(r["geometry"])), "properties": {
            "kind": "road", "class": r.get("class"), "name": (r.get("names") or {}).get("primary"),
        }})
    nr = len(feats) - nb
    for p in read(fs, release, "places", "place", BBOX):
        cat = (p.get("categories") or {}).get("primary") if p.get("categories") else p.get("basic_category")
        feats.append({"type": "Feature", "geometry": rounded(wkb.loads(p["geometry"])), "properties": {
            "kind": "place", "name": (p.get("names") or {}).get("primary"), "category": cat,
        }})
    np_ = len(feats) - nb - nr
    OUT.write_text(json.dumps({"type": "FeatureCollection", "properties": {
        "source": f"Overture Maps Foundation, release {release} (OpenStreetMap contributors, Esri Community Maps, "
                  "Microsoft); ODbL / CDLA-Permissive-2.0"}, "features": feats}, separators=(",", ":")))
    print(f"[village] {nb} buildings, {nr} road segments, {np_} places -> {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()

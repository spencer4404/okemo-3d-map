#!/usr/bin/env python3
"""
Okemo 3D map, v2 data prep: a stylized, low-poly "game board" version of the mountain.

Reads what prep_data.py already made:
  data/dem_okemo_2m_utm18n.tif   2 m lidar DEM (UTM 18N)
  web/data/trails.geojson        OSM runs
  web/data/lifts.geojson         OSM lifts
  web/data/ski_area.geojson      OSM ski area outline
  data/forest_s2_10m.tif         tree cover from Sentinel-2 imagery (prep/imagery.py fetches and caches it)

Writes web/data/v2/:
  heights.bin    Float32 grid of ground heights (m), row 0 = north edge, low-poly resolution
  inside.bin     Uint8 grid, 1 where the vertex is part of the cropped mountain
  surface.png    Ground texture over the same extent: snowy forest floor, white trails,
                 a thin difficulty stripe down each trail, cleared lift lines
  trees.bin      Float32 [x, z, scale, rotation, shade] per pine tree (local metres)
  scene.json     Grid layout, lifts, trail centerlines and label anchors

Coordinates in the outputs are local metres: x = east of the centre, z = south of the centre
(three.js convention, so north is -z). Heights stay in real metres; the page exaggerates them.

Usage:
  python prep/prep_v2.py
  python prep/prep_v2.py --cell 20 --tex 2.5
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np
import rasterio
from PIL import Image, ImageDraw, ImageFilter
from pyproj import Transformer
from scipy import ndimage
from scipy.spatial import cKDTree

from imagery import forest_probability

from junctions import plan_stripes

ROOT = Path(__file__).resolve().parent.parent
DEM_PATH = ROOT / "data" / "dem_okemo_2m_utm18n.tif"
WEB_DATA = ROOT / "web" / "data"
OUT = WEB_DATA / "v2"

# --- Look and scale (all GUESSes, tuned by eye) ---------------------------------------
# OSM runs are centerlines with no width. Real Okemo trails are roughly 20-60 m wide; we draw
# them a bit wider than life so they read at "game" zoom and leave room for little skiers later.
TRAIL_WIDTH_M = {"green": 42, "blue": 40, "black": 36, "double_black": 32, "unknown": 36}
GLADE_WIDTH_M = 30          # gladed runs: snow with sparse trees
STRIPE_WIDTH_M = 4.5        # the difficulty stripe down the middle
GLADE_DASH_M = (14.0, 10.0)  # glade dashes: on, off
DIAMOND_M = (4.2, 3.0)      # expert glades: diamond half-length along the run, half-width across
DIAMOND_SPACING_M = 13.0
LIFT_CLEARING_M = 34        # cleared corridor under each lift (wide enough for 2x chairs to swing through)
CROP_BUFFER_M = 260         # how much forest to keep around the runs and lifts
PAD_M = 400                 # extra margin around the runs before cropping
TREE_SPACING_M = 13.0       # jittered grid spacing for pines
GLADE_TREE_KEEP = 0.22      # share of trees kept inside glades
GLADE_LANE_M = 5.0          # ...but none within this of a glade's centreline
# Tree strips between trails. Where two runs are closer than their drawn widths allow and the
# satellite imagery shows forest between them (e.g. Jolly Green Giant and Searle's Way), both are
# drawn narrower so a strip of trees separates them, as on the real mountain.
TREE_STRIP_M = 15.0         # strip width we aim for between neighbouring runs
MIN_STRIP_M = 10.0          # never squeeze a real strip narrower than this (one row of pines)
MAX_SHIFT_M = 8.0           # a minor run may be nudged this far sideways to make room for a strip
TREE_CLEAR_M = 4.5          # pine trunks stay this far from trail snow (branches may overhang a little)
MIN_TRAIL_W_M = 20.0        # never draw a run narrower than this...
MIN_GLADE_W_M = 14.0        # ...or a glade narrower than this
FOREST_MIN = 0.5            # imagery forest probability that counts as trees
# Large open areas in the imagery away from the runs (base lodges, lots, fields) get no trees.
OPEN_MAX = 0.2              # forest probability below this is open ground
OPEN_MIN_AREA_M2 = 2500.0   # ignore smaller openings (mixed pixels, small yards)
OPEN_TRAIL_MARGIN_M = 20.0  # ...and anything this close to trail snow (imagery blurs trail edges)
OPEN_CLEAR = 0.12           # except where the imagery is clearly open:
OPEN_CLEAR_MARGIN_M = 4.0   # then only this margin from trail snow
SDF_M_PER_PX = 2.0          # distance-field resolution (edges stay sharp well below this)
SDF_RANGE_M = 16.0          # distances are stored in +-16 m (signed) or 0-32 m (unsigned)
# Villages (web/data/village.geojson from prep_village.py): buildings this close to a run or
# lift are "part of the resort" and pull the board's edge out to include them.
VILLAGE_REACH_M = 380
VILLAGE_BUFFER_M = 90       # forest kept around those buildings before the edge
ROAD_REACH_M = 260         # roads drawn only this close to a village building
BUILDING_CLEAR_M = 9        # no pines this close to a footprint (houses are drawn ~1.4x wide)
ROAD_WIDTH_M = {"motorway": 14, "trunk": 12, "primary": 11, "secondary": 10, "tertiary": 9,
                "residential": 8, "unclassified": 7, "living_street": 7, "service": 6, "track": 4}

COLORS = {
    "floor": (196, 211, 208),        # snowy forest floor between the pines
    "floor_dark": (178, 196, 194),
    "snow": (250, 252, 255),         # trail snow
    "snow_edge": (226, 235, 245),    # soft blue edge of the trail
    "lift_clear": (232, 238, 240),
    "green": (46, 160, 67),
    "blue": (32, 98, 214),
    "black": (25, 25, 28),
    "double_black": (25, 25, 28),
    "unknown": (130, 130, 130),
    # second tones, for a run that touches another run of the same difficulty
    "green2": (104, 178, 30),
    "blue2": (64, 160, 236),
}

# Ratings OSM is missing or has wrong, from Spencer (who skis there) or the resort trail map.
DIFFICULTY_OVERRIDES = {
    "Fisher Cat Slide": "black",   # Spencer: a black glade; OSM has no rating, so it drew grey
}


def log(*a):
    print("[v2]", *a, flush=True)


def lines_of(geom):
    t = geom["type"]
    if t == "LineString":
        return [geom["coordinates"]]
    if t == "MultiLineString":
        return geom["coordinates"]
    if t == "Polygon":
        return [geom["coordinates"][0]]
    if t == "MultiPolygon":
        return [p[0] for p in geom["coordinates"]]
    return []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cell", type=float, default=20.0, help="low-poly grid spacing in metres")
    ap.add_argument("--tex", type=float, default=2.5, help="ground texture metres per pixel")
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()
    rng = np.random.default_rng(args.seed)
    OUT.mkdir(parents=True, exist_ok=True)

    trails = json.loads((WEB_DATA / "trails.geojson").read_text())["features"]
    lifts = json.loads((WEB_DATA / "lifts.geojson").read_text())["features"]
    area_path = WEB_DATA / "ski_area.geojson"
    areas = json.loads(area_path.read_text())["features"] if area_path.exists() else []

    to_utm = Transformer.from_crs(4326, 26918, always_xy=True)

    def proj(coords):
        a = np.asarray(coords, dtype=float)
        x, y = to_utm.transform(a[:, 0], a[:, 1])
        return np.column_stack([x, y])

    # Project everything once.
    T = []
    for f in trails:
        p = dict(f["properties"])
        if p.get("name") in DIFFICULTY_OVERRIDES:
            p["difficulty"] = DIFFICULTY_OVERRIDES[p["name"]]
        for ln in lines_of(f["geometry"]):
            T.append({"xy": proj(ln), "poly": f["geometry"]["type"].endswith("Polygon"), "p": p})
    L = [{"xy": proj(ln), "p": f["properties"]} for f in lifts for ln in lines_of(f["geometry"])]
    A = [proj(ln) for f in areas for ln in lines_of(f["geometry"])]

    V = load_village(WEB_DATA / "village.geojson", proj, T, L)
    allxy = np.vstack([t["xy"] for t in T] + [l["xy"] for l in L] + [b["xy"] for b in V["buildings"]])
    dem = rasterio.open(DEM_PATH)
    x0 = max(allxy[:, 0].min() - PAD_M, dem.bounds.left + 50)
    x1 = min(allxy[:, 0].max() + PAD_M, dem.bounds.right - 50)
    y0 = max(allxy[:, 1].min() - PAD_M, dem.bounds.bottom + 50)
    y1 = min(allxy[:, 1].max() + PAD_M, dem.bounds.top - 50)
    c = args.cell
    nx = int((x1 - x0) // c) + 1
    ny = int((y1 - y0) // c) + 1
    x1, y0 = x0 + (nx - 1) * c, y1 - (ny - 1) * c
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    log(f"extent {x1 - x0:.0f} x {y1 - y0:.0f} m, grid {nx} x {ny} at {c} m")

    # Tree cover from satellite imagery, sampled at UTM points.
    forest, ftr, _ = forest_probability()
    finv = ~ftr

    def forest_at(x, y):
        cc, rr = finv * (np.asarray(x, float), np.asarray(y, float))
        return ndimage.map_coordinates(forest, [np.asarray(rr) - 0.5, np.asarray(cc) - 0.5], order=1, mode="nearest")

    # Runs get a width per vertex (every 5 m), narrowed where a tree strip should separate them.
    for t in T:
        if not t["poly"] and len(t["xy"]) > 1:
            t["xy"] = densify(t["xy"], 5.0)
    trail_widths(T, forest_at)

    # --- low-poly heights: smooth the 2 m DEM, then sample at the coarse grid ---------
    z = dem.read(1).astype(np.float32)
    if np.isnan(z).any():
        z[np.isnan(z)] = np.nanmin(z)
    z = ndimage.gaussian_filter(z, sigma=c / dem.res[0] * 0.45)
    gx = x0 + np.arange(nx) * c
    gy = y1 - np.arange(ny) * c
    inv = ~dem.transform
    cols, _ = inv * (gx, np.full_like(gx, gy[0]))
    _, rows = inv * (np.full_like(gy, gx[0]), gy)
    R, C = np.meshgrid(rows - 0.5, cols - 0.5, indexing="ij")
    heights = ndimage.map_coordinates(z, [R, C], order=1, mode="nearest").astype(np.float32)

    def ground(x, y):
        """Smoothed lidar elevation at UTM x, y (arrays)."""
        cc, rr = inv * (np.asarray(x), np.asarray(y))
        return ndimage.map_coordinates(z, [np.asarray(rr) - 0.5, np.asarray(cc) - 0.5], order=1, mode="nearest")

    # --- texture canvas -----------------------------------------------------------------
    s = args.tex
    W = int(round((x1 - x0) / s))
    H = int(round((y1 - y0) / s))
    SS = 2  # supersample for smooth edges

    def px(xy, k=1.0):
        return [((x - x0) / s * k, (y1 - y) / s * k) for x, y in xy]

    # --- crop mask: ski area + runs + lifts, buffered and smoothed -----------------------
    mres = 10.0
    mw, mh = int((x1 - x0) / mres) + 1, int((y1 - y0) / mres) + 1
    mimg = Image.new("L", (mw, mh), 0)
    md = ImageDraw.Draw(mimg)
    k = s / mres
    for ring in A:
        md.polygon(px(ring, k), fill=255)
    for t in T:
        md.line(px(t["xy"], k), fill=255, width=int(2 * CROP_BUFFER_M / mres), joint="curve")
        if t["poly"]:
            md.polygon(px(t["xy"], k), fill=255)
    for l in L:
        md.line(px(l["xy"], k), fill=255, width=int(2 * CROP_BUFFER_M / mres), joint="curve")
    for t in T + L:
        r = CROP_BUFFER_M / mres
        for (ux, uy) in px(t["xy"], k)[:: max(1, len(t["xy"]) - 1)]:
            md.ellipse([ux - r, uy - r, ux + r, uy + r], fill=255)
    r = VILLAGE_BUFFER_M / mres
    for b in V["buildings"]:
        for (ux, uy) in px(b["xy"], k):
            md.ellipse([ux - r, uy - r, ux + r, uy + r], fill=255)
    m = np.array(mimg) > 0
    disk = lambda r: (np.hypot(*np.mgrid[-r:r + 1, -r:r + 1]) <= r)
    m = ndimage.binary_closing(np.pad(m, 20), structure=disk(14))[20:-20, 20:-20]
    m = ndimage.binary_fill_holes(m)
    m = ndimage.binary_opening(m, structure=disk(6))
    lab, n = ndimage.label(m)
    if n > 1:
        sizes = ndimage.sum(m, lab, range(1, n + 1))
        m = lab == (1 + int(np.argmax(sizes)))
    # smooth outline
    m = ndimage.gaussian_filter(m.astype(np.float32), 3) > 0.5

    # The mask grid has one extra row/column; this crop covers exactly the texture extent.
    m_tex = m[: int(round((y1 - y0) / mres)), : int(round((x1 - x0) / mres))]

    def mask_at(x, y):
        cc = (np.asarray(x) - x0) / mres
        rr = (y1 - np.asarray(y)) / mres
        return ndimage.map_coordinates(m.astype(np.float32), [rr, cc], order=1, mode="constant") > 0.5

    GX, GY = np.meshgrid(gx, gy)
    inside = mask_at(GX, GY).astype(np.uint8)
    log(f"inside vertices: {inside.sum()} of {inside.size}")

    # --- trail and stripe masks -------------------------------------------------------
    trail_img = Image.new("L", (W * SS, H * SS), 0)      # snow
    edge_img = Image.new("L", (W * SS, H * SS), 0)       # slightly wider, for a soft edge
    glade_img = Image.new("L", (W * SS, H * SS), 0)      # glade (sparse trees)
    lift_img = Image.new("L", (W * SS, H * SS), 0)
    td, ed, gd, ld = (ImageDraw.Draw(i) for i in (trail_img, edge_img, glade_img, lift_img))

    def round_line(draw, pts, width, fill=255):
        draw.line(pts, fill=fill, width=max(1, int(round(width))), joint="curve")
        r = width / 2
        for (ux, uy) in (pts[0], pts[-1]):
            draw.ellipse([ux - r, uy - r, ux + r, uy + r], fill=fill)

    def var_line(draw, pts, widths, fill=255):
        """Polyline with a width per vertex: each segment at its mean width, round joins."""
        for k in range(len(pts) - 1):
            draw.line([pts[k], pts[k + 1]], fill=fill, width=max(1, int(round((widths[k] + widths[k + 1]) / 2))))
        for (ux, uy), wk in zip(pts, widths):
            r = wk / 2
            draw.ellipse([ux - r, uy - r, ux + r, uy + r], fill=fill)

    for t in T:
        p = t["p"]
        pts = px(t["xy"], SS)
        if len(pts) < 2:
            continue
        if t["poly"]:
            # Glade areas stay in glade_img only: they keep sparse trees. Putting them in the
            # edge mask too used to clear every tree and leave bald patches.
            if p.get("gladed"):
                gd.polygon(pts, fill=255)
            else:
                td.polygon(pts, fill=255)
                ed.polygon(pts, fill=255)
            continue
        w = t["w"] / s * SS
        var_line(gd if p.get("gladed") else td, pts, w)
        var_line(ed, pts, w + 5 / s * SS)
    for l in L:
        pts = px(l["xy"], SS)
        round_line(ld, pts, LIFT_CLEARING_M / s * SS)

    def arr(img):
        return np.asarray(img.resize((W, H), Image.LANCZOS), dtype=np.float32) / 255.0

    trail_a, edge_a, glade_a, lift_a = arr(trail_img), arr(edge_img), arr(glade_img), arr(lift_img)

    def open_ground_mask():
        """Texture-grid mask of big openings in the imagery that are not runs or lift lines."""
        gx_ = x0 + (np.arange(W) + 0.5) * s
        gy_ = y1 - (np.arange(H) + 0.5) * s
        GX_, GY_ = np.meshgrid(gx_, gy_)
        fv = forest_at(GX_.ravel(), GY_.ravel()).reshape(H, W)
        # Openings big enough to be real (lodges, lots, fields, wide slopes), measured before the
        # runs are taken out, so open snow between two runs counts too.
        op = ndimage.binary_opening(fv < OPEN_MAX, iterations=2)
        lab, n = ndimage.label(op)
        if n:
            big = ndimage.sum(op, lab, range(1, n + 1)) * s * s >= OPEN_MIN_AREA_M2
            op = np.concatenate([[False], big])[lab]
        # Imagery blurs run edges, so keep a margin from the runs; where it is clearly open
        # (summit area, wide snowfields, open slope between runs) a small one will do.
        runs = np.maximum(np.maximum(trail_a, glade_a), lift_a) > 0.5
        run_d = ndimage.distance_transform_edt(~runs) * s
        op &= run_d >= np.where(fv < OPEN_CLEAR, OPEN_CLEAR_MARGIN_M, OPEN_TRAIL_MARGIN_M)
        log(f"open ground (imagery): {op.sum() * s * s / 1e4:.1f} ha")
        return op

    open_ground = open_ground_mask()
    # Open ground reads as a snowfield on the forest floor, not as a hole in the forest.
    open_soft = ndimage.gaussian_filter(open_ground.astype(np.float32), 2)

    # --- paint the ground texture ------------------------------------------------------
    noise = ndimage.gaussian_filter(rng.standard_normal((H, W)).astype(np.float32), 4)
    noise /= np.abs(noise).max() + 1e-6
    base = np.array(COLORS["floor"], np.float32)
    dark = np.array(COLORS["floor_dark"], np.float32)
    tmix = np.clip(0.5 + noise, 0, 1)[..., None]
    img = base * (1 - tmix) + dark * tmix

    def blend(img, a, color):
        a = np.clip(a, 0, 1)[..., None]
        return img * (1 - a) + np.array(color, np.float32) * a

    img = blend(img, open_soft * 0.8, COLORS["snow_edge"])
    img = blend(img, lift_a * 0.9, COLORS["lift_clear"])
    img = blend(img, edge_a, COLORS["snow_edge"])
    img = blend(img, np.maximum(glade_a * 0.85, 0), COLORS["snow"])
    img = blend(img, trail_a, COLORS["snow"])

    # Stripes are planned per junction: runs that meet a through run stop short of it.
    PIECES, NODES = plan_stripes(T, STRIPE_WIDTH_M, lambda t: t["p"].get("difficulty"))
    log(f"junctions: {len(NODES)} nodes, {sum(len(n['stop']) for n in NODES)} stripe ends trimmed")

    # Difficulty stripes: easiest first so harder runs sit on top where they cross.
    order = {"unknown": 0, "green": 1, "blue": 2, "black": 3, "double_black": 4}
    stripes = Image.new("RGBA", (W * SS, H * SS), (0, 0, 0, 0))
    sd = ImageDraw.Draw(stripes)
    sw = STRIPE_WIDTH_M / s * SS
    for pc in sorted(PIECES, key=lambda pc: order.get(T[pc["t"]]["p"].get("difficulty"), 0)):
        p = T[pc["t"]]["p"]
        d = p.get("difficulty", "unknown")
        tone_d = d + "2" if pc["tone"] and d + "2" in COLORS and not p.get("gladed") else d
        col = COLORS.get(tone_d, COLORS["unknown"]) + (255,)
        pts = px(pc["xy"], SS)
        if len(pts) < 2:
            continue
        if p.get("gladed") and d == "double_black":
            # expert glades: a dotted line of small diamonds
            for (cxm, cym), (tx_, ty_) in diamond_centres(pc["xy"]):
                a_, b_ = DIAMOND_M
                corners = [(cxm + tx_ * a_, cym + ty_ * a_), (cxm - ty_ * b_, cym + tx_ * b_),
                           (cxm - tx_ * a_, cym - ty_ * a_), (cxm + ty_ * b_, cym - tx_ * b_)]
                sd.polygon(px(corners, SS), fill=col)
        elif p.get("gladed"):
            # dashed stripe for glades
            seg_len, gap = GLADE_DASH_M[0] / s * SS, GLADE_DASH_M[1] / s * SS
            for a, b in dashes(pts, seg_len, gap):
                sd.line([a, b], fill=col, width=max(1, int(sw)))
        elif d == "double_black":
            for off in (-1, 1):
                sd.line(offset_line(pts, off * sw * 0.8), fill=col, width=max(1, int(sw * 0.8)), joint="curve")
        else:
            sd.line(pts, fill=col, width=max(1, int(sw)), joint="curve")
    stripes = np.asarray(stripes.resize((W, H), Image.LANCZOS), dtype=np.float32)
    sa = stripes[..., 3:4] / 255.0
    img = img * (1 - sa) + stripes[..., :3] * sa

    # Alpha = the cropped board (the 3D page ignores it; the minimap uses it).
    alpha = np.asarray(Image.fromarray((ndimage.binary_dilation(m_tex, iterations=2) * 255).astype(np.uint8))
                       .resize((W, H), Image.BILINEAR))
    rgba = np.dstack([np.clip(img, 0, 255).astype(np.uint8), alpha])
    Image.fromarray(rgba, "RGBA").save(OUT / "surface.png", optimize=True)
    log(f"surface.png {W} x {H} px")

    # Floor-only texture for the 3D page (snow and stripes are drawn sharp by the shader).
    floor = blend(base * (1 - tmix) + dark * tmix, open_soft * 0.8, COLORS["snow_edge"])
    Image.fromarray(np.clip(floor, 0, 255).astype(np.uint8)).resize((W // 2, H // 2), Image.BILINEAR) \
        .save(OUT / "floor.png", optimize=True)

    # --- distance fields: crisp trail edges and stripes at any zoom --------------------
    write_distance_fields(T, L, PIECES, x0, y1, W * s, H * s, SDF_M_PER_PX)
    log(f"distance fields at {SDF_M_PER_PX} m/px")

    # --- villages: roads to draw, and ground cleared of trees under buildings and roads --
    def local(xy):
        return [[round(float(x - cx), 1), round(float(cy - y), 1)] for x, y in xy]

    def resample(xy, step):
        seg = np.hypot(*np.diff(xy, axis=0).T)
        dist = np.concatenate([[0], np.cumsum(seg)])
        if dist[-1] == 0:
            return xy, dist
        n = max(2, int(dist[-1] // step) + 1)
        d = np.linspace(0, dist[-1], n)
        return np.column_stack([np.interp(d, dist, xy[:, 0]), np.interp(d, dist, xy[:, 1])]), d

    def on_board(xy):
        return mask_at(xy[:, 0], xy[:, 1])

    # Roads: only village streets. Pieces on trail snow are winter runs (Okemo's summer toll road
    # is Upper Mountain Road in winter), and forest tracks far from houses are left out.
    from scipy.spatial import cKDTree
    bt = cKDTree(np.vstack([b["xy"].mean(axis=0) for b in V["buildings"]])) if V["buildings"] else None
    roads_out = []
    for rd in V["roads"]:
        if rd["class"] == "track" or bt is None:
            continue
        xy, _ = resample(rd["xy"], 8.0)
        ci_ = np.clip(((xy[:, 0] - x0) / s).astype(int), 0, W - 1)
        ri_ = np.clip(((y1 - xy[:, 1]) / s).astype(int), 0, H - 1)
        ok = on_board(xy) & (edge_a[ri_, ci_] < 0.3) & (glade_a[ri_, ci_] < 0.3) & (bt.query(xy)[0] < ROAD_REACH_M)
        # split into the runs of consecutive on-board points
        start = None
        for i, o in enumerate(list(ok) + [False]):
            if o and start is None:
                start = i
            elif not o and start is not None:
                if i - start >= 4:
                    roads_out.append({"class": rd["class"], "name": rd["name"],
                                      "width_m": ROAD_WIDTH_M.get(rd["class"], 6), "path": local(xy[start:i])})
                start = None

    built_img = Image.new("L", (W * SS, H * SS), 0)
    bd = ImageDraw.Draw(built_img)
    for b in V["buildings"]:
        bd.polygon(px(b["xy"], SS), fill=255, outline=255, width=max(1, int(2 * BUILDING_CLEAR_M / s * SS)))
    for rd in roads_out:
        round_line(bd, px([(cx + a, cy - b_) for a, b_ in rd["path"]], SS), (rd["width_m"] + 6) / s * SS)
    built_a = arr(built_img)

    # --- pine trees -----------------------------------------------------------------
    sp = TREE_SPACING_M
    tx, ty = np.meshgrid(np.arange(x0, x1, sp), np.arange(y0, y1, sp))
    tx = tx.ravel() + rng.uniform(-0.45, 0.45, tx.size) * sp
    ty = ty.ravel() + rng.uniform(-0.45, 0.45, ty.size) * sp
    ci = np.clip(((tx - x0) / s).astype(int), 0, W - 1)
    ri = np.clip(((y1 - ty) / s).astype(int), 0, H - 1)
    # keep clear of trail edges (with a little margin) and lift corridors
    lane_img = Image.new("L", (W, H), 0)
    lnd = ImageDraw.Draw(lane_img)
    for t in T:
        if t["p"].get("gladed") and not t["poly"] and len(t["xy"]) > 1:
            lnd.line(px(t["xy"]), fill=255, width=1)
    glade_lane = ndimage.distance_transform_edt(np.asarray(lane_img) == 0) * s
    # Trunks stay TREE_CLEAR_M from trail snow and out of lift corridors.
    snow_d = ndimage.distance_transform_edt(trail_a < 0.5) * s
    clear = np.maximum(ndimage.maximum_filter(np.maximum(lift_a, built_a), size=3), (snow_d < TREE_CLEAR_M).astype(np.float32))
    ok = mask_at(tx, ty) & (clear[ri, ci] < 0.15) & (trail_a[ri, ci] < 0.05)
    # thin out near the crop edge so the board edge doesn't look like a wall of trees
    edge_dist = ndimage.distance_transform_edt(m) * mres
    ed_at = ndimage.map_coordinates(edge_dist, [(y1 - ty) / mres, (tx - x0) / mres], order=0)
    ok &= ed_at > 6
    in_glade = glade_a[ri, ci] > 0.5
    # Glades keep a clear lane down the middle so the dashes and the name stay readable.
    ok &= glade_lane[ri, ci] >= GLADE_LANE_M
    ok &= ~in_glade | (rng.random(tx.size) < GLADE_TREE_KEEP)
    # No trees on large open ground that the imagery shows away from the runs.
    ok &= ~open_ground[ri, ci]
    # No random clearings: the forest should read as continuous cover off-trail. Variety comes
    # from size, shade and jitter instead.
    tx, ty = tx[ok], ty[ok]
    # Fill pass: any off-trail forest pixel still farther than ~1 x spacing from a tree gets one.
    # Catches gaps left by jitter and slivers between trails, lift lines and the board edge.
    # Along run edges (and so in the narrow strips between runs) trees stand closer together, so
    # a strip reads as a solid line of forest rather than a few scattered pines.
    strip_img = Image.new("L", (W, H), 0)
    sdr = ImageDraw.Draw(strip_img)
    for a_, b_ in STRIPS:
        sdr.line(px([a_, b_]), fill=255, width=max(1, int(round(8 / s))))
    want = np.where(np.asarray(strip_img) > 0, sp * 0.6, sp * 1.05)
    forest = (np.asarray(Image.fromarray((m_tex * 255).astype(np.uint8)).resize((W, H), Image.NEAREST)) > 0)
    forest &= (clear < 0.15) & (trail_a < 0.05) & (glade_a < 0.5) & ~open_ground & (glade_lane >= GLADE_LANE_M)
    for _ in range(16):
        have = np.zeros((H, W), bool)
        have[np.clip(((y1 - ty) / s).astype(int), 0, H - 1), np.clip(((tx - x0) / s).astype(int), 0, W - 1)] = True
        dist = ndimage.distance_transform_edt(~have) * s
        gap = forest & (dist > want)
        lab, n = ndimage.label(gap)
        if n == 0:
            break
        # one new tree at the deepest point of each gap blob
        idx = ndimage.maximum_position(dist, lab, range(1, n + 1))
        rr = np.array([i[0] for i in idx]); cc = np.array([i[1] for i in idx])
        nx_ = x0 + (cc + rng.uniform(0.3, 0.7, n)) * s
        ny_ = y1 - (rr + rng.uniform(0.3, 0.7, n)) * s
        keep = mask_at(nx_, ny_) & (ndimage.map_coordinates(edge_dist, [(y1 - ny_) / mres, (nx_ - x0) / mres], order=0) > 6)
        tx, ty = np.concatenate([tx, nx_[keep]]), np.concatenate([ty, ny_[keep]])
        if keep.sum() < 5:
            break
    log(f"trees after fill passes: {tx.size}")
    elev = ground(tx, ty)
    # smaller trees near the summit (wind-stunted spruce-fir)
    top = float(heights.max())
    alt = np.clip((elev - (top - 180)) / 180, 0, 1)
    scale = rng.uniform(0.8, 1.25, tx.size) * (1 - 0.35 * alt)
    rot = rng.uniform(0, 2 * math.pi, tx.size)
    shade = rng.uniform(0, 1, tx.size)
    trees = np.column_stack([tx - cx, cy - ty, scale, rot, shade]).astype(np.float32)
    trees.tofile(OUT / "trees.bin")
    log(f"trees: {len(trees)}")

    heights.tofile(OUT / "heights.bin")
    inside.tofile(OUT / "inside.bin")

    # --- scene.json: lifts, trails, labels ---------------------------------------------
    lifts_out = []
    for l in L:
        p = l["p"]
        xy = l["xy"]
        lifts_out.append({
            "name": p.get("name"), "type": p.get("aerialway"), "seats": p.get("occupancy"),
            "length_m": p.get("length_m"), "vertical_m": p.get("vertical_m"),
            "path": local(xy),  # bottom -> top (prep_data.py orients lifts)
        })

    trails_out = []
    tone_of = {pc["t"]: pc["tone"] for pc in PIECES}
    for ti, t in enumerate(T):
        if t["poly"]:
            continue
        p = t["p"]
        xy, dd = resample(t["xy"], 10.0)
        seg = np.hypot(*np.diff(t["xy"], axis=0).T)
        widths = np.interp(dd, np.concatenate([[0], np.cumsum(seg)]), t["w"])
        trails_out.append({
            "name": p.get("name"), "difficulty": p.get("difficulty"), "gladed": bool(p.get("gladed")),
            "length_m": p.get("length_m"), "vertical_m": p.get("vertical_m"),
            "width_m": GLADE_WIDTH_M if p.get("gladed") else TRAIL_WIDTH_M.get(p.get("difficulty"), 36),
            "widths": [round(float(w), 1) for w in widths],  # drawn width (m) at each path point
            "tone": tone_of.get(ti, 0),  # 1 = second shade (touches a same-colour run)
            "path": local(xy),  # top -> bottom as mapped in OSM (usually downhill)
        })

    # Villages: footprints, roads (only the pieces on the board) and named places.
    buildings_out = []
    for b in V["buildings"]:
        if on_board(b["xy"]).mean() < 0.5:
            continue
        p = b["p"]
        buildings_out.append({"fp": local(b["xy"][:-1]), "h": p.get("height_m"), "floors": p.get("floors"),
                              "name": p.get("name"), "class": p.get("class"), "roof": p.get("roof_shape")})
    places_out = [{"name": p["name"], "category": p["category"], "at": local(p["xy"])[0]}
                  for p in V["places"] if on_board(p["xy"]).all()]
    log(f"village: {len(buildings_out)} buildings, {len(roads_out)} road pieces, {len(places_out)} places on the board")

    # One label per trail name, on its longest piece, a third of the way down.
    best = {}
    for t in trails_out:
        if not t["name"]:
            continue
        ln = t["length_m"] or 0
        if t["name"] not in best or ln > best[t["name"]][0]:
            best[t["name"]] = (ln, t)
    labels = []
    for name, (ln, t) in best.items():
        path = t["path"]
        a = path[min(len(path) - 1, len(path) // 3)]
        labels.append({"name": name, "kind": "trail", "difficulty": t["difficulty"], "at": a,
                       "priority": float(ln)})

    scene = {
        "generated_by": "prep/prep_v2.py",
        "crs": "EPSG:26918",
        "center_utm": [round(cx, 2), round(cy, 2)],
        "grid": {"nx": nx, "ny": ny, "cell": c, "x0": round(x0 - cx, 2), "z0": round(cy - y1, 2)},
        "texture": {"file": "surface.png", "width": W, "height": H, "m_per_px": s},
        "floor": "floor.png",
        "sdf": {"files": ["sdf_a.png", "sdf_b.png", "sdf_c.png", "sdf_d.png"], "m_per_px": SDF_M_PER_PX,
                "channels": [["snow", "glade", "lift"], ["green", "blue", "black"], ["double_black", "unknown", "glade_diamonds"],
                             ["green2", "blue2", "unused"]],
                "colors": {k: "#%02x%02x%02x" % COLORS[k] for k in ("green", "blue", "black", "unknown", "green2", "blue2")},
                "signed": ["snow", "glade", "lift"], "range_m": SDF_RANGE_M,
                "stripe_width_m": STRIPE_WIDTH_M, "diamond_m": list(DIAMOND_M)},
        "min_h": float(heights[inside > 0].min()), "max_h": float(heights.max()),
        "trees": {"file": "trees.bin", "count": int(len(trees)), "fields": ["x", "z", "scale", "rot", "shade"]},
        "junctions": [{"at": local([n["at"]])[0],
                       "through": sorted({T[i]["p"].get("name") or "" for i in n["through"]}),
                       "stop": sorted({T[i]["p"].get("name") or "" for i in n["stop"]}),
                       # a sign post where each stopping run's stripe ends: at, dir (toward the
                       # junction, local x/z), and the run it belongs to
                       "signs": [{"at": local([g["at"]])[0], "dir": [round(g["dir"][0], 3), round(-g["dir"][1], 3)],
                                  "name": T[g["t"]]["p"].get("name"), "difficulty": T[g["t"]]["p"].get("difficulty"),
                                  "gladed": bool(T[g["t"]]["p"].get("gladed"))} for g in n["signs"]]}
                      for n in NODES if n["stop"]],
        "lifts": lifts_out,
        "trails": trails_out,
        "labels": labels,
        "buildings": buildings_out,
        "roads": roads_out,
        "places": places_out,
        "sources": [
            "Elevation: USGS 3D Elevation Program 1 m DEM, VT_Statewide_A23 (public domain)",
            "Runs and lifts: (c) OpenStreetMap contributors, ODbL",
        ] + (["Buildings, roads and places: Overture Maps Foundation (OpenStreetMap, Esri Community Maps, Microsoft)"]
             if V["buildings"] else []),
    }
    (OUT / "scene.json").write_text(json.dumps(scene, separators=(",", ":")))
    log("wrote", OUT.relative_to(ROOT))


def load_village(path, proj, T, L):
    """Buildings near the runs and lifts, plus roads and places, from village.geojson."""
    out = {"buildings": [], "roads": [], "places": []}
    if not path.exists():
        log("no village.geojson (run prep/prep_village.py); board without villages")
        return out
    from shapely.geometry import LineString, Point
    from shapely.strtree import STRtree
    ski = [LineString(t["xy"]) for t in T if len(t["xy"]) > 1] + [LineString(l["xy"]) for l in L if len(l["xy"]) > 1]
    tree = STRtree(ski)
    feats = json.loads(path.read_text())["features"]
    for f in feats:
        p, g = f["properties"], f["geometry"]
        if p["kind"] == "building" and g["type"] == "Polygon":
            xy = proj(g["coordinates"][0])
            if tree.query(Point(xy.mean(axis=0)), predicate="dwithin", distance=VILLAGE_REACH_M).size:
                out["buildings"].append({"xy": xy, "p": p})
        elif p["kind"] == "road" and g["type"] == "LineString":
            out["roads"].append({"xy": proj(g["coordinates"]), "class": p.get("class"), "name": p.get("name")})
        elif p["kind"] == "place" and p.get("name"):
            out["places"].append({"xy": proj([g["coordinates"]]), "name": p["name"], "category": p.get("category")})
    log(f"village: {len(out['buildings'])} buildings within {VILLAGE_REACH_M} m of the runs and lifts")
    return out


def resample(xy, step):
    seg = np.hypot(*np.diff(xy, axis=0).T)
    dist = np.concatenate([[0], np.cumsum(seg)])
    if dist[-1] == 0:
        return xy, dist
    n = max(2, int(dist[-1] // step) + 1)
    d = np.linspace(0, dist[-1], n)
    return np.column_stack([np.interp(d, dist, xy[:, 0]), np.interp(d, dist, xy[:, 1])]), d


def densify(xy, step):
    """Split each segment into pieces no longer than step, keeping the original vertices."""
    out = [xy[:1]]
    for a, b in zip(xy[:-1], xy[1:]):
        n = max(1, int(np.ceil(np.hypot(*(b - a)) / step)))
        out.append(a + (b - a) * (np.arange(1, n + 1) / n)[:, None])
    return np.vstack(out)


STRIPS = []  # (point on run, point on neighbour) wherever trail_widths left a tree strip


def trail_widths(T, forest_at):
    """Set t["w"]: drawn width (m) at each vertex of each run.

    Default widths come from TRAIL_WIDTH_M / GLADE_WIDTH_M. Where another run's centreline is
    closer than both half-widths plus a tree strip, and the imagery shows forest between the two
    (so it is two runs side by side, not a junction or a merge), the run is narrowed so a strip of
    about TREE_STRIP_M stays between them. The minor run of the pair (a glade, else the shorter
    run) gives up its width first, so the main run stays wide.
    """
    lines = [t for t in T if not t["poly"] and len(t["xy"]) > 1]
    for t in T:
        t["w"] = None
    allp = np.vstack([t["xy"] for t in lines])
    owner = np.concatenate([np.full(len(t["xy"]), i) for i, t in enumerate(lines)])
    kd = cKDTree(allp)
    narrowed = {}
    full = [GLADE_WIDTH_M if t["p"].get("gladed") else TRAIL_WIDTH_M.get(t["p"].get("difficulty"), 36) for t in lines]
    least = [MIN_GLADE_W_M if t["p"].get("gladed") else MIN_TRAIL_W_M for t in lines]
    rank = [(not t["p"].get("gladed"), t["p"].get("length_m") or 0.0) for t in lines]

    def forest_between(a, b):
        mids = a + (b - a) * np.array([[0.4], [0.5], [0.6]])
        return forest_at(mids[:, 0], mids[:, 1]).mean() >= FOREST_MIN

    # Pass 1: where two runs are too close for any strip but the imagery has forest between them,
    # nudge the minor one sideways (OSM centrelines are only good to ~10 m anyway).
    for i, t in enumerate(lines):
        xy = t["xy"]
        disp = np.zeros_like(xy)
        for j, nb in enumerate(kd.query_ball_point(xy, 40.0)):
            nb = [k for k in nb if owner[k] != i]
            if not nb:
                continue
            dd = np.hypot(*(allp[nb] - xy[j]).T)
            k = int(np.argmin(dd))
            D, o = float(dd[k]), int(owner[nb[k]])
            need = MIN_STRIP_M + (least[i] + least[o]) / 2
            if D < 10 or D >= need or rank[i] >= rank[o] or not forest_between(xy[j], allp[nb[k]]):
                continue
            disp[j] = (xy[j] - allp[nb[k]]) / D * min(MAX_SHIFT_M, need - D)
        if not disp.any():
            continue
        # Smooth, and keep the ends (junctions, lift stations) where they are.
        disp = ndimage.gaussian_filter1d(disp, 3, axis=0, mode="nearest")
        cum = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])
        disp *= np.clip(np.minimum(cum, cum[-1] - cum) / 40.0, 0, 1)[:, None]
        t["xy"] = xy + disp
        log(f"nudged {t['p'].get('name')} up to {np.hypot(*disp.T).max():.1f} m to fit a tree strip")
    allp = np.vstack([t["xy"] for t in lines])
    kd = cKDTree(allp)
    for i, t in enumerate(lines):
        p = t["p"]
        w0 = full[i]
        xy = t["xy"]
        w = np.full(len(xy), float(w0))
        reach = w0 + TREE_STRIP_M
        for j, nb in enumerate(kd.query_ball_point(xy, reach)):
            nb = [k for k in nb if owner[k] != i]
            if not nb:
                continue
            dd = np.hypot(*(allp[nb] - xy[j]).T)
            k = int(np.argmin(dd))
            D = float(dd[k])
            if D < 10:  # touching: a junction or the same run mapped twice
                continue
            if not forest_between(xy[j], allp[nb[k]]):
                continue  # open snow between them: they really merge here
            o = int(owner[nb[k]])
            if D >= (w0 + full[o]) / 2 + TREE_STRIP_M:
                continue  # already a full strip between them
            # Room for both half-widths once the strip is taken out.
            room = D - min(TREE_STRIP_M, max(MIN_STRIP_M, D - (least[i] + least[o]) / 2))
            if room < (least[i] + least[o]) / 2:
                continue  # too close to fit a strip: leave them joined
            major_full, minor_least = (w0, least[o]) if rank[i] >= rank[o] else (full[o], least[i])
            major_half = min(major_full / 2, room - minor_least / 2)
            mine = major_half if rank[i] >= rank[o] else room - major_half
            w[j] = min(w0, max(least[i], 2 * mine))
            STRIPS.append((xy[j].copy(), allp[nb[k]].copy()))
            name = lines[o]["p"].get("name")
            narrowed.setdefault((p.get("name"), name), []).append(D)
        # Ease in and out of narrow stretches instead of stepping.
        w = ndimage.minimum_filter1d(w, 7, mode="nearest")
        t["w"] = ndimage.gaussian_filter1d(w, 2.5, mode="nearest")
    for (a, b), ds in sorted(narrowed.items(), key=lambda kv: -len(kv[1]))[:12]:
        log(f"tree strip: {a} | {b}: {len(ds) * 5} m of run, centrelines {min(ds):.0f}-{max(ds):.0f} m apart")
    log(f"tree strips: {sum(len(v) for v in narrowed.values()) * 5 / 1000:.1f} km of run edges narrowed")


def _seg_min(field, lines, x0, y1, s, offset=0.0, reach=34.0):
    """field = min(field, distance to the polylines - offset), in metres. Exact, per pixel centre.

    offset is a number, or (one polyline only) an array with one value per vertex, interpolated
    along each segment."""
    Hh, Ww = field.shape
    for xy in lines:
        xy = np.asarray(xy, float)
        offs = np.broadcast_to(np.asarray(offset, float), (len(xy),))
        for k, ((ax, ay), (bx, by)) in enumerate(zip(xy[:-1], xy[1:])):
            c0 = max(int((min(ax, bx) - reach - x0) / s), 0)
            c1 = min(int((max(ax, bx) + reach - x0) / s) + 1, Ww)
            r0 = max(int((y1 - max(ay, by) - reach) / s), 0)
            r1 = min(int((y1 - min(ay, by) + reach) / s) + 1, Hh)
            if c0 >= c1 or r0 >= r1:
                continue
            px_ = x0 + (np.arange(c0, c1) + 0.5) * s
            py_ = y1 - (np.arange(r0, r1) + 0.5) * s
            PX, PY = np.meshgrid(px_, py_)
            dx, dy = bx - ax, by - ay
            L2 = dx * dx + dy * dy
            t = np.clip(((PX - ax) * dx + (PY - ay) * dy) / L2, 0, 1) if L2 > 0 else 0.0
            d = np.hypot(PX - (ax + t * dx), PY - (ay + t * dy)) - (offs[k] + (offs[k + 1] - offs[k]) * t)
            sub = field[r0:r1, c0:c1]
            np.minimum(sub, d, out=sub)


def _poly_signed(field, rings, x0, y1, s):
    """field = min(field, signed distance to polygons), negative inside."""
    if not rings:
        return
    Hh, Ww = field.shape
    dist = np.full_like(field, 1e9)
    _seg_min(dist, [np.vstack([r, r[:1]]) for r in rings], x0, y1, s)
    img = Image.new("L", (Ww, Hh), 0)
    dr = ImageDraw.Draw(img)
    for r in rings:
        dr.polygon([((x - x0) / s - 0.5, (y1 - y) / s - 0.5) for x, y in r], fill=255)
    inside = np.asarray(img) > 0
    np.minimum(field, np.where(inside, -dist, dist), out=field)


def write_distance_fields(T, L, PIECES, x0, y1, width_m, height_m, s):
    Ww, Hh = int(round(width_m / s)), int(round(height_m / s))
    big = lambda: np.full((Hh, Ww), 1e9, np.float32)
    snow, glade, lift = big(), big(), big()
    stripe = {k: big() for k in ("green", "blue", "black", "double_black", "unknown", "green2", "blue2")}
    diamond = big()  # diamond-shaped distance (metres across) to expert-glade diamonds
    for t in T:
        p = t["p"]
        gl = bool(p.get("gladed"))
        if t["poly"]:
            _poly_signed(glade if gl else snow, [t["xy"]], x0, y1, s)
            continue
        if len(t["xy"]) < 2:
            continue
        _seg_min(glade if gl else snow, [t["xy"]], x0, y1, s, offset=t["w"] / 2)
    for pc in PIECES:  # stripes, trimmed at junctions
        p = T[pc["t"]]["p"]
        gl = bool(p.get("gladed"))
        d = p.get("difficulty") if p.get("difficulty") in stripe else "unknown"
        if pc["tone"] and not gl and d + "2" in stripe:
            d = d + "2"
        t = {"xy": pc["xy"]}
        if gl:  # dashed stripe: distance to the dashes
            # Glades get dashes; expert glades get diamonds (two offset stripes would outline each
            # dash and look hollow).
            if d == "double_black":
                _diamond_min(diamond, t["xy"], x0, y1, s)
            else:
                segs = dashes([tuple(q) for q in t["xy"]], *GLADE_DASH_M)
                _seg_min(stripe[d], [np.array(sg) for sg in segs], x0, y1, s)
        else:
            _seg_min(stripe[d], [t["xy"]], x0, y1, s)
    for l in L:
        _seg_min(lift, [l["xy"]], x0, y1, s, offset=LIFT_CLEARING_M / 2)

    R = SDF_RANGE_M
    signed = lambda a: np.clip(np.round(128 + a * (127 / R)), 0, 255).astype(np.uint8)
    unsigned = lambda a: np.clip(np.round(a * (255 / (2 * R))), 0, 255).astype(np.uint8)
    for name, chans in (("sdf_a.png", (signed(snow), signed(glade), signed(lift))),
                        ("sdf_b.png", (unsigned(stripe["green"]), unsigned(stripe["blue"]), unsigned(stripe["black"]))),
                        ("sdf_c.png", (unsigned(stripe["double_black"]), unsigned(stripe["unknown"]), unsigned(diamond))),
                        ("sdf_d.png", (unsigned(stripe["green2"]), unsigned(stripe["blue2"]), unsigned(big())))):
        Image.fromarray(np.dstack(chans), "RGB").save(OUT / name, optimize=True)


def diamond_centres(xy, spacing=DIAMOND_SPACING_M):
    """(centre, unit tangent) every `spacing` metres along a polyline, starting half a step in."""
    xy = np.asarray(xy, float)
    seg = np.hypot(*np.diff(xy, axis=0).T)
    cum = np.concatenate([[0], np.cumsum(seg)])
    out = []
    for d in np.arange(spacing / 2, cum[-1], spacing):
        i = min(int(np.searchsorted(cum, d, side="right")) - 1, len(seg) - 1)
        if seg[i] == 0:
            continue
        f = (d - cum[i]) / seg[i]
        c = xy[i] + (xy[i + 1] - xy[i]) * f
        tng = (xy[i + 1] - xy[i]) / seg[i]
        out.append((tuple(c), tuple(tng)))
    return out


def _diamond_min(field, xy, x0, y1, s, reach=20.0):
    """field = min(field, b * (|u|/a + |v|/b)) around each diamond: < b inside the diamond."""
    a, b = DIAMOND_M
    Hh, Ww = field.shape
    for (cxm, cym), (tx, ty) in diamond_centres(xy):
        c0, c1 = max(int((cxm - reach - x0) / s), 0), min(int((cxm + reach - x0) / s) + 1, Ww)
        r0, r1 = max(int((y1 - cym - reach) / s), 0), min(int((y1 - cym + reach) / s) + 1, Hh)
        if c0 >= c1 or r0 >= r1:
            continue
        PX, PY = np.meshgrid(x0 + (np.arange(c0, c1) + 0.5) * s, y1 - (np.arange(r0, r1) + 0.5) * s)
        u = (PX - cxm) * tx + (PY - cym) * ty
        v = -(PX - cxm) * ty + (PY - cym) * tx
        d = b * (np.abs(u) / a + np.abs(v) / b)
        sub = field[r0:r1, c0:c1]
        np.minimum(sub, d, out=sub)


def dashes(pts, on, off):
    out, carry, drawing = [], 0.0, True
    for (ax, ay), (bx, by) in zip(pts[:-1], pts[1:]):
        seg = math.hypot(bx - ax, by - ay)
        pos = 0.0
        while pos < seg:
            step = min((on if drawing else off) - carry, seg - pos)
            if drawing:
                t0, t1 = pos / seg, (pos + step) / seg
                out.append(((ax + (bx - ax) * t0, ay + (by - ay) * t0), (ax + (bx - ax) * t1, ay + (by - ay) * t1)))
            pos += step
            carry += step
            if carry >= (on if drawing else off) - 1e-9:
                carry, drawing = 0.0, not drawing
    return out


def offset_line(pts, d):
    a = np.asarray(pts, float)
    if len(a) < 2:
        return pts
    tang = np.gradient(a, axis=0)
    nrm = np.column_stack([-tang[:, 1], tang[:, 0]])
    nrm /= np.linalg.norm(nrm, axis=1, keepdims=True) + 1e-9
    return [tuple(p) for p in a + nrm * d]


if __name__ == "__main__":
    main()

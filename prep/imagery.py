"""Tree cover from Sentinel-2 satellite imagery, for placing the v2 pines where the real forest is.

Winter scenes with deep snow show open ground (trails, lift lines, fields, lots) bright white and
forest dark. Summer scenes tell vegetation from pavement and roofs (a plowed parking lot is dark
in winter too). Forest = dark in winter AND green in summer.

Source: Copernicus Sentinel-2 L2A, 10 m, cloud-optimised GeoTIFFs in the public AWS bucket
sentinel-cogs (Element 84 Earth Search). Only small windows are read, never whole scenes.
The result is cached as data/forest_s2_10m.tif (gitignored like the other rasters).

Run on its own to rebuild the cache and write a preview:  python prep/imagery.py
"""
import os
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "data" / "forest_s2_10m.tif"

BUCKET = "https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s2-l2a-cogs/18/T/XP"
# Cloud-free over Okemo (checked with the scene classification band).
WINTER = ["S2A_18TXP_20220206_0_L2A", "S2B_18TXP_20220211_0_L2A", "S2A_18TXP_20240206_0_L2A"]  # deep snow
SUMMER = ["S2A_18TXP_20240625_0_L2A", "S2B_18TXP_20250715_0_L2A", "S2B_18TXP_20260720_0_L2A"]
# Area the cache covers (EPSG:32618 ~ EPSG:26918 to well under a metre here).
BOUNDS = (680000.0, 4804000.0, 688000.0, 4813000.0)
RES = 10.0


def _url(scene, band):
    y, m = scene[10:14], int(scene[14:16])
    return f"/vsicurl/{BUCKET}/{y}/{m}/{scene}/{band}.tif"


def _read(scene, band):
    import rasterio
    from rasterio.windows import from_bounds

    with rasterio.open(_url(scene, band)) as r:
        w = from_bounds(*BOUNDS, r.transform)
        return r.read(1, window=w, boundless=True).astype(np.float32)


def build():
    """Download the windows and compute forest probability (0..1) on a 10 m grid."""
    from concurrent.futures import ThreadPoolExecutor

    os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
    jobs = [(s, b) for s in WINTER for b in ("B02", "B03", "B04")] + \
           [(s, b) for s in SUMMER for b in ("B04", "B08")]
    with ThreadPoolExecutor(8) as ex:
        bands = dict(zip(jobs, ex.map(lambda j: _read(*j), jobs)))

    # Winter brightness, each scene scaled so bright snow ~ 1, then the median of the scenes.
    wb = []
    for s in WINTER:
        b = np.mean([bands[(s, k)] for k in ("B02", "B03", "B04")], axis=0)
        wb.append(b / np.percentile(b, 99))
    wb = np.median(wb, axis=0)
    ndvi = np.median([(bands[(s, "B08")] - bands[(s, "B04")]) / (bands[(s, "B08")] + bands[(s, "B04")] + 1)
                      for s in SUMMER], axis=0)
    dark = 1 - np.clip((wb - 0.30) / (0.70 - 0.30), 0, 1)   # 1 = forest-dark in winter
    green = np.clip((ndvi - 0.45) / (0.70 - 0.45), 0, 1)    # 1 = leafy in summer
    return (dark * green).astype(np.float32)


def forest_probability():
    """(array, rasterio transform, crs) of forest probability, from the cache or built fresh."""
    import rasterio
    from rasterio.transform import from_origin

    if not CACHE.exists():
        f = build()
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        with rasterio.open(CACHE, "w", driver="GTiff", width=f.shape[1], height=f.shape[0], count=1,
                           dtype="float32", crs="EPSG:32618", compress="deflate",
                           transform=from_origin(BOUNDS[0], BOUNDS[3], RES, RES)) as dst:
            dst.write(f, 1)
    with rasterio.open(CACHE) as r:
        return r.read(1), r.transform, r.crs


if __name__ == "__main__":
    from PIL import Image

    f, _, _ = forest_probability()
    out = ROOT / "data" / "forest_s2_preview.png"
    Image.fromarray((f * 255).astype(np.uint8)).save(out)
    print("forest cover", f.shape, "->", out)

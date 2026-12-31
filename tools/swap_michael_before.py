#!/usr/bin/env python3
"""Swap the 8 Hurricane Michael before-images for crops cut from local 2017 scene files.

Usage (run with the venv that has rasterio):
  /workspace/ae-canopy-pilot/.venv/bin/python tools/swap_michael_before.py SCENES_DIR [--apply] [--repo PATH]

SCENES_DIR holds the downloaded 2017 NAIP scenes (GeoTIFF, or anything GDAL can open), searched recursively.
Without --apply the script only writes candidate crops and a report to SCENES_DIR/_michael_swap/ and changes nothing.
With --apply it backs up the current mi_*_before.jpg files to SCENES_DIR/_michael_swap/backup/, copies the new
crops into swipe/packs/hurricane/, and updates the manifest's before_source fields. It never commits or pushes.

Footprint matches the rest of the pack: Web Mercator square, side 300 m on the ground
(half = 150 / cos(lat)), centred on the card lat/lon, resampled to 640x640.
Each new crop is checked against the current before-image by phase correlation; a card whose
shift is over 3 m, or whose crop is not fully covered by a scene, is reported and not applied.
"""
import argparse, json, math, shutil, sys
from pathlib import Path

import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import from_bounds
from rasterio.warp import reproject, transform_bounds
from PIL import Image
from scipy.ndimage import gaussian_filter, sobel

MICHAEL = ["mi_d15", "mi_x01", "mi_d05", "mi_d16", "mi_d04", "mi_d09", "mi_d10", "mi_d00"]
EXTS = {".tif", ".tiff", ".jp2", ".sid", ".img"}
MAX_SHIFT_M = 3.0


def merc(lat, lon):
    x = lon * 20037508.342789244 / 180.0
    y = math.log(math.tan((90 + lat) * math.pi / 360.0)) * 6378137.0
    return x, y


def footprint(lat, lon, side_m=300.0):
    cx, cy = merc(lat, lon)
    half = side_m / 2 / math.cos(math.radians(lat))
    return [cx - half, cy - half, cx + half, cy + half]


def edges(a):
    g = a.astype(float).mean(2)
    g = gaussian_filter(g, 1.2)
    e = np.hypot(sobel(g, 0), sobel(g, 1))
    e = e - e.mean()
    w = np.outer(np.hanning(e.shape[0]), np.hanning(e.shape[1]))
    return e * w


def phase_shift(a, b, max_shift=60):
    A = np.fft.fft2(edges(a)); B = np.fft.fft2(edges(b))
    R = A * np.conj(B); R /= np.abs(R) + 1e-9
    c = np.fft.fftshift(np.fft.ifft2(R).real)
    cy, cx = np.array(c.shape) // 2
    sub = c[cy - max_shift:cy + max_shift + 1, cx - max_shift:cx + max_shift + 1]
    iy, ix = np.unravel_index(np.argmax(sub), sub.shape)
    return ix - max_shift, iy - max_shift, float(sub[iy, ix] / (np.median(np.abs(sub)) + 1e-9))


def scene_bounds_3857(ds):
    return transform_bounds(ds.crs, "EPSG:3857", *ds.bounds, densify_pts=21)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("scenes_dir")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--repo", default=str(Path(__file__).resolve().parent.parent))
    args = ap.parse_args()

    scenes_dir = Path(args.scenes_dir)
    repo = Path(args.repo)
    pack = repo / "swipe/packs/hurricane"
    man_path = pack / "manifest.json"
    man = json.load(open(man_path))
    cards = {c["id"]: c for c in man["cards"]}
    out = scenes_dir / "_michael_swap"
    out.mkdir(parents=True, exist_ok=True)

    scenes = []
    for p in sorted(scenes_dir.rglob("*")):
        if p.suffix.lower() in EXTS and out not in p.parents:
            try:
                with rasterio.open(p) as ds:
                    if ds.crs is None:
                        print("skip (no CRS):", p); continue
                    scenes.append((p, scene_bounds_3857(ds)))
            except Exception as e:
                print("skip (cannot open):", p, e)
    print("scenes opened:", len(scenes))

    report, ok_all = [], True
    for cid in MICHAEL:
        c = cards[cid]
        fp = footprint(c["lat"], c["lon"], c.get("side_m", 300))
        cover = [p for p, b in scenes if b[0] <= fp[0] and b[1] <= fp[1] and b[2] >= fp[2] and b[3] >= fp[3]]
        rec = {"id": cid, "scene": str(cover[0]) if cover else None}
        if not cover:
            rec["status"] = "no scene covers footprint"; ok_all = False; report.append(rec); print(cid, rec["status"]); continue
        dst = np.zeros((3, 640, 640), dtype=np.uint8)
        dst_t = from_bounds(*fp, 640, 640)
        filled = np.zeros((640, 640), dtype=np.uint8)
        for p in cover:
            with rasterio.open(p) as ds:
                tmp = np.zeros((3, 640, 640), dtype=np.uint8)
                for i in range(3):
                    reproject(rasterio.band(ds, min(i + 1, ds.count)), tmp[i], dst_transform=dst_t,
                              dst_crs="EPSG:3857", resampling=Resampling.bilinear)
                mask = tmp.sum(0) > 0
                for i in range(3):
                    dst[i][mask & (filled == 0)] = tmp[i][mask & (filled == 0)]
                filled[mask] = 1
            if filled.all():
                break
        rec["uncovered_px"] = int((filled == 0).sum())
        img = Image.fromarray(np.moveaxis(dst, 0, 2))
        cand = out / f"{cid}_before.jpg"
        img.save(cand, quality=88)
        old = np.asarray(Image.open(pack / f"{cid}_before.jpg").convert("RGB"))
        dx, dy, q = phase_shift(np.asarray(img), old)
        gsd = c.get("gsd_m") or (c.get("side_m", 300) / 640)
        rec.update(dx_px=float(dx), dy_px=float(dy), shift_m=round(math.hypot(dx, dy) * gsd, 2), peak_ratio=round(q, 1))
        good = rec["uncovered_px"] == 0 and rec["shift_m"] <= MAX_SHIFT_M
        rec["status"] = "ok" if good else "check"
        ok_all &= good
        # side-by-side for visual review: old before | new before | after
        after = Image.open(pack / f"{cid}_after.jpg").convert("RGB").resize((640, 640))
        sheet = Image.new("RGB", (1920, 640))
        sheet.paste(Image.fromarray(old), (0, 0)); sheet.paste(img, (640, 0)); sheet.paste(after, (1280, 0))
        sheet.save(out / f"{cid}_compare.jpg", quality=85)
        report.append(rec)
        print(cid, rec["status"], "scene", Path(rec["scene"]).name, "shift_m", rec["shift_m"], "uncovered", rec["uncovered_px"])

    json.dump(report, open(out / "report.json", "w"), indent=1)
    if not args.apply:
        print("dry run: candidates and compare sheets in", out, "- review them, then rerun with --apply")
        return 0 if ok_all else 1
    if not ok_all:
        print("not applying: at least one Michael card failed the coverage/alignment check (see report.json)")
        return 1
    backup = out / "backup"; backup.mkdir(exist_ok=True)
    for rec in report:
        cid = rec["id"]
        shutil.copy2(pack / f"{cid}_before.jpg", backup / f"{cid}_before.jpg")
        shutil.copy2(out / f"{cid}_before.jpg", pack / f"{cid}_before.jpg")
        c = cards[cid]
        c["before_source"] = "USGS/USDA 2017 NAIP scene " + Path(rec["scene"]).name
        c["before_license"] = "USDA NAIP public domain"
    raw = man_path.read_text()
    man["note"] = man.get("note", "").replace(
        "Michael before-images are still the earlier Planetary Computer crops pending a decodable USGS/USDA 2017 source.",
        "Michael before-images are cut from 2017 NAIP scenes.")
    man_path.write_text(json.dumps(man, indent=1, ensure_ascii=False) + ("\n" if raw.endswith("\n") else ""))
    print("applied 8 Michael before-images; backups in", backup)
    return 0


if __name__ == "__main__":
    sys.exit(main())

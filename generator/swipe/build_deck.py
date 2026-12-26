#!/usr/bin/env python3
"""
Analyst Eye — Swipe Mode Card Deck Generator

Downloads Geofabrik OSM extracts for Louisiana, Mississippi, and Alabama (never uses Overpass),
filters features locally with pyosmium + strict sensitive-site exclusion buffers, cuts USDA NAIP
aerial chips from the USGS National Map ImageServer, and mixes in ~20% gold cards from
already-reviewed past daily puzzles.

Usage:
  uv run --with-requirements generator/swipe/requirements.txt python3 generator/swipe/build_deck.py
"""
import argparse
import base64
import concurrent.futures
import datetime as dt
import hashlib
import io
import json
import math
import os
import random
import re
import sys
import time
from collections import Counter, defaultdict

import osmium
import requests
from PIL import Image, ImageStat

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
GEN = os.path.join(ROOT, "generator")
SWIPE_GEN = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(SWIPE_GEN, ".cache")
OUT_DIR = os.path.join(ROOT, "swipe")
IMG_DIR = os.path.join(OUT_DIR, "img")
MANIFEST_PATH = os.path.join(ROOT, "worker", "src", "deck-manifest.json")

NAIP_SERVICE = "https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer"
UA = {"User-Agent": "AnalystEyeSwipe/1.0 (https://analyst-eye.github.io)"}

CHIP_SIZE = 640
JPG_QUALITY = 78

GEOFABRIK_URLS = {
    "LA": "https://download.geofabrik.de/north-america/us/louisiana-latest.osm.pbf",
    "MS": "https://download.geofabrik.de/north-america/us/mississippi-latest.osm.pbf",
    "AL": "https://download.geofabrik.de/north-america/us/alabama-latest.osm.pbf",
}

STATE_NAMES = {"LA": "Louisiana", "MS": "Mississippi", "AL": "Alabama"}

# Sensitive keywords (in addition to generator/blocklist.json)
SENSITIVE_NAME_RE = re.compile(
    r"(military|army|navy|naval|air\s*force|marine\s*corps|national\s*guard|coast\s*guard|"
    r"arsenal|ordnance|ammunition|munitions|missile|proving\s*ground|stennis|kessler|keesler|"
    r"barksdale|fort\s+polk|fort\s+johnson|fort\s+novosel|fort\s+rucker|maxwell|redstone|"
    r"prison|penitentiary|correctional|detention|jail|"
    r"refinery|petrochemical|chemical\s+plant|nuclear|shipyard|ingalls|austal|tank\s*farm|"
    r"compressor\s+station|lng\s+terminal|oil\s+terminal|pipeline\s+station)",
    re.I,
)

# Card feature types (easy, visually distinct at ~0.6 m NAIP)
FEATURE_SPECS = {
    "pier": {
        "label": "pier",
        "claim": "This is a pier.",
        "stale_claim": "This pier is still here.",
        "gsd": 0.55,
        "min_m": 8,
        "max_m": 180,
        "target_verify": 34,
        "target_stale": 14,
    },
    "pool": {
        "label": "swimming pool",
        "claim": "This is a swimming pool.",
        "stale_claim": "This swimming pool is still here.",
        "gsd": 0.45,
        "min_m": 8,
        "max_m": 80,
        "target_verify": 34,
        "target_stale": 18,
    },
    "water_tower": {
        "label": "water tower",
        "claim": "This is a water tower.",
        "stale_claim": "This water tower is still here.",
        "gsd": 0.55,
        "min_m": 0,
        "max_m": 60,
        "target_verify": 28,
        "target_stale": 8,
    },
    "roundabout": {
        "label": "roundabout",
        "claim": "This is a roundabout.",
        "stale_claim": "This roundabout is still here.",
        "gsd": 0.55,
        "min_m": 12,
        "max_m": 110,
        "target_verify": 28,
        "target_stale": 6,
    },
    "boat_ramp": {
        "label": "boat ramp",
        "claim": "This is a boat ramp.",
        "stale_claim": "This boat ramp is still here.",
        "gsd": 0.55,
        "min_m": 0,
        "max_m": 80,
        "target_verify": 24,
        "target_stale": 10,
    },
    "tennis_court": {
        "label": "tennis court",
        "claim": "This is a tennis court.",
        "stale_claim": "This tennis court is still here.",
        "gsd": 0.5,
        "min_m": 16,
        "max_m": 120,
        "target_verify": 26,
        "target_stale": 10,
    },
    "baseball_field": {
        "label": "baseball field",
        "claim": "This is a baseball field.",
        "stale_claim": "This baseball field is still here.",
        "gsd": 0.7,
        "min_m": 35,
        "max_m": 200,
        "target_verify": 22,
        "target_stale": 6,
    },
    "soccer_field": {
        "label": "sports field",
        "claim": "This is a sports field.",
        "stale_claim": "This sports field is still here.",
        "gsd": 0.7,
        "min_m": 45,
        "max_m": 180,
        "target_verify": 16,
        "target_stale": 4,
    },
    "track": {
        "label": "running track",
        "claim": "This is a running track.",
        "stale_claim": "This running track is still here.",
        "gsd": 0.8,
        "min_m": 80,
        "max_m": 240,
        "target_verify": 14,
        "target_stale": 2,
    },
}

# Mapping from daily puzzle categories to swipe gold card labels & reasons
PUZZLE_CAT_INFO = {
    "pier": ("pier", "This is a pier.", "The narrow wooden or concrete structure extends out over the water."),
    "pool": ("swimming pool", "This is a swimming pool.", "The bright blue rectangular basin stands out against the surrounding deck."),
    "water_tower": ("water tower", "This is a water tower.", "The elevated round tank casts a distinct tall shadow."),
    "roundabout": ("roundabout", "This is a roundabout.", "Roads curve around a circular center island."),
    "slipway": ("boat ramp", "This is a boat ramp.", "A paved ramp slopes directly into the water."),
    "tennis": ("tennis court", "This is a tennis court.", "The rectangular court shows painted sidelines and a center net."),
    "baseball": ("baseball field", "This is a baseball field.", "The fan-shaped outfield and dirt infield diamond are clearly visible."),
    "field": ("sports field", "This is a sports field.", "The lined rectangular turf field is clearly visible."),
    "track": ("running track", "This is a running track.", "The oval running loop surrounds an athletic field."),
    "golf": ("golf green", "This is a golf green.", "The smooth bright green sits at the end of a fairway with nearby bunkers."),
    "marina": ("marina", "This is a marina.", "Parallel slips and docked boats line the sheltered water."),
    "solar": ("solar farm", "This is a solar farm.", "Dark parallel rows of photovoltaic panels fill the fenced lot."),
    "cemetery": ("cemetery", "This is a cemetery.", "Neat rows of headstones and curving lanes cross the lawn."),
    "bridge": ("bridge", "This is a bridge.", "The roadway spans across the water channel."),
    "wastewater": ("water treatment plant", "This is a water treatment plant.", "Circular clarifier basins are arranged side by side."),
    "stadium": ("stadium", "This is a stadium.", "Tiered seating wraps around the central athletic field."),
    "lighthouse": ("lighthouse", "This is a lighthouse.", "The narrow coastal tower casts a sharp shadow near the shoreline."),
}

WRONG_PAIRS = {
    "pier": ("water tower", "This is a water tower."),
    "pool": ("roundabout", "This is a roundabout."),
    "water_tower": ("swimming pool", "This is a swimming pool."),
    "roundabout": ("tennis court", "This is a tennis court."),
    "slipway": ("baseball field", "This is a baseball field."),
    "tennis": ("swimming pool", "This is a swimming pool."),
    "baseball": ("pier", "This is a pier."),
    "field": ("boat ramp", "This is a boat ramp."),
    "track": ("water tower", "This is a water tower."),
    "golf": ("tennis court", "This is a tennis court."),
    "marina": ("running track", "This is a running track."),
    "solar": ("baseball field", "This is a baseball field."),
    "cemetery": ("swimming pool", "This is a swimming pool."),
    "bridge": ("roundabout", "This is a roundabout."),
    "wastewater": ("baseball field", "This is a baseball field."),
    "stadium": ("pier", "This is a pier."),
    "lighthouse": ("tennis court", "This is a tennis court."),
}


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def merc(lat, lon):
    x = lon * 20037508.34 / 180.0
    y = math.log(math.tan((90.0 + lat) * math.pi / 360.0)) * 6378137.0
    return x, y


def haversine_m(lat1, lon1, lat2, lon2):
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def load_blocklist():
    bl_path = os.path.join(GEN, "blocklist.json")
    with open(bl_path) as f:
        return json.load(f)


def is_sensitive_tags(tags, bl_regex):
    if tags.get("landuse") == "military" or "military" in tags:
        return "sensitive"
    if tags.get("amenity") == "prison":
        return "sensitive"
    if tags.get("plant:source") == "nuclear" or tags.get("generator:source") == "nuclear":
        return "sensitive"
    ind = tags.get("industrial", "")
    if ind in ("refinery", "shipyard", "chemical", "oil", "gas", "petrochemical"):
        return "sensitive"
    if tags.get("pipeline") == "compressor" or tags.get("man_made") == "storage_tank":
        return "sensitive"
    text = " ".join(tags.get(k, "") for k in ("name", "operator", "operator:type", "description"))
    if text and (bl_regex.search(text) or SENSITIVE_NAME_RE.search(text)):
        return "sensitive"
    if tags.get("landuse") == "industrial" or tags.get("man_made") == "works" or (ind and ind != "no"):
        return "industrial"
    return None


def classify_candidate(tags, is_way):
    if tags.get("access") in ("private", "military", "no"):
        return None
    if tags.get("building") and tags.get("building") != "no":
        return None
    if tags.get("indoor") == "yes" or tags.get("covered") == "yes":
        return None
    mm = tags.get("man_made")
    le = tags.get("leisure")
    sp = tags.get("sport")
    if mm == "pier" and is_way:
        return "pier"
    if le == "swimming_pool" and is_way:
        return "pool"
    if mm == "water_tower":
        return "water_tower"
    if tags.get("junction") == "roundabout" and is_way:
        return "roundabout"
    if le == "slipway":
        return "boat_ramp"
    if le == "pitch" and is_way:
        if sp == "tennis":
            return "tennis_court"
        if sp == "baseball":
            return "baseball_field"
        if sp in ("soccer", "american_football"):
            return "soccer_field"
    if le == "track" and sp == "athletics" and is_way:
        return "track"
    return None


class SpatialGrid:
    def __init__(self, cell_deg=0.01):
        self.cell = cell_deg
        self.buckets = defaultdict(list)

    def add(self, lat, lon, kind):
        key = (int(math.floor(lat / self.cell)), int(math.floor(lon / self.cell)))
        self.buckets[key].append((lat, lon, kind))

    def near_sensitive(self, lat, lon, sens_m=600.0, ind_m=250.0):
        ci = int(math.floor(lat / self.cell))
        cj = int(math.floor(lon / self.cell))
        for di in (-1, 0, 1):
            for dj in (-1, 0, 1):
                for slat, slon, kind in self.buckets.get((ci + di, cj + dj), ()):
                    d = haversine_m(lat, lon, slat, slon)
                    if kind == "sensitive" and d < sens_m:
                        return True
                    if kind == "industrial" and d < ind_m:
                        return True
        return False


class StateScanner(osmium.SimpleHandler):
    def __init__(self, state_code, bl_ids, bl_areas, bl_regex, max_per_type=450):
        super().__init__()
        self.state = state_code
        self.bl_ids = bl_ids
        self.bl_areas = bl_areas
        self.bl_regex = bl_regex
        self.grid = SpatialGrid(0.01)
        self.candidates = defaultdict(list)
        self.max_per_type = max_per_type
        self.counts = Counter()

    def _in_bl_area(self, lat, lon):
        for a in self.bl_areas:
            if haversine_m(lat, lon, a["lat"], a["lon"]) <= a.get("radius_m", 500):
                return True
        return False

    def node(self, n):
        if not n.tags or not n.location.valid():
            return
        tags = {t.k: t.v for t in n.tags}
        lat, lon = n.location.lat, n.location.lon
        sens = is_sensitive_tags(tags, self.bl_regex)
        if sens:
            self.grid.add(lat, lon, sens)
            self.counts[f"sens_{sens}"] += 1
            return
        ftype = classify_candidate(tags, is_way=False)
        if not ftype:
            return
        osm_id = f"node/{n.id}"
        if osm_id in self.bl_ids or self._in_bl_area(lat, lon):
            self.counts["bl_skip"] += 1
            return
        ts = n.timestamp.strftime("%Y-%m-%d") if n.timestamp else "2018-01-01"
        item = {
            "state": self.state,
            "osm_id": osm_id,
            "osm_version": int(n.version),
            "osm_timestamp": ts,
            "feature_type": ftype,
            "lat": lat,
            "lon": lon,
            "geom_type": "point",
            "coords": [(lat, lon)],
            "extent_m": 10.0,
            "name": tags.get("name", ""),
        }
        self._reservoir_add(ftype, item)

    def way(self, w):
        if not w.tags:
            return
        tags = {t.k: t.v for t in w.tags}
        sens = is_sensitive_tags(tags, self.bl_regex)
        if sens:
            pts = []
            for nd in w.nodes:
                if nd.location.valid():
                    pts.append((nd.location.lat, nd.location.lon))
            if pts:
                # Add centroid and sample vertices for large polygons
                clat = sum(p[0] for p in pts) / len(pts)
                clon = sum(p[1] for p in pts) / len(pts)
                self.grid.add(clat, clon, sens)
                step = max(1, len(pts) // 8)
                for p in pts[::step]:
                    self.grid.add(p[0], p[1], sens)
                self.counts[f"sens_{sens}"] += 1
            return

        ftype = classify_candidate(tags, is_way=True)
        if not ftype:
            return
        osm_id = f"way/{w.id}"
        if osm_id in self.bl_ids:
            self.counts["bl_skip"] += 1
            return
        pts = [(nd.location.lat, nd.location.lon) for nd in w.nodes if nd.location.valid()]
        if len(pts) < 2:
            return
        lats = [p[0] for p in pts]
        lons = [p[1] for p in pts]
        clat = (min(lats) + max(lats)) / 2.0
        clon = (min(lons) + max(lons)) / 2.0
        if self._in_bl_area(clat, clon):
            self.counts["bl_skip"] += 1
            return
        dx = haversine_m(clat, min(lons), clat, max(lons))
        dy = haversine_m(min(lats), clon, max(lats), clon)
        extent_m = max(dx, dy)
        spec = FEATURE_SPECS[ftype]
        if extent_m < spec["min_m"] or extent_m > spec["max_m"]:
            return
        is_closed = len(pts) >= 4 and pts[0] == pts[-1]
        ts = w.timestamp.strftime("%Y-%m-%d") if w.timestamp else "2018-01-01"
        item = {
            "state": self.state,
            "osm_id": osm_id,
            "osm_version": int(w.version),
            "osm_timestamp": ts,
            "feature_type": ftype,
            "lat": clat,
            "lon": clon,
            "geom_type": "polygon" if is_closed else "line",
            "coords": pts,
            "extent_m": extent_m,
            "name": tags.get("name", ""),
        }
        self._reservoir_add(ftype, item)

    def _reservoir_add(self, ftype, item):
        self.counts[f"raw_{ftype}"] += 1
        n = self.counts[f"raw_{ftype}"]
        lst = self.candidates[ftype]
        if len(lst) < self.max_per_type:
            lst.append(item)
        else:
            j = random.randint(0, n - 1)
            if j < self.max_per_type:
                lst[j] = item


def http_get(url, params=None, timeout=60):
    for attempt in range(3):
        try:
            r = requests.get(url, params=params, headers=UA, timeout=timeout)
            if r.status_code == 200:
                return r
        except requests.RequestException:
            pass
        time.sleep(1.5 * (attempt + 1))
    return None


def fetch_naip_chip(item, gsd):
    cx, cy = merc(item["lat"], item["lon"])
    # Adjust gsd slightly for large features so they fit comfortably with context
    eff_gsd = max(gsd, (item["extent_m"] * 2.2) / CHIP_SIZE)
    eff_gsd = min(eff_gsd, 1.4)
    half_m = (CHIP_SIZE * eff_gsd) / 2.0
    # Mercator meters differ from ground meters by 1/cos(lat)
    scale = 1.0 / math.cos(math.radians(item["lat"]))
    half_merc = half_m * scale
    xmin, xmax = cx - half_merc, cx + half_merc
    ymin, ymax = cy - half_merc, cy + half_merc

    r = http_get(
        f"{NAIP_SERVICE}/exportImage",
        params={
            "bbox": f"{xmin},{ymin},{xmax},{ymax}",
            "bboxSR": 3857,
            "imageSR": 3857,
            "size": f"{CHIP_SIZE},{CHIP_SIZE}",
            "format": "jpg",
            "f": "image",
            "interpolation": "RSP_BilinearInterpolation",
        },
        timeout=45,
    )
    if not r or not r.headers.get("content-type", "").startswith("image"):
        return None
    try:
        img = Image.open(io.BytesIO(r.content)).convert("RGB")
    except Exception:
        return None

    # Quality check (reuse make_puzzle.py logic)
    g = img.convert("L")
    st = ImageStat.Stat(g)
    h = g.histogram()
    total_px = CHIP_SIZE * CHIP_SIZE
    blank = (sum(h[:3]) + sum(h[-3:])) / total_px
    if blank > 0.05 or st.stddev[0] < 14 or not (35 < st.mean[0] < 215):
        return None
    patch = g.crop((CHIP_SIZE // 2 - 45, CHIP_SIZE // 2 - 45, CHIP_SIZE // 2 + 45, CHIP_SIZE // 2 + 45))
    if ImageStat.Stat(patch).stddev[0] < 7:
        return None

    # Fetch NAIP metadata (acquisition date)
    naip_date = None
    res_m = round(eff_gsd, 2)
    geom_json = json.dumps({"x": item["lon"], "y": item["lat"], "spatialReference": {"wkid": 4326}})
    rm = http_get(
        f"{NAIP_SERVICE}/identify",
        params={
            "geometry": geom_json,
            "geometryType": "esriGeometryPoint",
            "returnCatalogItems": "true",
            "returnGeometry": "false",
            "f": "json",
        },
        timeout=30,
    )
    if rm:
        try:
            j = rm.json()
            best = None
            for feat in (j.get("catalogItems") or {}).get("features", []):
                a = feat.get("attributes", {})
                if a.get("Category") == 1 and a.get("acquisition_date"):
                    if not best or a["acquisition_date"] > best["acquisition_date"]:
                        best = a
            if best:
                naip_date = dt.datetime.fromtimestamp(
                    best["acquisition_date"] / 1000.0, dt.timezone.utc
                ).date().isoformat()
        except Exception:
            pass

    # Compute pixel outline
    def to_px(lat, lon):
        mx, my = merc(lat, lon)
        px = round((mx - xmin) / (xmax - xmin) * CHIP_SIZE, 1)
        py = round((ymax - my) / (ymax - ymin) * CHIP_SIZE, 1)
        return [max(4.0, min(CHIP_SIZE - 4.0, px)), max(4.0, min(CHIP_SIZE - 4.0, py))]

    if item["geom_type"] == "point":
        px, py = to_px(item["lat"], item["lon"])
        r_px = max(18, min(42, round(12.0 / eff_gsd)))
        outline_type = "circle"
        outline = [px, py, r_px]
    else:
        pts = [to_px(la, lo) for la, lo in item["coords"]]
        # Simplify if too many vertices
        if len(pts) > 40:
            step = max(1, len(pts) // 36)
            pts = pts[::step]
            if item["geom_type"] == "polygon" and pts[-1] != pts[0]:
                pts.append(pts[0])
        outline_type = item["geom_type"]
        outline = pts

    return img, naip_date or "2023-05-01", res_m, outline_type, outline


def decode_puzzle_secret(secret_b64, ds):
    raw = base64.b64decode(secret_b64)
    key = f"analyst-eye:{ds}".encode()
    dec = bytes(b ^ key[i % len(key)] for i, b in enumerate(raw))
    return json.loads(dec.decode())


def build_gold_cards(bl_ids, target_gold=60):
    """Build ~half true and ~half false gold cards from already-reviewed past daily puzzles."""
    puz_dir = os.path.join(ROOT, "puzzles")
    files = sorted(f for f in os.listdir(puz_dir) if re.match(r"^2026-\d{2}-\d{2}\.json$", f) and f <= "2026-12-26.json")
    pool = []
    for fname in reversed(files):
        ds = fname[:-5]
        with open(os.path.join(puz_dir, fname)) as f:
            puz = json.load(f)
        orig_size = puz.get("size", 900)
        for rd in puz.get("rounds", []):
            cat = rd.get("category")
            # Exclude faint/ambiguous hard-round categories (cemetery, lighthouse, slipway, bridge overpasses, small water towers)
            if cat not in PUZZLE_CAT_INFO or cat not in WRONG_PAIRS or cat in ("cemetery", "lighthouse", "slipway", "bridge", "water_tower"):
                continue
            if rd.get("tier") not in ("easy", "medium"):
                continue
            try:
                sec = decode_puzzle_secret(rd["secret"], ds)
            except Exception:
                continue
            img_rel = rd.get("image", "")
            img_path = os.path.join(puz_dir, img_rel)
            if not os.path.exists(img_path):
                continue
            # Check osm_id against blocklist
            osm_url = sec.get("osm", "") or sec.get("osm_url", "")
            m = re.search(r"/(node|way|relation)/(\d+)", osm_url)
            osm_id = f"{m.group(1)}/{m.group(2)}" if m else f"puzzle/{ds}-{rd['round']}"
            if osm_id in bl_ids:
                continue
            pool.append({
                "ds": ds,
                "round": rd["round"],
                "cat": cat,
                "img_path": img_path,
                "orig_size": orig_size,
                "sec": sec,
                "gsd_m": rd.get("gsd_m", 0.6),
                "radius_px": rd.get("radius_px", 36),
                "naip_date": rd.get("imagery_date") or (sec.get("naip") or {}).get("acquired") or "2023-05-01",
                "osm_id": osm_id,
                "region": puz.get("region", "Gulf Coast"),
            })

    random.shuffle(pool)
    gold_cards = []
    used_imgs = set()
    n_true = target_gold // 2
    n_false = target_gold - n_true
    scale = CHIP_SIZE / 900.0

    def make_outline(sec, orig_size, radius_px=36):
        sc = CHIP_SIZE / float(orig_size)
        gtype = sec.get("gtype") or "point"
        geom = sec.get("geom")
        if geom and isinstance(geom, list) and len(geom) >= 2 and isinstance(geom[0], list):
            pts = [[round(p[0] * sc, 1), round(p[1] * sc, 1)] for p in geom]
            if len(pts) > 36:
                pts = pts[::max(1, len(pts) // 32)]
            otype = "polygon" if gtype == "polygon" and len(pts) >= 3 else "line"
            return otype, pts
        cx, cy = sec.get("answer") or sec.get("center") or [orig_size / 2, orig_size / 2]
        r = max(20, min(48, round(radius_px * sc)))
        return "circle", [round(cx * sc, 1), round(cy * sc, 1), r]

    for item in pool:
        if len(gold_cards) >= target_gold:
            break
        if item["img_path"] in used_imgs:
            continue
        is_true = sum(1 for c in gold_cards if c["gold_answer"] == "yes") < n_true
        if not is_true and sum(1 for c in gold_cards if c["gold_answer"] == "no") >= n_false:
            continue

        used_imgs.add(item["img_path"])
        label, true_claim, true_reason = PUZZLE_CAT_INFO[item["cat"]]
        wrong_label, wrong_claim = WRONG_PAIRS[item["cat"]]

        card_id = f"ae-g-{item['ds'].replace('-', '')}-{item['round']}"
        out_jpg = os.path.join(IMG_DIR, f"{card_id}.jpg")
        img = Image.open(item["img_path"]).convert("RGB").resize((CHIP_SIZE, CHIP_SIZE), Image.Resampling.LANCZOS)
        img.save(out_jpg, "JPEG", quality=JPG_QUALITY, optimize=True)

        otype, outline = make_outline(item["sec"], item["orig_size"], item.get("radius_px", 36))
        if is_true:
            claim = true_claim
            subtext = f"OpenStreetMap marks the outlined shape as a {label}. Does the photo agree?"
            answer = "yes"
            reason = true_reason
            mapped_label = label
        else:
            claim = wrong_claim
            subtext = f"OpenStreetMap marks the outlined shape as a {wrong_label}. Does the photo agree?"
            answer = "no"
            reason = f"No — this is actually a {label}, not a {wrong_label}. {true_reason}"
            mapped_label = wrong_label

        gold_cards.append({
            "id": card_id,
            "card_type": "verify",
            "feature_type": item["cat"],
            "mapped_label": mapped_label,
            "claim": claim,
            "subtext": subtext,
            "region": item["region"],
            "image": f"swipe/img/{card_id}.jpg",
            "naip_date": item["naip_date"],
            "gsd_m": round(item["gsd_m"] * (item["orig_size"] / CHIP_SIZE), 2),
            "lat": round(item["sec"].get("lat", 30.4), 5),
            "lon": round(item["sec"].get("lon", -88.9), 5),
            "osm_id": item["osm_id"],
            "osm_version": 1,
            "osm_timestamp": item["ds"],
            "outline_type": otype,
            "outline": outline,
            "wrong_map_vote": "no",
            "gold": True,
            "gold_answer": answer,
            "gold_reason": reason,
        })

    return gold_cards


def ensure_pbfs(states):
    os.makedirs(CACHE_DIR, exist_ok=True)
    paths = {}
    for st in states:
        fname = f"{STATE_NAMES[st].lower()}-latest.osm.pbf"
        p = os.path.join(CACHE_DIR, fname)
        if not os.path.exists(p):
            log(f"Downloading {GEOFABRIK_URLS[st]} -> {p}")
            with requests.get(GEOFABRIK_URLS[st], headers=UA, stream=True, timeout=300) as r:
                r.raise_for_status()
                with open(p, "wb") as f:
                    for chunk in r.iter_content(chunk_size=1024 * 1024):
                        if chunk:
                            f.write(chunk)
        paths[st] = p
    return paths


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=20261226)
    ap.add_argument("--states", default="LA,MS,AL")
    ap.add_argument("--gold", type=int, default=60)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--gold-only", action="store_true", help="Keep existing real cards in swipe/deck.json and regenerate gold cards only")
    args = ap.parse_args()

    random.seed(args.seed)
    os.makedirs(IMG_DIR, exist_ok=True)
    os.makedirs(os.path.dirname(MANIFEST_PATH), exist_ok=True)

    bl = load_blocklist()
    bl_ids = set(bl.get("osm_ids", []))
    bl_areas = bl.get("areas", [])
    bl_regex = re.compile(bl.get("name_regex", "military"), re.I)

    if args.gold_only:
        with open(os.path.join(OUT_DIR, "deck.json")) as f:
            existing = json.load(f)
        real_cards = [c for c in existing.get("cards", []) if not c.get("gold")]
        log(f"Loaded {len(real_cards)} existing real cards from swipe/deck.json")
        gold_cards = build_gold_cards(bl_ids, target_gold=args.gold)
        log(f"Generated {len(gold_cards)} gold cards.")
        random.shuffle(real_cards)
        random.shuffle(gold_cards)
        deck = []
        gi = 0
        for i, rc in enumerate(real_cards):
            deck.append(rc)
            if (i + 1) % 4 == 0 and gi < len(gold_cards):
                deck.append(gold_cards[gi])
                gi += 1
        while gi < len(gold_cards):
            deck.append(gold_cards[gi])
            gi += 1
        deck_obj = {
            "version": 1,
            "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "chip_size": CHIP_SIZE,
            "attribution": "Map data © OpenStreetMap contributors (ODbL) · Imagery USDA NAIP (public domain)",
            "cards": deck,
        }
        with open(os.path.join(OUT_DIR, "deck.json"), "w") as f:
            json.dump(deck_obj, f, separators=(",", ":"))
        manifest = {}
        for c in deck:
            if c.get("gold"):
                continue
            manifest[c["id"]] = {
                "osm_id": c["osm_id"],
                "osm_version": c["osm_version"],
                "claim": c["claim"],
                "card_type": c["card_type"],
                "feature_type": c["feature_type"],
                "mapped_label": c["mapped_label"],
                "wrong_map_vote": c["wrong_map_vote"],
                "naip_date": c["naip_date"],
                "lat": c["lat"],
                "lon": c["lon"],
            }
        with open(MANIFEST_PATH, "w") as f:
            json.dump(manifest, f, separators=(",", ":"))
        sizes = [os.path.getsize(os.path.join(ROOT, c["image"])) for c in deck]
        log(f"Final deck: {len(deck)} cards (real={len(real_cards)}, gold={len(gold_cards)}, gold_pct={100*len(gold_cards)/len(deck):.1f}%)")
        log(f"Image sizes: avg={sum(sizes)/len(sizes)/1024:.1f} KB, min={min(sizes)/1024:.1f} KB, max={max(sizes)/1024:.1f} KB, total={sum(sizes)/1024/1024:.2f} MB")
        return

    states = [s.strip().upper() for s in args.states.split(",") if s.strip()]
    pbfs = ensure_pbfs(states)

    all_by_type = defaultdict(list)
    total_sens_excluded = 0

    for st in states:
        log(f"Scanning {st} ({pbfs[st]})...")
        t0 = time.time()
        scanner = StateScanner(st, bl_ids, bl_areas, bl_regex, max_per_type=350)
        scanner.apply_file(pbfs[st], locations=True, idx="flex_mem")
        dt_s = time.time() - t0
        log(f"  {st} scanned in {dt_s:.1f}s | sens={scanner.counts['sens_sensitive']} ind={scanner.counts['sens_industrial']} bl={scanner.counts['bl_skip']}")

        # Filter candidates against spatial sensitive-site buffer
        for ftype, items in scanner.candidates.items():
            kept = []
            for it in items:
                if scanner.grid.near_sensitive(it["lat"], it["lon"], sens_m=600.0, ind_m=250.0):
                    total_sens_excluded += 1
                    continue
                kept.append(it)
            all_by_type[ftype].extend(kept)
            log(f"    {ftype}: {len(kept)} safe candidates")

    log(f"Total buffer-excluded candidates across {states}: {total_sens_excluded}")

    # Pick targets for verify and stale cards per feature type
    jobs = []
    for ftype, spec in FEATURE_SPECS.items():
        pool = all_by_type[ftype]
        random.shuffle(pool)
        # Partition into stale candidates (older OSM edit <= 2020-12-31) and verify candidates
        stale_pool = [it for it in pool if it["osm_timestamp"] <= "2020-12-31"]
        verify_pool = [it for it in pool if it["osm_timestamp"] > "2020-12-31"] + stale_pool

        used_ids = set()
        # Over-sample by 1.6x to allow for NAIP quality / date filtering
        want_stale = int(spec["target_stale"] * 1.7) + 3
        for it in stale_pool[:want_stale]:
            used_ids.add(it["osm_id"])
            jobs.append((ftype, "stale", it))

        want_verify = int(spec["target_verify"] * 1.6) + 3
        added = 0
        for it in verify_pool:
            if it["osm_id"] in used_ids:
                continue
            used_ids.add(it["osm_id"])
            jobs.append((ftype, "verify", it))
            added += 1
            if added >= want_verify:
                break

    log(f"Fetching NAIP chips for {len(jobs)} candidate jobs with {args.workers} workers...")

    real_cards = []
    counts_done = Counter()
    used_osm = set()

    def process_job(job):
        ftype, ctype, it = job
        spec = FEATURE_SPECS[ftype]
        res = fetch_naip_chip(it, spec["gsd"])
        if not res:
            return None
        img, naip_date, res_m, otype, outline = res
        # For stale cards, require OSM edit strictly older than NAIP flight date
        if ctype == "stale" and it["osm_timestamp"] >= naip_date:
            return None
        return (ftype, ctype, it, img, naip_date, res_m, otype, outline)

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
        for res in ex.map(process_job, jobs):
            if not res:
                continue
            ftype, ctype, it, img, naip_date, res_m, otype, outline = res
            spec = FEATURE_SPECS[ftype]
            target_n = spec["target_stale"] if ctype == "stale" else spec["target_verify"]
            if counts_done[(ftype, ctype)] >= target_n:
                continue
            if it["osm_id"] in used_osm:
                continue
            used_osm.add(it["osm_id"])
            counts_done[(ftype, ctype)] += 1

            h = hashlib.sha1(f"{it['osm_id']}:{ctype}".encode()).hexdigest()[:8]
            card_id = f"ae-{it['state'].lower()}-{h}"
            out_jpg = os.path.join(IMG_DIR, f"{card_id}.jpg")
            img.save(out_jpg, "JPEG", quality=JPG_QUALITY, optimize=True)

            edit_year = it["osm_timestamp"][:4]
            if ctype == "stale":
                claim = spec["stale_claim"]
                subtext = f"OpenStreetMap last edited this {spec['label']} in {edit_year} (older than this NAIP photo). Is it still there?"
            else:
                claim = spec["claim"]
                subtext = f"OpenStreetMap marks the outlined shape as a {spec['label']}. Does the photo agree?"

            real_cards.append({
                "id": card_id,
                "card_type": ctype,
                "feature_type": ftype,
                "mapped_label": spec["label"],
                "claim": claim,
                "subtext": subtext,
                "region": STATE_NAMES[it["state"]],
                "image": f"swipe/img/{card_id}.jpg",
                "naip_date": naip_date,
                "gsd_m": res_m,
                "lat": round(it["lat"], 5),
                "lon": round(it["lon"], 5),
                "osm_id": it["osm_id"],
                "osm_version": it["osm_version"],
                "osm_timestamp": it["osm_timestamp"],
                "outline_type": otype,
                "outline": outline,
                "wrong_map_vote": "no",
                "gold": False,
            })

    log(f"Generated {len(real_cards)} real OSM cards.")
    gold_cards = build_gold_cards(bl_ids, target_gold=args.gold)
    log(f"Generated {len(gold_cards)} gold cards.")

    # Interleave gold cards ~1 in 5 so players get regular calibration
    random.shuffle(real_cards)
    random.shuffle(gold_cards)
    deck = []
    gi = 0
    for i, rc in enumerate(real_cards):
        deck.append(rc)
        if (i + 1) % 4 == 0 and gi < len(gold_cards):
            deck.append(gold_cards[gi])
            gi += 1
    while gi < len(gold_cards):
        deck.append(gold_cards[gi])
        gi += 1

    # Write client deck
    deck_obj = {
        "version": 1,
        "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "chip_size": CHIP_SIZE,
        "attribution": "Map data © OpenStreetMap contributors (ODbL) · Imagery USDA NAIP (public domain)",
        "cards": deck,
    }
    with open(os.path.join(OUT_DIR, "deck.json"), "w") as f:
        json.dump(deck_obj, f, separators=(",", ":"))

    # Write server manifest (non-gold cards only, for Worker validation + MapRoulette payload)
    manifest = {}
    for c in deck:
        if c["gold"]:
            continue
        manifest[c["id"]] = {
            "osm_id": c["osm_id"],
            "osm_version": c["osm_version"],
            "claim": c["claim"],
            "card_type": c["card_type"],
            "feature_type": c["feature_type"],
            "mapped_label": c["mapped_label"],
            "wrong_map_vote": c["wrong_map_vote"],
            "naip_date": c["naip_date"],
            "lat": c["lat"],
            "lon": c["lon"],
        }
    with open(MANIFEST_PATH, "w") as f:
        json.dump(manifest, f, separators=(",", ":"))

    # Summary stats
    by_type = Counter(c["feature_type"] for c in deck if not c["gold"])
    by_card_type = Counter(c["card_type"] for c in deck if not c["gold"])
    by_state = Counter(c["region"] for c in deck if not c["gold"])
    sizes = [os.path.getsize(os.path.join(ROOT, c["image"])) for c in deck]
    log("=== SUMMARY ===")
    log(f"Total cards: {len(deck)} (real={len(real_cards)}, gold={len(gold_cards)})")
    log(f"Real by card_type: {dict(by_card_type)}")
    log(f"Real by feature_type: {dict(by_type)}")
    log(f"Real by state: {dict(by_state)}")
    log(f"Image sizes: avg={sum(sizes)/len(sizes)/1024:.1f} KB, min={min(sizes)/1024:.1f} KB, max={max(sizes)/1024:.1f} KB, total={sum(sizes)/1024/1024:.2f} MB")


if __name__ == "__main__":
    main()

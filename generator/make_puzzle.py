#!/usr/bin/env python3
"""
Analyst Eye daily puzzle generator.

Builds N rounds/day from free, openly licensed data only:
  * Targets: OpenStreetMap via the Overpass API (ODbL; attribution shown on site)
  * Imagery: USDA NAIP via the USGS National Map ImageServer (public domain)

Usage:
  python generator/make_puzzle.py                     # ensure today..today+days_ahead exist (US Central)
  python generator/make_puzzle.py --date 2026-10-25   # one specific day
  python generator/make_puzzle.py --start 2026-10-20 --days 7 [--force]

Optional: XAI_API_KEY (and AE_GROK_MODEL) -> polish analyst notes with Grok; falls back to templates.
"""
import copy
import argparse, base64, datetime as dt, hashlib, io, json, math, os, random, re, sys, time
from zoneinfo import ZoneInfo

import requests
from PIL import Image, ImageStat

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GEN = os.path.join(ROOT, "generator")
SCRATCH = os.environ.get("AE_SCRATCH")   # dry run: write puzzles + history into this folder instead of the repo (nothing under puzzles/ or p/ is touched)
PUZ = os.path.join(SCRATCH, "puzzles") if SCRATCH else os.path.join(ROOT, "puzzles")
HIST = os.path.join(SCRATCH, "history.json") if SCRATCH else os.path.join(ROOT, "generator", "history.json")
if SCRATCH:
    os.makedirs(PUZ, exist_ok=True)
    if not os.path.exists(HIST): import shutil; shutil.copy(os.path.join(ROOT, "generator", "history.json"), HIST)
IMG = os.path.join(PUZ, "img")
CACHE = os.path.join(GEN, ".cache")
S = json.load(open(os.path.join(GEN, "settings.json")))
BL = json.load(open(os.path.join(GEN, "blocklist.json")))
UA = {"User-Agent": S["user_agent"]}
SIZE = S["image_size"]

# ---------------------------------------------------------------- categories
# sel: Overpass selectors; gsd: metres/pixel for the chip; r_m: "perfect" radius in metres
# kind: how the answer geometry is scored; diff: 1 easy .. 3 hard (rounds are ordered by this)
CATS = {
 "stadium":      dict(sel=['nwr["leisure"="stadium"]'], label="Stadium", task="Find a stadium.", gsd=0.9, r_m=25, diff=1),
 "runway":       dict(sel=['way["aeroway"="runway"]'], label="Runway", task="Find a runway.", gsd=1.6, r_m=30, diff=1, halfwidth_m=23),
 "marina":       dict(sel=['nwr["leisure"="marina"]'], label="Marina", task="Find a marina.", gsd=0.9, r_m=30, diff=1),
 "golf":         dict(sel=['way["golf"="green"]'], label="Putting green", task="Find a putting green.", gsd=0.6, r_m=10, diff=2),
 "baseball":     dict(sel=['way["leisure"="pitch"]["sport"="baseball"]'], label="Baseball field", task="Find a baseball field.", gsd=0.6, r_m=18, diff=1),
 # soccer / football pitches: markings are rarely visible at 0.6 m, so they are one honest "sports field" type
 "field":        dict(sel=['way["leisure"="pitch"]["sport"="soccer"]', 'way["leisure"="pitch"]["sport"="american_football"]'], label="Sports field", task="Find a sports field.", gsd=0.6, r_m=18, diff=1),
 "track":        dict(sel=['way["leisure"="track"]["sport"="athletics"]'], label="Running track", task="Find a running track.", gsd=0.6, r_m=20, diff=1),
 "cemetery":     dict(sel=['way["landuse"="cemetery"]'], label="Cemetery", task="Find a cemetery.", gsd=0.9, r_m=25, diff=2),
 "wastewater":   dict(sel=['nwr["man_made"="wastewater_plant"]'], label="Water treatment plant", task="Find a water treatment plant.", gsd=0.9, r_m=30, diff=2),
 "pier":         dict(sel=['way["man_made"="pier"]'], label="Pier", task="Find a pier.", gsd=0.6, r_m=15, diff=2, halfwidth_m=4),
 "bridge":       dict(sel=['way["man_made"="bridge"]'], label="Bridge", task="Find a bridge.", gsd=0.9, r_m=20, diff=2),
 "roundabout":   dict(sel=['way["junction"="roundabout"]'], label="Roundabout", task="Find a roundabout.", gsd=0.6, r_m=15, diff=2),
 "pool":         dict(sel=['way["leisure"="swimming_pool"]["name"]'], label="Swimming pool", task="Find a swimming pool.", gsd=0.6, r_m=12, diff=2),
 "tennis":       dict(sel=['way["leisure"="pitch"]["sport"="tennis"]'], label="Tennis court", task="Find a tennis court.", gsd=0.6, r_m=12, diff=2),
 "water_tower":  dict(sel=['nwr["man_made"="water_tower"]'], label="Water tower", task="Find a water tower.", gsd=0.6, r_m=18, diff=2),
 "storage_tank": dict(sel=['nwr["man_made"="storage_tank"]'], label="Storage tank", task="Find a storage tank.", gsd=0.6, r_m=15, diff=2),
 "solar":        dict(sel=['nwr["power"="plant"]["plant:source"="solar"]', 'way["power"="generator"]["generator:source"="solar"]["generator:method"="photovoltaic"]'], label="Solar farm", task="Find the solar panels.", gsd=0.9, r_m=20, diff=2),
 "substation":   dict(sel=['way["power"="substation"]'], label="Power substation", task="Find a power substation.", gsd=0.6, r_m=15, diff=3),
 "slipway":      dict(sel=['nwr["leisure"="slipway"]'], label="Boat ramp", task="Find a boat ramp.", gsd=0.6, r_m=15, diff=3),
 "lighthouse":   dict(sel=['nwr["man_made"="lighthouse"]'], label="Lighthouse", task="Find a lighthouse.", gsd=0.6, r_m=15, diff=3),
# ---- "wide" types (added Oct 29): landforms, aircraft, vehicles and other things readable from above.
# Their candidates come from generator/curated/wide_catalog.json (vetted offline by tools/build_wide_catalog.py), not from the
# nightly Overpass query: the catalog already carries each target's outline/point, scale (_gsd), accept radius (_r_m) and
# sensitive-site screening. wide=True marks them for the "variety" preference in build_day.
 "volcano":      dict(sel=[], label="Volcanic cone", task="Find the volcanic cone.", gsd=4.0, r_m=250, diff=2, wide=True),
 "oxbow":        dict(sel=[], label="Oxbow lake", task="Find the oxbow lake.", gsd=2.0, r_m=40, diff=2, wide=True),
 "dune":         dict(sel=[], label="Sand dunes", task="Find the sand dunes.", gsd=3.0, r_m=150, diff=2, wide=True),
 "delta":        dict(sel=[], label="River delta", task="Find the river delta.", gsd=12.0, r_m=600, diff=3, wide=True),
 "mesa":         dict(sel=[], label="Mesa or butte", task="Find the mesa or butte.", gsd=6.0, r_m=300, diff=2, wide=True),
 "meander":      dict(sel=[], label="River bend", task="Find the tight river bend.", gsd=3.0, r_m=150, diff=2, wide=True),
 "sandbar":      dict(sel=[], label="Barrier island", task="Find the long, thin barrier island.", gsd=2.0, r_m=60, diff=3, wide=True),
 "airliner":     dict(sel=[], label="Airliner", task="Find the airliner.", gsd=0.5, r_m=30, diff=2, wide=True),
 "plane_ramp":   dict(sel=[], label="Parked airplanes", task="Find the parked airplanes.", gsd=0.5, r_m=30, diff=1, wide=True),
 "small_plane":  dict(sel=[], label="Small airplane", task="Find the small airplane.", gsd=0.4, r_m=10, diff=3, wide=True),
 "parking_lot":  dict(sel=[], label="Parking lot", task="Find the busiest parking lot.", gsd=0.6, r_m=18, diff=1, wide=True),
 "parking_garage": dict(sel=[], label="Parking garage", task="Find the parking garage.", gsd=0.6, r_m=15, diff=3, wide=True),
 "quarry":       dict(sel=[], label="Quarry", task="Find the quarry.", gsd=1.2, r_m=40, diff=1, wide=True),
 "railyard":     dict(sel=[], label="Rail yard", task="Find the rail yard.", gsd=1.0, r_m=40, diff=2, wide=True),
 "silo":         dict(sel=[], label="Grain silos", task="Find the grain silos.", gsd=0.6, r_m=15, diff=2, wide=True),
 # decoy rounds only: a football field whose yard lines are verifiably visible, next to a soccer field (see yardlines())
 "football_field": dict(sel=[], label="Football field", task="Find the football field.", gsd=0.6, r_m=18, diff=2, decoy_only=True),
}

# ---------------------------------------------------------------- decoys
# Look-alike classes that DON'T score. In Medium/Hard rounds the photo is framed to include them; tapping one
# gives 0 points plus a one-line clue. Pairs were picked because they are reliably tagged in OSM *and* tellable at ~0.6 m.
# size: allowed outline extent (m) so a mis-tagged feature can't pose as a decoy (e.g. a full-size "softball" field).
DCLS = {
 "basketball": dict(sel='way["leisure"="pitch"]["sport"="basketball"]', one="basketball court", many="basketball courts", r_m=8, size=(18, 45)),
 "pickleball": dict(sel='way["leisure"="pitch"]["sport"="pickleball"]', one="pickleball court", many="pickleball courts", r_m=5, size=(9, 30)),
 "softball":   dict(sel='way["leisure"="pitch"]["sport"="softball"]', one="softball field", many="softball fields", r_m=14, size=(45, 100)),
 "tee":        dict(sel='way["golf"="tee"]', one="tee box", many="tee boxes", r_m=6, size=(10, 70)),
 "taxiway":    dict(sel='way["aeroway"="taxiway"]', one="taxiway", many="taxiways", r_m=12, halfwidth_m=9, size=(120, 6000)),
 # never a decoy: other big pitches (rugby, lacrosse, multi-use, untagged) that count as a "sports field"
 "pitch_other": dict(sel='way["leisure"="pitch"][!"sport"]', sel2='way["leisure"="pitch"]["sport"~"^(rugby|rugby_union|rugby_league|lacrosse|multi|field_hockey|cricket|kickball)$"]',
                     one="sports field", many="sports fields", r_m=16, size=(50, 250)),
 # catalog decoys (generator/curated/wide_catalog.json "decoys"): a parking lot that is mostly empty
 "empty_lot":  dict(one="mostly empty parking lot", many="mostly empty parking lots", r_m=18, size=(30, 400)),
 # these three come from the main candidate set
 "soccer":       dict(one="soccer field", many="soccer fields", r_m=16, size=(80, 170)),
 "storage_tank": dict(one="storage tank", many="storage tanks", r_m=8, size=(6, 50)),
}
DECOYS = {   # target category -> [(decoy class, max distance from target in m, clue shown when a player taps it)]
 "tennis": [("basketball", 150, "That's a basketball court. Tennis courts are longer and narrower, with a net line across the middle."),
            ("pickleball", 150, "That's a pickleball court, about a third the size of a tennis court.")],
 "baseball": [("softball", 220, "That's a softball field. Baseball fields are bigger, with a grass infield inside the dirt base paths.")],
 "golf": [("tee", 110, "That's a tee box, where each hole starts: a flat strip with straight edges. Putting greens are rounder, often hugged by sand traps.")],
 "runway": [("taxiway", 450, "That's a taxiway, the road planes use to reach the runway. The runway is wider, with white stripes and numbers at each end.")],
 "water_tower": [("storage_tank", 200, "That's a ground-level tank. A water tower stands tall, so look for its long shadow.")],
 "parking_lot": [("empty_lot", 400, "That lot is nearly empty. The answer is the lot with the most parked cars.")],
 "football_field": [("soccer", 250, "That's a soccer field. Football fields have white yard lines striped across them every 5 yards.")],
}
DECOY_TARGET_SIZE = {"baseball": (110, 260)}   # decoy rounds only: a "baseball" target must be full-size to contrast with softball
MAX_DECOYS = 4

# Families: types that read as "the same kind of thing" to a player. At most one per family per day.
FAMILY = {"stadium": "sports", "baseball": "sports", "field": "sports", "track": "sports", "football_field": "sports",
          "tennis": "sports", "water_tower": "tank", "storage_tank": "tank", "silo": "tank", "runway": "aircraft",
          "volcano": "landform", "oxbow": "landform", "dune": "landform", "delta": "landform", "mesa": "landform",
          "meander": "landform", "sandbar": "landform",
          "airliner": "aircraft", "plane_ramp": "aircraft", "small_plane": "aircraft",
          "parking_lot": "vehicles", "parking_garage": "vehicles"}
def fam(c): return FAMILY.get(c, c)
def fam_clash(c, chosen): return fam(c) in {fam(x) for x in chosen}

def dclass_of(t):
    if t.get("_dcls") in DCLS: return t["_dcls"]   # catalog decoys
    sport = t.get("sport"); lp = t.get("leisure") == "pitch"
    if lp and sport in ("basketball", "pickleball", "softball", "soccer"): return sport
    if lp and (not sport or sport in ("rugby", "rugby_union", "rugby_league", "lacrosse", "multi", "field_hockey", "cricket", "kickball")): return "pitch_other"
    if t.get("golf") == "tee": return "tee"
    if t.get("aeroway") == "taxiway": return "taxiway"
    if t.get("man_made") == "storage_tank": return "storage_tank"
    return None

def cat_of(t):
    if t.get("_cat") in CATS: return t["_cat"]   # catalog candidates carry their category
    mm = t.get("man_made"); sport = t.get("sport")
    if t.get("leisure") == "stadium": return "stadium"
    if t.get("aeroway") == "runway": return "runway"
    if t.get("leisure") == "marina": return "marina"
    if t.get("golf") == "green": return "golf"
    if t.get("leisure") == "pitch":
        return {"baseball": "baseball", "soccer": "field", "american_football": "field", "tennis": "tennis"}.get(sport)
    if t.get("leisure") == "track" and sport == "athletics": return "track"
    if t.get("leisure") == "swimming_pool" and t.get("name"): return "pool"
    if t.get("leisure") == "slipway": return "slipway"
    if t.get("landuse") == "cemetery": return "cemetery"
    if t.get("junction") == "roundabout": return "roundabout"
    if mm == "bridge": return "bridge"
    if mm == "wastewater_plant": return "wastewater"
    if mm in ("pier", "water_tower", "storage_tank", "lighthouse"): return mm
    if t.get("power") == "substation": return "substation"
    if t.get("plant:source") == "solar" or t.get("generator:source") == "solar": return "solar"
    # masts / towers / chimneys / flagpoles are deliberately excluded: too thin to see at 0.6 m and OSM points drift
    return None

def is_plant_area(t):
    """Industrial plant / works area (not a puzzle candidate). Used to keep substations out of plant yards."""
    if t.get("landuse") == "industrial": return True
    if t.get("man_made") == "works": return True
    ind = t.get("industrial")
    return bool(ind) and ind != "no"

# Substations inside a plant yard often have no visible gear and can sit on a near-sensitive site.
# Screen them against industrial areas fetched with the sensitive-site query (no extra Overpass call on a fresh fetch).
PLANT_MARGIN_M = 100
PLANT_SCREEN = ("substation", "water_tower", "storage_tank")   # structures that also sit inside plant yards (e.g. gas compressor stations)
PLANT_BBOX_PAD = 0.002   # ~200 m, so a candidate on the region edge still sees a nearby works
PLANT_SELS = ['nwr["landuse"="industrial"]', 'nwr["man_made"="works"]', 'nwr["industrial"]']

# ---------------------------------------------------------------- analyst notes (templates)
# One short, plain-English clue per round (no jargon). Two variants each, picked at random.
NOTES = {
 "stadium": ["A big green field with rows of seats wrapped around it.", "Look for a neat green field with stands along both long sides."],
 "runway": ["The longest, straightest strip of pavement, with white stripes at each end.", "A long gray strip much wider than any road, with nothing built on it."],
 "marina": ["Rows of thin docks with white boats parked side by side.", "A sheltered patch of water lined with boats in neat rows."],
 "golf": ["A small, extra-smooth patch of bright green, usually hugged by white sand traps.", "Find the end of a fairway: a smooth oval of lighter green next to a sand trap."],
 "baseball": ["A green fan shape with a tan dirt diamond at its point.", "Look for the tan dirt infield shaped like a slice of pie."],
 "field": ["A mowed green rectangle, often with tall light poles and a parking lot nearby.", "Look for a big, neat rectangle of grass with sharper edges than any yard."],
 "track": ["A reddish or dark oval loop, like a mini racetrack.", "Look for an oval running loop, often with a field in the middle."],
 "cemetery": ["A tidy lawn covered in tiny, evenly spaced dots: the headstones.", "Look for a grassy area with neat rows of little white specks."],
 "wastewater": ["Big round and square pools of water grouped together behind a fence.", "Several identical circles of water side by side, like giant coins."],
 "pier": ["A long, thin, straight walkway sticking out into the water.", "A straight pale line running from the shore out over the water."],
 "bridge": ["A road crossing over water or another road, with its shadow underneath.", "Look for a road that runs straight over another road or water without touching it."],
 "roundabout": ["A small circle where several roads meet, with an island in the middle.", "Follow the roads until they meet at a ring."],
 "pool": ["A bright blue rectangle that stands out from everything around it.", "Look for a splash of bright blue among the roofs and grass."],
 "tennis": ["A small, flat court, often green or blue, with white lines.", "Look for small colored rectangles, often in a row behind a fence."],
 "water_tower": ["From above it's a small circle, but its long shadow looks like a lollipop.", "Look for a lollipop-shaped shadow on the ground."],
 "storage_tank": ["A perfect circle, often in a group of other circles.", "Round, flat-topped discs with a curved shadow on one side."],
 "solar": ["Neat rows of dark panels that look like stripes of corduroy.", "Dark blue-black rectangles laid out in tidy parallel rows."],
 "substation": ["A fenced gravel yard packed with metal equipment where power lines meet.", "Follow the cleared power-line path through the trees to a yard full of gear."],
 "slipway": ["A short paved ramp running straight into the water, usually beside a parking lot.", "Look for a strip of pavement that dips right into the water."],
 "lighthouse": ["A small round tower by the water with a long, thin shadow.", "Look along the shore for a small tower and its long shadow."],
 "volcano": ["A lone, round hill that rises on its own from flatter ground, often with a dark bowl at the top.", "Look for a smooth cone-shaped hill standing by itself, with a shadowed side and maybe a dent at the peak."],
 "oxbow": ["A curved, crescent-shaped lake, cut off from the river it used to be part of.", "A bent strip of still water shaped like a horseshoe or a banana, near a winding river."],
 "dune": ["Ripples and ridges of pale sand with sharp, curving crests and no buildings or roads.", "A sea of bare sand piled into curved ridges, with shadows on one side of every crest."],
 "delta": ["Fingers of land and water fanning out where a river meets open water.", "A river splitting into many branches that spread out like the fingers of a hand."],
 "mesa": ["A flat-topped rock tower or table with steep sides and a long shadow.", "Look for a steep-sided block of rock standing above the flat desert."],
 "meander": ["A river that bends back on itself in a tight loop, like a horseshoe.", "Follow the river to the place it curls almost all the way around."],
 "sandbar": ["A long, skinny ribbon of pale sand and low scrub lying out in open water, with shallow water on both sides.", "A thin curved strip of sand with no roads or buildings, separating the open sea from calmer shallow water."],
 "airliner": ["A big jet with swept-back wings and a long body, parked beside a terminal.", "Look for a big white airplane shaped like a cross, parked at the airport's buildings."],
 "plane_ramp": ["A paved parking area with several small airplanes parked in rows, each shaped like a tiny cross.", "Look for a patch of pavement beside an airfield where small airplanes are parked in a line."],
 "small_plane": ["One small airplane parked on the pavement, shaped like a tiny cross with a shadow.", "A single little cross-shaped airplane parked on the pavement or grass beside an airfield."],
 "parking_lot": ["A big paved lot with rows of tiny cars.", "Look for a wide gray area with painted lines and rows of colorful dots: parked cars."],
 "parking_garage": ["A big, flat-topped block with rows of cars parked on its roof level.", "A large square building whose roof is striped with parking lines and dotted with cars."],
 "quarry": ["A pale, bare pit cut into the ground, with stepped walls and gravel piles.", "A big scar in the land: light-colored rock and dirt with terraced edges."],
 "railyard": ["Dozens of parallel train tracks fanning together and side by side.", "A wide stretch where many railroad tracks run in parallel and split apart."],
 "silo": ["A cluster of round tops, with tall shadows, next to a long building or railroad tracks.", "Round white discs in a group with long thin shadows: grain storage towers."],
 "football_field": ["A green rectangle striped with white yard lines, with end zones at both ends.", "Look for the white lines running across the grass every few steps: that's a football field."],
}

# ---------------------------------------------------------------- helpers
def log(*a): print(*a, file=sys.stderr, flush=True)

def central_today():
    return dt.datetime.now(ZoneInfo(S["timezone"])).date()

def merc(lat, lon):
    return lon * 20037508.34 / 180, math.log(math.tan((90 + lat) * math.pi / 360)) * 6378137.0

def unmerc(x, y):
    return math.degrees(2 * math.atan(math.exp(y / 6378137.0)) - math.pi / 2), x * 180 / 20037508.34

def local_m(lat0, lon0):
    kx = 111320 * math.cos(math.radians(lat0)); ky = 110540
    return lambda la, lo: ((lo - lon0) * kx, (la - lat0) * ky)

def seg_dist(p, a, b):
    ax, ay = a; bx, by = b; px, py = p
    dx, dy = bx - ax, by - ay
    L = dx * dx + dy * dy
    t = 0 if L == 0 else max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / L))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)

def point_in_ring(p, ring):
    x, y = p; inside = False
    for i in range(len(ring)):
        x1, y1 = ring[i]; x2, y2 = ring[(i + 1) % len(ring)]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1 + 1e-12) + x1:
            inside = not inside
    return inside

def get(url, retries=4, backoff=5, **kw):
    timeout = kw.pop("timeout", 120)
    for i in range(retries):
        try:
            r = requests.get(url, headers=UA, timeout=timeout, **kw)
            if r.status_code == 200: return r
            log(f"  GET {r.status_code} {url[:80]}")
        except requests.RequestException as e:
            log(f"  GET error {e}")
        if i + 1 < retries:
            time.sleep(backoff * 2 ** i)
    raise RuntimeError(f"GET failed: {url}")

def overpass(q):
    for attempt in range(2):
        for m in S["overpass_mirrors"]:
            try:
                log(f"  Overpass -> {m}")
                r = requests.post(m, data={"data": q}, headers=UA, timeout=240)
                if r.status_code == 200 and r.headers.get("content-type", "").startswith("application/json"):
                    return r.json()["elements"]
                log(f"  Overpass {r.status_code}: {r.text[:120]!r}")
            except (requests.RequestException, ValueError) as e:
                log(f"  Overpass error {e}")
            time.sleep(10 * (attempt + 1))
    raise RuntimeError("all Overpass mirrors failed")

# ---------------------------------------------------------------- data fetch (cached ~20h)
CATALOG = os.path.join(GEN, "curated", "wide_catalog.json")
def load_catalog():
    """Vetted 'wide' targets -> (candidate elements, sensitive features near them, decoy elements). Never fatal: a bad
    catalog just means the original types are used. Only entries with status "approved" are used (aircraft labels in the
    80-94% band stay "flagged" until AJ approves them)."""
    try:
        C = json.load(open(CATALOG)); out = []
        for e in C["entries"]:
            if e.get("status", "approved") not in ("approved", "alt") or e["cat"] not in CATS: continue
            t = {"_cat": e["cat"]}
            if e.get("name"): t["name"] = e["name"]
            if e.get("note"): t["_note"] = e["note"]
            x = {"id": "wide:" + e["id"], "tags": t}
            if e.get("status") == "alt": x["_alt_only"] = True   # a real look-alike (accepted answer if in frame), never a target
            if e.get("view"): x["_view"] = (e["view"][0], e["view"][1], e.get("jit", 0.08))   # vetted framing: photo centre (+/- jit of a frame width)
            for k_src, k_dst in (("gsd", "_gsd"), ("r_m", "_r_m"), ("size_m", "_size_m"), ("diff_add", "_diff_add")):
                if e.get(k_src) is not None: x[k_dst] = e[k_src]
            if e.get("ring"):
                x["type"] = "way"; x["geometry"] = [{"lat": la, "lon": lo} for la, lo in e["ring"]]
                la0, lo0 = e["ring"][0]
            else:
                x["type"] = "node"; x["lat"], x["lon"] = e["lat"], e["lon"]; la0, lo0 = e["lat"], e["lon"]
            x["_url"] = e.get("url") or f"https://www.openstreetmap.org/?mlat={la0:.5f}&mlon={lo0:.5f}#map=16/{la0:.5f}/{lo0:.5f}"
            out.append(x)
        return out, C.get("bad", []), C.get("decoys", [])
    except Exception as ex:
        log(f"  wide catalog unavailable ({ex}); original types only"); return [], [], []

def fetch_osm(stale_ok=False):
    """Original Overpass data (cached) + the vetted wide catalog (static file, merged in memory only)."""
    data = fetch_osm_core(stale_ok)
    cands, bad, dec = load_catalog()
    data["cands"] = data["cands"] + cands
    data["bad"] = data["bad"] + bad
    data["dcands"] = data.get("dcands", []) + dec
    return data

def fetch_osm_core(stale_ok=False):
    os.makedirs(CACHE, exist_ok=True)
    cpath = os.path.join(CACHE, "overpass.json")
    if os.path.exists(cpath) and (stale_ok or time.time() - os.path.getmtime(cpath) < 20 * 3600):
        data = json.load(open(cpath))
        if "dcands" not in data:   # cache from before decoys existed
            data["dcands"] = fetch_decoys(); json.dump(data, open(cpath, "w"))
        if not data.get("pitch_other"):   # cache from before other pitches counted as sports fields (best effort)
            extra = fetch_other_pitches()
            if extra is not None:
                data["dcands"] += extra; data["pitch_other"] = True; json.dump(data, open(cpath, "w"))
        if not data.get("plants_ok"):   # cache from before substations were screened against industrial plant areas
            extra = fetch_plant_areas()
            if extra is not None:
                data["plants"] = extra; data["plants_ok"] = True; json.dump(data, open(cpath, "w"))
            else:
                data["plants"] = []; data["plants_ok"] = False   # fail safe: do not persist; retry next run
        return data
    s, w, n, e = S["region"]["bbox"]
    slices = S.get("query_slices", 3); step = (e - w) / slices
    els, seen = [], set()
    for i in range(slices):      # smaller tiles keep each query light for the public servers
        bb = f"({s},{w + i * step:.4f},{n},{w + (i + 1) * step:.4f})"
        pad = PLANT_BBOX_PAD   # plant areas just outside the region can still sit within 100 m of an edge candidate
        bbp = f"({s - pad},{w + i * step - pad:.4f},{n + pad},{w + (i + 1) * step + pad:.4f})"
        cand = "".join(f"{sel}{bb};" for c in CATS.values() for sel in c["sel"])
        plant = "".join(f"{sel}{bbp};" for sel in PLANT_SELS)
        q = f"""[out:json][timeout:180];
( {cand} )->.cand;
( nwr["landuse"="military"]{bb}; nwr["military"]{bb}; nwr["amenity"="prison"]{bb};
  nwr["power"="plant"]["plant:source"="nuclear"]{bb}; nwr["industrial"="refinery"]{bb};
  nwr["aeroway"="aerodrome"]{bb}; {plant} )->.bad;
.cand out tags center geom;
.bad out tags geom;"""
        log(f"  tile {i + 1}/{slices} {bb}")
        tpath = os.path.join(CACHE, f"tile-{slices}-{i}.json")   # partial progress survives a mirror outage
        if os.path.exists(tpath) and time.time() - os.path.getmtime(tpath) < 20 * 3600: res = json.load(open(tpath))
        else:
            res = overpass(q); json.dump(res, open(tpath, "w"))
        for x in res:
            key = (x["type"], x["id"])
            if key not in seen: seen.add(key); els.append(x)
        time.sleep(3)
    # the two result sets are concatenated; split by tags
    cands, bad, plants = [], [], []
    rx = re.compile(BL["name_regex"])
    for x in els:
        t = x.get("tags", {})
        sensitive = (t.get("landuse") == "military" or "military" in t or t.get("amenity") == "prison"
                     or t.get("plant:source") == "nuclear" or t.get("industrial") == "refinery")
        if t.get("aeroway") == "aerodrome":
            sensitive = sensitive or bool(rx.search(" ".join([t.get("name", ""), t.get("operator", ""), t.get("operator:type", "")])))
        if sensitive: bad.append(x)
        elif cat_of(t): cands.append(x)
        elif is_plant_area(t): plants.append(x)
    data = {"fetched": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "cands": cands, "bad": bad,
            "plants": plants, "plants_ok": True, "dcands": fetch_decoys(), "pitch_other": True}
    json.dump(data, open(cpath, "w"))
    log(f"  OSM: {len(cands)} candidates, {len(bad)} sensitive features, {len(plants)} industrial plant areas, {len(data['dcands'])} decoy features")
    return data

def fetch_decoys():
    """Decoy-only classes (basketball/pickleball/softball, golf tees, taxiways). Best effort: a failure here only
    means no decoys today, never a failed puzzle."""
    s, w, n, e = S["region"]["bbox"]
    slices = S.get("query_slices", 3); step = (e - w) / slices; out, seen = [], set()
    sels = [c[k] for c in DCLS.values() for k in ("sel", "sel2") if c.get(k)]
    try:
        for i in range(slices):
            bb = f"({s},{w + i * step:.4f},{n},{w + (i + 1) * step:.4f})"
            q = "[out:json][timeout:180];\n( " + "".join(f"{sel}{bb};" for sel in sels) + " );\nout tags center geom;"
            for x in overpass(q):
                key = (x["type"], x["id"])
                if key not in seen and dclass_of(x.get("tags", {})): seen.add(key); out.append(x)
            time.sleep(3)
    except Exception as ex:
        log(f"  decoy fetch failed ({ex}); continuing without decoys"); return []
    return out

def fetch_other_pitches():
    s, w, n, e = S["region"]["bbox"]; c = DCLS["pitch_other"]; out = []
    try:
        q = f"[out:json][timeout:180];\n( {c['sel']}({s},{w},{n},{e}); {c['sel2']}({s},{w},{n},{e}); );\nout tags center geom;"
        out = [x for x in overpass(q) if dclass_of(x.get("tags", {})) == "pitch_other"]
    except Exception as ex:
        log(f"  other-pitch fetch failed ({ex})"); return None
    return out

def fetch_plant_areas():
    """Industrial plant/works areas (old-cache backfill). None on failure so the substation filter can fail safe."""
    s, w, n, e = S["region"]["bbox"]
    pad = PLANT_BBOX_PAD; slices = S.get("query_slices", 3); step = (e - w) / slices
    out, seen = [], set()
    try:
        for i in range(slices):
            bb = f"({s - pad},{w + i * step - pad:.4f},{n + pad},{w + (i + 1) * step + pad:.4f})"
            q = "[out:json][timeout:180];\n( " + "".join(f"{sel}{bb};" for sel in PLANT_SELS) + " );\nout tags geom;"
            for x in overpass(q):
                key = (x["type"], x["id"])
                if key in seen or cat_of(x.get("tags", {})) or not is_plant_area(x.get("tags", {})): continue
                seen.add(key); out.append(x)
            time.sleep(3)
    except Exception as ex:
        log(f"  plant-area fetch failed ({ex})"); return None
    log(f"  plant areas: {len(out)}")
    return out

def bad_shapes(bad):
    """-> list of (name, rings[list of [(lat,lon)]], points[(lat,lon)])"""
    out = []
    for b in bad:
        name = b.get("tags", {}).get("name", b.get("tags", {}).get("military", "sensitive"))
        rings, pts = [], []
        if b["type"] == "node":
            pts.append((b["lat"], b["lon"]))
        elif b["type"] == "way" and b.get("geometry"):
            rings.append([(p["lat"], p["lon"]) for p in b["geometry"]])
        elif b["type"] == "relation":
            for m in b.get("members", []):
                if m.get("geometry"): rings.append([(p["lat"], p["lon"]) for p in m["geometry"]])
        if not rings and not pts and b.get("bounds"):   # relations come back tags-only (no members): use their bounds box
            bd = b["bounds"]; s_, w_, n_, e_ = bd["minlat"], bd["minlon"], bd["maxlat"], bd["maxlon"]
            rings.append([(s_, w_), (s_, e_), (n_, e_), (n_, w_), (s_, w_)])
        out.append((name, rings, pts))
    for bx in BL["bboxes"]:
        s, w, n, e = bx["bbox"]
        out.append((bx["name"], [[(s, w), (s, e), (n, e), (n, w), (s, w)]], []))
    return out

def chip_is_clear(shapes, lat_c, lon_c, half_m, margin_m):
    """True if no sensitive feature lies inside the chip footprint grown by margin_m."""
    proj = local_m(lat_c, lon_c); lim = half_m + margin_m
    box = [(-lim, -lim), (lim, -lim), (lim, lim), (-lim, lim)]
    for name, rings, pts in shapes:
        for p in pts:
            x, y = proj(*p)
            if abs(x) <= lim and abs(y) <= lim: return False, name
        for ring in rings:
            r = [proj(*p) for p in ring]
            if any(abs(x) <= lim and abs(y) <= lim for x, y in r): return False, name
            if len(r) > 2 and (point_in_ring((0, 0), r) or any(point_in_ring(c, r) for c in box)): return False, name
            for a, b in zip(r, r[1:]):   # long edges crossing the box without a vertex inside
                L = math.hypot(b[0] - a[0], b[1] - a[1]); k = max(1, int(L / 25))
                for i in range(k + 1):
                    x = a[0] + (b[0] - a[0]) * i / k; y = a[1] + (b[1] - a[1]) * i / k
                    if abs(x) <= lim and abs(y) <= lim: return False, name
    return True, None

def plant_shapes(data):
    """Industrial plant area shapes, or None if the check could not be performed (callers must fail safe)."""
    if not data or not data.get("plants_ok"): return None
    out = []
    for b in data.get("plants") or []:
        t = b.get("tags", {})
        name = t.get("name") or t.get("industrial") or t.get("man_made") or t.get("landuse") or "industrial"
        rings, pts = [], []
        if b["type"] == "node":
            pts.append((b["lat"], b["lon"]))
        elif b["type"] == "way" and b.get("geometry"):
            rings.append([(p["lat"], p["lon"]) for p in b["geometry"]])
        elif b["type"] == "relation":
            for m in b.get("members", []):
                if m.get("geometry"): rings.append([(p["lat"], p["lon"]) for p in m["geometry"]])
        if not rings and not pts and b.get("bounds"):   # tags-only relation: fall back to its bounds box
            bd = b["bounds"]; rings.append([(bd["minlat"], bd["minlon"]), (bd["minlat"], bd["maxlon"]), (bd["maxlat"], bd["maxlon"]), (bd["maxlat"], bd["minlon"]), (bd["minlat"], bd["minlon"])])
        if rings or pts: out.append((name, rings, pts))
    return out

def substation_clear_of_plants(data, x, cen):
    """True, None if usable; False, reason if the site is inside/near a plant or the check failed."""
    t = x.get("tags", {})
    if t.get("substation") == "industrial":
        return False, t.get("name") or t.get("operator") or "substation=industrial"
    shapes = plant_shapes(data)
    if shapes is None: return False, "industrial check unavailable"
    ok, why = chip_is_clear(shapes, cen["lat"], cen["lon"], (extent_m(x) or 0) / 2, PLANT_MARGIN_M)
    if not ok: return False, why
    return True, None

# ---------------------------------------------------------------- imagery
FETCHES = [0]   # photos requested so far (decoy search is budgeted on this)
# Imagery fail-fast: a 504 used to cost ~95 s (4 tries, 120 s timeout, 5/10/20/40 s backoff).
NAIP_TIMEOUT = 25          # seconds per imagery request
NAIP_TRIES = 2             # tries per chip while the server is answering
NAIP_BACKOFF = 2           # seconds before the one retry
NAIP_STREAK_OPEN = 3       # consecutive failed chips before we stop hammering the server
NAIP_COOLDOWN_S = 45       # then wait this long and probe once
_NAIP = {"streak": 0, "open_until": 0.0}

class BudgetExceeded(Exception):
    """Wall-clock budget for this run is used up; stop cleanly so finished days can be committed."""

def check_budget():
    if time.time() - T_START > HARD_BUDGET_S:
        raise BudgetExceeded(f"wall-clock budget of {HARD_BUDGET_S // 60} min reached")

def naip_chip(xmin, ymin, xmax, ymax):
    FETCHES[0] += 1
    now = time.time()
    if now < _NAIP["open_until"]:
        wait = _NAIP["open_until"] - now
        if now + wait - T_START > HARD_BUDGET_S:
            raise RuntimeError("NAIP cooling down and the run is out of time")
        log(f"  NAIP cooling down; waiting {wait:.0f}s before one probe")
        time.sleep(wait)
    p = dict(bbox=f"{xmin},{ymin},{xmax},{ymax}", bboxSR=3857, imageSR=3857, size=f"{SIZE},{SIZE}",
             format="jpg", f="image", interpolation="RSP_BilinearInterpolation")
    tries = 1 if _NAIP["streak"] >= NAIP_STREAK_OPEN else NAIP_TRIES
    try:
        r = get(f"{S['naip_service']}/exportImage", params=p, retries=tries, timeout=NAIP_TIMEOUT, backoff=NAIP_BACKOFF)
        if not r.headers.get("content-type", "").startswith("image"): raise RuntimeError("NAIP returned non-image")
    except Exception:
        _NAIP["streak"] += 1
        if _NAIP["streak"] >= NAIP_STREAK_OPEN:
            _NAIP["open_until"] = time.time() + NAIP_COOLDOWN_S
            log(f"  NAIP failed {_NAIP['streak']} chips in a row; cooling down {NAIP_COOLDOWN_S}s")
        raise
    _NAIP["streak"] = 0
    _NAIP["open_until"] = 0.0
    return Image.open(io.BytesIO(r.content)).convert("RGB")

def naip_meta(lat, lon):
    try:
        geom = json.dumps({"x": lon, "y": lat, "spatialReference": {"wkid": 4326}})
        j = get(f"{S['naip_service']}/identify", timeout=20, retries=2, backoff=2, params=dict(geometry=geom, geometryType="esriGeometryPoint",
                returnCatalogItems="true", returnGeometry="false", f="json")).json()
        best = None
        for f in (j.get("catalogItems") or {}).get("features", []):
            a = f["attributes"]
            if a.get("Category") == 1 and a.get("acquisition_date"):
                if not best or a["acquisition_date"] > best["acquisition_date"]: best = a
        if best:
            return {"acquired": dt.datetime.fromtimestamp(best["acquisition_date"] / 1000, dt.timezone.utc).date().isoformat(),
                    "year": best.get("Year"), "state": best.get("State"), "tile": best.get("Name"),
                    "resolution_m": round(best.get("resolution_value") or 0, 2) or None}
    except Exception as e:
        log(f"  NAIP meta unavailable: {e}")
    return None

def quality_ok(img, ax, ay, cat=None):
    g = img.convert("L"); st = ImageStat.Stat(g)
    h = g.histogram(); n = SIZE * SIZE
    blank = (sum(h[:3]) + sum(h[-3:])) / n
    if blank > 0.05: return False, f"blank/no-data {blank:.2f}"
    if st.stddev[0] < 12: return False, f"low contrast {st.stddev[0]:.1f}"
    if not 35 < st.mean[0] < 215: return False, f"bad exposure {st.mean[0]:.0f}"
    r = 40; patch = g.crop((max(0, ax - r), max(0, ay - r), min(SIZE, ax + r), min(SIZE, ay + r)))
    if ImageStat.Stat(patch).stddev[0] < 6: return False, "featureless target patch"
    # solar farms built after the NAIP flight show up as bare bright ground: panels must read darker than the scene
    # heuristic tuned on a handful of chips: bright AND warm (tan soil) target patch = no panels yet
    if cat == "solar":
        pc = ImageStat.Stat(img.convert("RGB").crop(patch_box := (max(0, ax - r), max(0, ay - r), min(SIZE, ax + r), min(SIZE, ay + r)))).mean
        if ImageStat.Stat(patch).mean[0] > 1.05 * st.mean[0] and pc[0] - pc[2] > 18:
            return False, "bare ground at solar site (built after imagery?)"
    # exact duplicate rows/cols = seam/no-data stripe
    return True, "ok"

# ---------------------------------------------------------------- notes
def ref_clause(t):
    ref = t.get("ref", "")
    m = re.match(r"^(\d{1,2})[LRC]?/(\d{1,2})", ref)
    if not m: return ""
    a, b = int(m.group(1)) * 10, int(m.group(2)) * 10
    return f". This one is runway {ref}: the numbers are magnetic headings ({a:03d}° / {b:03d}°), so it runs roughly {'north-south' if a in (10,20,30,160,170,180,190,200,340,350,360) else 'east-west' if a in (80,90,100,260,270,280) else 'diagonally'}"

SPORT_NOTES = {
 "baseball": "A ballpark: a green fan shape with a tan dirt diamond, ringed by seats.",
 "soccer": "A big green rectangle ringed by seats and tall light poles.",
 "american_football": "A green field inside a running track, with stands along the sides.",
}

def template_note(cat, t, rng, meta):
    if t.get("_note"): return t["_note"]   # catalog entries carry a clue written from the actual photo
    sport = (t.get("sport") or "").split(";")[0]
    if cat == "stadium" and "dome" in (t.get("name") or "").lower(): return "A giant round white roof: this stadium has a lid on it."
    if cat == "stadium" and sport in SPORT_NOTES: return SPORT_NOTES[sport]
    return rng.choice(NOTES[cat])

def grok_note(cat, t, base, meta):
    key = os.environ.get("XAI_API_KEY")
    if not key or t.get("_note"): return None   # vetted clues are never rewritten
    try:
        tags = {k: v for k, v in t.items() if k in ("name", "height", "operator", "surface", "ref", "capacity", "sport", "material", "content")}
        prompt = (f"You write the one-line clue for a daily aerial-imagery spotting game. Target type: {CATS[cat]['label']}. "
                  f"OSM tags (only facts you may use): {json.dumps(tags)}. Imagery: USDA NAIP aerial photo, ~0.6 m resolution"
                  f"{', acquired ' + meta['acquired'] if meta else ''}. Draft: {base}\n"
                  "Rewrite as ONE short, friendly sentence (max 110 chars) in plain English a 12-year-old understands: "
                  "what it looks like from above (shape, color, shadow). No jargon, no place names, "
                  "no facts or numbers not given. No hashtags, no emojis.")
        r = requests.post("https://api.x.ai/v1/chat/completions", timeout=45,
                          headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                          json={"model": os.environ.get("AE_GROK_MODEL", "grok-4.7"), "temperature": 0.4,
                                "messages": [{"role": "user", "content": prompt}]})
        r.raise_for_status()
        txt = r.json()["choices"][0]["message"]["content"].strip()
        return txt if 20 < len(txt) < 160 else None
    except Exception as e:
        log(f"  Grok note skipped: {e}")
        return None

def _num(v):
    try: return float(re.match(r"[\d.]+", str(v)).group())
    except Exception: return 0.0

def extent_m(x):
    if x.get("_size_m"): return float(x["_size_m"])   # catalog targets state their own size
    b = x.get("bounds")
    if not b: return 0.0
    proj = local_m(b["minlat"], b["minlon"]); X, Y = proj(b["maxlat"], b["maxlon"])
    return math.hypot(X, Y)

# ---------------------------------------------------------------- feature geometry
# Overpass "out tags center geom" gives ways their node list but gives multipolygon RELATIONS no geometry at all
# (only a bounding box). Before Oct 21 such targets (e.g. Bear Point Harbor marina) were scored as a single point at
# the bbox centre, which can sit on land next to the feature. Relations now get their real outer rings from the
# OSM API (cached), and every area target is scored on its footprint.
AREA_CATS = {"dune", "marina", "stadium", "wastewater", "solar", "cemetery", "oxbow", "parking_lot", "parking_garage", "quarry", "railyard", "plane_ramp"}   # a bare node can't say where these are
OSM_API = "https://api.openstreetmap.org/api/0.6"

def stitch(segs):
    """Join open way segments (lists of node ids) into closed rings."""
    segs = [list(s) for s in segs if len(s) >= 2]; rings = []
    while segs:
        cur = segs.pop(0); grew = True
        while cur[0] != cur[-1] and grew:
            grew = False
            for i, sg in enumerate(segs):
                if sg[0] == cur[-1]: cur += sg[1:]
                elif sg[-1] == cur[-1]: cur += sg[::-1][1:]
                elif sg[-1] == cur[0]: cur = sg + cur[1:]
                elif sg[0] == cur[0]: cur = sg[::-1] + cur[1:]
                else: continue
                segs.pop(i); grew = True; break
        if len(cur) > 3 and cur[0] == cur[-1]: rings.append(cur)
    return rings

def osm_full(tp, oid):
    """Element + its nodes from the OSM API (cached on disk). -> (element, {node id: (lat, lon)}, {way id: element})"""
    os.makedirs(os.path.join(CACHE, "osm"), exist_ok=True)
    cp = os.path.join(CACHE, "osm", f"{tp}-{oid}.json")
    if os.path.exists(cp): j = json.load(open(cp))
    else:
        j = get(f"{OSM_API}/{tp}/{oid}/full.json", timeout=60).json(); json.dump(j, open(cp, "w")); time.sleep(0.3)
    nodes = {e["id"]: (e["lat"], e["lon"]) for e in j["elements"] if e["type"] == "node"}
    ways = {e["id"]: e for e in j["elements"] if e["type"] == "way"}
    me = next(e for e in j["elements"] if e["type"] == tp and e["id"] == int(oid))
    return me, nodes, ways

def relation_rings(rid):
    """Outer rings [(lat, lon), ...] of a multipolygon relation, largest first. [] if unavailable."""
    try:
        rel, nodes, ways = osm_full("relation", rid)
    except Exception as e:
        log(f"  relation {rid} geometry unavailable: {e}"); return []
    segs = [ways[m["ref"]]["nodes"] for m in rel.get("members", [])
            if m["type"] == "way" and m.get("role") in ("outer", "") and m["ref"] in ways]
    rings = [[nodes[n] for n in r if n in nodes] for r in stitch(segs)]
    rings = [r for r in rings if len(r) > 3]
    return sorted(rings, key=lambda r: -abs(ring_area(r)))

def ring_area(r):
    proj = local_m(*r[0]); q = [proj(*p) for p in r]
    return sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(q, q[1:])) / 2

def rings_of(x):
    """-> list of [(lat, lon), ...] (closed rings or open lines). Ways: their geometry. Relations: outer rings."""
    if "_rings" in x: return x["_rings"]
    if x.get("type") == "way" and x.get("geometry"):
        out = [[(p["lat"], p["lon"]) for p in x["geometry"] if p]]
    elif x.get("type") == "relation":
        out = relation_rings(x["id"])
    else: out = []
    x["_rings"] = out
    return out

def is_area(ring, c):
    return len(ring) > 3 and ring[0] == ring[-1] and c not in ("runway", "pier")

def interior_point(g):
    """A point well inside polygon g [(lat, lon)]: the centroid if it sits comfortably inside, else the grid point
    farthest from the outline (concave shapes like L-shaped basins or harbours)."""
    proj = local_m(*g[0]); r = [proj(*p) for p in g]
    def edge_d(p): return min(seg_dist(p, a, b) for a, b in zip(r, r[1:]))
    xs, ys = [p[0] for p in r], [p[1] for p in r]; span = min(max(xs) - min(xs), max(ys) - min(ys))
    best, bd = None, -1.0
    A = cx = cy = 0.0
    for (x1, y1), (x2, y2) in zip(r, r[1:]):
        k = x1 * y2 - x2 * y1; A += k; cx += (x1 + x2) * k; cy += (y1 + y2) * k
    if abs(A) > 1e-6:
        cx /= 3 * A; cy /= 3 * A
        if point_in_ring((cx, cy), r):
            best, bd = (cx, cy), edge_d((cx, cy))
            if bd >= 0.2 * span: return g[0][0] + cy / 110540, g[0][1] + cx / (111320 * math.cos(math.radians(g[0][0])))
    n = 14
    for i in range(1, n):
        for j in range(1, n):
            p = (min(xs) + (max(xs) - min(xs)) * i / n, min(ys) + (max(ys) - min(ys)) * j / n)
            if point_in_ring(p, r):
                d = edge_d(p)
                if d > bd: best, bd = p, d
    if best is None: return None
    return g[0][0] + best[1] / 110540, g[0][1] + best[0] / (111320 * math.cos(math.radians(g[0][0])))

def feature_point(x, c):
    """Representative answer point: node coords, a point well inside the (largest) polygon, else mid-length of the line."""
    if "lat" in x: return {"lat": x["lat"], "lon": x["lon"]}
    rings = rings_of(x)
    g = rings[0] if rings else []
    if len(g) >= 2:
        if is_area(g, c):
            ip = interior_point(g)
            if ip: return {"lat": ip[0], "lon": ip[1]}
        proj = local_m(*g[0]); r = [proj(*p) for p in g]
        L = [math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(r, r[1:])]; half = sum(L) / 2
        for (a, b), l, (ga, gb) in zip(zip(r, r[1:]), L, zip(g, g[1:])):
            if half <= l and l > 0:
                f = half / l; return {"lat": ga[0] + (gb[0] - ga[0]) * f, "lon": ga[1] + (gb[1] - ga[1]) * f}
            half -= l
    c0 = x.get("center")
    if c0: return c0
    b = x.get("bounds")
    return {"lat": (b["minlat"] + b["maxlat"]) / 2, "lon": (b["minlon"] + b["maxlon"]) / 2} if b else None

# ---------------------------------------------------------------- answer obfuscation (anti-peek, not security)
def xor_pack(obj, date):
    raw = json.dumps(obj, separators=(",", ":")).encode()
    key = f"analyst-eye:{date}".encode()
    return base64.b64encode(bytes(b ^ key[i % len(key)] for i, b in enumerate(raw))).decode()

# ---------------------------------------------------------------- build one day
def in_bbox(lat, lon):
    s, w, n, e = S["region"]["bbox"]; return s <= lat <= n and w <= lon <= e

def load_history():
    p = HIST
    return json.load(open(p)) if os.path.exists(p) else {"used": {}, "days": {}}

def save_history(h):
    json.dump(h, open(HIST, "w"), indent=1, sort_keys=True)

def day_number(date):
    return (date - dt.date.fromisoformat(S["launch_date"])).days + 1

WIDE_COOLDOWN_DAYS = 45
def build_pool(data, hist, ref_date=None):
    """Eligible candidates by category (applies size/tag filters, manual rejects and history dedupe)."""
    used = hist["used"]
    if ref_date is None:
        ds_ = sorted(hist.get("days", {})); ref_date = dt.date.fromisoformat(ds_[-1]) if ds_ else central_today()
    names_used = {v.get("key") for v in used.values()}
    pool = {}
    for x in data["cands"]:
        t = x.get("tags", {}); c = cat_of(t)
        if not c or x.get("_alt_only"): continue
        oid = f"{x['type']}/{x['id']}"
        wide_x = str(x["id"]).startswith("wide:")
        if wide_x:   # catalog targets are few: reusable after WIDE_COOLDOWN_DAYS (the photo framing is re-rolled each time)
            u0 = used.get(oid)
            if u0 and (not u0.get("date") or (ref_date - dt.date.fromisoformat(u0["date"])).days < WIDE_COOLDOWN_DAYS): continue
            if oid in BL.get("osm_ids", []): continue
        elif oid in used or oid in BL.get("osm_ids", []): continue   # manual rejects
        if re.search(BL["name_regex"], " ".join([t.get("name", ""), t.get("operator", "")])): continue
        if t.get("access") in ("private", "military", "no"): continue
        if c == "runway" and (t.get("surface") in ("grass", "dirt", "unpaved") or "water" in t.get("surface", "")): continue
        if c == "storage_tank" and t.get("content") in ("gas", "fuel", "oil", "lpg"): pass  # allowed; refineries excluded by area
        size_m = extent_m(x)
        if c == "pier" and size_m < 60 and not t.get("name"): continue        # skip tiny private docks
        if c == "pier" and (t.get("bridge:support") or t.get("pier") == "bridge"): continue   # bridge footings, not a walkable pier
        if c == "solar" and t.get("power") != "plant" and size_m < 80: continue  # skip rooftop panels
        if c == "bridge" and size_m < 80: continue                               # tiny culverts
        if c == "cemetery" and size_m < 150: continue
        if c == "wastewater" and size_m < 60: continue                           # a single tagged tank, not the plant                            # small wooded family plots are invisible
        if c == "roundabout" and size_m < 25: continue                           # mini traffic circles
        if c in ("tennis", "pool") and size_m < 20: continue
        if c == "golf" and not 12 <= size_m <= 80: continue                      # real putting greens only
        # fairness: a target whose outline spans most of the photo makes the round trivial
        if c not in ("runway", "pier", "lighthouse", "water_tower") and size_m > 0.7 * SIZE * x.get("_gsd", CATS[c]["gsd"]): continue
        if c in ("storage_tank",) and x["type"] == "way" and size_m < 12: continue
        if c in AREA_CATS and x["type"] == "node": continue                        # a point can't mark a footprint
        if x["type"] == "relation" and not rings_of(x): continue                 # no usable outline: can't score fairly
        cen = feature_point(x, c)
        if not cen: continue
        if c in PLANT_SCREEN:
            okp, _whyp = substation_clear_of_plants(data, x, cen)
            if not okp: continue   # fail safe: reject when the industrial check can't run
        k = f"{c}:{t.get('name','').lower()}" if t.get("name") and not wide_x else None   # catalog names (an airport, a park) repeat by design
        if k and k in names_used: continue
        pool.setdefault(c, []).append((x, cen, k))
        if c == "field" and t.get("sport") == "american_football":   # also a decoy-round football target
            kf = f"football_field:{t.get('name','').lower()}" if t.get("name") else None
            if not (kf and kf in names_used): pool.setdefault("football_field", []).append((x, cen, kf))
    for c in pool: pool[c].sort(key=lambda z: (z[0]["type"], z[0]["id"]))
    return pool, names_used, used

WIDE_PER_DAY = 2
WIDE_BONUS = 0.45
def safe_make_round(ds, idx, c, cfg, x, cen, shapes, rng, *a, **kw):
    """make_round, except that an unexpected error on a catalog ("wide") candidate only skips that candidate."""
    if not cfg.get("wide"): return make_round(ds, idx, c, cfg, x, cen, shapes, rng, *a, **kw)
    try: return make_round(ds, idx, c, cfg, x, cen, shapes, rng, *a, **kw)
    except BudgetExceeded:
        raise
    except Exception as ex:
        log(f"    skip {c} {x.get('id')}: {type(ex).__name__}: {ex}"); return None

def build_day(date, data, shapes, hist, attempt=0):
    ds = date.isoformat()
    seed = f"analyst-eye/{ds}" if attempt == 0 else f"analyst-eye/{ds}#{attempt}"   # attempt 0 keeps the original seed
    rng = random.Random(int(hashlib.sha256(seed.encode()).hexdigest(), 16))
    pool, names_used, used = build_pool(data, hist, date); cats = sorted(pool)
    log(f"[{ds}] pool: " + ", ".join(f"{c}={len(pool[c])}" for c in cats))
    # Ramp: rounds 1-2 easy, 3-4 medium, 5 hard (TIERS on the 0-100 difficulty score).
    # One round per type per day; each type at most max_per_week times in any 7 days (previous 6 days counted).
    # If a tier can't be filled: widen the band, then relax the weekly cap (Hard one step further); give up (day fails) after that.
    cap0 = S.get("max_per_week", 2)
    recent = {}
    for i in range(1, 7):
        for c0 in hist["days"].get((date - dt.timedelta(days=i)).isoformat(), []): recent[c0] = recent.get(c0, 0) + 1
    rounds, chosen = [], set()
    center = {"easy": 0.0, "medium": 0.5, "hard": 1.0}
    for si, tier in enumerate(SLOTS):
        lo, hi = TIERS[tier]; got = None; view = VIEW.get(tier, 1.0)
        dmode = ("attach" if si in ATTACH_EASY else None) if tier == "easy" else ("need" if si in NEED_DECOY else "attach")
        if dmode == "need":   # first Medium and the Hard round: try a decoy round first, fall back to a normal one
            got = decoy_round(ds, len(rounds) + 1, pool, recent, chosen, cap0, lo, hi, shapes, rng, data, used, names_used, view)
        stages = ((cap0, 0), (cap0, 5), (cap0 + 1, 5), (cap0 + 1, 10))
        if tier == "hard": stages += ((cap0 + 2, 10),)   # last resort: the few Hard-capable types can saturate the weekly cap
        for cap, widen in (() if got else stages):
            band = (max(0, lo - widen), min(100, hi + widen))
            ok_cats = [c for c in cats if recent.get(c, 0) < cap and not fam_clash(c, chosen) and not CATS[c].get("decoy_only")]
            rng.shuffle(ok_cats)   # likely types first (by prior), random within
            nwide = sum(1 for c0 in chosen if CATS[c0].get("wide"))
            def wide_bias(c):   # aim for ~2 "wide" (landform / aircraft / vehicle / other) rounds a day, never more than 3
                if not CATS[c].get("wide"): return 0.0
                return -WIDE_BONUS if nwide < WIDE_PER_DAY else (WIDE_BONUS if nwide >= WIDE_PER_DAY + 1 else 0.0)
            ok_cats.sort(key=lambda c: abs((CATS[c]["diff"] - 1) / 2 - center[tier]) + rng.random() * 0.6 + wide_bias(c))
            for c in ok_cats:
                cand_list = pool[c][:]; rng.shuffle(cand_list)
                if tier != "hard":   # prefer smaller / partial instances (noisy, so it's not always the smallest)
                    cand_list.sort(key=lambda t: (extent_m(t[0]) or NODE_SIZE_M.get(c, 20)) * rng.uniform(0.6, 1.4))
                fetch0, t_cat = FETCHES[0], time.time()
                for x, cen, k in cand_list[:40]:
                    check_budget()
                    if FETCHES[0] - fetch0 >= CAT_MAX_FETCHES or time.time() - t_cat >= CAT_TIME_S:
                        log(f"    {c}: category search cap ({FETCHES[0] - fetch0} photos, {time.time() - t_cat:.0f}s); trying another category")
                        break
                    r = safe_make_round(ds, len(rounds) + 1, c, CATS[c], x, cen, shapes, rng, data, band, decoy=dmode and "attach", view=view)
                    if r:
                        got = r; used[f"{x['type']}/{x['id']}"] = {"date": ds, "key": k, "cat": c}
                        if k: names_used.add(k)
                        break
                if got: break
            if got: break
            log(f"  {tier}: nothing in {band} with weekly cap {cap}; widening")
        if not got: raise RuntimeError(f"could not fill a {tier} round for {ds}")
        got["_slot"] = len(rounds); got["tier"] = tier; rounds.append(got); chosen.add(got["category"])   # slot tier wins if the band was widened
        log(f"  {tier}: {got['category']} difficulty {got['dscore']}")
    if len(rounds) < S["rounds_per_day"]:
        raise RuntimeError(f"only {len(rounds)} rounds for {ds}")
    rounds.sort(key=lambda r: (r["_slot"] // 2 if r["_slot"] < 4 else 2, r["dscore"]))   # tiers in order, easier first within a tier
    m = min(range(3), key=lambda i: rounds[i]["dscore"])   # widened bands can overlap: Round 1 is always the easiest of rounds 1-3
    if m: rounds[0], rounds[m] = rounds[m], rounds[0]
    for i, r in enumerate(rounds, 1):
        old = r["image"]; new = f"img/{ds}-{i}.jpg"
        os.replace(os.path.join(PUZ, old), os.path.join(PUZ, new))
        r["image"] = new; r["round"] = i; r.pop("_tie"); r.pop("_slot", None)
    region = S["region"]["name"]
    if any(not in_bbox(r["secret_plain"]["lat"], r["secret_plain"]["lon"]) for r in rounds): region = "United States"   # a wide-type round elsewhere
    puzzle = {"date": ds, "number": day_number(date), "region": region, "size": SIZE,
              "rounds": [{k: v for k, v in r.items() if k != "secret_plain"} for r in rounds],
              "attribution": "Imagery: USDA NAIP via USGS The National Map (public domain). Targets: © OpenStreetMap contributors, ODbL.",
              "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
    for r, rr in zip(puzzle["rounds"], rounds): r["secret"] = xor_pack(rr["secret_plain"], ds)
    with open(os.path.join(PUZ, f"{ds}.json"), "w") as f: json.dump(puzzle, f, indent=1)
    with open(os.path.join(PUZ, f"{ds}.js"), "w") as f:
        f.write("(window.AE_PUZZLES=window.AE_PUZZLES||{})[%s]=%s;\n" % (json.dumps(ds), json.dumps(puzzle, separators=(",", ":"))))
    hist["days"][ds] = [r["category"] for r in rounds]
    log(f"[{ds}] OK: " + ", ".join(r["category"] for r in rounds))
    return puzzle

NEED_DECOY = {2, 4}   # slot indexes: first Medium round and the Hard round
ATTACH_EASY = {1}     # slot 2 (the harder Easy) also marks look-alikes that happen to be in frame; slot 1 stays plain so Round 1 is the easiest

def decoy_round(ds, idx, pool, recent, chosen, cap0, lo, hi, shapes, rng, data, used, names_used, view=1.0):
    """Try to build a 'find the X, not the look-alike' round. -> round dict or None (caller falls back)."""
    if not data: return None
    stop_at = FETCHES[0] + S.get("decoy_photo_budget", 14)   # photos this search may fetch: keeps the nightly run fast
    for cap, widen in ((cap0, 0), (cap0, 10), (cap0 + 1, 10)):
        band = (max(0, lo - widen), min(100, hi + widen))
        cats = [c for c in DECOYS if c in pool and recent.get(c, 0) < cap and not fam_clash(c, chosen)]
        rng.shuffle(cats)
        for c in cats:
            cand = []
            for x, cen, k in pool[c]:
                near = decoy_near(data, c, x, cen)
                if near: cand.append((x, cen, k, near))
            rng.shuffle(cand)
            fetch0, t_cat = FETCHES[0], time.time()
            for x, cen, k, near in cand[:25]:
                check_budget()
                if FETCHES[0] >= stop_at: log("  decoy photo budget used up; normal round instead"); return None
                if FETCHES[0] - fetch0 >= CAT_MAX_FETCHES or time.time() - t_cat >= CAT_TIME_S:
                    log(f"    {c}: decoy category search cap; trying another category")
                    break
                r = safe_make_round(ds, idx, c, CATS[c], x, cen, shapes, rng, data, band, decoy="need", near=near, view=view)
                if r:
                    used[f"{x['type']}/{x['id']}"] = {"date": ds, "key": k, "cat": c}
                    if k: names_used.add(k)
                    log(f"  decoy round: {c} vs {r['secret_plain']['decoys'][0]['cls']} ({len(r['secret_plain']['decoys'])} decoys)")
                    return r
        log(f"  no decoy round in {band} with weekly cap {cap}")
    return None

_BYCAT = {}
def same_type(data, c):
    if not _BYCAT:
        for y in data["cands"]:
            cc = cat_of(y.get("tags", {}))
            if cc: _BYCAT.setdefault(cc, []).append(y)
            if cc == "field" and y.get("tags", {}).get("sport") == "american_football": _BYCAT.setdefault("football_field", []).append(y)
    return _BYCAT.get(c, [])

_DBY = {}
def decoy_feats(data, dc):
    if not _DBY:
        _DBY["_"] = []
        for y in data.get("dcands", []) + data["cands"]:
            cc = dclass_of(y.get("tags", {}))
            if cc and (y.get("type"), y.get("id")) not in _DBY.setdefault("_ids_" + cc, set()):
                _DBY["_ids_" + cc].add((y.get("type"), y.get("id"))); _DBY.setdefault(cc, []).append(y)
    return _DBY.get(dc, [])

def decoy_near(data, c, x, cen):
    """-> [(decoy class, feature, point, clue)] for the look-alike classes of c within their max distance of the target."""
    out = []
    if not data or c not in DECOYS: return out
    proj = local_m(cen["lat"], cen["lon"])
    for dc, maxd, clue in DECOYS[c]:
        for y in decoy_feats(data, dc):
            if y.get("type") == x.get("type") and y.get("id") == x.get("id"): continue
            pt = feature_point(y, dc)
            if not pt: continue
            d = math.hypot(*proj(pt["lat"], pt["lon"]))
            if 8 < d < maxd: out.append((d, dc, y, pt, clue))
    out.sort(key=lambda z: z[0])
    return [z[1:] for z in out]

def target_shapes(x, c, px, gsd, data=None):
    """Answer geometry in photo pixels -> (geom, gtype, parts). geom: the main outline (largest outer ring / the line).
    parts: other pieces that count too: further outer rings of a multipolygon and, for marinas, the docks (OSM piers)
    touching the marina outline, since the boat slips are the giveaway and mappers often draw the marina on land."""
    rings = rings_of(x)
    if not rings or len(rings[0]) < 2: return [], "point", []
    main = rings[0]; geom = [px(*q) for q in main]; gtype = "polygon" if is_area(main, c) else "line"
    parts = [{"geom": [px(*q) for q in r], "gtype": "polygon" if is_area(r, c) else "line", "halfwidth_px": 0}
             for r in rings[1:] if len(r) > 1]
    if c == "marina" and data and gtype == "polygon":
        near = 25 / gsd; hw = 4 / gsd
        for y in same_type(data, "pier"):
            ry = rings_of(y)
            if not ry: continue
            g = [px(*q) for q in ry[0]]
            if not any(-20 <= u <= SIZE + 20 and -20 <= v <= SIZE + 20 for u, v in g): continue
            if min(dist_to(v, geom[0], geom, "polygon") for v in g) > near: continue
            closed = len(g) > 3 and ry[0][0] == ry[0][-1]
            parts.append({"geom": g, "gtype": "polygon" if closed else "line", "halfwidth_px": 0 if closed else round(hw, 1)})
            if len(parts) >= 40: break
    return geom, gtype, parts

def dock_point(geom, parts):
    """Marinas: put the answer marker on the docks (middle of the longest dock inside the marina outline), not on
    whatever land the outline's centre falls on. -> [x, y] or None"""
    best, bl = None, 0
    for q in parts:
        g = q["geom"]
        if q["gtype"] != "line" or len(g) < 2: continue
        L = sum(math.dist(a, b) for a, b in zip(g, g[1:]))
        half = L / 2
        for a, b in zip(g, g[1:]):
            l = math.dist(a, b)
            if half <= l and l > 0:
                m = [round(a[0] + (b[0] - a[0]) * half / l, 1), round(a[1] + (b[1] - a[1]) * half / l, 1)]; break
            half -= l
        else: continue
        if L > bl and 24 <= m[0] <= SIZE - 24 and 24 <= m[1] <= SIZE - 24 and dist_to(m, geom[0], geom, "polygon") <= 20: best, bl = m, L
    return best

def dist_target(p, t, hw=0):
    """Distance (px) from p to a scoring target dict {answer, geom, gtype, parts?}; 0 inside any of its polygons."""
    d = dist_to(p, t["answer"], t.get("geom") or [], t.get("gtype", "point"), hw)
    for q in t.get("parts") or []:
        if d == 0: break
        d = min(d, dist_to(p, t["answer"], q["geom"], q["gtype"], q.get("halfwidth_px", 0)))
    return d

def dist_to(p, ans, geom, gtype, hw=0):
    d = math.dist(p, ans)
    if gtype == "polygon" and len(geom) > 2 and point_in_ring(tuple(p), geom): return 0.0
    if len(geom) > 1:
        m = min(seg_dist(p, a, b) for a, b in zip(geom, geom[1:]))
        if gtype == "line": m = max(0.0, m - hw)
        d = min(d, m)
    return d

YARD_MIN = 20.0   # yard-line periodicity score a football field must reach (calibrated on 14 football + 5 soccer chips: soccer 0-12, clear yard lines 14-1500)
YARD_MAX_SOCCER = 8.0   # a "soccer" decoy above this may really be a striped football field: drop it
def yardlines(img, geom, gsd):
    """Are football yard lines (white stripes every 5 yd = 4.57 m) visible? Ratio of profile power at that
    spatial period vs. nearby periods along the field's long axis. ~1 = no stripes; >3 = clearly striped."""
    import numpy as np
    P = [tuple(q) for q in geom]
    if len(P) > 1 and P[0] == P[-1]: P = P[:-1]
    if len(P) < 4: return 0.0
    P = np.array(P, float); c = P.mean(0)
    _, _, Vt = np.linalg.svd(P - c); ax, ay = Vt[0], Vt[1]
    pu, pv = (P - c) @ ax, (P - c) @ ay; L, Wd = pu.max() - pu.min(), pv.max() - pv.min()
    if L * gsd < 60 or Wd * gsd < 25: return 0.0
    G = np.asarray(img.convert("L"), dtype=np.float32)
    us = np.arange(pu.min() + 0.1 * L, pu.max() - 0.1 * L, 0.5); vs = np.linspace(pv.min() + 0.2 * Wd, pv.max() - 0.2 * Wd, 25)
    X = c[0] + us[:, None] * ax[0] + vs[None, :] * ay[0]; Y = c[1] + us[:, None] * ax[1] + vs[None, :] * ay[1]
    ok = (X >= 0) & (X < SIZE - 1) & (Y >= 0) & (Y < SIZE - 1)
    if ok.mean() < 0.9: return 0.0
    X = np.clip(X, 0, SIZE - 1.001); Y = np.clip(Y, 0, SIZE - 1.001); x0 = X.astype(int); y0 = Y.astype(int); fx = X - x0; fy = Y - y0
    v = (G[y0, x0] * (1 - fx) * (1 - fy) + G[y0, x0 + 1] * fx * (1 - fy) + G[y0 + 1, x0] * (1 - fx) * fy + G[y0 + 1, x0 + 1] * fx * fy)
    prof = v.mean(1); k = 31
    prof = prof - np.convolve(prof, np.ones(k) / k, mode="same"); prof = prof[k:-k]
    if len(prof) < 64: return 0.0
    prof = prof * np.hanning(len(prof))
    pw = np.abs(np.fft.rfft(prof)) ** 2; f = np.fft.rfftfreq(len(prof), d=0.5)   # cycles per px
    per = 4.572 / gsd; band = (f > 1 / (per * 1.12)) & (f < 1 / (per * 0.88))
    ref = (f > 1 / 25) & (f < 1 / 3) & ~band
    if not band.any() or not ref.any(): return 0.0
    return round(float(pw[band].max() / (np.median(pw[ref]) + 1e-6)), 2)

# Things a player can't be expected to tell apart from the asked type at ~0.6 m, so they count as correct too.
# "Sports field" means any big grass pitch: a baseball diamond is a sports field. A softball field counts for
# "baseball" unless the round is a decoy round built to teach the difference (then it's the decoy).
ACCEPT_ALSO = {"field": [("cand", "baseball"), ("dcls", "softball"), ("dcls", "pitch_other")],
               "baseball": [("dcls", "softball")]}

def alternates(data, c, x, px, gsd=0.6, also=True):
    """Other OSM features of the same type (or an accepted look-alike type) visible in the chip -> also correct."""
    out = []; feats = [(y, c) for y in same_type(data, c)]
    if also:
        for src, cc in ACCEPT_ALSO.get(c, []):
            feats += [(y, cc) for y in (same_type(data, cc) if src == "cand" else decoy_feats(data, cc))]
    seen = set()
    for y, cc in feats:
        if (y["type"], y["id"]) == (x["type"], x["id"]) or (y["type"], y["id"]) in seen: continue
        seen.add((y["type"], y["id"]))
        if cc != c and DCLS.get(cc, {}).get("size") and extent_m(y) and extent_m(y) < 50: continue   # small pitches aren't "fields"
        pt = feature_point(y, cc)
        if not pt: continue
        a = px(pt["lat"], pt["lon"])
        if not (-SIZE <= a[0] <= 2 * SIZE and -SIZE <= a[1] <= 2 * SIZE): continue   # nowhere near the frame: skip the geometry work
        geom, gtype, parts = target_shapes(y, c, px, gsd, data)
        pts = geom or [a]
        if not any(-8 <= u <= SIZE + 8 and -8 <= v <= SIZE + 8 for u, v in pts + [a]): continue
        if y["type"] == "relation" and not geom: continue
        alt = {"answer": a, "geom": geom, "gtype": gtype, "name": y.get("tags", {}).get("name")}
        if parts: alt["parts"] = parts
        if cc != c: alt["kind"] = cc
        out.append(alt)
    return out

def ambiguity(ans, alts, gsd, link_m=60):
    """-> (sites, raw): same-type features in frame, with features < link_m apart merged into one site."""
    pts = [ans] + [a["answer"] for a in alts]; parent = list(range(len(pts)))
    def f(i):
        while parent[i] != i: parent[i] = parent[parent[i]]; i = parent[i]
        return i
    for i in range(len(pts)):
        for j in range(i):
            if math.dist(pts[i], pts[j]) * gsd < link_m: parent[f(i)] = f(j)
    return len({f(i) for i in range(len(pts))}), len(alts)

MAX_SITES, MAX_ALTS = 3, 6

# ---------------------------------------------------------------- difficulty model
# Things that look alike from above; other-type features from the same group in frame count as distractors.
LOOKALIKE = [{"baseball", "field", "track", "stadium", "tennis"}, {"storage_tank", "wastewater", "water_tower", "pool"},
             {"pier", "slipway", "marina", "bridge"}, {"substation", "solar"}, {"lighthouse", "water_tower"},
             {"golf", "cemetery"}, {"roundabout", "storage_tank"}]
NODE_SIZE_M = {"water_tower": 14, "lighthouse": 8, "storage_tank": 15, "slipway": 10, "marina": 80,
               "wastewater": 100, "stadium": 120, "solar": 60, "pool": 15}
# Tuned 2026-10-29 (AJ: rounds 1-3 a bit too easy). Was easy 0-29 / medium 30-49 / hard 50-100. The easy floor stops
# near-zero "can't miss it" rounds; the medium floor lifts round 3. Old days keep the dscore they were generated with.
TUNE = S.get("tuning", {})
TIERS = {k: tuple(v) for k, v in TUNE.get("tiers", {"easy": [0, 29], "medium": [30, 49], "hard": [50, 100]}).items()}
VIEW = TUNE.get("view_mult", {})          # tier -> ground-sample-distance multiplier (>1 = wider view, smaller target)
GIANTS = {k: v for k, v in TUNE.get("giants", {}).items() if not k.startswith("_")}   # big obvious types: extra difficulty above a size
def tier_of(d):   # tiers are contiguous; thresholds on the upper edge so a score never falls between them
    return "easy" if d <= TIERS["easy"][1] else "medium" if d <= TIERS["medium"][1] else "hard"
SLOTS = ["easy", "easy", "medium", "medium", "hard"]
W_SIZE, W_ZOOM, W_DISTR, W_VIS, W_PRIOR = .28, .18, .18, .16, .20
W_DECOY = .16          # verified decoys in the photo make a round harder
clamp = lambda v, a=0.0, b=1.0: max(a, min(b, v))
# Subtle types (settings.json "subtlety"): the giveaway is fine texture, not shape or size, so a big footprint
# doesn't make them easy. Each listed type gets +add points, a minimum tier, and texture-blind visibility.
SUBTLE = {k: v for k, v in S.get("subtlety", {}).items() if not k.startswith("_") and isinstance(v, dict)}

def target_size_m(x, c):
    e = extent_m(x)
    return e if e > 0 else NODE_SIZE_M.get(c, 20)

def lookalikes(data, c, px):
    group = set().union(*[g for g in LOOKALIKE if c in g]) - {c}
    n = 0
    for cc in group:
        for y in same_type(data, cc):
            pt = feature_point(y, cc)
            if pt:
                u, v = px(pt["lat"], pt["lon"])
                if 0 <= u <= SIZE and 0 <= v <= SIZE: n += 1
    return n

def pre_difficulty(c, x, gsd, alts, ans, n_look):
    """Difficulty parts that need no imagery. -> dict of 0..1 terms"""
    size = target_size_m(x, c); frac = clamp(size / (SIZE * gsd), 1e-4, 1)
    size_t = clamp((math.log(0.35) - math.log(frac)) / (math.log(0.35) - math.log(0.02)))
    screen_px = size / gsd * 340 / SIZE                      # on a ~340 px phone-sized photo
    zoom_t = clamp((40 - screen_px) / 30)
    distr_t = clamp(n_look / 5)
    sites, _ = ambiguity(ans, alts, gsd)
    bonus = min(0.2, 0.08 * (sites - 1))                     # more accepted targets = easier
    sub = SUBTLE.get(c, {})
    g = GIANTS.get(c); giant = 0.0
    if g and size > g["above_m"]:   # runway / big marina / long bridge: the whole thing is a landmark; ramps to full add at 2x the threshold
        giant = g["add"] * clamp((size - g["above_m"]) / g["above_m"])
    return {"size": size_t, "zoom": zoom_t, "distract": distr_t, "prior": (CATS[c]["diff"] - 1) / 2, "bonus": bonus,
            "subtle": (sub.get("add", 0) + x.get("_diff_add", 0) + giant) / 100, "floor": TIERS[sub["min_tier"]][0] if sub.get("min_tier") in TIERS else 0,
            "size_m": round(size), "screen_px": round(screen_px), "lookalikes": n_look, "sites": sites}

def visibility(img, ans, size_px, texture=True):
    """0 = invisible .. 1 = pops out: target patch vs. its surroundings.
       texture=False (subtle types): only brightness contrast counts. Busy texture there is the faint clue itself
       (headstone dots, tree crowns), not something that jumps out, so it mustn't make the round look easy."""
    g = img.convert("L"); rp = int(clamp(size_px / 2, 6, 60)); x, y = int(ans[0]), int(ans[1])
    box = lambda r: (max(0, x - r), max(0, y - r), min(SIZE, x + r), min(SIZE, y + r))
    inner = ImageStat.Stat(g.crop(box(rp))); outer = ImageStat.Stat(g.crop(box(2 * rp)))
    n_in = (box(rp)[2] - box(rp)[0]) * (box(rp)[3] - box(rp)[1]); n_out = (box(2 * rp)[2] - box(2 * rp)[0]) * (box(2 * rp)[3] - box(2 * rp)[1])
    ring_mean = (outer.mean[0] * n_out - inner.mean[0] * n_in) / max(1, n_out - n_in)
    return clamp(abs(inner.mean[0] - ring_mean) / 40 + (inner.stddev[0] / 60 if texture else 0))

def distinctness(img, ans, geom, gtype, size_px, halfwidth_px=0):
    """How visually distinct the target is from its immediate surroundings (0 = invisible).
    Polygons: colour difference inside vs. a ring around the outline, or a strong edge along the outline.
    Lines: brightness on the line vs. beside it.  Points: patch vs. ring."""
    import numpy as np
    from PIL import ImageDraw, ImageFilter
    a = np.asarray(img.convert("RGB"), dtype=np.float32)
    L = a.mean(axis=2); scene_sd = float(L.std()) or 1.0
    gimg = img.convert("L").filter(ImageFilter.FIND_EDGES); G = np.asarray(gimg, dtype=np.float32); g_mean = float(G.mean()) or 1.0
    def mask_poly(pts, grow=0):
        m = Image.new("L", (SIZE, SIZE), 0); ImageDraw.Draw(m).polygon([tuple(p) for p in pts], fill=255)
        if grow: m = m.filter(ImageFilter.MaxFilter(2 * int(grow) + 1))
        return np.asarray(m) > 0
    if gtype == "polygon" and len(geom) >= 4:
        inside = mask_poly(geom)
        if inside.sum() < 30: return 0.0
        grow = clamp(size_px * 0.25, 4, 20); ring = mask_poly(geom, grow) & ~inside
        if ring.sum() < 30: return 1.0
        col = float(np.linalg.norm(a[inside].mean(axis=0) - a[ring].mean(axis=0))) / scene_sd
        edge_m = Image.new("L", (SIZE, SIZE), 0); ImageDraw.Draw(edge_m).line([tuple(p) for p in geom], fill=255, width=3)
        on = np.asarray(edge_m) > 0
        edge = float(G[on].mean()) / g_mean if on.sum() else 0
        return round(max(col / 0.8, (edge - 1) / 1.5), 2)
    if gtype == "line" and len(geom) >= 2:
        hw = max(2.0, halfwidth_px); off = 3 * hw + 3; on_v, side_v = [], []
        for (x1, y1), (x2, y2) in zip(geom, geom[1:]):
            L_ = math.hypot(x2 - x1, y2 - y1); n = max(1, int(L_ / 4))
            if L_ == 0: continue
            nx, ny = -(y2 - y1) / L_, (x2 - x1) / L_
            for i in range(n + 1):
                x = x1 + (x2 - x1) * i / n; y = y1 + (y2 - y1) * i / n
                for (u, v, lst) in ((x, y, on_v), (x + nx * off, y + ny * off, side_v), (x - nx * off, y - ny * off, side_v)):
                    if 0 <= u < SIZE and 0 <= v < SIZE: lst.append(L[int(v), int(u)])
        if len(on_v) < 5 or len(side_v) < 5: return 0.0
        return round(abs(float(np.mean(on_v)) - float(np.mean(side_v))) / scene_sd / 0.6, 2)
    x, y = int(ans[0]), int(ans[1]); r = int(clamp(size_px / 2, 5, 40))
    yy, xx = np.ogrid[:SIZE, :SIZE]; d2 = (xx - x) ** 2 + (yy - y) ** 2
    inside = d2 <= r * r; ring = (d2 > r * r) & (d2 <= (2.5 * r) ** 2)
    col = float(np.linalg.norm(a[inside].mean(axis=0) - a[ring].mean(axis=0))) / scene_sd
    tex = float(L[inside].std()) / scene_sd
    return round(max(col / 0.8, tex / 0.9), 2)

MIN_DISTINCT = 0.3   # below this the target doesn't stand out from its surroundings (tuned on Oct 19-26)

def combine(parts, vis=None):
    lowvis = 0.5 if vis is None else 1 - vis
    v = (W_SIZE * parts["size"] + W_ZOOM * parts["zoom"] + W_DISTR * parts["distract"] + W_VIS * lowvis
         + W_PRIOR * parts["prior"] + W_DECOY * parts.get("decoy", 0) + parts.get("subtle", 0) - parts["bonus"])
    return max(parts.get("floor", 0), round(100 * clamp(v)))
   # more look-alikes than this in one photo = trivial round -> pick another chip

def make_round(ds, idx, c, cfg, x, cen, shapes, rng, data=None, band=None, decoy=None, near=None, view=1.0):
    """decoy: None (easy rounds), "attach" (mark any verified look-alikes that happen to be in frame) or
       "need" (frame the photo to include a look-alike; fail unless at least one verified decoy is in it)."""
    lat, lon = cen["lat"], cen["lon"]; gsd = x.get("_gsd", cfg["gsd"]); r_m = x.get("_r_m", cfg["r_m"])   # catalog targets set their own scale
    if view != 1.0 and gsd < 2.0 and not x.get("_view"): gsd = round(gsd * view, 2)   # tier view multiplier: wider photo, same scoring radius in metres
    k = 1 / math.cos(math.radians(lat))
    half_merc = SIZE / 2 * gsd * k
    tx, ty = merc(lat, lon)
    if decoy and c in DECOY_TARGET_SIZE and not DECOY_TARGET_SIZE[c][0] <= extent_m(x) <= DECOY_TARGET_SIZE[c][1]:
        if decoy == "need": return None
        decoy = None
    if decoy and near is None: near = decoy_near(data, c, x, cen)
    if decoy == "need" and not near: return None
    fx, fy = rng.uniform(0.18, 0.82), rng.uniform(0.18, 0.82)
    if decoy == "need":   # frame so the target AND one nearby look-alike are comfortably inside the photo
        dX, dY = merc(near[0][2]["lat"], near[0][2]["lon"]); W = 2 * half_merc
        ax_lo, ax_hi = max(0.18, 0.12 - (dX - tx) / W), min(0.82, 0.88 - (dX - tx) / W)
        ay_lo, ay_hi = max(0.18, 0.12 + (dY - ty) / W), min(0.82, 0.88 + (dY - ty) / W)
        if ax_lo > ax_hi or ay_lo > ay_hi: return None
        fx, fy = rng.uniform(ax_lo, ax_hi), rng.uniform(ay_lo, ay_hi)
    xmin = tx - fx * 2 * half_merc; xmax = xmin + 2 * half_merc
    ymax = ty + fy * 2 * half_merc; ymin = ymax - 2 * half_merc
    if x.get("_view"):   # catalog landforms that fill the frame: keep the vetted view so the drawn outline covers what is visible
        vx, vy = merc(x["_view"][0], x["_view"][1]); j = x["_view"][2]
        xmin = vx - half_merc + rng.uniform(-j, j) * 2 * half_merc; xmax = xmin + 2 * half_merc
        ymax = vy + half_merc + rng.uniform(-j, j) * 2 * half_merc; ymin = ymax - 2 * half_merc
    clat, clon = unmerc((xmin + xmax) / 2, (ymin + ymax) / 2)
    if c in PLANT_SCREEN:
        okp, whyp = substation_clear_of_plants(data, x, {"lat": lat, "lon": lon})
        if not okp:
            log(f"    skip {c} {x['type']}/{x['id']}: inside industrial '{whyp}'"); return None
    ok, why = chip_is_clear(shapes, clat, clon, SIZE / 2 * gsd, S["chip_margin_m"])
    if not ok:
        log(f"    skip {c} {x['type']}/{x['id']}: near sensitive '{why}'"); return None
    def px(la, lo):
        X, Y = merc(la, lo)
        return [round((X - xmin) / (xmax - xmin) * SIZE, 1), round((ymax - Y) / (ymax - ymin) * SIZE, 1)]
    ans = px(lat, lon)
    geom, gtype, tparts = target_shapes(x, c, px, gsd, data)
    if c == "marina": ans = dock_point(geom, tparts) or ans
    if c in AREA_CATS and gtype != "polygon":
        log(f"    skip {c} {x['type']}/{x['id']}: no footprint to score"); return None
    if c == "track":   # some OSM tracks are single lane strips: the answer must cover the whole oval
        area = abs(sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(geom, geom[1:] + geom[:1]))) / 2 if geom else 0
        span = max((math.dist(a, b) for a in geom for b in geom), default=0)
        if gtype != "polygon" or not span or area / span * gsd < 25:   # mean width of the shape, metres
            log(f"    skip {c} {x['type']}/{x['id']}: mapped as a lane strip, not the whole oval ({(area / span * gsd) if span else 0:.0f} m wide)"); return None
    if c == "marina" and not any(q["gtype"] == "line" for q in tparts):   # outline drawn on the shore office/lot only
        log(f"    skip {c} {x['type']}/{x['id']}: no mapped docks at the marina"); return None
    # same-type features + accepted look-alikes; in decoy rounds the look-alike class is the decoy, not an answer
    alts = alternates(data, c, x, px, gsd, also=not decoy) if data else []
    sites, raw = ambiguity(ans, alts, gsd)   # look-alikes that count make the round easy too: same caps
    if sites > MAX_SITES or raw > MAX_ALTS:
        log(f"    skip {c} {x['type']}/{x['id']}: {raw} look-alikes in frame ({sites} sites)"); return None
    parts = pre_difficulty(c, x, gsd, alts, ans, lookalikes(data, c, px) if data else 0)
    dgeo = []   # look-alikes that pass the geometry checks (in frame, plausible size, clearly apart from targets)
    if decoy:
        R_t = r_m / gsd; hw_t = cfg.get("halfwidth_m", 0) / gsd
        scoring = [{"answer": ans, "geom": geom, "gtype": gtype, "parts": tparts}] + alts
        for dc, y, pt, clue in near:
            if len(dgeo) >= MAX_DECOYS: break
            dcfg = DCLS[dc]; a = px(pt["lat"], pt["lon"])
            if not (24 <= a[0] <= SIZE - 24 and 24 <= a[1] <= SIZE - 24): continue
            ext = extent_m(y); lo_m, hi_m = dcfg.get("size", (0, 1e9))
            if ext and not lo_m <= ext <= hi_m: continue   # implausible size for that class: probably mis-tagged
            dg, dgt = [], "point"
            if y["type"] == "way" and y.get("geometry"):
                dg = [px(q["lat"], q["lon"]) for q in y["geometry"] if q]
                dgt = "polygon" if len(dg) > 3 and y["geometry"][0] == y["geometry"][-1] and dc != "taxiway" else "line"
            dr = dcfg["r_m"] / gsd; dhw = dcfg.get("halfwidth_m", 0) / gsd
            # a decoy must be clearly separate from every scoring feature, both ways round
            if any(dist_to(st["answer"], a, dg, dgt, dhw) <= dr + 4 or dist_target(a, st, hw_t) <= R_t for st in scoring): continue
            if any(math.dist(a, d0["answer"]) < 10 for d0 in dgeo): continue
            dgeo.append({"answer": a, "geom": dg, "gtype": dgt, "halfwidth_px": round(dhw, 1), "r": round(dr, 1),
                         "cls": dc, "label": dcfg["one"], "clue": clue, "_size_px": (ext or 20) / gsd})
        if decoy == "need" and not dgeo: return None
    parts["decoy"] = min(1.0, len(dgeo) / 2)
    if band:   # cheap pre-check: visibility can move the score by at most +/- W_VIS*50
        lo_s, hi_s = combine({**parts, "decoy": 0.0}, 1.0), combine(parts, 0.0)
        if hi_s < band[0] or lo_s > band[1]: return None
    try:
        img = naip_chip(xmin, ymin, xmax, ymax)
    except BudgetExceeded:
        raise
    except Exception as e:
        log(f"    skip {c}: imagery error {e}"); return None
    ok, why = quality_ok(img, int(ans[0]), int(ans[1]), c)
    if not ok:
        log(f"    skip {c} {x['type']}/{x['id']}: QC {why}"); return None
    dist_v = distinctness(img, ans, geom, gtype, parts["size_m"] / gsd, cfg.get("halfwidth_m", 0) / gsd)
    if dist_v < MIN_DISTINCT:
        log(f"    skip {c} {x['type']}/{x['id']}: target not visually distinct ({dist_v})"); return None
    if c == "football_field":   # markings must be verifiably visible, or it's just a "sports field"
        yl = yardlines(img, geom, gsd)
        if yl < YARD_MIN:
            log(f"    skip {c} {x['type']}/{x['id']}: yard lines not visible ({yl})"); return None
    decs = []
    if decoy:
        for d0 in dgeo:
            dv = distinctness(img, d0["answer"], d0["geom"], d0["gtype"], d0.pop("_size_px"), d0["halfwidth_px"])
            if dv < MIN_DISTINCT: continue   # same visibility bar as targets: decoys must be real look-alikes
            if d0["cls"] == "soccer" and yardlines(img, d0["geom"], gsd) >= YARD_MAX_SOCCER: continue   # striped = probably football
            decs.append(d0)
        if decoy == "need" and not decs:
            log(f"    skip {c} {x['type']}/{x['id']}: no verified decoy in frame"); return None
    parts["decoy"] = min(1.0, len(decs) / 2)
    vis = visibility(img, ans, parts["size_m"] / gsd, texture=c not in SUBTLE)
    dscore = combine(parts, vis)
    if band and not band[0] <= dscore <= band[1]:
        log(f"    skip {c} {x['type']}/{x['id']}: difficulty {dscore} outside {band}"); return None
    meta = naip_meta(lat, lon)
    t = x.get("tags", {})
    base = template_note(c, t, rng, meta)
    note = grok_note(c, t, base, meta) or base
    tmp = f"img/_tmp-{ds}-{idx}.jpg"
    os.makedirs(IMG, exist_ok=True)
    img.save(os.path.join(PUZ, tmp), quality=S["jpeg_quality"], optimize=True, progressive=True)
    r_px = round(r_m / gsd, 1)
    hint = make_hint(ans, rng)
    secret = {"answer": ans, "geom": geom, "gtype": gtype, **({"parts": tparts} if tparts else {}),
              "halfwidth_px": round(cfg.get("halfwidth_m", 0) / gsd, 1), "hint": hint,
              "name": t.get("name"), "lat": round(lat, 5), "lon": round(lon, 5),
              "osm": x.get("_url") or f"https://www.openstreetmap.org/{x['type']}/{x['id']}", "note": note,
              "naip": meta, "alts": alts, "decoys": decs,
              "chip_merc": [round(v, 2) for v in (xmin, ymin, xmax, ymax)]}
    many = []
    for d0 in decs:
        if DCLS[d0["cls"]]["many"] not in many: many.append(DCLS[d0["cls"]]["many"])
    extra = {"caution": f"Careful: {' or '.join(many)} don't count."} if decs else {}
    return {"round": idx, "category": c, "label": cfg["label"], "task": cfg["task"], "image": tmp, **extra,
            "gsd_m": gsd, "radius_px": r_px, "difficulty": cfg["diff"],
            "dscore": dscore, "tier": tier_of(dscore),
            "dparts": {**{k: (round(v, 2) if isinstance(v, float) else v) for k, v in parts.items()}, "visibility": round(vis, 2), "distinct": dist_v, "decoys": len(decs)},
            "imagery_date": (meta or {}).get("acquired"), "secret_plain": secret, "_tie": rng.random()}

def replace_round(spec, data, shapes, hist, any_type=False):
    """--replace 2026-10-21:3 -> swap one round for another feature of the same type and tier (keeps the rest of the day).
       --any: any type not already in that day and under the weekly cap in the surrounding +/-6 days."""
    ds, n = spec.split(":"); n = int(n); date = dt.date.fromisoformat(ds)
    P = json.load(open(os.path.join(PUZ, f"{ds}.json"))); old = P["rounds"][n - 1]; c0 = old["category"]
    rng = random.Random(f"replace/{ds}/{n}/{len(hist['used'])}")
    pool, names_used, used = build_pool(data, hist)
    if any_type:
        near = {}
        for i in range(-6, 7):
            if i == 0: continue
            for cc in hist["days"].get((date + dt.timedelta(days=i)).isoformat(), []): near[cc] = near.get(cc, 0) + 1
        today_cats = {r["category"] for j, r in enumerate(P["rounds"]) if j != n - 1}
        cats = [cc for cc in pool if not fam_clash(cc, today_cats) and not CATS[cc].get("decoy_only")
                and near.get(cc, 0) < S.get("max_per_week", 2)]
        rng.shuffle(cats)
    else:
        cats = [c0] if c0 in CATS else []
    tier = old.get("tier"); band = TIERS.get(tier)
    def src(cc):   # same-type replacement of a decoy round: only candidates that have a look-alike nearby
        L = pool.get(cc, [])
        if not any_type and old.get("caution") and tier != "easy": L = [z for z in L if decoy_near(data, cc, z[0], z[1])]
        return rng.sample(L, min(25, len(L)))
    cand = [(cc, x, cen, k) for cc in cats for (x, cen, k) in src(cc)]
    if any_type: cand.sort(key=lambda z: abs((CATS[z[0]]["diff"] - 1) / 2 - {"easy": 0, "medium": .5, "hard": 1}.get(tier, .5)) + rng.random() * .6)
    for c, x, cen, k in cand:
        dm = None if tier == "easy" else ("need" if old.get("caution") and c == c0 else "attach")
        r = make_round(ds, n, c, CATS[c], x, cen, shapes, rng, data, band, decoy=dm)
        if not r: continue
        r["tier"] = tier or r["tier"]
        os.replace(os.path.join(PUZ, r["image"]), os.path.join(PUZ, old["image"]))
        r["image"] = old["image"]; r["round"] = n; r.pop("_tie"); r.pop("_slot", None); sp = r.pop("secret_plain")
        r["secret"] = xor_pack(sp, ds); P["rounds"][n - 1] = r
        used[f"{x['type']}/{x['id']}"] = {"date": ds, "key": k, "cat": c}
        with open(os.path.join(PUZ, f"{ds}.json"), "w") as f: json.dump(P, f, indent=1)
        with open(os.path.join(PUZ, f"{ds}.js"), "w") as f:
            f.write("(window.AE_PUZZLES=window.AE_PUZZLES||{})[%s]=%s;\n" % (json.dumps(ds), json.dumps(P, separators=(",", ":"))))
        days = hist["days"].get(ds)
        if days and len(days) >= n: days[n - 1] = c
        log(f"[{ds}] round {n} ({c0}) replaced with {c} {x['type']}/{x['id']} difficulty {r['dscore']}"); return
    raise RuntimeError(f"no replacement found for {spec}")

def make_hint(ans, rng):
    hr = round(SIZE * 0.2); ang = rng.uniform(0, 2 * math.pi); off = rng.uniform(0.15, 0.6) * hr
    return [round(min(SIZE - hr * 0.5, max(hr * 0.5, ans[0] + off * math.cos(ang)))),
            round(min(SIZE - hr * 0.5, max(hr * 0.5, ans[1] + off * math.sin(ang)))), hr]

def find_feature(data, tp, oid):
    for y in data["cands"] + data.get("dcands", []):
        if y["type"] == tp and y["id"] == oid: return y
    # not in this cache (built from another night's fetch): rebuild it from the OSM API
    me, nodes, ways = osm_full(tp, oid)
    y = {"type": tp, "id": oid, "tags": me.get("tags", {})}
    if tp == "node": y.update(lat=me["lat"], lon=me["lon"])
    elif tp == "way": y["geometry"] = [{"lat": nodes[n][0], "lon": nodes[n][1]} for n in me["nodes"] if n in nodes]
    return y

def refresh_day(ds, data):
    """Re-derive every round's answer geometry for an existing day, keeping its photos, order and notes:
    answer point, footprint (relations included), extra parts, accepted same-type / look-alike features, hint.
    Decoys that now overlap an accepted feature are dropped."""
    P = json.load(open(os.path.join(PUZ, f"{ds}.json")))
    key = f"analyst-eye:{ds}".encode()
    for r in P["rounds"]:
        sp = json.loads(bytes(b ^ key[i % len(key)] for i, b in enumerate(base64.b64decode(r["secret"]))))
        c = {"soccer": "field", "football": "field"}.get(r["category"], r["category"]); r["category"] = c
        if c not in CATS: log(f"[{ds}] round {r['round']}: retired type {c}, replace it"); continue
        cfg = CATS[c]; gsd = r["gsd_m"]
        if "chip_merc" in sp: xmin, ymin, xmax, ymax = sp["chip_merc"]
        else:   # rebuild the footprint from the answer pixel (lat/lon stored to 1e-5 deg, < 1 px error)
            k = 1 / math.cos(math.radians(sp["lat"])); span = SIZE * gsd * k; X, Y = merc(sp["lat"], sp["lon"])
            xmin = X - sp["answer"][0] / SIZE * span; xmax = xmin + span; ymax = Y + sp["answer"][1] / SIZE * span; ymin = ymax - span
            sp["chip_merc"] = [round(v, 2) for v in (xmin, ymin, xmax, ymax)]
        def px(la, lo, xmin=xmin, xmax=xmax, ymin=ymin, ymax=ymax):
            X, Y = merc(la, lo); return [round((X - xmin) / (xmax - xmin) * SIZE, 1), round((ymax - Y) / (ymax - ymin) * SIZE, 1)]
        tp, tid = sp["osm"].rsplit("/", 2)[-2:]; x = find_feature(data, tp, int(tid))
        cen = feature_point(x, c); old = sp["answer"]
        geom, gtype, parts = target_shapes(x, c, px, gsd, data)
        sp["answer"] = (c == "marina" and dock_point(geom, parts)) or px(cen["lat"], cen["lon"]); sp["lat"] = round(cen["lat"], 5); sp["lon"] = round(cen["lon"], 5)
        sp["geom"], sp["gtype"] = geom, gtype
        if parts: sp["parts"] = parts
        else: sp.pop("parts", None)
        sp["alts"] = alternates(data, c, x, px, gsd, also=not sp.get("decoys"))
        if math.dist(old, sp["answer"]) > 3 or not (sp["hint"][0] - sp["hint"][2] <= sp["answer"][0] <= sp["hint"][0] + sp["hint"][2]
                                                    and sp["hint"][1] - sp["hint"][2] <= sp["answer"][1] <= sp["hint"][1] + sp["hint"][2]):
            sp["hint"] = make_hint(sp["answer"], random.Random(f"hint/{ds}/{r['round']}"))
        R_t = cfg["r_m"] / gsd; hw_t = sp.get("halfwidth_px", 0)   # (refresh_day only handles the original types)
        scoring = [sp] + sp["alts"]
        keep = [d0 for d0 in sp.get("decoys") or [] if not any(dist_target(d0["answer"], st, hw_t) <= R_t for st in scoring)]
        if len(keep) != len(sp.get("decoys") or []): log(f"[{ds}] round {r['round']}: dropped {len(sp['decoys']) - len(keep)} decoys that are now accepted")
        sp["decoys"] = keep
        if not keep: r.pop("caution", None)
        r["task"] = cfg["task"]; r["label"] = cfg["label"]; r["secret"] = xor_pack(sp, ds)
        log(f"[{ds}] round {r['round']} {c}: answer moved {math.dist(old, sp['answer']):.0f}px, {gtype}, {len(parts)} parts, {len(sp['alts'])} more accepted")
    with open(os.path.join(PUZ, f"{ds}.json"), "w") as f: json.dump(P, f, indent=1)
    with open(os.path.join(PUZ, f"{ds}.js"), "w") as f:
        f.write("(window.AE_PUZZLES=window.AE_PUZZLES||{})[%s]=%s;\n" % (json.dumps(ds), json.dumps(P, separators=(",", ":"))))

def write_index():
    days = sorted(f[:-5] for f in os.listdir(PUZ) if re.match(r"\d{4}-\d{2}-\d{2}\.json$", f))
    idx = {"launch": S["launch_date"], "dates": days}
    json.dump(idx, open(os.path.join(PUZ, "index.json"), "w"), indent=1)
    open(os.path.join(PUZ, "index.js"), "w").write("window.AE_INDEX=%s;\n" % json.dumps(idx))

DAY_ATTEMPTS = 2
RETRY_DEADLINE_S = 38 * 60   # no new attempt after this (job timeout is 60 min)
DAY_START_BUDGET_S = 40 * 60  # do not start another date after this; finished dates stay on disk for the Commit step
HARD_BUDGET_S = 53 * 60       # abort an unfinished date before the 60 min job timeout so earlier dates can be committed
CAT_MAX_FETCHES = 10          # photos one category may request while filling one round, then the next category
CAT_TIME_S = 75               # seconds one category may spend while filling one round
T_START = time.time()

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date"); ap.add_argument("--start"); ap.add_argument("--days", type=int)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--any", action="store_true", help="with --replace: allow any type (weekly cap respected)")
    ap.add_argument("--replace", help="DATE:N  swap one round (same type), e.g. 2026-10-21:3. Add the bad id to blocklist osm_ids first.")
    ap.add_argument("--refresh", nargs="+", metavar="DATE", help="recompute accepted same-type features + task text for existing days")
    a = ap.parse_args()
    global T_START; T_START = time.time()
    if a.refresh:
        data = fetch_osm(stale_ok=True); [refresh_day(d, data) for d in a.refresh]
        hist = load_history()
        for d, cl in hist["days"].items(): hist["days"][d] = [{"soccer": "field", "football": "field"}.get(c, c) for c in cl]
        save_history(hist); return
    if a.replace:
        data = fetch_osm(stale_ok=True); hist = load_history(); replace_round(a.replace, data, bad_shapes(data["bad"]), hist, a.any); save_history(hist); return
    if a.date: dates = [dt.date.fromisoformat(a.date)]
    else:
        start = dt.date.fromisoformat(a.start) if a.start else max(central_today(), dt.date.fromisoformat(S["launch_date"]))
        n = a.days if a.days else S["days_ahead"] + (0 if a.start else 1)
        dates = [start + dt.timedelta(days=i) for i in range(n)]
    todo = [d for d in dates if a.force or not os.path.exists(os.path.join(PUZ, f"{d.isoformat()}.json"))]
    if not todo:
        log("nothing to do"); write_index(); return
    data = fetch_osm(); shapes = bad_shapes(data["bad"]); hist = load_history()
    failures = 0
    finished = 0
    stopped_for_time = False
    todo = sorted(todo)   # soonest missing day first, so the nearest gap is filled before later days
    for d in todo:
        if finished and time.time() - T_START > DAY_START_BUDGET_S:
            log(f"time budget: not starting {d}; {finished} finished day(s) stay on disk")
            stopped_for_time = True
            break
        if time.time() - T_START > HARD_BUDGET_S:
            log(f"time budget: stopping before {d}; {finished} finished day(s) stay on disk")
            stopped_for_time = True
            break
        # A day can paint itself into a corner (e.g. early rounds take the only types left for Hard under the
        # weekly cap). Re-roll the whole day with a new seed a few times before giving up; history is rolled back.
        for attempt in range(DAY_ATTEMPTS):
            if attempt and time.time() - T_START > RETRY_DEADLINE_S:
                log(f"[{d}] out of time for another attempt"); failures += 1; break
            snap = copy.deepcopy(hist)
            try:
                build_day(d, data, shapes, hist, attempt); save_history(hist); finished += 1; break
            except BudgetExceeded as e:
                hist.clear(); hist.update(snap)
                _drop_incomplete_day(d.isoformat())
                log(f"[{d}] stopped unfinished: {e}; {finished} finished day(s) stay on disk")
                stopped_for_time = True
                break
            except Exception as e:
                hist.clear(); hist.update(snap)
                log(f"[{d}] attempt {attempt + 1}/{DAY_ATTEMPTS} failed: {e}")
        else:
            failures += 1; log(f"[{d}] FAILED after {DAY_ATTEMPTS} attempts")
        if stopped_for_time:
            break
    for f in os.listdir(IMG):
        if f.startswith("_tmp-"): os.remove(os.path.join(IMG, f))
    write_index()
    if stopped_for_time and finished == 0:
        sys.exit(1)   # nothing new to save
    sys.exit(1 if failures == len(todo) and finished == 0 else 0)

def _drop_incomplete_day(ds):
    """Remove a day that was interrupted before both puzzle files were written."""
    jp = os.path.join(PUZ, f"{ds}.json")
    sp = os.path.join(PUZ, f"{ds}.js")
    if os.path.exists(jp) and os.path.exists(sp):
        return
    for path in (jp, sp):
        if os.path.exists(path):
            os.remove(path)
    if os.path.isdir(IMG):
        for f in os.listdir(IMG):
            if f.startswith(f"{ds}-") or f.startswith(f"_tmp-{ds}-"):
                os.remove(os.path.join(IMG, f))

def day_pages():
    """Per-day share pages + card images (tools/make_day_pages.py) for every day in the index."""
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tools"))
    try:
        import make_day_pages; make_day_pages.main()
    except Exception as e:
        log(f"day pages FAILED: {e}"); raise

if __name__ == "__main__":
    try: main()
    finally:
        if not SCRATCH: day_pages()

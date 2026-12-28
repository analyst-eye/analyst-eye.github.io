#!/usr/bin/env python3
"""
Analyst Eye — Swipe state-pack generator (Phase 2b, preview branch).

Builds one lazy-loaded state pack:
  swipe/packs/<pack>/manifest.json
  swipe/packs/<pack>/cards/<card_id>.jpg

Reuses the Gulf deck generator's filters (generator/swipe/build_deck.py): same feature types,
OSM tag/name sensitive filters, 600 m sensitive / 250 m industrial buffers, NAIP chip fetch and
quality checks. Adds the per-state blocklist generator/swipe/blocklist_states.json (manual padded
boxes + OSM-area boxes for military, prisons, non-solar power plants, nuclear, shipyards,
refineries, oil/gas/chemical sites, ports). Gold cards are built from the pack's own real cards:
true gold = claim matches the outlined feature; false gold = claim names a different feature type.
Never writes swipe/deck.json, swipe/img/ or worker/src/deck-manifest.json.

Usage:
  uv run --with-requirements generator/swipe/requirements.txt python3 generator/swipe/build_state_pack.py \
      --state FL --pbf /workspace/ae-flywheel-phase2/pbf/florida-latest.osm.pbf
"""
import argparse
import concurrent.futures
import datetime as dt
import hashlib
import json
import math
import os
import random
import re
import sys
from collections import Counter, defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_deck as bd  # noqa: E402

STATE_INFO = {
    "FL": {"name": "Florida", "slug": "florida"},
    "GA": {"name": "Georgia", "slug": "georgia"},
    "SC": {"name": "South Carolina", "slug": "south-carolina"},
}

# Wrong-claim pairs for false gold (claim label, claim text) keyed by the card's feature_type.
FALSE_CLAIMS = {
    "pier": ("water tower", "This is a water tower."),
    "pool": ("roundabout", "This is a roundabout."),
    "water_tower": ("swimming pool", "This is a swimming pool."),
    "roundabout": ("tennis court", "This is a tennis court."),
    "boat_ramp": ("baseball field", "This is a baseball field."),
    "tennis_court": ("swimming pool", "This is a swimming pool."),
    "baseball_field": ("pier", "This is a pier."),
    "soccer_field": ("boat ramp", "This is a boat ramp."),
    "track": ("water tower", "This is a water tower."),
}
TRUE_REASONS = {
    "pier": "The narrow structure extends out over the water.",
    "pool": "The bright blue rectangular basin stands out against the surrounding deck.",
    "water_tower": "The elevated round tank casts a distinct tall shadow.",
    "roundabout": "Roads curve around a circular center island.",
    "boat_ramp": "The paved ramp slopes directly into the water.",
    "tennis_court": "The rectangular court shows painted lines and a center net.",
    "baseball_field": "The fan-shaped outfield and dirt infield diamond are clearly visible.",
    "soccer_field": "The lined rectangular turf field is clearly visible.",
    "track": "The oval running loop surrounds an athletic field.",
}


def load_state_boxes(state):
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "blocklist_states.json")
    with open(p) as f:
        d = json.load(f)
    boxes = [b for b in d["bboxes"] if b.get("state") == state]
    extra_re = re.compile(d.get("name_regex_extra", "$^"), re.I)
    return boxes, extra_re


class BoxIndex:
    """Point-in-padded-bbox test on a coarse grid."""
    def __init__(self, boxes, cell=0.05):
        self.cell = cell
        self.grid = defaultdict(list)
        for b in boxes:
            s, w, n, e = b["bbox"]
            pad = b.get("buffer_m", 600)
            dlat = pad / 111000.0
            dlon = pad / (111000.0 * max(0.2, math.cos(math.radians((s + n) / 2.0))))
            bb = (s - dlat, w - dlon, n + dlat, e + dlon, b["name"] or b.get("kind", ""))
            for i in range(int(math.floor(bb[0] / cell)), int(math.floor(bb[2] / cell)) + 1):
                for j in range(int(math.floor(bb[1] / cell)), int(math.floor(bb[3] / cell)) + 1):
                    self.grid[(i, j)].append(bb)

    def hit(self, lat, lon):
        for bb in self.grid.get((int(math.floor(lat / self.cell)), int(math.floor(lon / self.cell))), ()):
            if bb[0] <= lat <= bb[2] and bb[1] <= lon <= bb[3]:
                return bb[4]
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--state", required=True, choices=sorted(STATE_INFO))
    ap.add_argument("--pbf", required=True)
    ap.add_argument("--seed", type=int, default=20261228)
    ap.add_argument("--gold", type=int, default=60)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--scale", type=float, default=1.0, help="Scale real-card targets (1.0 = Gulf targets)")
    args = ap.parse_args()

    st = args.state
    info = STATE_INFO[st]
    random.seed(args.seed + sum(map(ord, st)))
    pack_dir = os.path.join(bd.ROOT, "swipe", "packs", st.lower())
    cards_dir = os.path.join(pack_dir, "cards")
    os.makedirs(cards_dir, exist_ok=True)

    bl = bd.load_blocklist()
    bl_ids = set(bl.get("osm_ids", []))
    bl_regex = re.compile(bl.get("name_regex", "military"), re.I)
    boxes, extra_re = load_state_boxes(st)
    bidx = BoxIndex(boxes)
    bd.log(f"{st}: {len(boxes)} state blocklist boxes")

    bd.log(f"Scanning {args.pbf} ...")
    scanner = bd.StateScanner(st, bl_ids, [], bl_regex, max_per_type=700)
    scanner.apply_file(args.pbf, locations=True, idx="flex_mem")
    bd.log(f"  sens={scanner.counts['sens_sensitive']} ind={scanner.counts['sens_industrial']} bl={scanner.counts['bl_skip']}")

    by_type = defaultdict(list)
    excl = Counter()
    for ftype, items in scanner.candidates.items():
        for it in items:
            if scanner.grid.near_sensitive(it["lat"], it["lon"], sens_m=600.0, ind_m=250.0):
                excl["buffer"] += 1
                continue
            hitname = bidx.hit(it["lat"], it["lon"])
            if hitname is None:
                for la, lo in it["coords"][:: max(1, len(it["coords"]) // 6)]:
                    hitname = bidx.hit(la, lo)
                    if hitname is not None:
                        break
            if hitname is not None:
                excl["state_box"] += 1
                continue
            if it.get("name") and extra_re.search(it["name"]):
                excl["state_name"] += 1
                continue
            by_type[ftype].append(it)
    bd.log(f"  excluded: {dict(excl)}")
    for ftype in bd.FEATURE_SPECS:
        bd.log(f"    {ftype}: {len(by_type[ftype])} safe candidates")

    jobs = []
    for ftype, spec in bd.FEATURE_SPECS.items():
        pool = by_type[ftype]
        random.shuffle(pool)
        stale_pool = [it for it in pool if it["osm_timestamp"] <= "2020-12-31"]
        verify_pool = [it for it in pool if it["osm_timestamp"] > "2020-12-31"] + stale_pool
        used = set()
        for it in stale_pool[: int(spec["target_stale"] * args.scale * 1.7) + 3]:
            used.add(it["osm_id"])
            jobs.append((ftype, "stale", it))
        added = 0
        want = int(spec["target_verify"] * args.scale * 1.6) + 3
        for it in verify_pool:
            if it["osm_id"] in used:
                continue
            used.add(it["osm_id"])
            jobs.append((ftype, "verify", it))
            added += 1
            if added >= want:
                break
    bd.log(f"Fetching NAIP chips for {len(jobs)} candidates with {args.workers} workers...")

    def process(job):
        ftype, ctype, it = job
        res = bd.fetch_naip_chip(it, bd.FEATURE_SPECS[ftype]["gsd"])
        if not res:
            return None
        img, naip_date, res_m, otype, outline = res
        if ctype == "stale" and it["osm_timestamp"] >= naip_date:
            return None
        return (ftype, ctype, it, img, naip_date, res_m, otype, outline)

    real = []
    done = Counter()
    used_osm = set()
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
        for res in ex.map(process, jobs):
            if not res:
                continue
            ftype, ctype, it, img, naip_date, res_m, otype, outline = res
            spec = bd.FEATURE_SPECS[ftype]
            target = int(round((spec["target_stale"] if ctype == "stale" else spec["target_verify"]) * args.scale))
            if done[(ftype, ctype)] >= target or it["osm_id"] in used_osm:
                continue
            used_osm.add(it["osm_id"])
            done[(ftype, ctype)] += 1
            h = hashlib.sha1(f"{it['osm_id']}:{ctype}".encode()).hexdigest()[:8]
            cid = f"ae-{st.lower()}-{h}"
            img.save(os.path.join(cards_dir, f"{cid}.jpg"), "JPEG", quality=bd.JPG_QUALITY, optimize=True)
            if ctype == "stale":
                claim = spec["stale_claim"]
                sub = f"OpenStreetMap last edited this {spec['label']} in {it['osm_timestamp'][:4]} (older than this NAIP photo). Is it still there?"
            else:
                claim = spec["claim"]
                sub = f"OpenStreetMap marks the outlined shape as a {spec['label']}. Does the photo agree?"
            real.append({
                "id": cid, "card_type": ctype, "feature_type": ftype, "mapped_label": spec["label"],
                "claim": claim, "subtext": sub, "region": info["name"],
                "image": f"swipe/packs/{st.lower()}/cards/{cid}.jpg",
                "naip_date": naip_date, "gsd_m": res_m,
                "lat": round(it["lat"], 5), "lon": round(it["lon"], 5),
                "osm_id": it["osm_id"], "osm_version": it["osm_version"], "osm_timestamp": it["osm_timestamp"],
                "outline_type": otype, "outline": outline, "wrong_map_vote": "no", "gold": False,
            })
    bd.log(f"{st}: {len(real)} real cards; by type {dict(Counter((c['feature_type'], c['card_type']) for c in real))}")

    # Gold cards from this pack's own verify cards: the chosen real card becomes a gold card
    # (same chip, renamed), so no photo appears twice in a pack.
    gold = []
    pool = [c for c in real if c["card_type"] == "verify"]
    random.shuffle(pool)
    n_true = args.gold // 2
    per_type = Counter()
    cap = max(2, math.ceil(args.gold / 6))
    for src in pool:
        if len(gold) >= args.gold:
            break
        ft = src["feature_type"]
        if per_type[ft] >= cap:
            continue
        is_true = sum(1 for g in gold if g["gold_answer"] == "yes") < n_true
        if not is_true and ft not in FALSE_CLAIMS:
            continue
        per_type[ft] += 1
        gid = "ae-g-" + st.lower() + "-" + src["id"].split("-")[-1]
        os.replace(os.path.join(bd.ROOT, src["image"]), os.path.join(cards_dir, gid + ".jpg"))
        real.remove(src)
        g = dict(src)
        label = src["mapped_label"]
        if is_true:
            g.update({"claim": src["claim"], "mapped_label": label, "gold_answer": "yes",
                      "gold_reason": f"Yes — this is a {label}. {TRUE_REASONS.get(ft, '')}".strip()})
        else:
            wl, wc = FALSE_CLAIMS[ft]
            g.update({"claim": wc, "mapped_label": wl, "gold_answer": "no",
                      "gold_reason": f"No — this is actually a {label}, not a {wl}. {TRUE_REASONS.get(ft, '')}".strip()})
        g.update({"id": gid, "image": f"swipe/packs/{st.lower()}/cards/{gid}.jpg", "gold": True,
                  "subtext": f"OpenStreetMap marks the outlined shape as a {g['mapped_label']}. Does the photo agree?",
                  "card_type": "verify", "gold_source": src["id"]})
        gold.append(g)
    bd.log(f"{st}: {len(gold)} gold cards ({sum(g['gold_answer']=='yes' for g in gold)} yes)")

    random.shuffle(real)
    random.shuffle(gold)
    deck = []
    gi = 0
    for i, rc in enumerate(real):
        deck.append(rc)
        if (i + 1) % 4 == 0 and gi < len(gold):
            deck.append(gold[gi]); gi += 1
    deck.extend(gold[gi:])

    years = sorted({c["naip_date"][:4] for c in deck})
    manifest = {
        "version": 1,
        "pack": st.lower(),
        "name": info["name"],
        "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "chip_size": bd.CHIP_SIZE,
        "naip_years": years,
        "attribution": "Map data © OpenStreetMap contributors (ODbL) · Imagery USDA NAIP (public domain)",
        "cards": deck,
    }
    with open(os.path.join(pack_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, separators=(",", ":"))
    bd.log(f"{st}: wrote {len(deck)} cards to {pack_dir}")


if __name__ == "__main__":
    main()

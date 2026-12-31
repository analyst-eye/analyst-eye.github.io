#!/usr/bin/env python3
"""Rank hurricane tiles from pairwise "which is more damaged?" votes.

Proprietary Analyst Eye data. Reads a local D1 export (SQLite .sqlite/.db, JSON array,
or CSV) and never uploads anything.

Voter weight = (gold_correct + 1) / (gold_seen + 2), so voters who miss gold pairs
count less and voters with no gold history get 0.5.
Tile scores are Bradley-Terry strengths fit by the MM algorithm. "same" counts as
half a win for each tile.

Outputs a CSV and a PNG map of tile scores at their lat/lon.
"""
import argparse
import csv
import json
import math
import sqlite3
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "swipe" / "packs" / "hurricane" / "manifest.json"


def load_tiles():
    man = json.loads(PACK.read_text())
    tiles = {}
    for c in man["cards"]:
        f = c.get("fema") or {}
        tiles[c["id"]] = {
            "id": c["id"],
            "storm": c["storm"],
            "lat": c["lat"],
            "lon": c["lon"],
            "answer": c.get("answer"),
            "gold": bool(c.get("gold")),
            "fema_score": fema_score(c),
        }
    return tiles


def fema_score(c):
    f = c.get("fema") or {}
    if str(c.get("storm", "")).lower() == "michael":
        return 3.0 + min(int(f.get("des") or 0), 30) / 30.0
    n = f.get("n") or 0
    if not n:
        return 0.0
    return (3 * f.get("des", 0) + 2 * f.get("maj", 0) + 1 * f.get("mnr", 0) + 0.25 * f.get("aff", 0)) / n


def load_votes(path):
    p = Path(path)
    if p.suffix.lower() in {".sqlite", ".db", ".sqlite3"}:
        con = sqlite3.connect(p)
        con.row_factory = sqlite3.Row
        rows = [dict(r) for r in con.execute(
            "SELECT left_id, right_id, winner, is_gold, correct, client_hash FROM hurricane_compares"
        )]
        con.close()
        return rows
    if p.suffix.lower() == ".json":
        data = json.loads(p.read_text())
        if isinstance(data, dict):
            data = data.get("rows") or data.get("results") or []
        return data
    with p.open(newline="") as fh:
        return list(csv.DictReader(fh))


def voter_weights(votes):
    gold = defaultdict(lambda: [0, 0])  # correct, seen
    for v in votes:
        if int(v.get("is_gold") or 0) != 1:
            continue
        h = v.get("client_hash") or ""
        gold[h][1] += 1
        if int(v.get("correct") or 0) == 1:
            gold[h][0] += 1
    weights = {}
    for v in votes:
        h = v.get("client_hash") or ""
        c, n = gold[h]
        weights[h] = (c + 1) / (n + 2)
    return weights


def bradley_terry(votes, weights, tile_ids, iters=200):
    ids = list(tile_ids)
    wins = defaultdict(float)
    games = defaultdict(lambda: defaultdict(float))
    used = set()
    for v in votes:
        a, b, w = v["left_id"], v["right_id"], v["winner"]
        if a not in tiles_ok(ids) or b not in tiles_ok(ids) or a == b:
            continue
        wt = weights.get(v.get("client_hash") or "", 0.5)
        if wt <= 0:
            continue
        used.add(a)
        used.add(b)
        if w == "left":
            wins[a] += wt
        elif w == "right":
            wins[b] += wt
        elif w == "same":
            wins[a] += 0.5 * wt
            wins[b] += 0.5 * wt
        else:
            continue
        games[a][b] += wt
        games[b][a] += wt
    strength = {i: 1.0 for i in ids}
    for _ in range(iters):
        nxt = {}
        for i in ids:
            denom = 0.0
            for j, nij in games[i].items():
                denom += nij / (strength[i] + strength[j])
            if denom <= 0 or wins[i] <= 0:
                nxt[i] = strength[i]
            else:
                nxt[i] = wins[i] / denom
        scale = sum(nxt.values()) / max(len(nxt), 1)
        if scale > 0:
            nxt = {k: v / scale for k, v in nxt.items()}
        strength = nxt
    scores = {}
    for i in ids:
        scores[i] = math.log(max(strength[i], 1e-12))
    comparisons = {i: int(round(sum(games[i].values()))) for i in ids}
    return scores, comparisons


def tiles_ok(ids):
    return set(ids)


def spearman(xs, ys):
    def ranks(vals):
        order = sorted(range(len(vals)), key=lambda i: vals[i])
        r = [0.0] * len(vals)
        i = 0
        while i < len(order):
            j = i
            while j + 1 < len(order) and vals[order[j + 1]] == vals[order[i]]:
                j += 1
            avg = (i + j) / 2 + 1
            for k in range(i, j + 1):
                r[order[k]] = avg
            i = j + 1
        return r
    if len(xs) < 3:
        return float("nan")
    rx, ry = ranks(xs), ranks(ys)
    mx = sum(rx) / len(rx)
    my = sum(ry) / len(ry)
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry))
    dx = math.sqrt(sum((a - mx) ** 2 for a in rx))
    dy = math.sqrt(sum((b - my) ** 2 for b in ry))
    if dx == 0 or dy == 0:
        return float("nan")
    return num / (dx * dy)


def write_csv(path, tiles, scores, comparisons):
    rows = []
    for tid, t in tiles.items():
        rows.append({
            "tile_id": tid,
            "storm": t["storm"],
            "lat": t["lat"],
            "lon": t["lon"],
            "score": round(scores.get(tid, 0.0), 4),
            "comparisons": comparisons.get(tid, 0),
            "fema_score": round(t["fema_score"], 4),
            "answer": t["answer"] or "",
        })
    rows.sort(key=lambda r: r["score"], reverse=True)
    with open(path, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    return rows


def write_map(path, rows):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, ax = plt.subplots(figsize=(7.2, 6.2), dpi=110)
    xs = [r["lon"] for r in rows]
    ys = [r["lat"] for r in rows]
    cs = [r["score"] for r in rows]
    sc = ax.scatter(xs, ys, c=cs, cmap="YlOrRd", s=46, edgecolors="#333", linewidths=0.4)
    fig.colorbar(sc, ax=ax, label="Damage score (Bradley-Terry)")
    ax.set_xlabel("Longitude")
    ax.set_ylabel("Latitude")
    ax.set_title("Hurricane damage ranking")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("votes", help="local D1 sqlite export, JSON, or CSV of hurricane_compares")
    ap.add_argument("--csv", default="damage_rank.csv")
    ap.add_argument("--png", default="damage_map.png")
    args = ap.parse_args()
    tiles = load_tiles()
    votes = load_votes(args.votes)
    weights = voter_weights(votes)
    scores, comparisons = bradley_terry(votes, weights, tiles.keys())
    rows = write_csv(args.csv, tiles, scores, comparisons)
    write_map(args.png, rows)
    paired = [(r["score"], r["fema_score"]) for r in rows if r["comparisons"] > 0]
    rho = spearman([p[0] for p in paired], [p[1] for p in paired])
    print(json.dumps({
        "votes": len(votes),
        "tiles": len(rows),
        "tiles_compared": len(paired),
        "spearman_vs_fema": None if rho != rho else round(rho, 4),
        "csv": str(args.csv),
        "png": str(args.png),
    }))


if __name__ == "__main__":
    main()

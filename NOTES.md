# Analyst Eye Swipe Mode — Build Checkpoint (NOTES.md)

## Stage 1: Card Pipeline — COMPLETE
- Script: `generator/swipe/build_deck.py` + `generator/swipe/requirements.txt`.
- Downloaded Geofabrik PBF extracts for LA (142 MB), MS (92 MB), AL (147 MB) into gitignored `generator/swipe/.cache/` (no Overpass used).
- Scanned locally with `pyosmium` + `generator/blocklist.json` + 600 m sensitive-site / 250 m industrial buffer (1,193 nearby candidates excluded).
- Cut USDA NAIP chips (640×640, compressed JPGs, avg ~70 KB) via USGS National Map ImageServer.

## Stage 1B: Full Visual Audit (Gold + Line/Stale Real Cards) — COMPLETE
- Audited **all 70 original gold cards** on contact sheets (`preview/audit/gold_sheet_1.jpg` .. `gold_sheet_6.jpg`):
  - Root cause found: hard-round rural cemeteries, highway overpasses described as water bridges, tiny offshore beacons, partial outlines, dry boatyards, and drained/covered pools were pulled from past puzzles without easy/medium clarity filtering.
  - Dropped **36** ambiguous/faint original gold cards; kept **34** crystal-clear gold cards.
  - Generated **34** replacement gold cards from reviewed easy/medium past puzzles (excluding faint categories, requiring >=24 px extent and central safe zone `[110..530]`), audited all 34 on `preview/audit/gold_new_sheet_1.jpg` .. `gold_new_sheet_3.jpg`, dropped **7** partial/ambiguous ones, and kept **27** -> **61 audited gold cards** (30 `yes`, 31 `no`).
- Audited **48 real cards** weighted toward line geometries (piers, boat ramps) and stale cards on `preview/audit/real_sheet_1.jpg` .. `real_sheet_4.jpg`:
  - Dropped **9** partial-segment pier T-head/finger slips and tiny stubs (including `ae-ms-d358729f`).
  - Upgraded `assets/swipe.js` `renderOutline()` to draw a high-contrast dark halo behind thicker amber strokes (6 px lines / 4.5 px polygons) so full mapped pier/ramp lines stand out unmistakably.
  - Added smart gold-feedback overlay placement in `assets/swipe.js` so the feedback box anchors at the top when the outlined feature sits in the lower half of the photo.
- **Counts before -> after audit:**
  - Total: **349 -> 331**
  - Real: **279 -> 270** (202 `verify`, 68 `stale`)
  - Gold: **70 -> 61** (18.4% gold; 30 `yes`, 31 `no`)

## Stage 2 & 3: Front End, Public About Page & Cloudflare Worker — COMPLETE
- `swipe.html`, `assets/swipe.css`, `assets/swipe.js`, `swipe-about.html`, feature-flagged entry point in `config.js` (`SWIPE_ENABLED: false`) and `assets/app.js`.
- `worker/` (`wrangler.toml`, `migrations/0001_init.sql`, `src/index.js`, `src/deck-manifest.json` [270 cards], `test/worker.test.js`): **9/9 Vitest tests passing**.

## Stage 4: Refreshed Preview Pack & Commit — COMPLETE
- Re-shot and visually confirmed all 6 phone screenshots (390×844 @2x) in `preview/`:
  - `swipe-screen.png` (full-length pier with haloed thick amber line), `gold-correct.png` (bright blue pool), `gold-wrong.png` (unmistakable baseball diamond falsely claimed as pier, unobstructed below top-anchored feedback), `rank-streak.png`, `results-entry.png`, `swipe-about.png`.
- Committed locally to `swipe-mode`. Nothing pushed to `main`, nothing deployed, no MapRoulette API calls made.

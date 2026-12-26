# Analyst Eye Swipe Mode — Build Checkpoint (NOTES.md)

## Stage 1: Card Pipeline — COMPLETE
- Script: `generator/swipe/build_deck.py` + `generator/swipe/requirements.txt`.
- Downloaded Geofabrik PBF extracts for LA (142 MB), MS (92 MB), AL (147 MB) into gitignored `generator/swipe/.cache/` (no Overpass used).
- Scanned locally with `pyosmium` + `generator/blocklist.json` + 600 m sensitive-site / 250 m industrial buffer (1,193 nearby candidates excluded).
- Cut USDA NAIP chips (640×640, compressed JPGs, avg 70.7 KB) via USGS National Map ImageServer.
- Built 70 gold cards (35 true, 35 false) from reviewed past daily puzzles (`<= 2026-12-26`).
- Visually spot-checked 24 chips across all feature types + stale + gold; dropped 2 bad chips (`ae-al-9a76878f` NAIP seam/glare, `ae-al-7a67babe` partial track outline).
- Final deck: **349 cards** (279 real: 209 `verify`, 70 `stale` across 9 feature types; 70 gold = 20.1% gold) in `swipe/deck.json` + `swipe/img/`, and 279-card server manifest in `worker/src/deck-manifest.json`.

## Stage 2: Front End & Public About Page — COMPLETE
- Built `swipe.html`, `assets/swipe.css`, `assets/swipe.js`, `swipe-about.html`.
- Added `SWIPE_ENABLED: false` and `SWIPE_API_URL: ""` in `config.js`; added feature-flagged "Keep swiping · Map check" entry point in `assets/app.js` `keepHTML()` (OFF by default; preview with `?swipe=1`).

## Stage 3: Cloudflare Worker & Unit Tests — COMPLETE
- Built `worker/`: `wrangler.toml` (placeholders, no `account_id`), `migrations/0001_init.sql`, `src/index.js`, `src/deck-manifest.json`, `test/worker.test.js`.
- 9/9 Vitest unit tests passing (counting, validation/CORS, built-in rate limiter without IP storage, consensus thresholds, mocked MapRoulette `POST /api/v2/task` payload verification, de-duplication, daily push cap, dry-run mode, `GET /stats`).

## Stage 4: Preview Pack, Verification & Commit — COMPLETE
- Wrote `preview/challenge-description.md` and `preview/README.md`.
- Captured and visually inspected all 6 headless Chrome phone screenshots (390×844 @2x) in `preview/`:
  - `swipe-screen.png`, `gold-correct.png`, `gold-wrong.png`, `rank-streak.png`, `results-entry.png`, `swipe-about.png`.
- Fixed 2 visual bugs caught during inspection (CSS `.info` class collision with `style.css`, and `overflow: hidden` scoping on `swipe-about.html`).
- Committed to branch `swipe-mode`. Nothing pushed to `main`, nothing deployed, no MapRoulette API calls made.

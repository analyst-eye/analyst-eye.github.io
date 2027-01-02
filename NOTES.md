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

## Stage 5: Production Launch (First-Day Dry Run) — COMPLETE (Dec 26, 2026)
- **MapRoulette API v3 + Challenge:**
  - Updated `worker/src/index.js` and `worker/test/worker.test.js` to MapRoulette API v3 (`PUT /api/v3/challenges/:id/tasks`, `Authorization: Bearer`, NDJSON full-set upload preserving existing open tasks, exact 9 allowed GeoJSON properties, zero personal data). **9/9 Vitest tests passing.**
  - Created public MapRoulette challenge **#57670** (*Gulf Coast Aerial Check — Analyst Eye*, 0 tasks, `https://maproulette.org/browse/challenges/57670`) via ephemeral `ADMIN_TOKEN` setup route, then deleted the route and secret.
  - Redeployed Cloudflare Worker `analyst-eye-swipe-worker` (version `e6a206f6-170e-4333-b730-61753fae2a00`) with `MAPROULETTE_CHALLENGE_ID = "57670"` and `DRY_RUN = "true"` (thresholds unchanged: 7 votes / 80% / 40% unsure / 20/day).
- **Site & GitHub Pages Deploy:**
  - Enabled `SWIPE_ENABLED: true` and `SWIPE_API_URL` in `config.js`; added `swipe.html swipe-about.html swipe` to `Stage site` in `.github/workflows/daily.yml`.
  - Added `worker/scripts/dry-run-report.sh` to inspect `status = 'dry_run'` rows in remote D1.
  - Rebased `swipe-mode` cleanly onto `origin/main` (`467716c`, `puzzles/` untouched), merged to `main` (`e1ce6a3`), pushed, and verified Pages deploy run **51982007112** succeeded.
- **Live Verification & D1 Cleanup:**
  - `/swipe.html`, `/swipe-about.html`, `/swipe/deck.json` (331 cards), and `https://maproulette.org/browse/challenges/57670` all returned HTTP 200.
  - Headless Chrome (390×844@2x) confirmed live daily Puzzle #68, live results screen with `Keep swiping · Map check`, `/swipe.html`, and `/swipe-about.html` all render cleanly with 0 console errors.
  - Verified live `POST /vote` (Origin `https://analyst-eye.github.io` -> 200), `GET /stats` (totals only), cross-origin `POST /vote` (`https://evil.example` -> 403), and remote D1 schema (counts only). Deleted test row `ae-ms-4236948a` from `card_votes`; confirmed D1 count = `0` and `GET /stats` `total_votes = 0`.

## Stage 5B: Pre-Live Hardening (PUT Semantics, Project Parent & Token Keep-Alive) — COMPLETE (Dec 26, 2026)
- **Project parent (66843 -> 66846):** Verified in `maproulette/maproulette-backend` (`api-v3/src/db/challenges.rs:183–200` and `openapi.json` `ChallengePatch`) that API v3 has no project endpoints and no `parent` field (`additionalProperties: false`); v3 always creates challenges in the user's home project (`Home_<osm_id>`, id `66843`). Challenge 57670 remains under parent `66843` until moved in the MapRoulette web UI (or via legacy v2 API using a v2 `apiKey`).
- **MapRoulette v3 `PUT /api/v3/challenges/:id/tasks` semantics:** Verified directly in `api-v3/src/db/uploads.rs:224–300`:
  - There is no additive single-task endpoint in API v3; `PUT /challenges/{id}/tasks` is the sole task write endpoint.
  - Re-sent tasks with status `Fixed (1)`, `Not an Issue (2)`, `Skipped (3)`, `Already Fixed (5)`, or `Can't Complete (6)` keep their exact status, comments, and mapper history (`status = CASE WHEN c.reopen THEN 0 ELSE t.status END` where `reopen = t.status IN (4, 9)`).
  - Omitted open tasks (`0`, `3`) are closed (`status = 9`); omitted resolved tasks stay resolved.
  - Froze `yes/no/unsure` counts in D1 once `status != 'open'` so re-sent pushed cards produce byte-for-byte identical NDJSON lines (`t.geojson IS DISTINCT FROM s.geojson` is false -> counted `unchanged`, zero DB rewrite).
- **90-day PAT keep-alive:** Verified in `api-v3/src/db/credentials.rs:28–29, 50–59` and `api-v3/src/auth/mod.rs:181–185` that authenticated reads (including `GET /api/v3/me`) call `credentials::touch` and refresh `last_used_at = now()`. Added daily Cloudflare Cron Trigger (`0 12 * * *`) in `worker/wrangler.toml` + `scheduled()` handler in `worker/src/index.js` calling `GET /api/v3/me` with `Authorization: Bearer` (logs status only, never token).
- **Tests & Deploy:** **10/10 Vitest tests passing**; redeployed Worker version `4ecda198-6c72-4343-9f57-9d7c542ba178` with `DRY_RUN = "true"`; verified live `GET /stats` returns 200 with 0 votes.

## AE-22 hurricane-release (Dec 31, 2026 ~1:35 PM CT)
Green when: Worker/frontend/headless suites pass (existing 16/16, 26/26, 10/10 + new /hurricane-label tests); Chrome 390x844 touch and 1280x800 load hurricane mode from picker with 0 console/page errors; Worker bundle builds within free tier. Local only, no push, no deploy.
- [x] S0 base: origin/main fc53643 contains 683042a and is newer -> worktree /workspace/ae-hurricane-release branch hurricane-release at fc53643. Upstream tracking removed.
- [ ] S1 merge hurricane-usgs 988e77b
- [ ] S2 /hurricane-label Worker
- [ ] S3 frontend adapt + Michael fallback switch
- [ ] S4 tests + browser
- [ ] S5 commit + report
- [x] S1 merge hurricane-usgs 988e77b: conflicts assets/robot-missed.css, assets/robot-missed.js (add/add) and swipe.html (content). Resolved by keeping origin/main (security) versions, then adding only the hurricane.css/js tags to swipe.html. swipe-about.html auto-merged: kept rel="noopener noreferrer" and added the 3 hurricane credit lines. No security file lost (worker/, CSP, robot/canopy assets identical to origin/main except intended hurricane edits).
- [x] S2 /hurricane-label: feature flag removed (route enabled). Strict key allowlist; pair_id must be in bundled worker/src/hurricane-manifest.json (62 cards) and storm must match; is_gold/correct derived server-side; ml_source always 'fema_noaa_naip' (client value rejected if different); answers may not carry coordinates; existing body cap 2048, per-client rate limit, RATE_LIMITER, shared daily label budget, CORS origin check unchanged. Writes only hurricane_labels. New migration worker/migrations/0004_hurricane_ml_source.sql adds hurricane_labels.ml_source.
- [x] S3 frontend: hurricane.js posts answers/pins to /hurricane-label when SWIPE_API_URL is set (pin labels mapped to damaged_roof/flooded_road/debris/other); joins the single picker as 4th option using canopy's mode-pick-4 layout; preview flag removed from manifest and local export; debug hook localhost-only; fallback switch "include_michael": false in swipe/packs/hurricane/manifest.json drops the 8 Michael cards (54 remain). Michael before-images unchanged (byte-identical to hurricane-usgs).
- [x] S4 tests: vitest 17/17 (16 existing + 1 new hurricane validation test; the old 'disabled -> 404' test rewritten to 'enabled'); local HTTP 39/39 (26 existing + 13 new hurricane checks); existing headless suite 10/10; hurricane browser check 390x844 touch + 1280x800, 62 cards and fallback 54: picker -> hurricane loads, 0 console/page errors, 0 CSP violations, only same-origin + Worker requests, pin label menu hidden until tap, canopy<->hurricane switching works. Bundle 316.24 KiB / gzip 44.52 KiB (free tier 3 MB / 1 MB).
- [x] Michael swap script: tools/swap_michael_before.py (dry run by default, --apply to replace; tested on synthetic scenes).

## AE-22 Michael USGS scenes (Dec 31, 2026 ~1:50 PM CT)
Green when: 6 Michael before-images re-cut from USGS 2017 TIFFs with alignment checked; mi_d15/mi_d10 removed; undamaged Michael cards added; 0 Planetary Computer crops; all before-images 640x640 and HTTP 200 locally; all test suites pass; Chrome 390x844 + 1280x800 0 console/page errors; local commit only.
- [x] M0 unzip 4 USGS zips (integrity OK) to /workspace/ae-hurricane/usgs/ee2017/. Fifth scene M_3008552_NW missing (USGS 429); not retried.
- [x] M1 re-cut 6 Michael before-images from USGS EarthExplorer NAIP 2017 Full Resolution TIFFs. Alignment vs the previous before-image (phase correlation): median 0.0 m, max 0.0 m; uncovered pixels 0. Comparison JPGs in /workspace/ae-hurricane/sm/usgs_ee_*_before_after.jpg.
- [x] M2 dropped mi_d15 and mi_d10 (scene M_3008552_NW missing after USGS HTTP 429; not retried). Pack manifest and worker/src/hurricane-manifest.json both 60 cards. Worker returns 400 unknown pair_id for mi_d10 and mi_d15.
- [x] M3 undamaged Michael cards: 0 added. Searched chips in the 4 scenes with no FEMA AFF/DES point within the chip plus 70 m, then reviewed before/after pairs. Candidates were damaged (debris, stripped or blue-tarp roofs, fallen trees), airport/runway, marina, industrial, sports fields, water, or had no NOAA after coverage. None were clearly solvable as undamaged, so the clarity and sensitive rules were not relaxed. Michael is 6 damaged, 0 undamaged.
- [x] M4 tests: vitest 17/17; local HTTP 39/39; existing headless 10/10; hurricane browser 390x844 touch and 1280x800: 60 cards / 6 Michael, fallback include_michael false = 54, 0 console/page errors, 0 CSP violations, only same-origin + Worker requests. All 60 before-images HTTP 200 and 640x640 locally. 0 Planetary Computer sources in the manifest. Bundle 316.13 KiB / gzip 44.51 KiB.
- [x] M5 local commit on hurricane-release. Not pushed, not deployed.

## Pairwise hurricane compare prototype (Dec 31, 2026 ~2:51 PM CT)
Green when: compare screen replaces damaged/undamaged inside Hurricane damage mode; /hurricane-compare hardened like /hurricane-label; migration 0005; rank_damage.py CSV + PNG; all tests pass; hidden preview https://ae-rm-7754cd55.pages.dev/swipe verifies from outside with 0 errors and 0 POSTs; screenshots in sm/. Local commit only. No Worker deploy, no remote migration, no GitHub push.
- [x] C0 new worktree /workspace/ae-hurricane-compare on branch hurricane-compare off 76aa20c.
- [x] C1 pairs: swipe/packs/hurricane/compare.json has 60 tiles and 48 gold pairs (Ida Destroyed/Major vs Ida No Visible Damage, plus visually wrecked Michael tiles mi_x01/mi_d05/mi_d16/mi_d04 vs Ida No Visible Damage). Finer damaged-vs-damaged gold was not used because those differences were not clearly solvable. Client shows a gold pair every 4th comparison; unknown pairs are chosen by fewest comparisons, then closest local Elo.
- [x] C2 frontend: Hurricane damage mode shows two after-images, stacked on phone and side by side on desktop, question "Which is more damaged?", tap a tile or About the same. Hold shows before if present. Gold-only feedback "Matches the survey" / "Doesn't match the survey". Pins removed from this screen. Main swipe screen pixel-identical before/after at 390 and 1280.
- [x] C3 /hurricane-compare with strict allowlist, both IDs in manifest and different, winner left/right/same, body cap, rate limit, shared daily label budget, origin check, ml_source fema_noaa_naip, is_gold/correct server-side. Migration 0005 hurricane_compares. tools/rank_damage.py writes CSV and PNG. Simulation Spearman vs FEMA 0.6807 on 1092 votes.
- [x] C4 vitest 19/19; local HTTP 50/50; existing headless 10/10; local compare browser 30/34 because production API URL posts /hurricane-compare and loads /stats (expected locally). Preview browser from outside 34/34, 0 console/page errors, 0 CSP, 0 POSTs.
- [x] C5 deployed frontend only to ae-rm-7754cd55. https://ae-rm-7754cd55.pages.dev/swipe HTTP 200, X-Robots-Tag noindex, nofollow, robots.txt Disallow /, noindex meta, SWIPE_API_URL blank. Outside Chrome 390 and 1280: 34/34, 0 errors, 0 POSTs. Worker not deployed, no remote migration, no GitHub push.
- [x] C6 screenshots in sm/ as JPG max 768px. Local commit on hurricane-compare.

## Make modes easy to find (Jan 2, 2027)
Green when: homepage banner names the modes; swipe mode pill is visibly tappable with a one-time first-visit hint; four ?mode= deep links open the right mode from empty storage; cache versions bumped; existing unit/HTTP/headless suites and new browser checks pass at 390x844 and 1280x800 with 0 errors, 0 CSP, 0 non-GET; screenshots exist. Local commit only.
- [x] F0 new worktree /workspace/ae-modes-findable, branch modes-findable, off origin/main 7c4656f (newer than 112f5e4).
- [x] F1 homepage banner and Keep swiping name the modes; existing pill shows current mode, 44px tall; one-time 5-second hint; changed asset versions bumped. All four deep links already worked on fresh visits.
- [x] F2 vitest 19/19; local HTTP 50/50; existing headless 10/10; new browser checks 36/36 at 390x844 touch and 1280x800 with fresh contexts: 0 console/page errors, 0 CSP violations, 0 non-GET requests.
- [x] F3 10 JPG screenshots (max 768px) in /workspace/ae-modes-findable/sm/, untracked. Local commit on modes-findable only; no push, no deploy, no Worker changes.

## Zoom in hurricane, robot-missed and tree cover (Jan 2, 2027)
Green when: hurricane compare, robot-missed and canopy share map check zoom (pinch, pan, +/-); hurricane photos linked and only clean taps vote; robot overlays stay aligned; zoom resets each card; max ~4x; all tests pass with 0 errors/CSP; screenshots exist. Local commit only.
- [x] Z0 new worktree /workspace/ae-zoom, branch zoom, off origin/main 177cd27.
- [x] Z1 shared zoom implementation in assets/swipe.js, reusing map check's view, +/- buttons and reset badge.
  Gesture rule: hurricane and canopy at 1x vote on one clean tap (single pointer, <=12px movement, short press). When zoomed, a tap on the photo does not vote; each photo shows a small ✓ in its bottom-left corner, and tapping that ✓ votes for that photo. Double-tap a zoomed comparison photo to reset to 1x. Pinch, pan, hold, wheel and zoom buttons never vote. Hurricane and canopy photos zoom and pan together. Holding a hurricane photo shows its before-image at any zoom. Robot: a clean tap places a pin or marks a box at any zoom; pan when zoomed or pinch cancels the tap; labels appear only after a tap. Reset with the zoom badge, − down to 1x, or double-tap in hurricane/canopy. Next card resets to 1x; max 4x.
- [x] Z2 vitest 19/19; local HTTP 50/50; existing headless 10/10; mode picker 36/36; new zoom checks 90/90 at 390x844 touch and 1280x800, with 0 console/page errors and 0 CSP violations. Optional hurricane comparison suite 30/34: same known result as before, because the test flags stubbed Worker requests.
- [x] Z3 8 phone JPG screenshots (max 768px) in /workspace/ae-zoom/sm/, untracked. Main screen unchanged. Local commit on zoom only; no push, no deploy, no Worker changes.

## Mode switch hang and independent hurricane zoom (Jan 2, 2027)
Green when: leaving robot reaches the chosen mode within 2 s, including robot deep links and picker-entered robot; all 12 switches pass at 390 touch and 1280; hurricane photos zoom independently; a clean tap picks while zoomed; existing suites pass. Local commit only.
- [x] H0 worktree /workspace/ae-modefix, branch modefix, off origin/main bb8f1e8.
- [x] H1 robot teardown: reload after dropping ?mode=, so a robot deep link cannot reopen robot, and use location.reload instead of assigning the same URL. Close the mode sheet on in-place switches.
- [x] H2 hurricane zoom is per photo. Clean tap (one finger, <=10 px, <=300 ms, not a pinch or hold) picks at any zoom. Double-tap reset dropped; − or the zoom badge resets. The ✓ buttons are removed from hurricane photos.
- [x] H3 all 12 switches 12/12 at 390 touch and 12/12 at 1280; robot zoom+pin exits 6/6 and destination votes; independent hurricane zoom 20/20; hold while zoomed shows before and does not vote; vitest 19/19; HTTP 50/50; existing headless 10/10; mode picker 36/36. Older linked-hurricane zoom checks fail because hurricane zoom is now independent and a zoomed tap now picks. Screenshots sm/hurricane_one_zoomed.jpg and sm/hurricane_pick_while_zoomed.jpg. Local commit only.

## Robot undo, feature types, and Wrong box label (Jan 2, 2027)
Green when: Undo removes the last pin or X; type list includes pier; wrong box shows Wrong box; worker validates feature_type; migration 0006 adds feature_type default building. Local commit only.
- [x] R0 worktree /workspace/ae-robot-types, branch robot-types, off modefix ee5c77c.
- [x] R1 Undo, scrollable type sheet, Wrong box label. Building is stored on the pin tap.
- [x] R2 worker feature_type from assets/robot-feature-types.json; migration 0006.
- [x] R3 vitest 19/19; HTTP 50/50; feature HTTP 4/4; headless 10/10; picker 36/36; robot UI 20/20; switches 12/12 at 390 and 1280.

## Robot pin upsert and undo retract (Jan 2, 2027)
Green when: one stored row per pin after a type change; non-legacy types store label other; undo sets retracted=1 on that client's row only; exports exclude retracted rows; local tests pass. Local commit only. No push, no deploy, no remote migration.
- [x] P0 worktree /workspace/ae-robot-fix, branch robot-fix, off origin/main 356b89c.
- [x] P1 read-only remote count: robot_labels has 2 rows, 0 duplicate miss groups. Migration worker/migrations/0007_robot_pin_upsert.sql adds retracted default 0, dedupes misses keeping the newest id, corrects label building to other only when feature_type is a non-legacy type, drops uq_robot_miss, and adds uq_robot_miss_spot on (client_hash, day, tile_id, px, py) WHERE kind='miss'. Older rows whose feature_type defaulted to building while label is a legacy choice are left alone.
- [x] P2 /robot-label upserts a miss and maps label from feature_type. A legacy label sent without feature_type (water, road, tower, other) is kept. Retract sets retracted=1 only for the same client_hash, day, tile and px/py, or box_id for wrong_box. Retracts and updates of an existing pin do not spend the daily label budget. Client sends are chained so undo cannot arrive before the pin insert. robot-missed.js cache v=7.
- [x] P3 exports: D1_DEPLOY.md says to select robot_labels WHERE retracted = 0. No scoring script reads robot_labels. The browser export already omits undone pins.
- [x] P4 vitest 26/26 (19 existing + 7 new); HTTP 50/50; feature HTTP 4/4; pin HTTP 6/6; headless existing 10/10; picker 36/36; robot UI 20/20; switches 12/12 at 390 and 1280; local D1 browser pin-pier-undo 10/10 at 390 and 1280.

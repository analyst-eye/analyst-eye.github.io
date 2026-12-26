# Analyst Eye Swipe Mode — Remaining Deploy Steps

**Status:** Built on local branch `swipe-mode` and verified locally. Nothing is live, no accounts were created, no MapRoulette challenge/tasks were created, and the daily game is unchanged (`SWIPE_ENABLED: false`).

Every step below **requires AJ's approval of this preview** before running.

## 1. Create Cloudflare D1 database *(needs AJ's preview approval)*
```bash
cd worker
npx wrangler login
npx wrangler d1 create analyst-eye-swipe
# Copy the returned database_id into worker/wrangler.toml (replace REPLACE_WITH_D1_DATABASE_ID)
npx wrangler d1 migrations apply analyst-eye-swipe --remote
```

## 2. Create MapRoulette challenge & get API key *(needs AJ's preview approval)*
1. Log into MapRoulette with the dedicated Analyst Eye OSM/MapRoulette account.
2. Create one project (e.g., `Analyst Eye`) and one ongoing challenge using the name, short description, and instructions from `preview/challenge-description.md`.
3. Note the numeric **Challenge ID** and set `MAPROULETTE_CHALLENGE_ID` in `worker/wrangler.toml`.
4. Copy the account's **MapRoulette API key** from MapRoulette User Settings (needs standard user API key permission to create tasks in a challenge owned by that account).

## 3. Set Worker secret & deploy Cloudflare Worker *(needs AJ's preview approval)*
```bash
cd worker
npx wrangler secret put MAPROULETTE_API_KEY
# First deploy with DRY_RUN = "true" in wrangler.toml to verify logs, then set DRY_RUN = "false" and redeploy:
npx wrangler deploy
```
Record the deployed Worker URL (e.g. `https://analyst-eye-swipe-worker.<subdomain>.workers.dev`).

## 4. Enable Swipe Mode in the site & merge to `main` *(needs AJ's preview approval)*
1. In `config.js`, set:
   - `SWIPE_API_URL: "https://analyst-eye-swipe-worker.<subdomain>.workers.dev"`
   - `SWIPE_ENABLED: true`
2. In `.github/workflows/daily.yml`, update the `Stage site` copy line to include `swipe.html swipe-about.html swipe`:
   ```yaml
   cp -r index.html embed.html hidden.html swipe.html swipe-about.html config.js assets puzzles hidden swipe p .nojekyll _site/
   ```
3. Merge `swipe-mode` into `main` and push to deploy via GitHub Pages.
4. Smoke-test `https://analyst-eye.github.io/swipe.html`, `/swipe-about.html`, and `GET <WORKER_URL>/stats`.

## Preview Screenshots Included in This Folder
- `swipe-screen.png` — Main phone swipe screen (390×844 @2x)
- `gold-correct.png` — Instant gold-card feedback (correct answer)
- `gold-wrong.png` — Instant gold-card feedback (wrong answer)
- `rank-streak.png` — Rank, daily streak, impact tally, and rare-find stamps drawer
- `results-entry.png` — Daily game results screen with `?swipe=1` showing "Keep swiping · Map check"
- `swipe-about.png` — Public `/swipe-about.html` explanation page

# Analyst Eye — Security Hardening Deploy Guide (AE-23)

Remediates all High, Medium, and quick-win Low findings from the Dec 30, 2026 security audit while staying strictly on **Cloudflare's $0 free tier** (zero paid features added).

## Finding-by-Finding Remediation Summary

| Finding | Severity | Remediation |
|---|---|---|
| **AE-HIGH-1** | High | Added per-client daily HMAC deduplication per `card_id` (`card_vote_dedup` in `0003_security_hardening.sql`), per-client rate limiting (`RATE_LIMITER` `vote-client:<hash>` + isolate backstop), and required `Origin === ALLOWED_ORIGIN` on `POST /vote`. |
| **AE-HIGH-2** | High | Added 512 B `readCapped()` body cap on `POST /vote` (413 on >512 B), skipped all D1 writes for already-closed cards, edge-cached `GET /stats` for 60s (`Cache-Control: public, max-age=60` + `caches.default`), and made `label_write_budget` increment atomic (eliminating TOCTOU race). |
| **AE-HIGH-3** | High | Serialized MapRoulette full-set `PUT` uploads with a single-row D1 lease lock (`push_lock`, 30s TTL), added `AbortSignal.timeout(10000)` on all outbound MapRoulette fetches, and added stale-`pushing` (>5 min) recovery via `card_votes.pushing_started_at` in both `handleVote()` and `scheduled()`. |
| **AE-MED-1** | Medium | Added strict `Content-Security-Policy` and `Referrer-Policy: strict-origin-when-cross-origin` meta tags to `swipe.html` and `swipe-about.html`. Added `X-Content-Type-Options: nosniff` on all Worker responses, `Cache-Control: no-store` on non-cached JSON responses, and `Access-Control-Max-Age: 86400` on `OPTIONS`. |
| **AE-MED-2** | Medium | Included `utcDay` and domain separation (`ae-vote` vs `ae-labels`) in `clientHash()` HMAC input so hashes rotate daily and are not cross-day or cross-mode linkable. Updated `swipe-about.html` privacy copy to accurately disclose the one-way daily-rotating hash with zero raw IP storage. |
| **AE-MED-3** | Medium | Self-hosted ISC-licensed GoatCounter `count.v5.js` at `assets/count.js` and tightened CSP `script-src` to `'self'` only across `index.html`, `embed.html`, `hidden.html`, and all 79 `p/*.html` day pages (regenerated via `tools/make_day_pages.py`). |
| **AE-MED-4** | Medium | Tightened `validDay()` to strictly `±1` UTC day, disabled `POST /hurricane-label` (returns 404 unless `ENABLE_HURRICANE_LABELS=true`), bundled `robot-manifest.json` (1,185 tiles) and `canopy-manifest.json` (300 pairs) in `worker/src/` to validate `tile_id`/`pack` and `pair_id`/`area`, and computed `is_gold`/`correct` strictly server-side on `/canopy-vote`. |
| **AE-LOW-1** | Low | Removed hardcoded Cloudflare Account ID and local workspace/npx paths from `worker/scripts/dry-run-report.sh`, `worker/test/local_labels_http.mjs`, and `D1_DEPLOY.md`. |
| **AE-LOW-2** | Low | Added schema sanitization to `loadState()` in `assets/swipe.js` and guarded `window.AE_SWIPE_DEBUG` (`assets/swipe.js`) and `window.AE_DEBUG` (`assets/app.js`) behind localhost-only checks. |
| **AE-LOW-3** | Low | Updated external `target="_blank"` links to `rel="noopener noreferrer"` across all HTML pages and added `Access-Control-Max-Age: 86400` + `nosniff` + `no-store` on Worker responses. |

## Free-Tier Confirmation ($0)
- **Worker bundle size:** `311.90 KiB` uncompressed / `44.10 KiB` gzipped (free tier allows up to 1 MB compressed / 3 MB uncompressed).
- **Bindings:** Only existing free `D1` (`analyst-eye-swipe`) and built-in free `[[ratelimits]]` (`RATE_LIMITER`). No paid Cloudflare features, no KV/Durable Objects/Queues added.
- **Prerequisite:** Ensure `LABEL_HASH_SALT` Worker secret is set (already deployed in AE-21).

## Exact Copy-Paste Deploy Steps (Run in Order)

> **Order matters:** Apply D1 migration `0003_security_hardening.sql` **before** deploying the updated Worker so `card_vote_dedup`, `push_lock`, and `card_votes.pushing_started_at` exist before live traffic hits the new code.

### 1. Apply D1 Migration `0003_security_hardening.sql` (Remote)
```bash
cd worker
export CLOUDFLARE_ACCOUNT_ID="<YOUR_CLOUDFLARE_ACCOUNT_ID>"
npx wrangler d1 migrations apply analyst-eye-swipe --remote
```

### 2. Deploy Hardened Cloudflare Worker
```bash
cd worker
export CLOUDFLARE_ACCOUNT_ID="<YOUR_CLOUDFLARE_ACCOUNT_ID>"
npx wrangler deploy
```

### 3. Push Static Site Updates to `main`
```bash
git checkout main
git merge --ff-only security-hardening
git push origin main
```

### 4. Post-Deploy Smoke Checks (Read-Only)
```bash
# Verify /stats 60s cache + nosniff
curl -sI https://analyst-eye-swipe-worker.analyst-eye.workers.dev/stats | grep -iE 'cache-control|x-content-type-options'

# Verify /hurricane-label is disabled (HTTP 404)
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://analyst-eye-swipe-worker.analyst-eye.workers.dev/hurricane-label \
  -H "Origin: https://analyst-eye.github.io" -H "Content-Type: application/json" -d '{}'

# Verify swipe.html serves CSP + Referrer-Policy meta tags and index.html loads assets/count.js
curl -s https://analyst-eye.github.io/swipe.html | grep -iE 'Content-Security-Policy|name="referrer"'
curl -s https://analyst-eye.github.io/ | grep -F 'assets/count.js'
```

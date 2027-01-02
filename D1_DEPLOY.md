# D1 storage for robot-missed, tree canopy (and hurricane schema): deploy steps for Ops

Status: built and tested **locally only** on branch `release-robot-tree` in `.`.
Nothing remote has been changed: no remote D1 migration, no Worker deploy, no git push.

AJ approval (Dec 30, 7:59 AM CT, via Ops): "Do D1 storage if cost free."
Each step below changes production, so run them only after Ops/AJ gives the go for that step.

## Cost: $0 on the free tier

Checked Dec 30, 2026 against Cloudflare docs:
- Workers Free: 100,000 requests/day. Past the limit, requests fail; no charge.
- D1 Free: 5,000,000 rows read/day, 100,000 rows written/day, 5 GB storage per account (500 MB max per database).
  Docs: "When your account hits the daily read and/or write limits, you will not be able to run queries against D1 ... D1 API will return errors". No overage billing on Free.
- Existing config `worker/wrangler.toml`: Worker `analyst-eye-swipe-worker`, D1 `analyst-eye-swipe` (id c008ad03-...), no paid bindings (no KV, R2, Queues, Durable Objects).
- Guards in the new code: 2 KB body cap (413), 30 writes/min per client and 600/min per isolate (429),
  and a global D1 budget `LABEL_DAILY_WRITE_CAP` (default 8,000 new label rows per UTC day, 429 after that).
  Each label insert writes the row plus its index entries (about 3-5 rows written), so 8,000 labels is roughly 40,000 rows written,
  leaving most of the 100,000/day for `/vote`. Label failures never touch `card_votes`.

## What is added

- `worker/migrations/0002_proprietary_labels.sql`: tables `robot_labels`, `canopy_votes`, `hurricane_labels`, `label_write_budget`, with dedup unique indexes.
  Separate from `card_votes`; never read by `/vote` or `/stats`; never sent to MapRoulette 57670 or OSM.
- `worker/src/labels.js` + 5-line hook in `worker/src/index.js`: `POST /robot-label`, `POST /canopy-vote`, `POST /hurricane-label`.
- `canopy_votes.ml_source`: `usfs_only` for Atlanta, `usfs_plus_ccap` for ms_coast and savannah. The Worker derives it from `area` and rejects a client tag that disagrees.
- `client_hash`: truncated HMAC-SHA256 of the client IP with secret `LABEL_HASH_SALT`. Raw IP is never stored. Without the secret the label endpoints return 503.
- Client: `assets/robot-missed.js` and `assets/canopy.js` (now `?v=3`) POST anonymously when `SWIPE_API_URL` is set; localStorage and JSON export unchanged.
  One privacy sentence added to `swipe-about.html`.

## (a) Apply the remote D1 migration

```bash
cd ./worker
export CLOUDFLARE_ACCOUNT_ID=<YOUR_CLOUDFLARE_ACCOUNT_ID>
npx wrangler d1 migrations list analyst-eye-swipe --remote      # expect 0002_proprietary_labels.sql pending
npx wrangler d1 migrations apply analyst-eye-swipe --remote
npx wrangler d1 execute analyst-eye-swipe --remote --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
# expect: card_votes, canopy_votes, d1_migrations, hurricane_labels, label_write_budget, robot_labels
```

## (b) Deploy the Worker

Set the hash secret first (generate a random value; do not paste it into chat or files):

```bash
cd ./worker
openssl rand -hex 32 | npx wrangler secret put LABEL_HASH_SALT
npx wrangler deploy
# optional: change the daily label cap (default 8000) by adding to wrangler.toml [vars]:
#   LABEL_DAILY_WRITE_CAP = "8000"
```

Check from outside (read-only):

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://analyst-eye-swipe-worker.analyst-eye.workers.dev/stats     # 200
curl -s -i -X OPTIONS https://analyst-eye-swipe-worker.analyst-eye.workers.dev/robot-label \
  -H 'Origin: https://analyst-eye.github.io' -H 'Access-Control-Request-Method: POST' | head -5           # 204
```

Deploy the Worker (a and b) **before** pushing the site, so the client never posts to routes that do not exist yet.
Until the Worker is deployed, the client POSTs fail silently and local play/export still works.

## (c) Push the site to main

```bash
cd .
git fetch origin
git log --oneline -1 origin/main          # confirm it is still d25b0bf or a descendant that does not conflict
git push origin release-robot-tree:main   # fast-forward only; do not force
```

Then verify in a browser that https://analyst-eye.github.io/swipe loads, the pack menu shows the three modes,
and robot pins / canopy votes appear in D1 (step d).

## (d) Export AJ's proprietary tables

```bash
cd ./worker
export CLOUDFLARE_ACCOUNT_ID=<YOUR_CLOUDFLARE_ACCOUNT_ID>
mkdir -p ./label-exports
npx wrangler d1 export analyst-eye-swipe --remote --table robot_labels --output ./label-exports/robot_labels.sql
npx wrangler d1 export analyst-eye-swipe --remote --table canopy_votes --output ./label-exports/canopy_votes.sql
npx wrangler d1 export analyst-eye-swipe --remote --table hurricane_labels --output ./label-exports/hurricane_labels.sql
# ML-clean canopy subset (no NOAA C-CAP in the answer key):
npx wrangler d1 execute analyst-eye-swipe --remote --json \
  --command "SELECT * FROM canopy_votes WHERE ml_source = 'usfs_only'" > ./label-exports/canopy_votes_usfs_only.json
# Counts:
npx wrangler d1 execute analyst-eye-swipe --remote --command "SELECT 'robot' t, COUNT(*) n FROM robot_labels UNION ALL SELECT 'canopy', COUNT(*) FROM canopy_votes UNION ALL SELECT 'hurricane', COUNT(*) FROM hurricane_labels"
```


Robot rows with retracted = 1 are undone pins. Exports and any scoring of robot labels must exclude them.
wrangler d1 export cannot filter rows, so use this query instead of the robot_labels table export:

npx wrangler d1 execute analyst-eye-swipe --remote --json --command "SELECT * FROM robot_labels WHERE retracted = 0" > ./label-exports/robot_labels_active.json

Count active robot rows with:
npx wrangler d1 execute analyst-eye-swipe --remote --command "SELECT COUNT(*) n FROM robot_labels WHERE retracted = 0"

No scoring script in this repo reads robot_labels. The browser export in assets/robot-missed.js writes only pins still on the device, and undo removes those locally.

Note: `d1 export` reads every exported row, which counts toward the 5,000,000 rows read/day free limit. Fine at this scale.

## Rollback

Redeploy the previous Worker version (`npx wrangler rollback`) and/or revert the site commit.
The new tables can stay; nothing else reads them. Dropping them would delete AJ's dataset, so do not drop without AJ's OK.

## Local test record

- `worker/test/local_labels_http.mjs`: 54/54 checks passed against `wrangler dev --local` with local D1 (`migrations apply --local`).
- Existing `worker/test/worker.test.js`: 10/10 passed.
- Headless Chrome: `./d1-verify/verify.mjs`, results `./d1-verify/results.json`.

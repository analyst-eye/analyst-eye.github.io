#!/usr/bin/env bash
set -euo pipefail

# Query Cloudflare D1 for swipe cards flagged in dry_run mode and print a readable report.
# Requires wrangler login and CLOUDFLARE_ACCOUNT_ID set in the environment.
if [[ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]]; then
  echo "Error: CLOUDFLARE_ACCOUNT_ID must be set in the environment." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MANIFEST="$WORKER_DIR/src/deck-manifest.json"

cd "$WORKER_DIR"
RAW_JSON="$(npx wrangler d1 execute analyst-eye-swipe --remote --json --command "SELECT card_id, yes, no, unsure, pushed_at FROM card_votes WHERE status = 'dry_run' ORDER BY pushed_at DESC")"

node -e '
const fs = require("fs");
const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const data = JSON.parse(process.argv[2]);
const rows = (data && data[0] && data[0].results) ? data[0].results : [];
if (!rows.length) {
  console.log("No cards currently in dry_run status.");
  process.exit(0);
}
console.log(`Dry-run flagged cards (${rows.length}):`);
console.log("card_id | osm_id | counts (Y/N/U) | naip_date | flagged_at | claim");
console.log("-".repeat(100));
for (const r of rows) {
  const m = manifest[r.card_id] || {};
  const counts = `${r.yes}Y/${r.no}N/${r.unsure}U`;
  console.log(`${r.card_id} | ${m.osm_id || "?"} | ${counts} | ${m.naip_date || "?"} | ${r.pushed_at || "?"} | ${m.claim || "?"}`);
}
' "$MANIFEST" "$RAW_JSON"

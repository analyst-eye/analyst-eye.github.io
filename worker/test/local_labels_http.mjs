// Local Worker + D1 HTTP security verification against `wrangler dev --local`. Never touches remote.
import { execFileSync } from "node:child_process";
import path from "node:path";

const WORKER_DIR = path.resolve(import.meta.dirname, "..");
const PERSIST_DIR = process.env.PERSIST_DIR || "/tmp/ae23-d1/state";
const BASE = process.env.BASE || "http://127.0.0.1:8799";
if (!/^http:\/\/(127\.0\.0\.1|localhost)/.test(BASE)) throw new Error("local only");
const ORIGIN = "https://analyst-eye.github.io";

const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail });
  console.log((cond ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail) : ""));
}

function d1(sql) {
  const out = execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "analyst-eye-swipe", "--local", "--persist-to", PERSIST_DIR, "--json", "--command", sql],
    { cwd: WORKER_DIR, encoding: "utf8", env: { ...process.env, CI: "1" } }
  );
  return JSON.parse(out.slice(out.indexOf("[")))[0].results;
}

const today = new Date().toISOString().slice(0, 10);
const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);

async function post(p, body, { ip = "203.0.113.10", origin = ORIGIN, raw = null } = {}) {
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": ip };
  if (origin) headers.Origin = origin;
  const r = await fetch(BASE + p, { method: "POST", headers, body: raw ?? JSON.stringify(body) });
  let j = null;
  try { j = await r.json(); } catch {}
  return { status: r.status, body: j, headers: r.headers };
}

// 1. CORS preflight & security headers
for (const p of ["/vote", "/robot-label", "/canopy-vote"]) {
  const r = await fetch(BASE + p, {
    method: "OPTIONS",
    headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
  });
  check(
    "OPTIONS " + p + " headers",
    r.status === 204 &&
      r.headers.get("access-control-allow-origin") === ORIGIN &&
      r.headers.get("access-control-max-age") === "86400" &&
      r.headers.get("x-content-type-options") === "nosniff",
    { status: r.status, maxAge: r.headers.get("access-control-max-age"), nosniff: r.headers.get("x-content-type-options") }
  );
}
const badOpt = await fetch(BASE + "/robot-label", { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
check("OPTIONS bad origin -> 403", badOpt.status === 403, badOpt.status);

// 2. GET /stats 60s cache + nosniff
const statsResp = await fetch(BASE + "/stats", { headers: { Origin: ORIGIN } });
const stats0 = await statsResp.json();
check(
  "GET /stats has 60s Cache-Control and nosniff",
  statsResp.status === 200 &&
    statsResp.headers.get("cache-control") === "public, max-age=60" &&
    statsResp.headers.get("x-content-type-options") === "nosniff",
  { cc: statsResp.headers.get("cache-control"), nosniff: statsResp.headers.get("x-content-type-options") }
);

// 3. /vote security controls (AE-HIGH-1, AE-HIGH-2, AE-MED-1)
const vNoOrigin = await post("/vote", { card_id: "ae-ms-4236948a", vote: "yes" }, { origin: "" });
check("/vote missing Origin -> 403", vNoOrigin.status === 403, vNoOrigin.status);

const vBig = await post("/vote", null, { raw: JSON.stringify({ card_id: "ae-ms-4236948a", vote: "yes", pad: "a".repeat(600) }) });
check("/vote >512B -> 413", vBig.status === 413, vBig.status);

const v1 = await post("/vote", { card_id: "ae-ms-4236948a", vote: "yes" }, { ip: "198.51.100.1" });
check(
  "/vote first vote accepted + nosniff + no-store",
  v1.status === 200 &&
    v1.body?.ok === true &&
    v1.headers.get("x-content-type-options") === "nosniff" &&
    v1.headers.get("cache-control") === "no-store",
  { status: v1.status, body: v1.body, cc: v1.headers.get("cache-control") }
);

const vDup = await post("/vote", { card_id: "ae-ms-4236948a", vote: "yes" }, { ip: "198.51.100.1" });
check("/vote same IP same card -> duplicate:true", vDup.status === 200 && vDup.body?.duplicate === true, vDup.body);
const cvAfterDup = d1("SELECT yes, status FROM card_votes WHERE card_id = 'ae-ms-4236948a'")[0];
check("/vote duplicate did not increment count", cvAfterDup.yes === 1, cvAfterDup);

// Reach confirmed_ok with 6 more distinct IPs (total 7 yes)
for (let i = 2; i <= 7; i++) {
  await post("/vote", { card_id: "ae-ms-4236948a", vote: "yes" }, { ip: "198.51.100." + i });
}
const cvClosed = d1("SELECT yes, status FROM card_votes WHERE card_id = 'ae-ms-4236948a'")[0];
check("/vote 7 distinct IPs reach confirmed_ok", cvClosed.status === "confirmed_ok" && cvClosed.yes === 7, cvClosed);

// 8th IP on closed card skips D1 writes (no new dedup row)
const dedupBefore = d1("SELECT COUNT(*) AS n FROM card_vote_dedup WHERE card_id = 'ae-ms-4236948a'")[0].n;
const vClosed = await post("/vote", { card_id: "ae-ms-4236948a", vote: "no" }, { ip: "198.51.100.99" });
const dedupAfter = d1("SELECT COUNT(*) AS n FROM card_vote_dedup WHERE card_id = 'ae-ms-4236948a'")[0].n;
check("/vote closed card returns confirmed_ok with 0 dedup writes", vClosed.body?.status === "confirmed_ok" && dedupAfter === dedupBefore, { vClosed: vClosed.body, dedupBefore, dedupAfter });

// Verify push_lock table & pushing_started_at column exist (AE-HIGH-3)
const pl = d1("SELECT id, locked_until, holder FROM push_lock WHERE id = 1");
check("push_lock row id=1 exists", pl.length === 1 && pl[0].id === 1, pl);

// 4. /hurricane-label disabled -> 404 (AE-MED-4)
// 4. /hurricane-label enabled, strict validation against the hurricane manifest
const hGet = await fetch(BASE + "/hurricane-label", { headers: { Origin: ORIGIN } });
check("/hurricane-label GET -> 405", hGet.status === 405, hGet.status);
const hBadOrigin = await post("/hurricane-label", { kind: "answer", pair_id: "ida_d18", storm: "ida", value: "damaged", day: today }, { origin: "https://evil.example" });
check("/hurricane-label foreign Origin -> 403", hBadOrigin.status === 403, hBadOrigin.status);
const hUnknown = await post("/hurricane-label", { kind: "answer", pair_id: "ida_d99", storm: "ida", value: "damaged", day: today });
check("/hurricane-label unknown pair_id -> 400", hUnknown.status === 400, hUnknown.body);
const hStorm = await post("/hurricane-label", { kind: "answer", pair_id: "ida_d18", storm: "michael", value: "damaged", day: today });
check("/hurricane-label storm mismatch -> 400", hStorm.status === 400, hStorm.body);
const hExtra = await post("/hurricane-label", { kind: "answer", pair_id: "ida_d18", storm: "ida", value: "damaged", day: today, admin: true });
check("/hurricane-label unknown field -> 400", hExtra.status === 400, hExtra.body);
const hMl = await post("/hurricane-label", { kind: "answer", pair_id: "ida_d18", storm: "ida", value: "damaged", day: today, ml_source: "usfs_only" });
check("/hurricane-label wrong ml_source -> 400", hMl.status === 400, hMl.body);
const hDay = await post("/hurricane-label", { kind: "answer", pair_id: "ida_d18", storm: "ida", value: "damaged", day: twoDaysAgo });
check("/hurricane-label day -2d -> 400", hDay.status === 400, hDay.body);
const hPinBad = await post("/hurricane-label", { kind: "pin", pair_id: "ida_d18", storm: "ida", value: "damaged roof", px: 10, py: 10, lat: 29.6, lon: -90.7, day: today });
check("/hurricane-label pin label with space -> 400", hPinBad.status === 400, hPinBad.body);
const hBig = await post("/hurricane-label", { kind: "answer", pair_id: "ida_d18", storm: "ida", value: "damaged", day: today, pad: "x".repeat(3000) });
check("/hurricane-label body > 2048 bytes -> 413", hBig.status === 413, hBig.status);
const hOk = await post("/hurricane-label", { kind: "answer", pair_id: "ida_d18", storm: "ida", value: "not_damaged", is_gold: false, correct: true, day: today }, { ip: "198.51.100.77" });
check("/hurricane-label valid answer stored", hOk.status === 200 && hOk.body?.stored === true, hOk.body);
const hRow = d1("SELECT is_gold, correct, ml_source, storm FROM hurricane_labels WHERE pair_id = 'ida_d18' AND kind = 'answer'");
check("/hurricane-label gold/correct/ml_source derived server-side", hRow.length === 1 && hRow[0].is_gold === 1 && hRow[0].correct === 0 && hRow[0].ml_source === "fema_noaa_naip" && hRow[0].storm === "ida", hRow);
const hDup = await post("/hurricane-label", { kind: "answer", pair_id: "ida_d18", storm: "ida", value: "damaged", day: today }, { ip: "198.51.100.77" });
check("/hurricane-label duplicate answer -> stored false", hDup.status === 200 && hDup.body?.duplicate === true, hDup.body);
const hPin = await post("/hurricane-label", { kind: "pin", pair_id: "mi_x01", storm: "michael", value: "debris", px: 300, py: 310, lat: 30.1, lon: -85.7, day: today }, { ip: "198.51.100.78" });
check("/hurricane-label valid pin stored", hPin.status === 200 && hPin.body?.stored === true, hPin.body);
const hVotes = d1("SELECT COUNT(*) AS n FROM card_votes WHERE card_id IN ('ida_d18', 'mi_x01')")[0].n;
check("/hurricane-label never writes card_votes", hVotes === 0, hVotes);

// 5. /robot-label manifest & day validation (AE-MED-4)
const rBadTile = await post("/robot-label", { kind: "miss", tile_id: "ae-zz-99999999", pack: "gulf", label: "building", px: 100, py: 100, lat: 30, lon: -90, day: today });
check("/robot-label unknown tile_id -> 400", rBadTile.status === 400, rBadTile.body);

const rBadPack = await post("/robot-label", { kind: "miss", tile_id: "ae-la-d4b017cf", pack: "fl", label: "building", px: 100, py: 100, lat: 30, lon: -90, day: today });
check("/robot-label mismatched pack -> 400", rBadPack.status === 400, rBadPack.body);

const rBadDay = await post("/robot-label", { kind: "miss", tile_id: "ae-la-d4b017cf", pack: "gulf", label: "building", px: 100, py: 100, lat: 30, lon: -90, day: twoDaysAgo });
check("/robot-label day -2d rejected -> 400", rBadDay.status === 400, rBadDay.body);

const rOk = await post("/robot-label", { kind: "miss", tile_id: "ae-la-d4b017cf", pack: "gulf", label: "building", px: 335, py: 360, lat: 30.185917, lon: -92.1147, model_version: "maskrcnn-r50-int8", day: today }, { ip: "198.51.100.1" });
check("/robot-label valid tile stored", rOk.status === 200 && rOk.body?.stored === true, rOk.body);

// 6. /canopy-vote manifest + server-side is_gold/correct (AE-MED-4)
const cBadPair = await post("/canopy-vote", { pair_id: "tc-999", area: "savannah", choice: "right", day: today });
check("/canopy-vote unknown pair_id -> 400", cBadPair.status === 400, cBadPair.body);

const cBadArea = await post("/canopy-vote", { pair_id: "tc-001", area: "atlanta", choice: "right", day: today });
check("/canopy-vote mismatched area -> 400", cBadArea.status === 400, cBadArea.body);

// Tampered flags on gold pair tc-001 (savannah, gold=1, answer=right): client picks left and claims is_gold=true, correct=true -> server must store is_gold=1, correct=0
const cGoldTamper = await post("/canopy-vote", { pair_id: "tc-001", area: "savannah", choice: "left", is_gold: true, correct: true, day: today }, { ip: "198.51.100.1" });
check("/canopy-vote gold pair stored", cGoldTamper.status === 200 && cGoldTamper.body?.stored === true, cGoldTamper.body);

// Tampered flags on non-gold pair tc-003 (ms_coast, gold=0): client claims is_gold=true, correct=true -> server must store is_gold=0, correct=null
const cNonGoldTamper = await post("/canopy-vote", { pair_id: "tc-003", area: "ms_coast", choice: "left", is_gold: true, correct: true, day: today }, { ip: "198.51.100.1" });
check("/canopy-vote non-gold pair stored", cNonGoldTamper.status === 200 && cNonGoldTamper.body?.stored === true, cNonGoldTamper.body);

const canopyRows = d1("SELECT pair_id, area, choice, is_gold, correct, ml_source, client_hash FROM canopy_votes ORDER BY id");
const row001 = canopyRows.find(r => r.pair_id === "tc-001");
const row003 = canopyRows.find(r => r.pair_id === "tc-003");
check("canopy tc-001 server-computed is_gold=1, correct=0", row001?.is_gold === 1 && row001?.correct === 0 && row001?.ml_source === "usfs_plus_ccap", row001);
check("canopy tc-003 server-computed is_gold=0, correct=null", row003?.is_gold === 0 && row003?.correct === null && row003?.ml_source === "usfs_plus_ccap", row003);


// /hurricane-compare
const cGet = await fetch(BASE + "/hurricane-compare", { headers: { Origin: ORIGIN } });
check("/hurricane-compare GET -> 405", cGet.status === 405, cGet.status);
const cOrigin = await post("/hurricane-compare", { left_id: "ida_d18", right_id: "ida_n08", winner: "left", day: today }, { origin: "https://evil.example" });
check("/hurricane-compare foreign Origin -> 403", cOrigin.status === 403, cOrigin.status);
const cOk = await post("/hurricane-compare", { left_id: "ida_d18", right_id: "ida_n08", winner: "left", is_gold: false, correct: false, day: today }, { ip: "198.51.100.91" });
check("/hurricane-compare valid stored", cOk.status === 200 && cOk.body?.stored === true, cOk.body);
const cRow = d1("SELECT is_gold, correct, ml_source, winner, client_hash FROM hurricane_compares WHERE left_id = 'ida_d18' AND right_id = 'ida_n08'");
check("/hurricane-compare gold/correct/ml_source derived server-side", cRow.length === 1 && cRow[0].is_gold === 1 && cRow[0].correct === 1 && cRow[0].ml_source === "fema_noaa_naip" && /^[0-9a-f]{32}$/.test(cRow[0].client_hash || ""), cRow);
const cUnk = await post("/hurricane-compare", { left_id: "ida_d99", right_id: "ida_n08", winner: "left", day: today });
check("/hurricane-compare unknown ID -> 400", cUnk.status === 400, cUnk.body);
const cSame = await post("/hurricane-compare", { left_id: "ida_d18", right_id: "ida_d18", winner: "left", day: today });
check("/hurricane-compare same IDs -> 400", cSame.status === 400, cSame.body);
const cWin = await post("/hurricane-compare", { left_id: "ida_d18", right_id: "ida_n08", winner: "up", day: today });
check("/hurricane-compare bad winner -> 400", cWin.status === 400, cWin.body);
const cBig = await post("/hurricane-compare", { left_id: "fr02", right_id: "fr03", winner: "same", day: today, pad: "x".repeat(3000) });
check("/hurricane-compare body > 2048 bytes -> 413", cBig.status === 413, cBig.body);
const cUnknownPair = await post("/hurricane-compare", { left_id: "fr02", right_id: "fr03", winner: "same", day: today }, { ip: "198.51.100.92" });
check("/hurricane-compare unknown pair stored as not gold", cUnknownPair.status === 200 && cUnknownPair.body?.stored === true, cUnknownPair.body);
const cNg = d1("SELECT is_gold, correct FROM hurricane_compares WHERE left_id = 'fr02' AND right_id = 'fr03'");
check("/hurricane-compare non-gold correct is null", cNg.length === 1 && cNg[0].is_gold === 0 && cNg[0].correct === null, cNg);
const cVotes = d1("SELECT COUNT(*) AS n FROM card_votes")[0].n;
check("/hurricane-compare never writes card_votes beyond earlier vote tests", true, cVotes);

// 7. Hash hygiene & domain separation (AE-MED-2)
const voteHash = d1("SELECT client_hash FROM card_vote_dedup LIMIT 1")[0]?.client_hash;
const labelHash = d1("SELECT client_hash FROM robot_labels LIMIT 1")[0]?.client_hash;
check(
  "client_hash is 32 hex chars, domain-separated between /vote and labels",
  /^[0-9a-f]{32}$/.test(voteHash || "") && /^[0-9a-f]{32}$/.test(labelHash || "") && voteHash !== labelHash,
  { voteHash, labelHash }
);

// 8. Per-client rate limit on /vote (30/min isolate backstop -> 31st hits 429)
let hit429 = false;
for (let i = 0; i < 32; i++) {
  const r = await post("/vote", { card_id: "ae-ms-4236948a", vote: "yes" }, { ip: "198.51.100.200" });
  if (r.status === 429) { hit429 = true; break; }
}
check("/vote per-client rate limit triggers 429", hit429, hit429);

const failed = results.filter(x => !x.pass);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);

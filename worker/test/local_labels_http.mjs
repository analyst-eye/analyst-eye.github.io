// AE-21 local Worker test against wrangler dev --local (local D1 only). Never touches remote.
import { execSync } from "node:child_process";
const BASE = process.env.BASE || "http://127.0.0.1:8799";
if (!/^http:\/\/(127\.0\.0\.1|localhost)/.test(BASE)) throw new Error("local only");
const ORIGIN = "https://analyst-eye.github.io";
const W = "/home/box/.npm/_npx/32026684e21afda6/node_modules/.bin/wrangler";
const results = [];
function check(name, cond, detail) { results.push({ name, pass: !!cond, detail }); console.log((cond ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail) : "")); }
function d1(sql) {
  const out = execSync(`cd /workspace/ae-release-prep/worker && CI=1 ${W} d1 execute analyst-eye-swipe --local --persist-to /tmp/ae21/state --json --command ${JSON.stringify(sql)}`, { encoding: "utf8" });
  return JSON.parse(out.slice(out.indexOf("[")))[0].results;
}
const today = new Date().toISOString().slice(0, 10);
async function post(path, body, { ip = "203.0.113.10", origin = ORIGIN, raw = null } = {}) {
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": ip };
  if (origin) headers.Origin = origin;
  const r = await fetch(BASE + path, { method: "POST", headers, body: raw ?? JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, body: j, headers: r.headers };
}
const robotMiss = { kind: "miss", tile_id: "ae-la-d4b017cf", pack: "gulf", label: "building", px: 335, py: 360, lat: 30.185917, lon: -92.1147, box_id: null, model_version: "maskrcnn-r50-int8", day: today };
const robotWrong = { kind: "wrong_box", tile_id: "ae-la-c1c03979", pack: "gulf", label: "building", px: 316.5, py: 345.5, lat: 30.536563, lon: -91.85669, box_id: "b4", model_version: "maskrcnn-r50-int8", day: today };
const canopyAtl = { pair_id: "tc-010", area: "atlanta", choice: "left", is_gold: true, correct: true, ml_source: "usfs_only", day: today };
const canopySav = { pair_id: "tc-001", area: "savannah", choice: "right", is_gold: true, correct: true, ml_source: "usfs_plus_ccap", day: today };
const canopyMs = { pair_id: "tc-003", area: "ms_coast", choice: "left", is_gold: false, correct: null, day: today };
const hurrAns = { kind: "answer", pair_id: "ida-0001", storm: "ida", value: "damaged", is_gold: true, correct: false, day: today };
const hurrPin = { kind: "pin", pair_id: "ida-0001", storm: "ida", value: "damaged_roof", px: 100.2, py: 220.7, lat: 29.5, lon: -90.1, day: today };

// baseline /stats and card_votes
const stats0 = await (await fetch(BASE + "/stats", { headers: { Origin: ORIGIN } })).json();
const cv0 = d1("SELECT COUNT(*) AS n, COALESCE(SUM(yes+no+unsure),0) AS v FROM card_votes")[0];

// CORS preflight on each new route
for (const p of ["/robot-label", "/canopy-vote", "/hurricane-label"]) {
  const r = await fetch(BASE + p, { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  check("CORS preflight " + p, r.status === 204 && r.headers.get("access-control-allow-origin") === ORIGIN, { status: r.status, acao: r.headers.get("access-control-allow-origin") });
}
const bad = await fetch(BASE + "/robot-label", { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
check("CORS preflight from other origin rejected", bad.status === 403, bad.status);
const badPost = await post("/robot-label", robotMiss, { origin: "https://evil.example" });
check("POST from other origin rejected", badPost.status === 403, badPost.status);

// valid inserts
let r = await post("/robot-label", robotMiss);
check("robot miss insert", r.status === 200 && r.body.stored === true, r);
check("robot miss response carries CORS", r.headers.get("access-control-allow-origin") === ORIGIN);
r = await post("/robot-label", robotWrong);
check("robot wrong_box insert", r.status === 200 && r.body.stored === true, r);
r = await post("/canopy-vote", canopyAtl);
check("canopy atlanta insert", r.status === 200 && r.body.stored === true, r);
r = await post("/canopy-vote", canopySav);
check("canopy savannah insert", r.status === 200 && r.body.stored === true, r);
r = await post("/canopy-vote", canopyMs);
check("canopy ms_coast insert (ml_source omitted -> derived)", r.status === 200 && r.body.stored === true, r);
r = await post("/hurricane-label", hurrAns);
check("hurricane answer insert", r.status === 200 && r.body.stored === true, r);
r = await post("/hurricane-label", hurrPin);
check("hurricane pin insert", r.status === 200 && r.body.stored === true, r);

// dedup
r = await post("/robot-label", robotMiss);
check("robot miss duplicate -> 200 dedup", r.status === 200 && r.body.duplicate === true, r);
r = await post("/robot-label", robotWrong);
check("robot wrong_box duplicate -> 200 dedup", r.status === 200 && r.body.duplicate === true, r);
r = await post("/canopy-vote", { ...canopyAtl, choice: "right", correct: false });
check("canopy duplicate (same client+pair+day) -> 200 dedup", r.status === 200 && r.body.duplicate === true, r);
r = await post("/hurricane-label", hurrAns);
check("hurricane answer duplicate -> 200 dedup", r.status === 200 && r.body.duplicate === true, r);
r = await post("/hurricane-label", hurrPin);
check("hurricane pin duplicate -> 200 dedup", r.status === 200 && r.body.duplicate === true, r);
r = await post("/robot-label", robotMiss, { ip: "203.0.113.99" });
check("same pin from different client stored", r.status === 200 && r.body.stored === true, r);

// bad input -> 400
const badCases = [
  ["/robot-label", { ...robotMiss, kind: "delete" }, "bad kind"],
  ["/robot-label", { ...robotMiss, label: "tank" }, "bad label"],
  ["/robot-label", { ...robotMiss, pack: "mars" }, "bad pack"],
  ["/robot-label", { ...robotMiss, px: 641 }, "px out of range"],
  ["/robot-label", { ...robotMiss, lat: 123 }, "lat out of range"],
  ["/robot-label", { ...robotMiss, lon: "-92" }, "lon as string"],
  ["/robot-label", { ...robotWrong, box_id: null }, "wrong_box without box_id"],
  ["/robot-label", { ...robotMiss, box_id: "b1" }, "miss with box_id"],
  ["/robot-label", { ...robotMiss, tile_id: "x".repeat(80) }, "tile_id too long"],
  ["/robot-label", { ...robotMiss, day: "2020-01-01" }, "day far from today"],
  ["/robot-label", { ...robotMiss, model_version: "<script>" }, "bad model_version"],
  ["/canopy-vote", { ...canopyAtl, choice: "top" }, "bad choice"],
  ["/canopy-vote", { ...canopyAtl, area: "moon" }, "bad area"],
  ["/canopy-vote", { ...canopyAtl, ml_source: "usfs_plus_ccap" }, "atlanta tagged usfs_plus_ccap"],
  ["/canopy-vote", { ...canopySav, ml_source: "usfs_only" }, "savannah tagged usfs_only"],
  ["/canopy-vote", { ...canopyMs, correct: true }, "correct on non-gold"],
  ["/canopy-vote", { ...canopyAtl, pair_id: "tc-1" }, "bad pair_id"],
  ["/hurricane-label", { ...hurrAns, value: "destroyed" }, "bad hurricane answer value"],
  ["/hurricane-label", { ...hurrPin, lat: null }, "pin missing lat"],
  ["/hurricane-label", { ...hurrPin, value: "damaged" }, "pin with answer value"],
];
for (const [p, b, name] of badCases) {
  r = await post(p, b, { ip: "198.51.100.7" });
  check("400 " + name, r.status === 400, { status: r.status, body: r.body });
}
r = await post("/robot-label", null, { raw: "{not json", ip: "198.51.100.7" });
check("400 invalid JSON", r.status === 400, r.status);
r = await post("/robot-label", null, { raw: "[1,2]", ip: "198.51.100.7" });
check("400 JSON array", r.status === 400, r.status);
r = await fetch(BASE + "/robot-label", { method: "GET", headers: { Origin: ORIGIN } });
check("405 GET on label route", r.status === 405, r.status);

// 413
r = await post("/robot-label", { ...robotMiss, pad: "x".repeat(3000) }, { ip: "198.51.100.7" });
check("413 oversized body (>2 KB)", r.status === 413, r.status);
r = await post("/canopy-vote", null, { raw: JSON.stringify(canopyAtl) + " ".repeat(2100), ip: "198.51.100.7" });
check("413 oversized padded canopy body", r.status === 413, r.status);

// per-client rate limit (30/min per client hash, per isolate)
let got429 = 0, statuses = {};
for (let i = 0; i < 40; i++) {
  r = await post("/robot-label", { ...robotMiss, px: 10 + i, py: 20 }, { ip: "192.0.2.55" });
  statuses[r.status] = (statuses[r.status] || 0) + 1;
  if (r.status === 429) got429++;
}
check("per-client rate limit returns 429", got429 > 0, statuses);

// daily global cap (LABEL_DAILY_WRITE_CAP=40 on this dev server)
const before = d1("SELECT writes FROM label_write_budget WHERE utc_day = '" + today + "'")[0]?.writes ?? 0;
let capHit = null; const capStatuses = {};
for (let i = 0; i < 60 && !capHit; i++) {
  r = await post("/canopy-vote", { ...canopySav, pair_id: "tc-" + String(100 + i) }, { ip: "192.0.2." + (100 + i) });
  capStatuses[r.status] = (capStatuses[r.status] || 0) + 1;
  if (r.status === 429 && r.body?.error === "Daily label limit reached") capHit = i;
}
const budget = d1("SELECT writes FROM label_write_budget WHERE utc_day = '" + today + "'")[0]?.writes;
check("daily write cap stops label writes with 429", capHit !== null && Number(budget) === 40, { capHit, budget, before, capStatuses });
r = await post("/robot-label", { ...robotMiss, px: 500 }, { ip: "192.0.2.200" });
check("after cap, other label routes also 429", r.status === 429, r);

// /vote and /stats unchanged and still work after cap
const v = await post("/vote", { card_id: "ae-ms-4236948a", vote: "yes" });
check("/vote still works after label cap", v.status === 200 && v.body.ok === true, v);
const stats1 = await (await fetch(BASE + "/stats", { headers: { Origin: ORIGIN } })).json();
check("/stats counts the vote (+1) and ignores label tables", stats1.total_votes === stats0.total_votes + 1, { stats0, stats1 });
const cv1 = d1("SELECT COUNT(*) AS n, COALESCE(SUM(yes+no+unsure),0) AS v FROM card_votes")[0];
check("card_votes changed only by the /vote call", cv1.v === cv0.v + 1, { cv0, cv1 });

// DB contents
const rl = d1("SELECT kind, tile_id, pack, label, px, py, box_id, model_version, day, client_hash FROM robot_labels ORDER BY id");
const cvv = d1("SELECT pair_id, area, choice, is_gold, correct, ml_source, day, client_hash FROM canopy_votes ORDER BY id LIMIT 8");
const hl = d1("SELECT kind, pair_id, storm, value, is_gold, correct, px, py, lat, lon, client_hash FROM hurricane_labels ORDER BY id");
console.log(JSON.stringify({ rl, cvv, hl }, null, 1));
check("robot_labels rows: miss + wrong_box stored", rl.some(x => x.kind === "miss") && rl.some(x => x.kind === "wrong_box" && x.box_id === "b4"), rl.length);
check("client_hash is 32 hex chars, no raw IP", rl.concat(cvv, hl).every(x => /^[0-9a-f]{32}$/.test(x.client_hash)) && !JSON.stringify([rl, cvv, hl]).includes("203.0.113"), rl[0]?.client_hash);
const tags = d1("SELECT area, ml_source, COUNT(*) AS n FROM canopy_votes GROUP BY area, ml_source");
check("ml_source tags: atlanta=usfs_only, ms_coast/savannah=usfs_plus_ccap", tags.every(t => t.ml_source === (t.area === "atlanta" ? "usfs_only" : "usfs_plus_ccap")) && tags.length === 3, tags);
check("hurricane rows stored", hl.length === 2, hl.length);
const failed = results.filter(x => !x.pass);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);

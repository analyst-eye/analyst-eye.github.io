/**
 * Analyst Eye proprietary label endpoints (robot-missed, tree canopy, hurricane schema-ready).
 *
 * Separate from /vote: never touches card_votes, MapRoulette challenge 57670, or OpenStreetMap.
 * Privacy: the client IP is read only to compute a daily-rotating truncated HMAC-SHA256
 * (client_hash) with LABEL_HASH_SALT + UTC day. Raw IPs are never stored or logged, and hashes
 * cannot be linked across days.
 */
import defaultRobotManifest from "./robot-manifest.json" with { type: "json" };
import robotFeatureTypes from "../../assets/robot-feature-types.json" with { type: "json" };
import defaultCanopyManifest from "./canopy-manifest.json" with { type: "json" };
import defaultHurricaneManifest from "./hurricane-manifest.json" with { type: "json" };
import defaultCompareGold from "./hurricane-compare-gold.json" with { type: "json" };

export const MAX_BODY_BYTES = 2048;
export const DEFAULT_DAILY_WRITE_CAP = 8000; // label rows per UTC day, across all three tables
const PER_CLIENT_PER_MINUTE = 30;
const PER_ISOLATE_PER_MINUTE = 600;

const ROBOT_KINDS = new Set(["miss", "wrong_box"]);
const ROBOT_LABELS = new Set(["building", "water", "road", "tower", "other"]);
const ROBOT_FEATURE_TYPES = new Set(robotFeatureTypes.map(row => row[0]));
const ROBOT_PACKS = new Set(["gulf", "fl", "ga", "sc"]);
const CANOPY_AREAS = { atlanta: "usfs_only", ms_coast: "usfs_plus_ccap", savannah: "usfs_plus_ccap" };
const CANOPY_CHOICES = new Set(["left", "right"]);
const ML_SOURCES = new Set(["usfs_only", "usfs_plus_ccap"]);
const HURR_KINDS = new Set(["answer", "pin"]);
const HURR_ANSWERS = new Set(["damaged", "not_damaged"]);
const HURR_PIN_LABELS = new Set(["damaged_roof", "flooded_road", "debris", "other"]);
// Server-assigned provenance tag for hurricane labels (never taken from the client).
export const HURR_ML_SOURCE = "fema_noaa_naip";
const HURR_KEYS = new Set(["kind", "pair_id", "storm", "value", "is_gold", "correct", "px", "py", "lat", "lon", "day", "ml_source"]);
const CMP_KEYS = new Set(["left_id", "right_id", "winner", "is_gold", "correct", "day", "ml_source"]);
const CMP_WINNERS = new Set(["left", "right", "same"]);
const HURR_ID_RE = /^[a-z]{2,4}_?[a-z]?\d{2,3}$/;

const TILE_RE = /^ae-[a-z0-9-]{1,37}$/;
const BOX_RE = /^b\d{1,4}$/;
const MODEL_RE = /^[A-Za-z0-9._-]{1,40}$/;
const PAIR_RE = /^tc-\d{3}$/;
const HURR_PAIR_RE = /^[A-Za-z0-9._-]{1,64}$/;
const STORM_RE = /^[a-z0-9_-]{1,32}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Per-isolate sliding counters (best effort; RATE_LIMITER + D1 daily budget are the global guards).
const clientHits = new Map();
let isolateHits = [];

export function _resetRateLimits() {
  clientHits.clear();
  isolateHits = [];
}

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }
function inRange(v, lo, hi) { return isNum(v) && v >= lo && v <= hi; }
function round1(v) { return Math.round(v * 10) / 10; }
function round6(v) { return Math.round(v * 1e6) / 1e6; }

export function validDay(day, now) {
  if (typeof day !== "string" || !DAY_RE.test(day)) return false;
  const t = Date.parse(day + "T00:00:00Z");
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== day) return false;
  // Client "day" is a local date; allow strictly +/- 1 UTC day around the current UTC date.
  const todayUtc = Date.parse(now.toISOString().slice(0, 10) + "T00:00:00Z");
  return Math.abs(t - todayUtc) <= 86400000;
}

function optBool(v) {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v === "boolean") return { ok: true, value: v ? 1 : 0 };
  return { ok: false };
}

export function validateRobot(b, now, robotManifest = defaultRobotManifest) {
  if (!ROBOT_KINDS.has(b.kind)) return "kind must be miss or wrong_box";
  if (typeof b.tile_id !== "string" || !TILE_RE.test(b.tile_id)) return "invalid tile_id";
  if (!Object.prototype.hasOwnProperty.call(robotManifest, b.tile_id)) return "unknown tile_id";
  if (!ROBOT_PACKS.has(b.pack)) return "invalid pack";
  if (robotManifest[b.tile_id] !== b.pack) return "pack does not match tile_id";
  if (b.action !== undefined && b.action !== null && b.action !== "retract") return "invalid action";
  const retract = b.action === "retract";
  if (!retract && !ROBOT_LABELS.has(b.label)) return "invalid label";
  let feature = "building";
  if (b.feature_type !== undefined && b.feature_type !== null && b.feature_type !== "") {
    if (typeof b.feature_type !== "string" || b.feature_type.length > 32) return "invalid feature_type";
    if (!ROBOT_FEATURE_TYPES.has(b.feature_type)) return "invalid feature_type";
    feature = b.feature_type;
  } else if (typeof b.label === "string" && (ROBOT_FEATURE_TYPES.has(b.label) || ROBOT_LABELS.has(b.label))) {
    feature = b.label;
  }
  if (!inRange(b.px, 0, 640) || !inRange(b.py, 0, 640)) return "px/py out of range";
  if (!retract && (!inRange(b.lat, -90, 90) || !inRange(b.lon, -180, 180))) return "lat/lon out of range";
  let box = null;
  if (b.kind === "wrong_box") {
    if (typeof b.box_id !== "string" || !BOX_RE.test(b.box_id)) return "wrong_box needs box_id";
    box = b.box_id;
  } else if (b.box_id !== undefined && b.box_id !== null) {
    return "miss must not carry box_id";
  }
  let mv = null;
  if (b.model_version !== undefined && b.model_version !== null) {
    if (typeof b.model_version !== "string" || !MODEL_RE.test(b.model_version)) return "invalid model_version";
    mv = b.model_version;
  }
  if (!validDay(b.day, now)) return "invalid day";
  const legacy = new Set(["building", "water", "road", "tower", "other"]);
  const mappedLabel = legacy.has(feature) ? feature : "other";
  return {
    action: retract ? "retract" : "store",
    kind: b.kind, tile_id: b.tile_id, pack: b.pack, label: retract ? (b.label || "building") : mappedLabel, feature_type: feature,
    px: round1(b.px), py: round1(b.py), lat: round6(b.lat), lon: round6(b.lon),
    box_id: box, model_version: mv, day: b.day,
  };
}

export function validateCanopy(b, now, canopyManifest = defaultCanopyManifest) {
  if (typeof b.pair_id !== "string" || !PAIR_RE.test(b.pair_id)) return "invalid pair_id";
  if (!Object.prototype.hasOwnProperty.call(canopyManifest, b.pair_id)) return "unknown pair_id";
  const entry = canopyManifest[b.pair_id];
  if (typeof b.area !== "string" || !Object.prototype.hasOwnProperty.call(CANOPY_AREAS, b.area)) return "invalid area";
  if (b.area !== entry.area) return "area does not match pair_id";
  if (!CANOPY_CHOICES.has(b.choice)) return "choice must be left or right";
  const expected = CANOPY_AREAS[entry.area];
  if (b.ml_source !== undefined && b.ml_source !== null) {
    if (!ML_SOURCES.has(b.ml_source)) return "invalid ml_source";
    if (b.ml_source !== expected) return "ml_source does not match area";
  }
  if (!validDay(b.day, now)) return "invalid day";
  // Derive is_gold, correct, and ml_source strictly server-side from the bundled manifest;
  // client-supplied is_gold/correct flags are never trusted.
  const isGold = entry.gold ? 1 : 0;
  const correct = isGold === 1 ? (b.choice === entry.answer ? 1 : 0) : null;
  return {
    pair_id: b.pair_id, area: entry.area, choice: b.choice,
    is_gold: isGold,
    correct,
    ml_source: expected,
    day: b.day,
  };
}

export function validateHurricane(b, now, hurricaneManifest = defaultHurricaneManifest) {
  // Strict schema: reject any field outside the known set.
  for (const k of Object.keys(b)) {
    if (!HURR_KEYS.has(k)) return "unknown field";
  }
  if (!HURR_KINDS.has(b.kind)) return "kind must be answer or pin";
  if (typeof b.pair_id !== "string" || !HURR_ID_RE.test(b.pair_id)) return "invalid pair_id";
  if (!Object.prototype.hasOwnProperty.call(hurricaneManifest, b.pair_id)) return "unknown pair_id";
  const entry = hurricaneManifest[b.pair_id];
  if (typeof b.storm !== "string" || !STORM_RE.test(b.storm)) return "invalid storm";
  if (b.storm !== entry.storm) return "storm does not match pair_id";
  if (b.kind === "answer" ? !HURR_ANSWERS.has(b.value) : !HURR_PIN_LABELS.has(b.value)) return "invalid value";
  // Client is_gold/correct are accepted for compatibility but never trusted; both are derived below.
  if (!optBool(b.is_gold).ok) return "is_gold must be boolean";
  if (!optBool(b.correct).ok) return "correct must be boolean or null";
  if (b.ml_source !== undefined && b.ml_source !== null && b.ml_source !== HURR_ML_SOURCE) return "invalid ml_source";
  const coords = {};
  for (const [k, lo, hi] of [["px", 0, 640], ["py", 0, 640], ["lat", -90, 90], ["lon", -180, 180]]) {
    const v = b[k];
    if (v === undefined || v === null) {
      if (b.kind === "pin") return "pin needs px, py, lat, lon";
      coords[k] = null;
    } else {
      if (b.kind === "answer") return "answer must not carry coordinates";
      if (!inRange(v, lo, hi)) return k + " out of range";
      coords[k] = k === "px" || k === "py" ? round1(v) : round6(v);
    }
  }
  if (!validDay(b.day, now)) return "invalid day";
  const isGold = entry.gold ? 1 : 0;
  const correct = b.kind === "answer" && isGold === 1 ? (b.value === entry.answer ? 1 : 0) : null;
  return {
    kind: b.kind, pair_id: b.pair_id, storm: entry.storm, value: b.value,
    is_gold: isGold, correct,
    ml_source: HURR_ML_SOURCE,
    ...coords, day: b.day,
  };
}


export function validateHurricaneCompare(b, now, hurricaneManifest = defaultHurricaneManifest, goldPairs = defaultCompareGold) {
  for (const k of Object.keys(b)) {
    if (!CMP_KEYS.has(k)) return "unknown field";
  }
  if (typeof b.left_id !== "string" || !HURR_ID_RE.test(b.left_id)) return "invalid left_id";
  if (typeof b.right_id !== "string" || !HURR_ID_RE.test(b.right_id)) return "invalid right_id";
  if (!Object.prototype.hasOwnProperty.call(hurricaneManifest, b.left_id)) return "unknown left_id";
  if (!Object.prototype.hasOwnProperty.call(hurricaneManifest, b.right_id)) return "unknown right_id";
  if (b.left_id === b.right_id) return "left_id and right_id must differ";
  if (!CMP_WINNERS.has(b.winner)) return "winner must be left, right or same";
  if (!optBool(b.is_gold).ok) return "is_gold must be boolean";
  if (!optBool(b.correct).ok) return "correct must be boolean or null";
  if (b.ml_source !== undefined && b.ml_source !== null && b.ml_source !== HURR_ML_SOURCE) return "invalid ml_source";
  if (!validDay(b.day, now)) return "invalid day";
  const key = [b.left_id, b.right_id].sort().join("|");
  const goldWinner = Object.prototype.hasOwnProperty.call(goldPairs, key) ? goldPairs[key] : null;
  const isGold = goldWinner ? 1 : 0;
  let correct = null;
  if (isGold) {
    if (b.winner === "same") correct = 0;
    else {
      const picked = b.winner === "left" ? b.left_id : b.right_id;
      correct = picked === goldWinner ? 1 : 0;
    }
  }
  return {
    left_id: b.left_id,
    right_id: b.right_id,
    winner: b.winner,
    is_gold: isGold,
    correct,
    ml_source: HURR_ML_SOURCE,
    day: b.day,
  };
}

export async function clientHash(request, salt, utcDay, domain = "ae-labels") {
  const ip = request.headers.get("CF-Connecting-IP") || "no-ip";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${domain}:${utcDay}:${ip}`));
  return [...new Uint8Array(sig)].slice(0, 16).map(x => x.toString(16).padStart(2, "0")).join("");
}

function perClientLimited(hash, nowMs) {
  const cutoff = nowMs - 60000;
  isolateHits = isolateHits.filter(t => t > cutoff);
  if (isolateHits.length >= PER_ISOLATE_PER_MINUTE) return true;
  const arr = (clientHits.get(hash) || []).filter(t => t > cutoff);
  if (arr.length >= PER_CLIENT_PER_MINUTE) { clientHits.set(hash, arr); return true; }
  arr.push(nowMs);
  clientHits.set(hash, arr);
  isolateHits.push(nowMs);
  if (clientHits.size > 5000) {
    for (const [k, v] of clientHits) { if (!v.length || v[v.length - 1] <= cutoff) clientHits.delete(k); }
  }
  return false;
}

export async function readCapped(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maxBytes) return { tooBig: true };
  if (!request.body) return { text: "" };
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { try { await reader.cancel(); } catch {} return { tooBig: true }; }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return { text: new TextDecoder().decode(buf) };
}

const ROUTES = {
  "/robot-label": { validate: validateRobot, table: "robot_labels" },
  "/canopy-vote": { validate: validateCanopy, table: "canopy_votes" },
  // Hurricane labels: proprietary Analyst Eye data, stored only in hurricane_labels (never OSM or MapRoulette).
  "/hurricane-label": { validate: validateHurricane, table: "hurricane_labels" },
  // Pairwise hurricane comparisons: proprietary, stored only in hurricane_compares.
  "/hurricane-compare": { validate: validateHurricaneCompare, table: "hurricane_compares" },
};

export function isLabelRoute(pathname) {
  return Object.prototype.hasOwnProperty.call(ROUTES, pathname);
}

const INSERTS = {
  robot_labels: {
    sql: `INSERT INTO robot_labels (kind, tile_id, pack, label, feature_type, px, py, lat, lon, box_id, model_version, day, client_hash, retracted)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
          ON CONFLICT(client_hash, day, tile_id, px, py) WHERE kind = 'miss'
          DO UPDATE SET feature_type = excluded.feature_type, label = excluded.label, retracted = 0`,
    wrongSql: `INSERT INTO robot_labels (kind, tile_id, pack, label, feature_type, px, py, lat, lon, box_id, model_version, day, client_hash, retracted)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
          ON CONFLICT(client_hash, day, tile_id, box_id) WHERE kind = 'wrong_box'
          DO UPDATE SET retracted = 0`,
    vals: (v, h) => [v.kind, v.tile_id, v.pack, v.label, v.feature_type || "building", v.px, v.py, v.lat, v.lon, v.box_id, v.model_version, v.day, h],
  },
  canopy_votes: {
    sql: `INSERT OR IGNORE INTO canopy_votes (pair_id, area, choice, is_gold, correct, ml_source, day, client_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    vals: (v, h) => [v.pair_id, v.area, v.choice, v.is_gold, v.correct, v.ml_source, v.day, h],
  },
  hurricane_compares: {
    sql: `INSERT OR IGNORE INTO hurricane_compares (left_id, right_id, winner, is_gold, correct, day, client_hash, ml_source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    vals: (v, h) => [v.left_id, v.right_id, v.winner, v.is_gold, v.correct, v.day, h, v.ml_source],
  },
  hurricane_labels: {
    sql: `INSERT OR IGNORE INTO hurricane_labels (kind, pair_id, storm, value, is_gold, correct, px, py, lat, lon, day, client_hash, ml_source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    vals: (v, h) => [v.kind, v.pair_id, v.storm, v.value, v.is_gold, v.correct, v.px, v.py, v.lat, v.lon, v.day, h, v.ml_source],
  },
};

export async function handleLabel(request, env, allowedOrigin, jsonResp) {
  const url = new URL(request.url);
  const route = ROUTES[url.pathname];
  // Routes behind a feature flag return 404 until explicitly enabled.
  if (route.featureFlag && String(env[route.featureFlag] || "false").toLowerCase() !== "true") {
    return jsonResp({ error: "Not found" }, 404, allowedOrigin);
  }
  if (request.method !== "POST") return jsonResp({ error: "Method not allowed" }, 405, allowedOrigin);

  const raw = await readCapped(request, MAX_BODY_BYTES);
  if (raw.tooBig) return jsonResp({ error: "Payload too large" }, 413, allowedOrigin);
  let body;
  try { body = JSON.parse(raw.text); } catch { return jsonResp({ error: "Invalid JSON" }, 400, allowedOrigin); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return jsonResp({ error: "Invalid JSON object" }, 400, allowedOrigin);

  const now = new Date();
  const v = route.validate(body, now);
  if (typeof v === "string") return jsonResp({ error: v }, 400, allowedOrigin);

  const salt = env.LABEL_HASH_SALT || "";
  if (!salt) return jsonResp({ error: "Label storage not configured" }, 503, allowedOrigin);

  const utcDay = now.toISOString().slice(0, 10);
  const hash = await clientHash(request, salt, utcDay, "ae-labels");
  if (perClientLimited(hash, now.getTime())) return jsonResp({ error: "Rate limit exceeded" }, 429, allowedOrigin);

  // Built-in Cloudflare rate limiter, keyed on the daily hash (never the raw IP), separate key space from /vote.
  if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === "function") {
    try {
      const rl = await env.RATE_LIMITER.limit({ key: "labels:" + hash });
      if (!rl.success) return jsonResp({ error: "Rate limit exceeded" }, 429, allowedOrigin);
    } catch {}
  }

  const cap = Math.max(0, Number(env.LABEL_DAILY_WRITE_CAP ?? DEFAULT_DAILY_WRITE_CAP) || 0);
  const ins = INSERTS[route.table];

  try {
    if (route.table === "robot_labels" && v.action === "retract") {
      let rsql, rargs;
      if (v.kind === "miss") {
        rsql = "UPDATE robot_labels SET retracted = 1 WHERE client_hash = ? AND day = ? AND kind = 'miss' AND tile_id = ? AND px = ? AND py = ? AND retracted = 0";
        rargs = [hash, v.day, v.tile_id, v.px, v.py];
      } else {
        rsql = "UPDATE robot_labels SET retracted = 1 WHERE client_hash = ? AND day = ? AND kind = 'wrong_box' AND tile_id = ? AND box_id = ? AND retracted = 0";
        rargs = [hash, v.day, v.tile_id, v.box_id];
      }
      const rres = await env.DB.prepare(rsql).bind(...rargs).run();
      const rchanged = Number(rres?.meta?.changes ?? 0);
      return jsonResp({ ok: true, retracted: rchanged > 0 }, 200, allowedOrigin);
    }

    // Same client, same pin: update the existing row and do not spend the daily budget again.
    if (route.table === "robot_labels") {
      const existing = await findDuplicate(env, route.table, v, hash);
      if (existing) {
        const usql = v.kind === "miss" ? ins.sql : ins.wrongSql;
        await env.DB.prepare(usql).bind(...ins.vals(v, hash)).run();
        return jsonResp({ ok: true, stored: true, updated: true }, 200, allowedOrigin);
      }
    } else {
      const dup = await findDuplicate(env, route.table, v, hash);
      if (dup) return jsonResp({ ok: true, stored: false, duplicate: true }, 200, allowedOrigin);
    }

    // Fast read-only cap check (0 writes when already at cap).
    const budget = await env.DB.prepare("SELECT writes FROM label_write_budget WHERE utc_day = ?").bind(utcDay).first();
    if (Number(budget?.writes || 0) >= cap) return jsonResp({ error: "Daily label limit reached" }, 429, allowedOrigin);

    // Atomic conditional budget reservation (eliminates TOCTOU race under concurrency).
    await env.DB.prepare("INSERT OR IGNORE INTO label_write_budget (utc_day, writes) VALUES (?, 0)").bind(utcDay).run();
    const budgetRes = await env.DB.prepare(
      "UPDATE label_write_budget SET writes = writes + 1 WHERE utc_day = ? AND writes < ?"
    ).bind(utcDay, cap).run();
    if (!Number(budgetRes?.meta?.changes ?? 0)) {
      return jsonResp({ error: "Daily label limit reached" }, 429, allowedOrigin);
    }

    const writeSql = route.table === "robot_labels" ? (v.kind === "miss" ? ins.sql : ins.wrongSql) : ins.sql;
    const res = await env.DB.prepare(writeSql).bind(...ins.vals(v, hash)).run();
    const changed = Number(res?.meta?.changes ?? 0);
    if (!changed) return jsonResp({ ok: true, stored: false, duplicate: true }, 200, allowedOrigin);

    return jsonResp({ ok: true, stored: true }, 200, allowedOrigin);
  } catch {
    // Missing migration or D1 error: fail closed for labels only; /vote is unaffected.
    return jsonResp({ error: "Label storage unavailable" }, 503, allowedOrigin);
  }
}

async function findDuplicate(env, table, v, hash) {
  let sql, args;
  if (table === "robot_labels") {
    if (v.kind === "miss") {
      sql = "SELECT 1 AS x FROM robot_labels WHERE client_hash = ? AND day = ? AND kind = 'miss' AND tile_id = ? AND px = ? AND py = ? LIMIT 1";
      args = [hash, v.day, v.tile_id, v.px, v.py];
    } else {
      sql = "SELECT 1 AS x FROM robot_labels WHERE client_hash = ? AND day = ? AND kind = 'wrong_box' AND tile_id = ? AND box_id = ? LIMIT 1";
      args = [hash, v.day, v.tile_id, v.box_id];
    }
  } else if (table === "canopy_votes") {
    sql = "SELECT 1 AS x FROM canopy_votes WHERE client_hash = ? AND day = ? AND pair_id = ? LIMIT 1";
    args = [hash, v.day, v.pair_id];
  } else if (table === "hurricane_compares") {
    sql = "SELECT 1 AS x FROM hurricane_compares WHERE client_hash = ? AND day = ? AND ((left_id = ? AND right_id = ?) OR (left_id = ? AND right_id = ?)) LIMIT 1";
    args = [hash, v.day, v.left_id, v.right_id, v.right_id, v.left_id];
  } else if (v.kind === "answer") {
    sql = "SELECT 1 AS x FROM hurricane_labels WHERE client_hash = ? AND day = ? AND kind = 'answer' AND pair_id = ? LIMIT 1";
    args = [hash, v.day, v.pair_id];
  } else {
    sql = "SELECT 1 AS x FROM hurricane_labels WHERE client_hash = ? AND day = ? AND kind = 'pin' AND pair_id = ? AND value = ? AND px = ? AND py = ? LIMIT 1";
    args = [hash, v.day, v.pair_id, v.value, v.px, v.py];
  }
  return env.DB.prepare(sql).bind(...args).first();
}

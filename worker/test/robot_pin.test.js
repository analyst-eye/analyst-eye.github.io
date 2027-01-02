
import { describe, it, expect, beforeEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { handleLabel, _resetRateLimits } from "../src/labels.js";

const MIG = path.resolve(import.meta.dirname, "../migrations");

function d1From(db) {
  return {
    prepare(sql) {
      const stmt = {
        _params: [],
        bind(...params) { this._params = params; return this; },
        async first() {
          const row = db.prepare(sql).get(...this._params);
          return row ?? null;
        },
        async run() {
          const info = db.prepare(sql).run(...this._params);
          return { meta: { changes: Number(info.changes) } };
        },
        async all() {
          return { results: db.prepare(sql).all(...this._params) };
        },
      };
      return stmt;
    },
  };
}

function applyMigrations(db, through) {
  const files = fs.readdirSync(MIG).filter(f => f.endsWith(".sql")).sort();
  for (const f of files) {
    if (through && f > through) break;
    db.exec(fs.readFileSync(path.join(MIG, f), "utf8"));
  }
}

function jsonResp(body, status, origin) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "access-control-allow-origin": origin || "" } });
}

const today = new Date().toISOString().slice(0, 10);
const tile = "ae-la-d4b017cf";

function req(body, ip) {
  return new Request("https://worker.test/robot-label", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify(body),
  });
}

async function post(env, body, ip) {
  const res = await handleLabel(req(body, ip), env, "https://analyst-eye.github.io", jsonResp);
  return { status: res.status, body: await res.json() };
}

const pin = (extra = {}) => ({
  kind: "miss", tile_id: tile, pack: "gulf", label: "building", feature_type: "building",
  px: 120.4, py: 140.2, lat: 30.18, lon: -92.11, day: today, ...extra,
});

let db, env;
beforeEach(() => {
  _resetRateLimits();
  db = new DatabaseSync(":memory:");
  applyMigrations(db);
  env = { DB: d1From(db), LABEL_HASH_SALT: "test-hmac-salt-value" };
});

describe("robot pin upsert and retract", () => {
  it("upserts a later type onto the same pin and keeps one row", async () => {
    const a = await post(env, pin(), "198.51.100.31");
    const b = await post(env, pin({ feature_type: "pier", label: "building" }), "198.51.100.31");
    const rows = db.prepare("SELECT label, feature_type, retracted FROM robot_labels").all();
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.body.updated).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0].feature_type).toBe("pier");
    expect(rows[0].label).toBe("other");
    expect(rows[0].retracted).toBe(0);
  });

  it("maps a legacy feature type onto the stored label", async () => {
    await post(env, pin({ px: 200, py: 210 }), "198.51.100.32");
    await post(env, pin({ px: 200, py: 210, label: "water", feature_type: undefined }), "198.51.100.32");
    const rows = db.prepare("SELECT label, feature_type FROM robot_labels").all();
    expect(rows).toHaveLength(1);
    expect(rows[0].feature_type).toBe("water");
    expect(rows[0].label).toBe("water");
  });

  it("retracts only the requesting client's own row", async () => {
    await post(env, pin({ px: 80, py: 90 }), "198.51.100.41");
    await post(env, pin({ px: 80, py: 90 }), "198.51.100.42");
    const before = db.prepare("SELECT client_hash, retracted FROM robot_labels ORDER BY id").all();
    expect(before).toHaveLength(2);
    const r = await post(env, { action: "retract", kind: "miss", tile_id: tile, pack: "gulf", px: 80, py: 90, day: today }, "198.51.100.41");
    const after = db.prepare("SELECT client_hash, retracted FROM robot_labels ORDER BY id").all();
    expect(r.status).toBe(200);
    expect(r.body.retracted).toBe(true);
    expect(after[0].client_hash).toBe(before[0].client_hash);
    expect(after[0].retracted).toBe(1);
    expect(after[1].retracted).toBe(0);
  });

  it("retract of a missing row succeeds without creating one", async () => {
    const r = await post(env, { action: "retract", kind: "miss", tile_id: tile, pack: "gulf", px: 10, py: 11, day: today }, "198.51.100.51");
    const n = db.prepare("SELECT COUNT(*) AS n FROM robot_labels").get().n;
    expect(r.status).toBe(200);
    expect(r.body.retracted).toBe(false);
    expect(n).toBe(0);
  });

  it("rejects an unknown retract action with 400", async () => {
    const r = await post(env, { action: "delete", kind: "miss", tile_id: tile, pack: "gulf", px: 10, py: 11, day: today }, "198.51.100.52");
    expect(r.status).toBe(400);
  });

  it("does not spend the daily budget on a type change or a retract", async () => {
    await post(env, pin({ px: 300, py: 310 }), "198.51.100.61");
    await post(env, pin({ px: 300, py: 310, feature_type: "pier" }), "198.51.100.61");
    await post(env, { action: "retract", kind: "miss", tile_id: tile, pack: "gulf", px: 300, py: 310, day: today }, "198.51.100.61");
    const writes = db.prepare("SELECT writes FROM label_write_budget").get().writes;
    expect(writes).toBe(1);
  });
});

describe("migration 0007 dedupe", () => {
  it("collapses duplicate misses and can create the new unique index", () => {
    const old = new DatabaseSync(":memory:");
    applyMigrations(old, "0006_robot_feature_type.sql");
    old.exec("INSERT INTO robot_labels (kind, tile_id, pack, label, feature_type, px, py, lat, lon, day, client_hash) VALUES ('miss','ae-la-d4b017cf','gulf','building','building',5,6,30,-90,'2027-01-02','abc')");
    old.exec("INSERT INTO robot_labels (kind, tile_id, pack, label, feature_type, px, py, lat, lon, day, client_hash) VALUES ('miss','ae-la-d4b017cf','gulf','other','building',5,6,30,-90,'2027-01-02','abc')");
    old.exec("INSERT INTO robot_labels (kind, tile_id, pack, label, feature_type, px, py, lat, lon, day, client_hash) VALUES ('miss','ae-la-d4b017cf','gulf','building','pier',7,8,30,-90,'2027-01-02','abc')");
    old.exec(fs.readFileSync(path.join(MIG, "0007_robot_pin_upsert.sql"), "utf8"));
    const rows = old.prepare("SELECT label, feature_type, px, retracted FROM robot_labels ORDER BY px").all();
    expect(rows).toHaveLength(2);
    expect(rows[0].label).toBe("other");
    expect(rows[1].feature_type).toBe("pier");
    expect(rows[1].label).toBe("other");
    expect(rows.every(r => r.retracted === 0)).toBe(true);
  });
});

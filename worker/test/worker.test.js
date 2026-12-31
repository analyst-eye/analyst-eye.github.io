import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createHandler,
  evaluateConsensus,
  buildMapRouletteTaskFeature,
  buildMapRouletteNdjson,
  _resetVoteRateLimits,
} from "../src/index.js";
import {
  validateRobot,
  validateCanopy,
  validateHurricane,
  validateHurricaneCompare,
  HURR_ML_SOURCE,
  validDay,
  clientHash,
  _resetRateLimits,
} from "../src/labels.js";

/**
 * Minimal in-memory D1 mock implementing the exact queries used by src/index.js and src/labels.js.
 */
function createMockD1() {
  const rows = new Map();
  const dedup = new Set();
  const pushLock = { locked_until: "1970-01-01T00:00:00.000Z", holder: "" };
  let writeCount = 0;

  return {
    rows,
    dedup,
    pushLock,
    get writeCount() { return writeCount; },
    resetWriteCount() { writeCount = 0; },
    prepare(sql) {
      return {
        _params: [],
        bind(...params) {
          this._params = params;
          return this;
        },
        async first() {
          const s = sql.replace(/\s+/g, " ").trim();
          if (s === "SELECT status FROM card_votes WHERE card_id = ?") {
            const [cardId] = this._params;
            const r = rows.get(cardId);
            return r ? { status: r.status } : null;
          }
          if (s.startsWith("SELECT 1 AS x FROM card_vote_dedup")) {
            const [cardId, utcDay, hash] = this._params;
            return dedup.has(`${cardId}|${utcDay}|${hash}`) ? { x: 1 } : null;
          }
          if (s.startsWith("INSERT INTO card_votes")) {
            writeCount++;
            const [cardId, incYes, incNo, incUnsure] = this._params;
            const cur = rows.get(cardId) || {
              card_id: cardId,
              yes: 0,
              no: 0,
              unsure: 0,
              status: "open",
              pushed_at: null,
              pushing_started_at: null,
              maproulette_task_id: null,
            };
            if (cur.status === "open") {
              cur.yes += incYes;
              cur.no += incNo;
              cur.unsure += incUnsure;
            }
            rows.set(cardId, cur);
            return { ...cur };
          }
          if (s.startsWith("SELECT COUNT(*) AS cnt FROM card_votes")) {
            const [todayStart] = this._params;
            let cnt = 0;
            for (const r of rows.values()) {
              if ((r.status === "pushed" || r.status === "dry_run") && r.pushed_at && r.pushed_at >= todayStart) {
                cnt++;
              }
            }
            return { cnt };
          }
          if (s.startsWith("SELECT COALESCE(SUM(yes + no + unsure), 0) AS total_votes")) {
            const [todayStart] = this._params;
            let total_votes = 0, cards_with_votes = 0, cards_confirmed_ok = 0, cards_pushed = 0, pushed_today = 0;
            for (const r of rows.values()) {
              cards_with_votes++;
              total_votes += r.yes + r.no + r.unsure;
              if (r.status === "confirmed_ok") cards_confirmed_ok++;
              if (r.status === "pushed") cards_pushed++;
              if ((r.status === "pushed" || r.status === "dry_run") && r.pushed_at && r.pushed_at >= todayStart) pushed_today++;
            }
            return { total_votes, cards_with_votes, cards_confirmed_ok, cards_pushed, pushed_today };
          }
          throw new Error("Unhandled first() SQL: " + s);
        },
        async all() {
          const s = sql.replace(/\s+/g, " ").trim();
          if (s.startsWith("SELECT card_id, yes, no, unsure FROM card_votes WHERE status IN ('pushed', 'pushing')")) {
            const results = [];
            for (const r of rows.values()) {
              if (r.status === "pushed" || r.status === "pushing") {
                results.push({ card_id: r.card_id, yes: r.yes, no: r.no, unsure: r.unsure });
              }
            }
            return { results };
          }
          throw new Error("Unhandled all() SQL: " + s);
        },
        async run() {
          const s = sql.replace(/\s+/g, " ").trim();
          if (s.startsWith("INSERT OR IGNORE INTO card_vote_dedup")) {
            writeCount++;
            const [cardId, utcDay, hash] = this._params;
            const key = `${cardId}|${utcDay}|${hash}`;
            if (dedup.has(key)) return { meta: { changes: 0 } };
            dedup.add(key);
            return { meta: { changes: 1 } };
          }
          if (s.startsWith("DELETE FROM card_vote_dedup WHERE utc_day < ?")) {
            const [cutoff] = this._params;
            let n = 0;
            for (const k of [...dedup]) {
              if (k.split("|")[1] < cutoff) { dedup.delete(k); n++; }
            }
            return { meta: { changes: n } };
          }
          if (s.startsWith("UPDATE push_lock SET locked_until = ?, holder = ? WHERE id = 1 AND locked_until <= ?")) {
            const [leaseUntil, holder, nowIso] = this._params;
            if (pushLock.locked_until <= nowIso) {
              pushLock.locked_until = leaseUntil;
              pushLock.holder = holder;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE push_lock SET locked_until = '1970-01-01T00:00:00.000Z', holder = '' WHERE id = 1 AND holder = ?")) {
            const [holder] = this._params;
            if (pushLock.holder === holder) {
              pushLock.locked_until = "1970-01-01T00:00:00.000Z";
              pushLock.holder = "";
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'open', pushing_started_at = NULL WHERE status = 'pushing'")) {
            const [staleCutoff] = this._params;
            let n = 0;
            for (const r of rows.values()) {
              if (r.status === "pushing" && (!r.pushing_started_at || r.pushing_started_at <= staleCutoff)) {
                r.status = "open";
                r.pushing_started_at = null;
                n++;
              }
            }
            return { meta: { changes: n } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'confirmed_ok'")) {
            writeCount++;
            const [cardId] = this._params;
            const r = rows.get(cardId);
            if (r && r.status === "open") { r.status = "confirmed_ok"; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'pushing', pushing_started_at = ?")) {
            writeCount++;
            const [nowIso, cardId] = this._params;
            const r = rows.get(cardId);
            if (r && r.status === "open") { r.status = "pushing"; r.pushing_started_at = nowIso; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'dry_run'")) {
            writeCount++;
            const [nowIso, cardId] = this._params;
            const r = rows.get(cardId);
            if (r) { r.status = "dry_run"; r.pushed_at = nowIso; r.pushing_started_at = null; r.maproulette_task_id = "dry-run"; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'pushed'")) {
            writeCount++;
            const [nowIso, taskId, cardId] = this._params;
            const r = rows.get(cardId);
            if (r) { r.status = "pushed"; r.pushed_at = nowIso; r.pushing_started_at = null; r.maproulette_task_id = taskId; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'open', pushing_started_at = NULL WHERE card_id = ?")) {
            writeCount++;
            const [cardId] = this._params;
            const r = rows.get(cardId);
            if (r) { r.status = "open"; r.pushing_started_at = null; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
          }
          throw new Error("Unhandled run() SQL: " + s);
        },
      };
    },
  };
}

const TEST_MANIFEST = {
  "ae-ms-11111111": {
    osm_id: "way/987654",
    osm_version: 4,
    claim: "This is a pier.",
    card_type: "verify",
    feature_type: "pier",
    mapped_label: "pier",
    wrong_map_vote: "no",
    naip_date: "2023-05-28",
    lat: 30.31234,
    lon: -89.24567,
  },
  "ae-la-22222222": {
    osm_id: "node/555111",
    osm_version: 2,
    claim: "This water tower is still here.",
    card_type: "stale",
    feature_type: "water_tower",
    mapped_label: "water tower",
    wrong_map_vote: "no",
    naip_date: "2023-06-10",
    lat: 30.12345,
    lon: -90.54321,
  },
  "ae-al-33333333": {
    osm_id: "way/333333",
    osm_version: 1,
    claim: "This is a swimming pool.",
    card_type: "verify",
    feature_type: "pool",
    mapped_label: "swimming pool",
    wrong_map_vote: "no",
    naip_date: "2023-04-19",
    lat: 30.67890,
    lon: -87.90123,
  },
};

function makeEnv(db, overrides = {}) {
  return {
    DB: db,
    ALLOWED_ORIGIN: "https://analyst-eye.github.io",
    MAPROULETTE_BASE_URL: "https://maproulette.org",
    MAPROULETTE_CHALLENGE_ID: "42424",
    MAPROULETTE_API_KEY: "test-secret-key",
    LABEL_HASH_SALT: "test-hmac-salt-value",
    MIN_YES_NO_VOTES: "7",
    MIN_CONSENSUS_RATIO: "0.80",
    MAX_UNSURE_RATIO: "0.40",
    DAILY_PUSH_CAP: "20",
    DRY_RUN: "false",
    RATE_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
    ...overrides,
  };
}

let ipSeq = 1;
function voteReq(body, origin = "https://analyst-eye.github.io", ip = null) {
  const clientIp = ip || `198.51.100.${(ipSeq++ % 250) + 1}`;
  return new Request("https://worker.example/vote", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "CF-Connecting-IP": clientIp,
      ...(origin ? { Origin: origin } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("Analyst Eye Swipe Worker (MapRoulette API v3 + Security Hardening)", () => {
  let db, mockFetch, handler;

  beforeEach(() => {
    ipSeq = 1;
    _resetVoteRateLimits();
    _resetRateLimits();
    db = createMockD1();
    mockFetch = vi.fn(async () => new Response(JSON.stringify({ created: 1, updated: 0, unchanged: 0, reopened: 0, closed: 0, open_tasks: 1 }), { status: 200 }));
    handler = createHandler(TEST_MANIFEST, mockFetch);
  });

  it("counts yes, no, and unsure votes accurately from distinct clients in D1", async () => {
    const env = makeEnv(db);
    await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }), env);
    await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "unsure" }), env);

    const row = db.rows.get("ae-ms-11111111");
    expect(row.yes).toBe(1);
    expect(row.no).toBe(2);
    expect(row.unsure).toBe(1);
    expect(row.status).toBe("open");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("deduplicates repeated /vote from the same client on the same card and UTC day with 0 extra writes (AE-HIGH-1)", async () => {
    const env = makeEnv(db);
    const r1 = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }, "https://analyst-eye.github.io", "203.0.113.5"), env);
    expect(r1.status).toBe(200);
    expect(db.rows.get("ae-ms-11111111").no).toBe(1);

    db.resetWriteCount();
    const r2 = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }, "https://analyst-eye.github.io", "203.0.113.5"), env);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, duplicate: true, status: "open" });
    expect(db.rows.get("ae-ms-11111111").no).toBe(1);
    expect(db.writeCount).toBe(0);
  });

  it("rejects unknown card_id, invalid vote, missing/disallowed Origin, and oversized >512B /vote payloads (AE-HIGH-2)", async () => {
    const env = makeEnv(db);

    const r1 = await handler.fetch(voteReq({ card_id: "ae-g-goldcard", vote: "yes" }), env);
    expect(r1.status).toBe(400);
    expect(r1.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r1.headers.get("Cache-Control")).toBe("no-store");

    const r2 = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "maybe" }), env);
    expect(r2.status).toBe(400);

    const r3 = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }, "https://evil.example"), env);
    expect(r3.status).toBe(403);

    // Missing Origin on POST /vote is rejected
    const rNoOrigin = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }, ""), env);
    expect(rNoOrigin.status).toBe(403);

    // Oversized body (>512 bytes) returns 413
    const big = JSON.stringify({ card_id: "ae-ms-11111111", vote: "yes", pad: "x".repeat(600) });
    const rBig = await handler.fetch(voteReq(big), env);
    expect(rBig.status).toBe(413);

    const rOpt = await handler.fetch(new Request("https://worker.example/vote", {
      method: "OPTIONS",
      headers: { Origin: "https://analyst-eye.github.io" },
    }), env);
    expect(rOpt.status).toBe(204);
    expect(rOpt.headers.get("Access-Control-Allow-Origin")).toBe("https://analyst-eye.github.io");
    expect(rOpt.headers.get("Access-Control-Max-Age")).toBe("86400");
    expect(rOpt.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("enforces per-client AND per-card rate limits on /vote (AE-HIGH-1, AE-HIGH-2)", async () => {
    const env = makeEnv(db, {
      RATE_LIMITER: { limit: vi.fn(async ({ key }) => ({ success: !key.startsWith("vote-client:") })) },
    });
    const res = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }), env);
    expect(res.status).toBe(429);
    expect(env.RATE_LIMITER.limit.mock.calls[0][0].key).toMatch(/^vote-client:[0-9a-f]{32}$/);

    const env2 = makeEnv(db, {
      RATE_LIMITER: { limit: vi.fn(async ({ key }) => ({ success: !key.startsWith("card:") })) },
    });
    const res2 = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }), env2);
    expect(res2.status).toBe(429);
    expect(env2.RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "card:ae-ms-11111111" });
  });

  it("skips D1 writes completely for already-closed cards (AE-HIGH-2)", async () => {
    const env = makeEnv(db);
    for (let i = 0; i < 7; i++) {
      await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }), env);
    }
    expect(db.rows.get("ae-ms-11111111").status).toBe("confirmed_ok");

    db.resetWriteCount();
    const res = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "confirmed_ok" });
    expect(db.writeCount).toBe(0);
  });

  it("enforces consensus thresholds: min 7 yes/no, >=80% leading, <40% unsure", () => {
    const cfg = { minYesNoVotes: 7, minConsensusRatio: 0.80, maxUnsureRatio: 0.40 };
    const meta = TEST_MANIFEST["ae-ms-11111111"];

    expect(evaluateConsensus({ yes: 0, no: 6, unsure: 0 }, meta, cfg).reached).toBe(false);
    expect(evaluateConsensus({ yes: 2, no: 5, unsure: 0 }, meta, cfg).reached).toBe(false);
    expect(evaluateConsensus({ yes: 1, no: 6, unsure: 5 }, meta, cfg).reached).toBe(false);
    const ok = evaluateConsensus({ yes: 1, no: 6, unsure: 4 }, meta, cfg);
    expect(ok.reached).toBe(true);
    expect(ok.mapLooksWrong).toBe(true);
  });

  it("pushes valid MapRoulette v3 NDJSON with Bearer auth, AbortSignal timeout, preserves prior tasks, and releases push_lock", async () => {
    const env = makeEnv(db);
    await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }), env);
    for (let i = 0; i < 5; i++) {
      await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    }
    expect(mockFetch).not.toHaveBeenCalled();

    const res = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    const body = await res.json();
    expect(body.status).toBe("pushed");
    expect(body.maproulette_task_id).toBe("ae-ms-11111111");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(db.pushLock.holder).toBe("");

    const [calledUrl, calledInit] = mockFetch.mock.calls[0];
    expect(calledUrl).toBe("https://maproulette.org/api/v3/challenges/42424/tasks");
    expect(calledInit.method).toBe("PUT");
    expect(calledInit.headers.Authorization).toBe("Bearer test-secret-key");
    expect(calledInit.headers["Content-Type"]).toBe("application/x-ndjson");
    expect(calledInit.signal).toBeInstanceOf(AbortSignal);

    const lines1 = calledInit.body.split("\n");
    expect(lines1).toHaveLength(1);
    const feat = JSON.parse(lines1[0]);
    expect(feat.id).toBe("ae-ms-11111111");
    expect(Object.keys(feat.properties).sort()).toEqual([
      "@id", "ae_card_id", "ae_card_type", "ae_claim",
      "ae_naip_date", "ae_no", "ae_osm_version", "ae_unsure", "ae_yes",
    ]);

    // Extra vote after push returns pushed with 0 writes and no second push
    db.resetWriteCount();
    const res2 = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    expect((await res2.json()).status).toBe("pushed");
    expect(db.writeCount).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Second card reaches consensus -> v3 PUT includes BOTH cards
    for (let i = 0; i < 7; i++) {
      await handler.fetch(voteReq({ card_id: "ae-la-22222222", vote: "no" }), env);
    }
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const lines2 = mockFetch.mock.calls[1][1].body.split("\n");
    expect(lines2).toHaveLength(2);
    const card1LineInSecondUpload = lines2.find((l) => JSON.parse(l).id === "ae-ms-11111111");
    expect(card1LineInSecondUpload).toBe(lines1[0]);
  });

  it("serializes MapRoulette uploads via push_lock and recovers stale pushing rows (AE-HIGH-3)", async () => {
    const env = makeEnv(db);
    // Simulate another worker actively holding the push_lock lease
    db.pushLock.locked_until = new Date(Date.now() + 25_000).toISOString();
    db.pushLock.holder = "other-worker";

    let lastRes;
    for (let i = 0; i < 7; i++) {
      lastRes = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    }
    expect((await lastRes.json()).status).toBe("push_busy");
    expect(mockFetch).not.toHaveBeenCalled();
    expect(db.rows.get("ae-ms-11111111").status).toBe("open");

    // Simulate a stuck 'pushing' row older than 5 minutes -> recovered on next scheduled() or push
    db.rows.set("ae-al-33333333", {
      card_id: "ae-al-33333333", yes: 0, no: 7, unsure: 0,
      status: "pushing", pushed_at: null,
      pushing_started_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      maproulette_task_id: null,
    });
    await handler.scheduled({}, env);
    expect(db.rows.get("ae-al-33333333").status).toBe("open");
    expect(db.rows.get("ae-al-33333333").pushing_started_at).toBeNull();
  });

  it("enforces the daily push cap", async () => {
    const env = makeEnv(db, { DAILY_PUSH_CAP: "1" });
    for (let i = 0; i < 7; i++) {
      await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);

    let lastRes;
    for (let i = 0; i < 7; i++) {
      lastRes = await handler.fetch(voteReq({ card_id: "ae-la-22222222", vote: "no" }), env);
    }
    expect((await lastRes.json()).status).toBe("daily_cap_reached");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("supports dry-run mode without calling MapRoulette API", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const env = makeEnv(db, { DRY_RUN: "true" });

    let lastRes;
    for (let i = 0; i < 7; i++) {
      lastRes = await handler.fetch(voteReq({ card_id: "ae-al-33333333", vote: "no" }), env);
    }
    expect((await lastRes.json()).status).toBe("dry_run");
    expect(mockFetch).not.toHaveBeenCalled();
    expect(db.rows.get("ae-al-33333333").status).toBe("dry_run");
    logSpy.mockRestore();
  });

  it("GET /stats returns aggregate totals with 60s Cache-Control and nosniff (AE-HIGH-2, AE-MED-1)", async () => {
    const env = makeEnv(db);
    for (let i = 0; i < 7; i++) {
      await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    }
    await handler.fetch(voteReq({ card_id: "ae-la-22222222", vote: "yes" }), env);

    const res = await handler.fetch(new Request("https://worker.example/stats"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.json()).toEqual({
      total_votes: 8,
      cards_with_votes: 2,
      cards_confirmed_ok: 0,
      cards_pushed: 1,
      pushed_today: 1,
      daily_push_cap: 20,
      mapper_confirmed: 0,
    });
  });

  it("scheduled() keep-alive uses AbortSignal timeout and never logs the token", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = makeEnv(db, { MAPROULETTE_API_KEY: "mrt_super_secret_token_value" });

    const res = await handler.scheduled({}, env);
    expect(res).toEqual({ ok: true, status: 200 });
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://maproulette.org/api/v3/me");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    for (const call of [...logSpy.mock.calls, ...errSpy.mock.calls]) {
      expect(call.join(" ")).not.toContain("mrt_super_secret_token_value");
    }
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("rotates clientHash daily and separates domains (AE-MED-2)", async () => {
    const req = new Request("https://worker.example/canopy-vote", { headers: { "CF-Connecting-IP": "203.0.113.42" } });
    const h1 = await clientHash(req, "salt", "2026-12-30", "ae-labels");
    const h2 = await clientHash(req, "salt", "2026-12-30", "ae-labels");
    const hNextDay = await clientHash(req, "salt", "2026-12-31", "ae-labels");
    const hVote = await clientHash(req, "salt", "2026-12-30", "ae-vote");

    expect(h1).toMatch(/^[0-9a-f]{32}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hNextDay);
    expect(h1).not.toBe(hVote);
  });

  it("tightens validDay() to strictly +/- 1 UTC day (AE-MED-4)", () => {
    const now = new Date("2026-12-30T15:00:00Z");
    expect(validDay("2026-12-29", now)).toBe(true);
    expect(validDay("2026-12-30", now)).toBe(true);
    expect(validDay("2026-12-31", now)).toBe(true);
    expect(validDay("2026-12-28", now)).toBe(false);
    expect(validDay("2027-01-01", now)).toBe(false);
  });

  it("enables /hurricane-label (no longer 404) and fails closed without storage", async () => {
    const env = makeEnv(db);
    const res = await handler.fetch(new Request("https://worker.example/hurricane-label", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://analyst-eye.github.io" },
      body: JSON.stringify({ kind: "answer", pair_id: "ida_d18", storm: "ida", value: "damaged", day: "2026-12-30" }),
    }), env);
    expect(res.status).not.toBe(404);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("validates /hurricane-label strictly against the hurricane manifest and derives gold/correct/ml_source server-side", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    const day = "2026-12-30";
    const base = { kind: "answer", pair_id: "ida_d18", storm: "ida", value: "damaged", day };
    const ok = validateHurricane(base, now);
    expect(typeof ok).toBe("object");
    // ida_d18 is a FEMA gold "damaged" card
    expect(ok.is_gold).toBe(1);
    expect(ok.correct).toBe(1);
    expect(ok.ml_source).toBe(HURR_ML_SOURCE);
    expect(HURR_ML_SOURCE).toBe("fema_noaa_naip");

    // client lies about gold/correct -> ignored
    const lie = validateHurricane({ ...base, value: "not_damaged", is_gold: false, correct: true }, now);
    expect(lie.is_gold).toBe(1);
    expect(lie.correct).toBe(0);

    // non-gold Francine card: correct stays null
    const fr = validateHurricane({ kind: "answer", pair_id: "fr19", storm: "francine", value: "damaged", day }, now);
    expect(fr.is_gold).toBe(0);
    expect(fr.correct).toBeNull();

    // Michael cards stay in the manifest for now
    expect(typeof validateHurricane({ kind: "answer", pair_id: "mi_x01", storm: "michael", value: "damaged", day }, now)).toBe("object");

    expect(validateHurricane({ ...base, pair_id: "ida_d99" }, now)).toBe("unknown pair_id");
    expect(validateHurricane({ ...base, pair_id: "ida-0001" }, now)).toBe("invalid pair_id");
    expect(validateHurricane({ ...base, storm: "michael" }, now)).toBe("storm does not match pair_id");
    expect(validateHurricane({ ...base, extra: 1 }, now)).toBe("unknown field");
    expect(validateHurricane({ ...base, ml_source: "usfs_only" }, now)).toBe("invalid ml_source");
    expect(validateHurricane({ ...base, value: "maybe" }, now)).toBe("invalid value");
    expect(validateHurricane({ ...base, px: 10 }, now)).toBe("answer must not carry coordinates");
    expect(validateHurricane({ ...base, day: "2026-12-27" }, now)).toBe("invalid day");

    const pin = { kind: "pin", pair_id: "ida_d18", storm: "ida", value: "damaged_roof", px: 100.04, py: 200, lat: 29.6, lon: -90.7, day };
    const okPin = validateHurricane(pin, now);
    expect(okPin.px).toBe(100);
    expect(okPin.correct).toBeNull();
    expect(okPin.ml_source).toBe("fema_noaa_naip");
    expect(validateHurricane({ ...pin, value: "damaged roof" }, now)).toBe("invalid value");
    const { lat, ...noLat } = pin;
    expect(validateHurricane(noLat, now)).toBe("pin needs px, py, lat, lon");
    expect(validateHurricane({ ...pin, px: 641 }, now)).toBe("px out of range");
  });

  it("validates robot tile_id/pack and canopy pair_id/area + computes is_gold/correct server-side (AE-MED-4)", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    // Robot: unknown tile_id rejected, mismatched pack rejected, valid tile accepted
    expect(validateRobot({ kind: "miss", tile_id: "ae-zz-99999999", pack: "gulf", label: "building", px: 10, py: 10, lat: 30, lon: -90, day: "2026-12-30" }, now)).toBe("unknown tile_id");
    expect(validateRobot({ kind: "miss", tile_id: "ae-la-d4b017cf", pack: "fl", label: "building", px: 10, py: 10, lat: 30, lon: -90, day: "2026-12-30" }, now)).toBe("pack does not match tile_id");
    const okRobot = validateRobot({ kind: "miss", tile_id: "ae-la-d4b017cf", pack: "gulf", label: "building", px: 10, py: 10, lat: 30, lon: -90, day: "2026-12-30" }, now);
    expect(typeof okRobot).toBe("object");

    // Canopy: unknown pair_id rejected, mismatched area rejected
    expect(validateCanopy({ pair_id: "tc-999", area: "savannah", choice: "right", day: "2026-12-30" }, now)).toBe("unknown pair_id");
    expect(validateCanopy({ pair_id: "tc-001", area: "atlanta", choice: "right", day: "2026-12-30" }, now)).toBe("area does not match pair_id");

    // Canopy gold pair tc-001 (savannah, gold=1, answer=right): client lies is_gold=false, correct=false -> server computes is_gold=1, correct=1
    const cGoldRight = validateCanopy({ pair_id: "tc-001", area: "savannah", choice: "right", is_gold: false, correct: false, day: "2026-12-30" }, now);
    expect(cGoldRight.is_gold).toBe(1);
    expect(cGoldRight.correct).toBe(1);
    expect(cGoldRight.ml_source).toBe("usfs_plus_ccap");

    // Client picks wrong side on tc-001 and lies correct=true -> server computes correct=0
    const cGoldWrong = validateCanopy({ pair_id: "tc-001", area: "savannah", choice: "left", is_gold: true, correct: true, day: "2026-12-30" }, now);
    expect(cGoldWrong.is_gold).toBe(1);
    expect(cGoldWrong.correct).toBe(0);

    // Non-gold pair tc-003 (ms_coast, gold=0): client lies is_gold=true, correct=true -> server computes is_gold=0, correct=null
    const cNonGold = validateCanopy({ pair_id: "tc-003", area: "ms_coast", choice: "left", is_gold: true, correct: true, day: "2026-12-30" }, now);
    expect(cNonGold.is_gold).toBe(0);
    expect(cNonGold.correct).toBeNull();
  });
});

describe("/hurricane-compare", () => {
  const now = new Date("2026-12-31T18:00:00Z");
  const day = "2026-12-31";
  it("accepts a valid comparison and derives gold, correct, and ml_source server-side", () => {
    const gold = validateHurricaneCompare({ left_id: "ida_d18", right_id: "ida_n08", winner: "left", is_gold: false, correct: false, day }, now);
    expect(typeof gold).toBe("object");
    expect(gold.is_gold).toBe(1);
    expect(gold.correct).toBe(1);
    expect(gold.ml_source).toBe("fema_noaa_naip");

    const flipped = validateHurricaneCompare({ left_id: "ida_n08", right_id: "ida_d18", winner: "left", day }, now);
    expect(flipped.is_gold).toBe(1);
    expect(flipped.correct).toBe(0);

    const same = validateHurricaneCompare({ left_id: "ida_d18", right_id: "ida_n08", winner: "same", day }, now);
    expect(same.is_gold).toBe(1);
    expect(same.correct).toBe(0);

    const unknown = validateHurricaneCompare({ left_id: "fr02", right_id: "fr03", winner: "right", is_gold: true, correct: true, day }, now);
    expect(unknown.is_gold).toBe(0);
    expect(unknown.correct).toBeNull();
  });

  it("rejects unknown IDs, identical IDs, bad winners, and unknown fields", () => {
    const base = { left_id: "ida_d18", right_id: "ida_n08", winner: "left", day };
    expect(validateHurricaneCompare({ ...base, left_id: "ida_d99" }, now)).toBe("unknown left_id");
    expect(validateHurricaneCompare({ ...base, right_id: "ida_n99" }, now)).toBe("unknown right_id");
    expect(validateHurricaneCompare({ ...base, right_id: "ida_d18" }, now)).toBe("left_id and right_id must differ");
    expect(validateHurricaneCompare({ ...base, winner: "up" }, now)).toBe("winner must be left, right or same");
    expect(validateHurricaneCompare({ ...base, admin: true }, now)).toBe("unknown field");
    expect(validateHurricaneCompare({ ...base, ml_source: "usfs_only" }, now)).toBe("invalid ml_source");
  });
});

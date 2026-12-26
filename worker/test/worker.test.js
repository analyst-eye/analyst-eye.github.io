import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHandler, evaluateConsensus, buildMapRouletteTaskFeature, buildMapRouletteNdjson } from "../src/index.js";

/**
 * Minimal in-memory D1 mock implementing the exact queries used by src/index.js.
 */
function createMockD1() {
  const rows = new Map();

  return {
    rows,
    prepare(sql) {
      return {
        _params: [],
        bind(...params) {
          this._params = params;
          return this;
        },
        async first() {
          const s = sql.replace(/\s+/g, " ").trim();
          if (s.startsWith("INSERT INTO card_votes")) {
            const [cardId, incYes, incNo, incUnsure] = this._params;
            const cur = rows.get(cardId) || {
              card_id: cardId,
              yes: 0,
              no: 0,
              unsure: 0,
              status: "open",
              pushed_at: null,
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
          if (s.startsWith("UPDATE card_votes SET status = 'confirmed_ok'")) {
            const [cardId] = this._params;
            const r = rows.get(cardId);
            if (r && r.status === "open") { r.status = "confirmed_ok"; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'pushing'")) {
            const [cardId] = this._params;
            const r = rows.get(cardId);
            if (r && r.status === "open") { r.status = "pushing"; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'dry_run'")) {
            const [nowIso, cardId] = this._params;
            const r = rows.get(cardId);
            if (r) { r.status = "dry_run"; r.pushed_at = nowIso; r.maproulette_task_id = "dry-run"; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'pushed'")) {
            const [nowIso, taskId, cardId] = this._params;
            const r = rows.get(cardId);
            if (r) { r.status = "pushed"; r.pushed_at = nowIso; r.maproulette_task_id = taskId; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
          }
          if (s.startsWith("UPDATE card_votes SET status = 'open'")) {
            const [cardId] = this._params;
            const r = rows.get(cardId);
            if (r) { r.status = "open"; return { meta: { changes: 1 } }; }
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
    MIN_YES_NO_VOTES: "7",
    MIN_CONSENSUS_RATIO: "0.80",
    MAX_UNSURE_RATIO: "0.40",
    DAILY_PUSH_CAP: "20",
    DRY_RUN: "false",
    RATE_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
    ...overrides,
  };
}

function voteReq(body, origin = "https://analyst-eye.github.io") {
  return new Request("https://worker.example/vote", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(origin ? { Origin: origin } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("Analyst Eye Swipe Worker (MapRoulette API v3)", () => {
  let db, mockFetch, handler;

  beforeEach(() => {
    db = createMockD1();
    mockFetch = vi.fn(async () => new Response(JSON.stringify({ created: 1, updated: 0, unchanged: 0, reopened: 0, closed: 0, open_tasks: 1 }), { status: 200 }));
    handler = createHandler(TEST_MANIFEST, mockFetch);
  });

  it("counts yes, no, and unsure votes accurately in D1", async () => {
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

  it("rejects unknown card_id, invalid vote, and disallowed CORS origin", async () => {
    const env = makeEnv(db);

    const r1 = await handler.fetch(voteReq({ card_id: "ae-g-goldcard", vote: "yes" }), env);
    expect(r1.status).toBe(400);

    const r2 = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "maybe" }), env);
    expect(r2.status).toBe(400);

    const r3 = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }, "https://evil.example"), env);
    expect(r3.status).toBe(403);

    const rOpt = await handler.fetch(new Request("https://worker.example/vote", {
      method: "OPTIONS",
      headers: { Origin: "https://analyst-eye.github.io" },
    }), env);
    expect(rOpt.status).toBe(204);
    expect(rOpt.headers.get("Access-Control-Allow-Origin")).toBe("https://analyst-eye.github.io");
  });

  it("enforces built-in rate limiter without inspecting IP", async () => {
    const env = makeEnv(db, {
      RATE_LIMITER: { limit: vi.fn(async () => ({ success: false })) },
    });
    const res = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }), env);
    expect(res.status).toBe(429);
    expect(env.RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "card:ae-ms-11111111" });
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

  it("marks confirmed_ok and does NOT push when crowd agrees the map is right", async () => {
    const env = makeEnv(db);
    for (let i = 0; i < 6; i++) {
      await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }), env);
    }
    const res = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }), env);
    const data = await res.json();
    expect(data.status).toBe("confirmed_ok");
    expect(db.rows.get("ae-ms-11111111").status).toBe("confirmed_ok");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("pushes valid MapRoulette v3 NDJSON task payload with Bearer auth, preserves prior tasks, and deduplicates", async () => {
    const env = makeEnv(db);
    await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "yes" }), env);
    for (let i = 0; i < 5; i++) {
      await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    }
    expect(mockFetch).not.toHaveBeenCalled();

    // 7th yes/no vote (6 no, 1 yes -> 85.7% no) triggers v3 PUT
    const res = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    const body = await res.json();
    expect(body.status).toBe("pushed");
    expect(body.maproulette_task_id).toBe("ae-ms-11111111");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [calledUrl, calledInit] = mockFetch.mock.calls[0];
    expect(calledUrl).toBe("https://maproulette.org/api/v3/challenges/42424/tasks");
    expect(calledInit.method).toBe("PUT");
    expect(calledInit.headers.Authorization).toBe("Bearer test-secret-key");
    expect(calledInit.headers["Content-Type"]).toBe("application/x-ndjson");

    const lines1 = calledInit.body.split("\n");
    expect(lines1).toHaveLength(1);
    const feat = JSON.parse(lines1[0]);
    expect(feat.type).toBe("Feature");
    expect(feat.id).toBe("ae-ms-11111111");
    expect(feat.geometry).toEqual({ type: "Point", coordinates: [-89.24567, 30.31234] });
    expect(feat.properties["@id"]).toBe("way/987654");
    expect(feat.properties.ae_claim).toBe("This is a pier.");
    expect(feat.properties.ae_yes).toBe(1);
    expect(feat.properties.ae_no).toBe(6);
    expect(feat.properties.ae_unsure).toBe(0);
    // Exact 9 allowed keys, NO personal data and NO reserved mr:* keys
    expect(Object.keys(feat.properties).sort()).toEqual([
      "@id", "ae_card_id", "ae_card_type", "ae_claim",
      "ae_naip_date", "ae_no", "ae_osm_version", "ae_unsure", "ae_yes",
    ]);

    // Extra vote after push must NEVER push again (de-duplication)
    const res2 = await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    expect((await res2.json()).status).toBe("pushed");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Second card reaches consensus -> v3 PUT includes BOTH cards so card 1 stays open,
    // AND card 1's NDJSON line is byte-for-byte identical to the first upload (even after extra votes)
    // so MapRoulette's db/uploads.rs marks it unchanged and never rewrites/resets it.
    for (let i = 0; i < 7; i++) {
      await handler.fetch(voteReq({ card_id: "ae-la-22222222", vote: "no" }), env);
    }
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const lines2 = mockFetch.mock.calls[1][1].body.split("\n");
    expect(lines2).toHaveLength(2);
    const ids = lines2.map((l) => JSON.parse(l).id).sort();
    expect(ids).toEqual(["ae-la-22222222", "ae-ms-11111111"]);
    const card1LineInSecondUpload = lines2.find((l) => JSON.parse(l).id === "ae-ms-11111111");
    expect(card1LineInSecondUpload).toBe(lines1[0]);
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
    expect(logSpy).toHaveBeenCalled();
    expect(db.rows.get("ae-al-33333333").status).toBe("dry_run");
    logSpy.mockRestore();
  });

  it("GET /stats returns aggregate totals only", async () => {
    const env = makeEnv(db);
    for (let i = 0; i < 7; i++) {
      await handler.fetch(voteReq({ card_id: "ae-ms-11111111", vote: "no" }), env);
    }
    await handler.fetch(voteReq({ card_id: "ae-la-22222222", vote: "yes" }), env);

    const res = await handler.fetch(new Request("https://worker.example/stats"), env);
    expect(res.status).toBe(200);
    const stats = await res.json();
    expect(stats).toEqual({
      total_votes: 8,
      cards_with_votes: 2,
      cards_confirmed_ok: 0,
      cards_pushed: 1,
      pushed_today: 1,
      daily_push_cap: 20,
      mapper_confirmed: 0,
    });
  });

  it("scheduled() keep-alive calls GET /api/v3/me with Bearer auth and never logs the token", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = makeEnv(db, { MAPROULETTE_API_KEY: "mrt_super_secret_token_value" });

    const res = await handler.scheduled({}, env);
    expect(res).toEqual({ ok: true, status: 200 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://maproulette.org/api/v3/me");
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe("Bearer mrt_super_secret_token_value");
    expect(logSpy).toHaveBeenCalledWith("[KEEPALIVE] MapRoulette token OK (HTTP 200)");
    for (const call of [...logSpy.mock.calls, ...errSpy.mock.calls]) {
      expect(call.join(" ")).not.toContain("mrt_super_secret_token_value");
    }

    // Failure path logs status only, never token
    mockFetch.mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }));
    const resFail = await handler.scheduled({}, env);
    expect(resFail).toEqual({ ok: false, status: 401 });
    expect(errSpy).toHaveBeenCalledWith("[KEEPALIVE] MapRoulette token check failed (HTTP 401)");
    for (const call of errSpy.mock.calls) {
      expect(call.join(" ")).not.toContain("mrt_super_secret_token_value");
    }

    logSpy.mockRestore();
    errSpy.mockRestore();
  });
});

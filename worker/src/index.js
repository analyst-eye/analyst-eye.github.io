/**
 * Analyst Eye — Swipe Mode Anonymous Vote & MapRoulette Worker (API v3)
 *
 * Privacy invariant: stores counts per card_id ONLY in D1.
 * Never reads or stores IP addresses, player IDs, names, or device identifiers.
 */
import defaultManifest from "./deck-manifest.json" with { type: "json" };
import { handleLabel, isLabelRoute } from "./labels.js";

const VALID_VOTES = new Set(["yes", "no", "unsure"]);

export function getConfig(env) {
  return {
    allowedOrigin: env.ALLOWED_ORIGIN || "https://analyst-eye.github.io",
    mrBaseUrl: (env.MAPROULETTE_BASE_URL || "https://maproulette.org").replace(/\/$/, ""),
    mrChallengeId: Number(env.MAPROULETTE_CHALLENGE_ID || 0),
    mrApiKey: env.MAPROULETTE_API_KEY || "",
    minYesNoVotes: Math.max(1, Number(env.MIN_YES_NO_VOTES || 7)),
    minConsensusRatio: Number(env.MIN_CONSENSUS_RATIO || 0.80),
    maxUnsureRatio: Number(env.MAX_UNSURE_RATIO || 0.40),
    dailyPushCap: Math.max(0, Number(env.DAILY_PUSH_CAP || 20)),
    dryRun: String(env.DRY_RUN || "false").toLowerCase() === "true",
  };
}

export function evaluateConsensus(counts, cardMeta, cfg) {
  const yes = Number(counts.yes || 0);
  const no = Number(counts.no || 0);
  const unsure = Number(counts.unsure || 0);
  const yesNo = yes + no;
  const total = yesNo + unsure;

  if (yesNo < cfg.minYesNoVotes || total === 0) {
    return { reached: false, reason: "insufficient_votes" };
  }
  const unsureRatio = unsure / total;
  if (unsureRatio >= cfg.maxUnsureRatio) {
    return { reached: false, reason: "too_much_unsure" };
  }
  const leadingSide = yes >= no ? "yes" : "no";
  const leadingCount = Math.max(yes, no);
  const ratio = leadingCount / yesNo;
  if (ratio < cfg.minConsensusRatio) {
    return { reached: false, reason: "no_agreement" };
  }
  const wrongVote = cardMeta.wrong_map_vote || "no";
  const mapLooksWrong = leadingSide === wrongVote;
  return {
    reached: true,
    leadingSide,
    ratio,
    unsureRatio,
    mapLooksWrong,
  };
}

export function buildMapRouletteTaskFeature(cardId, cardMeta, counts) {
  const osmId = cardMeta.osm_id;
  const claim = cardMeta.claim;
  const naipDate = cardMeta.naip_date || "unknown";
  return {
    type: "Feature",
    id: cardId,
    geometry: {
      type: "Point",
      coordinates: [Number(cardMeta.lon), Number(cardMeta.lat)],
    },
    properties: {
      "@id": osmId,
      ae_card_id: cardId,
      ae_claim: claim,
      ae_card_type: cardMeta.card_type || "verify",
      ae_osm_version: Number(cardMeta.osm_version || 1),
      ae_naip_date: naipDate,
      ae_yes: Number(counts.yes || 0),
      ae_no: Number(counts.no || 0),
      ae_unsure: Number(counts.unsure || 0),
    },
  };
}

export function buildMapRouletteNdjson(rows, manifest) {
  const lines = [];
  for (const r of rows) {
    const meta = manifest[r.card_id];
    if (!meta) continue;
    lines.push(JSON.stringify(buildMapRouletteTaskFeature(r.card_id, meta, r)));
  }
  return lines.join("\n");
}

function corsHeaders(allowedOrigin) {
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function jsonResp(body, status, allowedOrigin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(allowedOrigin),
    },
  });
}

export function createHandler(manifestOverride = null, fetchFn = null) {
  const manifest = manifestOverride || defaultManifest;

  return {
    async fetch(request, env) {
      const cfg = getConfig(env);
      const origin = request.headers.get("Origin");
      const url = new URL(request.url);

      // Strict CORS: allow only the configured site origin (or requests with no Origin header for direct curl/GET /stats)
      if (origin && origin !== cfg.allowedOrigin) {
        return jsonResp({ error: "Origin not allowed" }, 403, cfg.allowedOrigin);
      }

      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(cfg.allowedOrigin) });
      }

      if (url.pathname === "/stats" && request.method === "GET") {
        return handleStats(env, cfg);
      }

      // Proprietary label endpoints (robot-missed, tree canopy, hurricane). Separate tables; never touch card_votes.
      if (isLabelRoute(url.pathname)) {
        return handleLabel(request, env, cfg.allowedOrigin, jsonResp);
      }

      if (url.pathname === "/vote" && request.method === "POST") {
        return handleVote(request, env, cfg, manifest, fetchFn || globalThis.fetch);
      }

      return jsonResp({ error: "Not found" }, 404, cfg.allowedOrigin);
    },

    async scheduled(_event, env) {
      const cfg = getConfig(env);
      if (!cfg.mrApiKey) {
        console.warn("[KEEPALIVE] MAPROULETTE_API_KEY not configured");
        return { ok: false, reason: "unconfigured" };
      }
      const impl = fetchFn || globalThis.fetch;
      try {
        const resp = await impl(`${cfg.mrBaseUrl}/api/v3/me`, {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${cfg.mrApiKey}`,
            "Accept": "application/json",
          },
        });
        if (resp.ok) {
          console.log(`[KEEPALIVE] MapRoulette token OK (HTTP ${resp.status})`);
          return { ok: true, status: resp.status };
        }
        console.error(`[KEEPALIVE] MapRoulette token check failed (HTTP ${resp.status})`);
        return { ok: false, status: resp.status };
      } catch {
        console.error("[KEEPALIVE] MapRoulette token check network error");
        return { ok: false, reason: "network_error" };
      }
    },
  };
}

async function handleStats(env, cfg) {
  const todayStart = new Date().toISOString().slice(0, 10) + "T00:00:00.000Z";
  const totals = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(yes + no + unsure), 0) AS total_votes,
       COUNT(*) AS cards_with_votes,
       COALESCE(SUM(CASE WHEN status = 'confirmed_ok' THEN 1 ELSE 0 END), 0) AS cards_confirmed_ok,
       COALESCE(SUM(CASE WHEN status = 'pushed' THEN 1 ELSE 0 END), 0) AS cards_pushed,
       COALESCE(SUM(CASE WHEN status IN ('pushed', 'dry_run') AND pushed_at >= ? THEN 1 ELSE 0 END), 0) AS pushed_today
     FROM card_votes`
  ).bind(todayStart).first();

  return jsonResp({
    total_votes: Number(totals?.total_votes || 0),
    cards_with_votes: Number(totals?.cards_with_votes || 0),
    cards_confirmed_ok: Number(totals?.cards_confirmed_ok || 0),
    cards_pushed: Number(totals?.cards_pushed || 0),
    pushed_today: Number(totals?.pushed_today || 0),
    daily_push_cap: cfg.dailyPushCap,
    mapper_confirmed: 0,
  }, 200, cfg.allowedOrigin);
}

async function handleVote(request, env, cfg, manifest, fetchImpl) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ error: "Invalid JSON" }, 400, cfg.allowedOrigin);
  }

  const cardId = typeof body?.card_id === "string" ? body.card_id.trim() : "";
  const vote = typeof body?.vote === "string" ? body.vote.trim() : "";

  if (!cardId || !Object.prototype.hasOwnProperty.call(manifest, cardId)) {
    return jsonResp({ error: "Unknown or non-votable card_id" }, 400, cfg.allowedOrigin);
  }
  if (!VALID_VOTES.has(vote)) {
    return jsonResp({ error: "Invalid vote; expected yes, no, or unsure" }, 400, cfg.allowedOrigin);
  }

  // Built-in Cloudflare rate limit keyed on card_id (never stores or reads IP addresses)
  if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === "function") {
    const rl = await env.RATE_LIMITER.limit({ key: `card:${cardId}` });
    if (!rl.success) {
      return jsonResp({ error: "Rate limit exceeded" }, 429, cfg.allowedOrigin);
    }
  }

  // Atomic count increment
  const incYes = vote === "yes" ? 1 : 0;
  const incNo = vote === "no" ? 1 : 0;
  const incUnsure = vote === "unsure" ? 1 : 0;

  const row = await env.DB.prepare(
    `INSERT INTO card_votes (card_id, yes, no, unsure, status)
     VALUES (?, ?, ?, ?, 'open')
     ON CONFLICT(card_id) DO UPDATE SET
       yes = CASE WHEN card_votes.status = 'open' THEN card_votes.yes + excluded.yes ELSE card_votes.yes END,
       no = CASE WHEN card_votes.status = 'open' THEN card_votes.no + excluded.no ELSE card_votes.no END,
       unsure = CASE WHEN card_votes.status = 'open' THEN card_votes.unsure + excluded.unsure ELSE card_votes.unsure END
     RETURNING card_id, yes, no, unsure, status, pushed_at, maproulette_task_id`
  ).bind(cardId, incYes, incNo, incUnsure).first();

  if (!row || row.status !== "open") {
    return jsonResp({ ok: true, status: row?.status || "open" }, 200, cfg.allowedOrigin);
  }

  const cardMeta = manifest[cardId];
  const decision = evaluateConsensus(row, cardMeta, cfg);
  if (!decision.reached) {
    return jsonResp({ ok: true, status: "open" }, 200, cfg.allowedOrigin);
  }

  if (!decision.mapLooksWrong) {
    await env.DB.prepare(
      `UPDATE card_votes SET status = 'confirmed_ok' WHERE card_id = ? AND status = 'open'`
    ).bind(cardId).run();
    return jsonResp({ ok: true, status: "confirmed_ok" }, 200, cfg.allowedOrigin);
  }

  // Check daily push cap before acquiring push lock
  const nowIso = new Date().toISOString();
  const todayStart = nowIso.slice(0, 10) + "T00:00:00.000Z";
  const capRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM card_votes WHERE status IN ('pushed', 'dry_run') AND pushed_at >= ?`
  ).bind(todayStart).first();
  if (Number(capRow?.cnt || 0) >= cfg.dailyPushCap) {
    return jsonResp({ ok: true, status: "daily_cap_reached" }, 200, cfg.allowedOrigin);
  }

  // Atomic de-duplication lock: only one request transitions open -> pushing
  const lockRes = await env.DB.prepare(
    `UPDATE card_votes SET status = 'pushing' WHERE card_id = ? AND status = 'open'`
  ).bind(cardId).run();
  if (!lockRes?.meta?.changes) {
    return jsonResp({ ok: true, status: "already_processing" }, 200, cfg.allowedOrigin);
  }

  const feature = buildMapRouletteTaskFeature(cardId, cardMeta, row);

  if (cfg.dryRun) {
    console.log("[DRY_RUN] Would PUT MapRoulette v3 task:", JSON.stringify({
      url: `${cfg.mrBaseUrl}/api/v3/challenges/${cfg.mrChallengeId}/tasks`,
      feature,
    }));
    await env.DB.prepare(
      `UPDATE card_votes SET status = 'dry_run', pushed_at = ?, maproulette_task_id = 'dry-run' WHERE card_id = ?`
    ).bind(nowIso, cardId).run();
    return jsonResp({ ok: true, status: "dry_run" }, 200, cfg.allowedOrigin);
  }

  if (!cfg.mrApiKey || !cfg.mrChallengeId) {
    await env.DB.prepare(`UPDATE card_votes SET status = 'open' WHERE card_id = ?`).bind(cardId).run();
    return jsonResp({ ok: true, status: "unconfigured" }, 200, cfg.allowedOrigin);
  }

  try {
    // MapRoulette API v3 PUT /challenges/:id/tasks replaces the full task set matched by Feature.id.
    // Upload all pushed + currently pushing cards together so existing open tasks are never closed.
    const allPushedRes = await env.DB.prepare(
      `SELECT card_id, yes, no, unsure FROM card_votes WHERE status IN ('pushed', 'pushing') ORDER BY pushed_at ASC, card_id ASC`
    ).all();
    const rowsToUpload = allPushedRes?.results || [row];
    const ndjson = buildMapRouletteNdjson(rowsToUpload, manifest);

    const resp = await fetchImpl(`${cfg.mrBaseUrl}/api/v3/challenges/${cfg.mrChallengeId}/tasks`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/x-ndjson",
        "Authorization": `Bearer ${cfg.mrApiKey}`,
      },
      body: ndjson,
    });

    if (resp.status === 200 || resp.status === 201) {
      await env.DB.prepare(
        `UPDATE card_votes SET status = 'pushed', pushed_at = ?, maproulette_task_id = ? WHERE card_id = ?`
      ).bind(nowIso, cardId, cardId).run();
      return jsonResp({ ok: true, status: "pushed", maproulette_task_id: cardId }, 200, cfg.allowedOrigin);
    }

    // Transient or API error: release lock so a later vote can retry
    await env.DB.prepare(`UPDATE card_votes SET status = 'open' WHERE card_id = ?`).bind(cardId).run();
    return jsonResp({ ok: true, status: "push_failed" }, 200, cfg.allowedOrigin);
  } catch {
    await env.DB.prepare(`UPDATE card_votes SET status = 'open' WHERE card_id = ?`).bind(cardId).run();
    return jsonResp({ ok: true, status: "push_failed" }, 200, cfg.allowedOrigin);
  }
}

export default createHandler();

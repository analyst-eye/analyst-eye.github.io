/* Analyst Eye — Swipe Mode client (static, zero dependencies, no player tracking) */
(() => {
"use strict";

const CFG = window.AE_CONFIG || {};
const API_URL = (CFG.SWIPE_API_URL || "").replace(/\/$/, "");
const STORE_KEY = "ae:swipe:v1";
const MIN_GOLD_FOR_VOTE = 5;
const MIN_ACC_FOR_VOTE = 0.70;
const STREAK_DAILY_GOAL = 10;

const RANKS = [
  { name: "Recruit",        minGold: 0,  minAcc: 0.00 },
  { name: "Spotter",        minGold: 5,  minAcc: 0.60 },
  { name: "Analyst",        minGold: 12, minAcc: 0.75 },
  { name: "Senior Analyst", minGold: 24, minAcc: 0.85 },
  { name: "Chief Analyst",  minGold: 40, minAcc: 0.92 }
];

const $ = id => document.getElementById(id);

function todayStr() {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: CFG.TIMEZONE || "America/Chicago" }).format(new Date());
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

function addDays(ds, delta) {
  const d = new Date(ds + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function defaultState() {
  return {
    seen: [],
    pack: "gulf",        // selected state pack (Phase 2)
    goldHistory: [],     // last 50 booleans
    dailyCounts: {},     // { "YYYY-MM-DD": number }
    reviewed: 0,
    staleReviewed: 0,
    statesSeen: [],
    mapperConfirmed: 0   // updated only if /stats reports mapper-confirmed fixes
  };
}

function loadState() {
  const d = defaultState();
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return d;
    const s = JSON.parse(raw);
    if (!s || typeof s !== "object" || Array.isArray(s)) return d;
    if (typeof s.pack === "string" && /^[a-z0-9_-]{1,24}$/.test(s.pack)) d.pack = s.pack;
    if (Array.isArray(s.seen)) d.seen = s.seen.filter(x => typeof x === "string").slice(-2000);
    if (typeof s.streak === "number" && Number.isFinite(s.streak) && s.streak >= 0) d.streak = Math.floor(s.streak);
    if (typeof s.bestStreak === "number" && Number.isFinite(s.bestStreak) && s.bestStreak >= 0) d.bestStreak = Math.floor(s.bestStreak);
    if (typeof s.lastDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.lastDay)) d.lastDay = s.lastDay;
    if (Array.isArray(s.goldHistory)) d.goldHistory = s.goldHistory.filter(x => typeof x === "boolean").slice(-50);
    if (s.dailyCounts && typeof s.dailyCounts === "object" && !Array.isArray(s.dailyCounts)) {
      const dc = {};
      for (const [k, v] of Object.entries(s.dailyCounts)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(k) && typeof v === "number" && Number.isFinite(v) && v >= 0) dc[k] = Math.floor(v);
      }
      d.dailyCounts = dc;
    }
    if (typeof s.reviewed === "number" && Number.isFinite(s.reviewed) && s.reviewed >= 0) d.reviewed = Math.floor(s.reviewed);
    if (typeof s.staleReviewed === "number" && Number.isFinite(s.staleReviewed) && s.staleReviewed >= 0) d.staleReviewed = Math.floor(s.staleReviewed);
    if (Array.isArray(s.statesSeen)) d.statesSeen = s.statesSeen.filter(x => typeof x === "string" && x.length <= 16).slice(0, 64);
    if (typeof s.mapperConfirmed === "number" && Number.isFinite(s.mapperConfirmed) && s.mapperConfirmed >= 0) d.mapperConfirmed = Math.floor(s.mapperConfirmed);
    return d;
  } catch (e) {
    return d;
  }
}

function saveState(st) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(st)); } catch (e) {}
}

function goldAccuracy(st) {
  const h = st.goldHistory || [];
  if (!h.length) return null;
  const ok = h.filter(Boolean).length;
  return ok / h.length;
}

function computeRank(st) {
  const n = (st.goldHistory || []).length;
  const acc = goldAccuracy(st) || 0;
  let idx = 0;
  for (let i = 0; i < RANKS.length; i++) {
    if (n >= RANKS[i].minGold && acc >= RANKS[i].minAcc) idx = i;
  }
  const cur = RANKS[idx];
  const next = RANKS[idx + 1] || null;
  return { cur, next, idx, n, acc };
}

function computeStreak(st) {
  const today = todayStr();
  const counts = st.dailyCounts || {};
  let streak = 0;
  let d = (counts[today] || 0) >= STREAK_DAILY_GOAL ? today : addDays(today, -1);
  while ((counts[d] || 0) >= STREAK_DAILY_GOAL) {
    streak++;
    d = addDays(d, -1);
  }
  return { streak, todayCount: counts[today] || 0 };
}

function isCalibrated(st) {
  const h = st.goldHistory || [];
  if (h.length < MIN_GOLD_FOR_VOTE) return false;
  return (h.filter(Boolean).length / h.length) >= MIN_ACC_FOR_VOTE;
}

function computeStamps(st) {
  const { streak } = computeStreak(st);
  const acc = goldAccuracy(st) || 0;
  const goldN = (st.goldHistory || []).length;
  return [
    { icon: "◎", name: "First 10",       earned: st.reviewed >= 10 },
    { icon: "◈", name: "Sharp Eye",      earned: goldN >= 8 && acc >= 0.90 },
    { icon: "▲", name: "3-Day Streak",   earned: streak >= 3 },
    { icon: "◷", name: "Stale Hunter",   earned: (st.staleReviewed || 0) >= 5 },
    { icon: "★", name: "Gulf Scout",     earned: (st.statesSeen || []).length >= 3 },
    { icon: "✦", name: "Century",        earned: st.reviewed >= 100 }
  ];
}

let state = loadState();
let deck = [];
let queue = [];
let currentCard = null;
let cardNumber = 1;
let awaitingGoldNext = false;
let busy = false;

function setStatus(msg, cls = "") {
  const el = $("statusLine");
  el.textContent = msg;
  el.className = "status-line" + (cls ? " " + cls : "");
}

function updateHUD() {
  const { streak, todayCount } = computeStreak(state);
  const { cur, next, n, acc } = computeRank(state);
  const accVal = goldAccuracy(state);

  $("streakNum").textContent = String(streak);
  $("rankLabel").textContent = cur.name;
  $("statToday").textContent = String(todayCount);
  $("statAcc").textContent = accVal == null ? "—" : Math.round(accVal * 100) + "%";
  $("statCalib").textContent = isCalibrated(state)
    ? "Votes live"
    : n < MIN_GOLD_FOR_VOTE
      ? `${n}/${MIN_GOLD_FOR_VOTE} gold`
      : "Need 70%+";
  $("statReviewed").textContent = String(state.reviewed);
  $("statImpactLbl").textContent = state.mapperConfirmed > 0 ? "Fixed" : "Reviewed";

  if ($("packBtn")) {
    $("packBtn").innerHTML = "";
    $("packBtn").append(document.createTextNode(modeDisplayName() + " "));
    const caret = document.createElement("span");
    caret.className = "pack-caret";
    caret.setAttribute("aria-hidden", "true");
    caret.textContent = "▾";
    $("packBtn").append(caret);
  }
  if (currentCard) {
    $("modeCount").textContent = `Card ${cardNumber} · today ${todayCount}`;
  }

  // Modal fields
  $("rankModalTitle").textContent = cur.name;
  $("rankGoldCount").textContent = `${n} / 50 gold`;
  if (next) {
    const pct = Math.min(100, Math.round((n / next.minGold) * 100));
    $("rankBarFill").style.width = pct + "%";
    $("rankNextText").textContent = `Next: ${next.name} (${next.minGold} gold at ${Math.round(next.minAcc * 100)}%+ accuracy)`;
  } else {
    $("rankBarFill").style.width = "100%";
    $("rankNextText").textContent = "Top analyst rank reached";
  }

  $("mStreak").textContent = `${streak} ${streak === 1 ? "day" : "days"}`;
  $("mStreakSub").textContent = `${todayCount} / ${STREAK_DAILY_GOAL} swipes today`;
  $("mAcc").textContent = accVal == null ? "—" : Math.round(accVal * 100) + "%";
  $("mVoteWeight").textContent = isCalibrated(state)
    ? "Calibrated · non-gold votes count"
    : `Calibrating (${n}/${MIN_GOLD_FOR_VOTE} gold, need 70%+)`;

  if (state.mapperConfirmed > 0) {
    $("mImpactText").textContent = `Your swipes helped review ${state.reviewed} features; mappers confirmed ${state.mapperConfirmed} fixes.`;
  } else {
    $("mImpactText").textContent = `Your swipes helped review ${state.reviewed} features.`;
  }

  const stamps = computeStamps(state);
  $("stampsGrid").innerHTML = stamps.map(s =>
    `<div class="stamp-item${s.earned ? " earned" : ""}"><span class="si">${s.icon}</span><span>${s.name}</span></div>`
  ).join("");
}

function renderOutline(card) {
  const svg = $("outlineSvg");
  const pill = $("mappedPill");
  svg.innerHTML = "";
  const ns = "http://www.w3.org/2000/svg";
  const stroke = "#ffb02e";

  let cx = 320, cy = 320, topY = 260;

  if (card.outline_type === "circle" && Array.isArray(card.outline) && card.outline.length === 3) {
    const [x, y, r] = card.outline;
    cx = x; cy = y; topY = y - r;
    const halo = document.createElementNS(ns, "circle");
    halo.setAttribute("cx", x); halo.setAttribute("cy", y); halo.setAttribute("r", r);
    halo.setAttribute("fill", "none"); halo.setAttribute("stroke", "rgba(5,8,11,0.78)"); halo.setAttribute("stroke-width", "8");
    svg.appendChild(halo);
    const c = document.createElementNS(ns, "circle");
    c.setAttribute("cx", x); c.setAttribute("cy", y); c.setAttribute("r", r);
    c.setAttribute("fill", "rgba(255,176,46,0.12)"); c.setAttribute("stroke", stroke); c.setAttribute("stroke-width", "4");
    svg.appendChild(c);
  } else if (Array.isArray(card.outline) && card.outline.length >= 2) {
    const xs = card.outline.map(p => p[0]);
    const ys = card.outline.map(p => p[1]);
    cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    topY = Math.min(...ys);
    const pts = card.outline.map(p => p[0] + "," + p[1]).join(" ");
    const tag = card.outline_type === "polygon" ? "polygon" : "polyline";
    const isLine = card.outline_type !== "polygon";
    const halo = document.createElementNS(ns, tag);
    halo.setAttribute("points", pts);
    halo.setAttribute("fill", "none");
    halo.setAttribute("stroke", "rgba(5,8,11,0.82)");
    halo.setAttribute("stroke-width", isLine ? "12" : "8");
    halo.setAttribute("stroke-linejoin", "round");
    halo.setAttribute("stroke-linecap", "round");
    svg.appendChild(halo);
    const el = document.createElementNS(ns, tag);
    el.setAttribute("points", pts);
    el.setAttribute("fill", isLine ? "none" : "rgba(255,176,46,0.12)");
    el.setAttribute("stroke", stroke);
    el.setAttribute("stroke-width", isLine ? "6" : "4.5");
    el.setAttribute("stroke-linejoin", "round");
    el.setAttribute("stroke-linecap", "round");
    svg.appendChild(el);
  }

  // Position mapped pill cleanly above the outline inside the rendered photo container
  pill.textContent = "Mapped: " + (card.mapped_label || card.feature_type || "feature");
  pill.hidden = false;

  requestAnimationFrame(() => {
    const box = $("photoBox");
    const W = box.clientWidth || 360;
    const H = box.clientHeight || 420;
    const scale = Math.max(W / 640, H / 640);
    const dw = 640 * scale, dh = 640 * scale;
    const ox = (dw - W) / 2, oy = (dh - H) / 2;
    let px = cx * scale - ox;
    let py = topY * scale - oy - 10;
    px = Math.max(76, Math.min(W - 76, px));
    py = Math.max(52, Math.min(H - 36, py));
    pill.style.left = px + "px";
    pill.style.top = py + "px";
  });
}

let outlineOn = true;
const view = { scale: 1, tx: 0, ty: 0 };
const MIN_SCALE = 1;
const MAX_SCALE = 4;
let zoomTile = null;
const tileViews = new WeakMap();

function ownView(tile) {
  let v = tileViews.get(tile);
  if (!v) {
    v = { scale: 1, tx: 0, ty: 0 };
    tileViews.set(tile, v);
  }
  return v;
}
function saveActiveHurricane() {
  if (zoomMode() !== "hurricane" || !zoomTile) return;
  const v = ownView(zoomTile);
  v.scale = view.scale;
  v.tx = view.tx;
  v.ty = view.ty;
}
function loadHurricaneTile(tile) {
  const v = ownView(tile);
  view.scale = v.scale;
  view.tx = v.tx;
  view.ty = v.ty;
}

function zoomMode() {
  const c = document.body.classList;
  if (c.contains("canopy-mode")) return "canopy";
  if (c.contains("hurr-mode")) return "hurricane";
  if (c.contains("robot-mode")) return "robot";
  return "swipe";
}
function pairTiles() {
  const m = zoomMode();
  if (m === "hurricane") return Array.from(document.querySelectorAll(".hurr-tile"));
  if (m === "canopy") return Array.from(document.querySelectorAll(".canopy-tile"));
  return [];
}
function zoomBox() {
  const tiles = pairTiles();
  if (!tiles.length) return $("photoBox");
  return tiles.includes(zoomTile) ? zoomTile : tiles[0];
}
function zoomContent(box) {
  const W = box.clientWidth || 1, H = box.clientHeight || 1;
  if (box.matches(".hurr-tile, .canopy-tile")) {
    const img = box.querySelector("img");
    const iw = img && img.naturalWidth || 1, ih = img && img.naturalHeight || 1;
    const s = Math.min(W / iw, H / ih);
    return { w: iw * s, h: ih * s };
  }
  return { w: W, h: H };
}
function activateZoomTile(tile) {
  if (!tile || !pairTiles().includes(tile)) return;
  if (zoomMode() === "hurricane") {
    if (zoomTile && zoomTile !== tile) saveActiveHurricane();
    zoomTile = tile;
    loadHurricaneTile(tile);
    applyView();
    return;
  }
  const old = zoomBox();
  if (old !== tile) {
    const a = zoomContent(old), b = zoomContent(tile);
    view.tx *= b.w / a.w;
    view.ty *= b.h / a.h;
  }
  zoomTile = tile;
}
function placeZoomControls() {
  const z = $("zoomCtrls");
  const canopy = $("canopyStage");
  if (zoomMode() === "canopy" && canopy) {
    if (z.parentElement !== canopy) canopy.appendChild(z);
  } else if (z.parentElement !== $("photoBox")) {
    $("photoBox").insertBefore(z, $("goldOverlay"));
  }
}

function applyView() {
  const layer = $("zoomLayer");
  const tiles = pairTiles();
  if (tiles.length && zoomMode() === "hurricane") {
    saveActiveHurricane();
    for (const tile of tiles) {
      const src = tile === zoomTile || (!zoomTile && tile === tiles[0]) ? view : ownView(tile);
      const img = tile.querySelector("img");
      img.style.transform = "translate3d(" + src.tx + "px, " + src.ty + "px, 0) scale(" + src.scale + ")";
    }
  } else if (tiles.length) {
    const ref = zoomContent(zoomBox());
    for (const tile of tiles) {
      const size = zoomContent(tile);
      const img = tile.querySelector("img");
      img.style.transform = "translate3d(" + (view.tx * size.w / ref.w) + "px, " + (view.ty * size.h / ref.h) + "px, 0) scale(" + view.scale + ")";
    }
  } else {
    layer.style.transform = "translate3d(" + view.tx + "px, " + view.ty + "px, 0) scale(" + view.scale + ")";
  }
  let zoomed = view.scale > 1.01;
  if (zoomMode() === "hurricane") {
    zoomed = pairTiles().some(tile => {
      const src = tile === zoomTile || (!zoomTile && tile === pairTiles()[0]) ? view : ownView(tile);
      return src.scale > 1.01;
    }) || view.scale > 1.01;
  }
  $("photoBox").classList.toggle("is-zoomed", zoomed);
  if (zoomed && zoomMode() !== "swipe") document.body.classList.add("mode-zoomed");
  else if (document.body.classList.contains("mode-zoomed")) document.body.classList.remove("mode-zoomed");
  const badge = $("zoomResetBtn");
  badge.hidden = !zoomed;
  badge.textContent = (Math.round(view.scale * 10) / 10).toFixed(1).replace(/\.0$/, "") + "×";
  $("zoomOutBtn").disabled = !zoomed;
  $("zoomInBtn").disabled = view.scale >= MAX_SCALE - 0.001;
}

function clampPan() {
  const { w: W, h: H } = zoomContent(zoomBox());
  const maxX = Math.max(0, (view.scale - 1) * W / 2);
  const maxY = Math.max(0, (view.scale - 1) * H / 2);
  view.tx = Math.max(-maxX, Math.min(maxX, view.tx));
  view.ty = Math.max(-maxY, Math.min(maxY, view.ty));
  if (view.scale <= 1.01) {
    view.scale = 1;
    view.tx = 0;
    view.ty = 0;
  }
}

function setScale(next, focalX, focalY) {
  const box = zoomBox();
  const rect = box.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const fx = (focalX == null ? cx : focalX) - cx;
  const fy = (focalY == null ? cy : focalY) - cy;
  const prev = view.scale;
  const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, next));
  if (prev > 0) {
    const ratio = scale / prev;
    view.tx = fx - ratio * (fx - view.tx);
    view.ty = fy - ratio * (fy - view.ty);
  }
  view.scale = scale;
  clampPan();
  applyView();
}

function resetView() {
  view.scale = 1;
  view.tx = 0;
  view.ty = 0;
  document.querySelectorAll(".hurr-tile, .canopy-tile").forEach(tile => {
    tileViews.delete(tile);
    const img = tile.querySelector("img");
    if (img && img.style.transform) img.style.transform = "";
  });
  applyView();
}

function setOutline(on) {
  outlineOn = !!on;
  $("photoBox").classList.toggle("outline-hidden", !outlineOn);
  const btn = $("outlineToggle");
  btn.setAttribute("aria-pressed", outlineOn ? "true" : "false");
  btn.setAttribute("aria-label", outlineOn ? "Hide the map outline" : "Show the map outline");
  $("outlineToggleLbl").textContent = outlineOn ? "Outline on" : "Outline off";
  btn.classList.toggle("is-off", !outlineOn);
}

function toggleOutline() {
  if (!currentCard || awaitingGoldNext) return;
  setOutline(!outlineOn);
}

function renderCard(card) {
  currentCard = card;
  awaitingGoldNext = false;
  setOutline(true);
  if (zoomMode() === "swipe") resetView();
  $("goldOverlay").hidden = true;
  setActionsEnabled(true);

  const cardEl = $("activeCard");
  cardEl.classList.remove("fly-left", "fly-right", "fly-up", "dragging");
  cardEl.style.transform = "";
  cardEl.style.opacity = "";
  $("swipeStamp").style.opacity = "0";

  if (!card) {
    cardEl.hidden = true;
    $("behindCard").hidden = true;
    $("emptyCard").hidden = false;
    $("doneReviewed").textContent = String(state.reviewed);
    setActionsEnabled(false);
    updateHUD();
    return;
  }

  cardEl.hidden = false;
  $("behindCard").hidden = queue.length === 0;
  $("emptyCard").hidden = true;

  $("cardImg").src = card.image;
  $("cardImg").alt = `Aerial photo for claim: ${card.claim}`;
  const tag = $("claimTag");
  if (card.card_type === "stale") {
    tag.textContent = "Stale check";
    tag.className = "claim-tag stale";
  } else {
    tag.textContent = "Claim";
    tag.className = "claim-tag";
  }
  $("naipDate").textContent = `NAIP ${card.naip_date || "2023"} · ${card.gsd_m || 0.6} m/px`;
  $("claimQ").textContent = card.claim;
  $("claimSub").textContent = card.subtext || "Does the aerial photo match what OpenStreetMap says?";
  renderOutline(card);
  updateHUD();
}

function setActionsEnabled(on) {
  $("btnNo").disabled = !on;
  $("btnUnsure").disabled = !on;
  $("btnYes").disabled = !on;
}

function submitAnonymousVote(card, vote) {
  // Never send gold cards or uncalibrated votes; never send any player identifier
  if (card.gold) return;
  if (!isCalibrated(state)) {
    setStatus("Saved locally · calibrate on gold cards so votes count", "is-info");
    return;
  }
  if (!API_URL) {
    setStatus("Vote recorded locally (preview mode)", "is-info");
    return;
  }
  setStatus("Vote sent anonymously", "is-ok");
  try {
    fetch(API_URL + "/vote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ card_id: card.id, vote }),
      credentials: "omit",
      keepalive: true
    }).catch(() => {});
  } catch (e) {}
}

function handleChoice(vote) {
  if (!currentCard || busy || awaitingGoldNext) return;
  const card = currentCard;

  // Record local stats
  const today = todayStr();
  state.dailyCounts[today] = (state.dailyCounts[today] || 0) + 1;
  state.reviewed = (state.reviewed || 0) + 1;
  if (card.card_type === "stale") state.staleReviewed = (state.staleReviewed || 0) + 1;
  if (card.region && ["Louisiana", "Mississippi", "Alabama"].includes(card.region)) {
    if (!state.statesSeen.includes(card.region)) state.statesSeen.push(card.region);
  }
  if (!state.seen.includes(card.id)) state.seen.push(card.id);
  if (vote === "unsure") noteRecent("u");
  else if (!card.gold) noteRecent("s");

  if (card.gold) {
    // Instant gold feedback
    const isCorrect = vote === card.gold_answer;
    if (vote !== "unsure") {
      noteRecent(isCorrect ? "c" : "w");
      state.goldHistory.push(isCorrect);
      if (state.goldHistory.length > 50) state.goldHistory = state.goldHistory.slice(-50);
    }
    saveState(state);
    updateHUD();

    const ov = $("goldOverlay");
    const badge = $("goldBadge");
    if (vote === "unsure") {
      ov.className = "gold-overlay";
      badge.textContent = "Gold check · Skipped";
    } else if (isCorrect) {
      ov.className = "gold-overlay correct";
      badge.textContent = "✓ Correct · Gold check";
    } else {
      ov.className = "gold-overlay wrong";
      badge.textContent = "✕ Not quite · Gold check";
    }
    $("goldReason").textContent = card.gold_reason || "Gold check complete.";
    let featCy = 320;
    if (card.outline_type === "circle" && Array.isArray(card.outline)) featCy = card.outline[1];
    else if (Array.isArray(card.outline) && card.outline.length) {
      const ys = card.outline.map(p => p[1]);
      featCy = (Math.min(...ys) + Math.max(...ys)) / 2;
    }
    ov.style.top = featCy > 340 ? "46px" : "auto";
    ov.style.bottom = featCy > 340 ? "auto" : "10px";
    ov.hidden = false;
    awaitingGoldNext = true;
    setActionsEnabled(false);
    setStatus("Gold calibration check · not sent to server", "is-info");
    return;
  }

  saveState(state);
  submitAnonymousVote(card, vote);
  animateOutAndNext(vote);
}

function animateOutAndNext(vote) {
  busy = true;
  const cardEl = $("activeCard");
  cardEl.classList.remove("dragging");
  cardEl.classList.add(vote === "yes" ? "fly-right" : vote === "no" ? "fly-left" : "fly-up");
  setTimeout(() => {
    cardNumber++;
    busy = false;
    renderCard(queue.shift() || null);
  }, 210);
}

function nextAfterGold() {
  if (!awaitingGoldNext) return;
  awaitingGoldNext = false;
  $("goldOverlay").hidden = true;
  cardNumber++;
  renderCard(queue.shift() || null);
}

// Pointer / Touch gestures: swipe, tap-to-toggle outline, pinch-zoom, pan when zoomed.
function setupGestures() {
  const cardEl = $("activeCard");
  const photo = $("photoBox");
  const stamp = $("swipeStamp");
  const pointers = new Map();
  let g = null;

  const TAP_SLOP = 12;
  const TAP_MS = 450;
  const SWIPE_START = 8;

  function pts() { return Array.from(pointers.values()); }
  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function midpoint(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }

  function clearCardMotion() {
    cardEl.classList.remove("dragging");
    cardEl.style.transform = "";
    stamp.style.opacity = "0";
  }

  function beginPinch() {
    const p = pts();
    if (p.length < 2) return;
    g.pinched = true;
    g.mode = "pinch";
    g.moved = true;
    clearCardMotion();
    const a = p[0], b = p[1];
    g.pinchDist = Math.max(1, dist(a, b));
    g.pinchScale = view.scale;
    g.pinchTx = view.tx;
    g.pinchTy = view.ty;
    g.pinchMid = midpoint(a, b);
  }

  function updatePinch() {
    const p = pts();
    if (p.length < 2 || !g) return;
    const a = p[0], b = p[1];
    const d = Math.max(1, dist(a, b));
    const mid = midpoint(a, b);
    const box = photo.getBoundingClientRect();
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, g.pinchScale * (d / g.pinchDist)));
    const ratio = next / (g.pinchScale || 1);
    const fx = g.pinchMid.x - cx;
    const fy = g.pinchMid.y - cy;
    view.scale = next;
    view.tx = fx - ratio * (fx - g.pinchTx) + (mid.x - g.pinchMid.x);
    view.ty = fy - ratio * (fy - g.pinchTy) + (mid.y - g.pinchMid.y);
    clampPan();
    applyView();
  }

  function paintSwipe(dx, dy) {
    const rot = Math.max(-15, Math.min(15, dx * 0.06));
    cardEl.style.transform = `translate3d(${dx}px, ${dy * 0.6}px, 0) rotate(${rot}deg)`;
    const absX = Math.abs(dx);
    if (dy < -55 && Math.abs(dy) > absX * 1.2) {
      stamp.textContent = "Not sure";
      stamp.className = "swipe-stamp is-unsure";
      stamp.style.opacity = String(Math.min(1, (-dy - 30) / 70));
    } else if (dx > 35) {
      stamp.textContent = "Yes";
      stamp.className = "swipe-stamp is-yes";
      stamp.style.opacity = String(Math.min(1, (dx - 20) / 80));
    } else if (dx < -35) {
      stamp.textContent = "No";
      stamp.className = "swipe-stamp is-no";
      stamp.style.opacity = String(Math.min(1, (-dx - 20) / 80));
    } else {
      stamp.style.opacity = "0";
    }
  }

  cardEl.addEventListener("pointerdown", e => {
    if (busy || awaitingGoldNext || !currentCard) return;
    if (e.target.closest("button")) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { cardEl.setPointerCapture(e.pointerId); } catch (err) {}

    if (!g) {
      g = {
        mode: "pending",
        pinched: false,
        panned: false,
        moved: false,
        startX: e.clientX,
        startY: e.clientY,
        startT: performance.now(),
        onPhoto: !!(e.target.closest && e.target.closest("#photoBox")),
        dx: 0,
        dy: 0,
        panX: view.tx,
        panY: view.ty,
        panOriginX: e.clientX,
        panOriginY: e.clientY
      };
    }

    if (pointers.size >= 2) beginPinch();
  });

  cardEl.addEventListener("pointermove", e => {
    if (!g || !pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size >= 2) {
      if (g.mode !== "pinch") beginPinch();
      updatePinch();
      return;
    }
    if (g.pinched) {
      // One finger left after a pinch: pan if zoomed, never swipe or vote.
      if (view.scale > 1.01) {
        view.tx = g.panX + (e.clientX - g.panOriginX);
        view.ty = g.panY + (e.clientY - g.panOriginY);
        clampPan();
        applyView();
      }
      return;
    }

    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    g.dx = dx;
    g.dy = dy;
    if (Math.hypot(dx, dy) > TAP_SLOP) g.moved = true;

    if (view.scale > 1.01) {
      if (g.moved) {
        g.mode = "pan";
        g.panned = true;
        view.tx = g.panX + (e.clientX - g.panOriginX);
        view.ty = g.panY + (e.clientY - g.panOriginY);
        clampPan();
        applyView();
      }
      return;
    }

    if (g.moved) {
      g.mode = "swipe";
      cardEl.classList.add("dragging");
      paintSwipe(dx, dy);
    }
  });

  function endPointer(e, cancelled) {
    if (!pointers.has(e.pointerId) && !(g && g.pinched)) {
      // still drop unknown ids
    }
    pointers.delete(e.pointerId);
    if (!g) return;

    if (pointers.size > 0) {
      // A finger lifted but the gesture continues. If this was a pinch, never swipe.
      if (g.pinched) {
        g.mode = "pinch";
        const remain = pts()[0];
        if (remain) {
          g.panX = view.tx;
          g.panY = view.ty;
          g.panOriginX = remain.x;
          g.panOriginY = remain.y;
        }
      }
      return;
    }

    const gesture = g;
    g = null;
    clearCardMotion();

    if (cancelled) return;
    if (gesture.pinched || gesture.panned || gesture.mode === "pinch" || gesture.mode === "pan") return;
    const dx = gesture.dx;
    const dy = gesture.dy;
    const dt = performance.now() - gesture.startT;
    const travel = Math.hypot(dx, dy);

    if (!gesture.moved && travel <= TAP_SLOP && dt <= TAP_MS) {
      if (gesture.onPhoto) toggleOutline();
      return;
    }

    if (dy < -85 && Math.abs(dy) > Math.abs(dx) * 1.15) {
      handleChoice("unsure");
    } else if (dx > 85) {
      handleChoice("yes");
    } else if (dx < -85) {
      handleChoice("no");
    }
  }

  cardEl.addEventListener("pointerup", e => endPointer(e, false));
  cardEl.addEventListener("pointercancel", e => endPointer(e, true));

  photo.addEventListener("wheel", e => {
    if (zoomMode() !== "swipe") return;
    if (!currentCard || awaitingGoldNext) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    setScale(view.scale * factor, e.clientX, e.clientY);
  }, { passive: false });
}

// Shared gestures for hurricane, robot-missed and tree cover. Uses map check's view and zoom controls.
(() => {
  const pointers = new Map();
  let g = null;
  const gesture = { blocked: false, start: 0, moved: false };
  const pts = () => Array.from(pointers.values());
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  function surface(target) {
    if (!target || !target.closest || target.closest("#zoomCtrls, .zoom-pick, .robot-labels")) return null;
    const m = zoomMode();
    if (m === "hurricane") return target.closest(".hurr-tile");
    if (m === "canopy") return target.closest(".canopy-tile");
    if (m === "robot") return target.closest("button") ? null : target.closest("#photoBox");
    return null;
  }
  function notify() { document.dispatchEvent(new CustomEvent("ae:zoom-gesture")); }
  function beginPinch() {
    const p = pts();
    if (p.length < 2 || !g) return;
    g.pinched = true;
    gesture.blocked = true;
    g.pinchDist = Math.max(1, dist(p[0], p[1]));
    g.pinchScale = view.scale;
    g.pinchTx = view.tx;
    g.pinchTy = view.ty;
    g.pinchMid = mid(p[0], p[1]);
    notify();
  }

  window.addEventListener("pointerdown", e => {
    if (zoomMode() === "swipe") return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const s = surface(e.target);
    if (!s) {
      if (pointers.size === 0) gesture.blocked = false;
      return;
    }
    placeZoomControls();
    if (pointers.size === 0) {
      activateZoomTile(s);
      gesture.blocked = false;
      gesture.moved = false;
      gesture.start = performance.now();
      g = { surface: s, x: e.clientX, y: e.clientY, pinched: false, panX: view.tx, panY: view.ty, ox: e.clientX, oy: e.clientY };
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2) beginPinch();
  }, true);

  window.addEventListener("pointermove", e => {
    if (!g || !pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2) {
      if (g.stale) return;
      const p = pts();
      const d = dist(p[0], p[1]);
      const m = mid(p[0], p[1]);
      const box = zoomBox().getBoundingClientRect();
      const cx = box.left + box.width / 2, cy = box.top + box.height / 2;
      const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, g.pinchScale * d / g.pinchDist));
      const ratio = next / (g.pinchScale || 1);
      const fx = g.pinchMid.x - cx, fy = g.pinchMid.y - cy;
      view.scale = next;
      view.tx = fx - ratio * (fx - g.pinchTx) + (m.x - g.pinchMid.x);
      view.ty = fy - ratio * (fy - g.pinchTy) + (m.y - g.pinchMid.y);
      clampPan();
      applyView();
      return;
    }
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (Math.hypot(dx, dy) > 12) {
      gesture.moved = true;
      gesture.blocked = true;
      notify();
    }
    if (!g.stale && view.scale > 1.01 && (gesture.moved || g.pinched)) {
      view.tx = g.panX + (e.clientX - g.ox);
      view.ty = g.panY + (e.clientY - g.oy);
      clampPan();
      applyView();
    }
  }, true);

  function end(e, cancelled) {
    if (!g || !pointers.has(e.pointerId)) return;
    if (!cancelled && !g.pinched && Math.hypot(e.clientX - g.x, e.clientY - g.y) > 12) {
      gesture.moved = true;
      gesture.blocked = true;
    }
    pointers.delete(e.pointerId);
    if (cancelled) gesture.blocked = true;
    if (pointers.size > 0) {
      const r = pts()[0];
      g.panX = view.tx; g.panY = view.ty; g.ox = r.x; g.oy = r.y;
      if (pointers.size >= 2) beginPinch();
      return;
    }
    g = null;
  }
  window.addEventListener("pointerup", e => end(e, false), true);
  window.addEventListener("pointercancel", e => end(e, true), true);

  document.addEventListener("wheel", e => {
    if (zoomMode() === "swipe") return;
    const s = surface(e.target);
    if (!s) return;
    e.preventDefault();
    activateZoomTile(s);
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    setScale(view.scale * factor, e.clientX, e.clientY);
  }, { passive: false });

  document.addEventListener("contextmenu", e => {
    if (zoomMode() !== "swipe" && surface(e.target)) e.preventDefault();
  });

  let lastMode = zoomMode();
  new MutationObserver(() => {
    const m = zoomMode();
    placeZoomControls();
    if (m !== lastMode) {
      lastMode = m;
      resetView();
    }
  }).observe(document.body, { attributes: true, attributeFilter: ["class"] });

  let lastZoomTap = null;
  window.AE_ZOOM = {
    reset() {
      if (g) { g.stale = true; gesture.blocked = true; }
      lastZoomTap = null;
      resetView();
      placeZoomControls();
    },
    // A double tap while zoomed resets a comparison without voting.
    zoomedTap(tile) {
      const now = performance.now();
      if (lastZoomTap && lastZoomTap.tile === tile && now - lastZoomTap.t < 320) {
        lastZoomTap = null;
        resetView();
        return;
      }
      lastZoomTap = { tile, t: now };
    },
    get scale() { return view.scale; },
    get tx() { return view.tx; },
    get ty() { return view.ty; },
    get blocked() { return gesture.blocked; },
    get duration() { return performance.now() - gesture.start; },
    get zoomed() { return view.scale > 1.01; }
  };
})();

// Modal controls
function openModal() {
  updateHUD();
  $("rankModal").hidden = false;
}
function closeModal() {
  $("rankModal").hidden = true;
}

// Keyboard shortcuts
document.addEventListener("keydown", e => {
  if (!$("shareModal").hidden) {
    if (e.key === "Escape") closeShare();
    return;
  }
  if (!$("rankModal").hidden) {
    if (e.key === "Escape") closeModal();
    return;
  }
  if (awaitingGoldNext) {
    if (e.key === "Enter" || e.key === " " || e.key.startsWith("Arrow")) {
      e.preventDefault();
      nextAfterGold();
    }
    return;
  }
  if (e.key === "ArrowLeft")  { e.preventDefault(); handleChoice("no"); }
  if (e.key === "ArrowUp")    { e.preventDefault(); handleChoice("unsure"); }
  if (e.key === "ArrowRight") { e.preventDefault(); handleChoice("yes"); }
});

$("outlineToggle").onclick = e => { e.stopPropagation(); toggleOutline(); };
$("zoomInBtn").onclick = e => { e.stopPropagation(); setScale(view.scale * 1.45); };
$("zoomOutBtn").onclick = e => { e.stopPropagation(); setScale(view.scale / 1.45); };
$("zoomResetBtn").onclick = e => { e.stopPropagation(); resetView(); };

$("btnNo").onclick = () => handleChoice("no");
$("btnUnsure").onclick = () => handleChoice("unsure");
$("btnYes").onclick = () => handleChoice("yes");
$("goldNextBtn").onclick = nextAfterGold;
$("streakBtn").onclick = openModal;
$("rankBtn").onclick = openModal;
$("closeModalBtn").onclick = closeModal;
$("rankModal").addEventListener("click", e => { if (e.target === $("rankModal")) closeModal(); });
$("resetDeckBtn").onclick = () => {
  const ids = new Set(deck.map(c => c.id));
  state.seen = (state.seen || []).filter(id => !ids.has(id));
  saveState(state);
  queue = scheduleGoldChecks(deck.slice());
  cardNumber = 1;
  renderCard(queue.shift() || null);
};

// Optional aggregate stats fetch (returns totals only)
if (API_URL) {
  fetch(API_URL + "/stats", { credentials: "omit" })
    .then(r => r.ok ? r.json() : null)
    .then(d => {
      if (d && typeof d.cards_pushed === "number") communityFixesQueued = d.cards_pushed;
      if (d && typeof d.mapper_confirmed === "number" && d.mapper_confirmed > 0) {
        state.mapperConfirmed = d.mapper_confirmed;
        saveState(state);
        updateHUD();
      }
    })
    .catch(() => {});
}


function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

// Place gold checks in irregular slots: one random slot in each 5-card block,
// with card 1 kept as a real card. Fresh randomness each time the queue is built.
function scheduleGoldChecks(cards) {
  const gold = [];
  const real = [];
  for (const c of cards) (c && c.gold ? gold : real).push(c);
  if (!gold.length || !real.length) return cards.slice();

  const total = cards.length;
  const blockCount = Math.ceil(total / 5);
  const goldPerBlock = Array(blockCount).fill(0);
  let placed = 0;
  const early = Math.min(5, blockCount, gold.length);
  for (let b = 0; b < early; b++) {
    goldPerBlock[b] = 1;
    placed++;
  }
  const later = [];
  for (let b = early; b < blockCount; b++) later.push(b);
  shuffleInPlace(later);
  let li = 0;
  while (placed < gold.length && li < later.length) {
    goldPerBlock[later[li++]] += 1;
    placed++;
  }
  li = 0;
  while (placed < gold.length) {
    const b = later.length ? later[li % later.length] : Math.min(blockCount - 1, early);
    goldPerBlock[b] += 1;
    placed++;
    li++;
  }

  const out = [];
  let ri = 0, gi = 0;
  for (let b = 0; b < blockCount; b++) {
    const start = b * 5;
    const size = Math.min(5, total - start);
    if (size <= 0) break;
    let gCount = Math.min(goldPerBlock[b], size, gold.length - gi);
    const positions = [];
    for (let s = 0; s < size; s++) {
      if (b === 0 && s === 0 && real.length) continue;
      positions.push(s);
    }
    if (gCount > positions.length) gCount = positions.length;
    shuffleInPlace(positions);
    const goldSlots = new Set(positions.slice(0, gCount));
    for (let s = 0; s < size; s++) {
      if (goldSlots.has(s) && gi < gold.length) out.push(gold[gi++]);
      else if (ri < real.length) out.push(real[ri++]);
      else if (gi < gold.length) out.push(gold[gi++]);
    }
  }
  while (ri < real.length) out.push(real[ri++]);
  while (gi < gold.length) out.push(gold[gi++]);
  return out;
}

// ---- Shareable Swipe Impact Card -------------------------------------------
// Built entirely on this device from local progress + public community totals.
// No player ID, no cookies, no tracking parameters, no network calls of its own.
const SHARE_URL = "https://analyst-eye.github.io/swipe.html";
const SHARE_URL_SHORT = "analyst-eye.github.io/swipe.html";
const RECENT_MAX = 12;
let communityFixesQueued = null; // cards_pushed from /stats; null until known
let shareReturnFocus = null;
let sharePngBlob = null;

function noteRecent(mark) {
  const r = Array.isArray(state.recent) ? state.recent : [];
  r.push(mark);
  state.recent = r.slice(-RECENT_MAX);
}

function shareStats() {
  const { cur } = computeRank(state);
  const { streak, todayCount } = computeStreak(state);
  const h = state.goldHistory || [];
  const ok = h.filter(Boolean).length;
  return {
    rank: cur.name,
    streak,
    today: todayCount,
    goldN: h.length,
    goldOk: ok,
    accPct: h.length ? Math.round((ok / h.length) * 100) : null,
    checked: state.reviewed || 0,
    fixes: communityFixesQueued,
    recent: (Array.isArray(state.recent) ? state.recent : []).slice(-10)
  };
}

function goldAccText(s) {
  return s.goldN ? `${s.goldOk}/${s.goldN} (${s.accPct}%)` : "—";
}
function fixesText(s) {
  return s.fixes == null ? "—" : String(s.fixes);
}

const GRID_EMOJI = { c: "🟩", w: "🟧", u: "⬜", s: "🟦" };

function buildShareText() {
  const s = shareStats();
  const lines = [`Analyst Eye · Swipe`, `${s.rank} · streak ${s.streak}`];
  if (s.recent.length) lines.push(s.recent.map(m => GRID_EMOJI[m] || "🟦").join(""));
  lines.push(
    `Rank: ${s.rank}`,
    `Gold accuracy: ${goldAccText(s)}`,
    `Cards checked: ${s.checked}`,
    `Map fixes queued (community): ${fixesText(s)}`,
    SHARE_URL
  );
  return lines.join("\n");
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawShareCard() {
  const s = shareStats();
  const W = 1080, H = 1350;
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d");
  const SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

  // Background + subtle tactical grid
  ctx.fillStyle = "#0a1016";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(90,209,230,0.055)";
  ctx.lineWidth = 2;
  for (let x = 0; x <= W; x += 54) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
  for (let y = 0; y <= H; y += 54) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }

  // Frame + gold corner brackets
  ctx.strokeStyle = "#1e2e3b";
  ctx.lineWidth = 3;
  roundRect(ctx, 36, 36, W - 72, H - 72, 28);
  ctx.stroke();
  ctx.strokeStyle = "#ffb02e";
  ctx.lineWidth = 8;
  const L = 70, I = 60;
  [[I, I, 1, 1], [W - I, I, -1, 1], [I, H - I, 1, -1], [W - I, H - I, -1, -1]].forEach(([x, y, sx, sy]) => {
    ctx.beginPath(); ctx.moveTo(x + sx * L, y); ctx.lineTo(x, y); ctx.lineTo(x, y + sy * L); ctx.stroke();
  });

  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  // Header
  ctx.fillStyle = "#ffb02e";
  ctx.font = `700 46px ${MONO}`;
  ctx.fillText("ANALYST EYE", 110, 190);
  const bw = ctx.measureText("ANALYST EYE").width;
  ctx.fillStyle = "#8aa0b0";
  ctx.font = `500 40px ${MONO}`;
  ctx.fillText(" · SWIPE", 110 + bw, 190);
  ctx.fillStyle = "#5ad1e6";
  ctx.font = `600 30px ${MONO}`;
  ctx.fillText("IMPACT CARD", 112, 240);

  // Rank block
  ctx.fillStyle = "#8aa0b0";
  ctx.font = `600 28px ${MONO}`;
  ctx.fillText("RANK", 112, 340);
  ctx.fillStyle = "#dce7ee";
  ctx.font = `800 104px ${SANS}`;
  ctx.fillText(s.rank, 108, 440);
  ctx.fillStyle = "#8aa0b0";
  ctx.font = `500 32px ${SANS}`;
  ctx.fillText(`Streak ${s.streak} ${s.streak === 1 ? "day" : "days"}  ·  ${s.today} swipes today`, 112, 492);

  // Stat tiles (2 x 2)
  const tiles = [
    ["GOLD ACCURACY", goldAccText(s), s.goldN ? `${s.goldOk} of ${s.goldN} gold checks right` : "No gold checks yet"],
    ["CARDS CHECKED", String(s.checked), "Features you reviewed"],
    ["MAP FIXES QUEUED", fixesText(s), "Community total sent to mappers"],
    ["GOLD CHECKS", String(s.goldN), "Calibration cards answered"]
  ];
  const tw = 410, th = 210, gx = 30, gy = 26, x0 = 110, y0 = 540;
  tiles.forEach((t, i) => {
    const x = x0 + (i % 2) * (tw + gx);
    const y = y0 + Math.floor(i / 2) * (th + gy);
    ctx.fillStyle = "#111b24";
    roundRect(ctx, x, y, tw, th, 20); ctx.fill();
    ctx.strokeStyle = "#1e2e3b"; ctx.lineWidth = 3; ctx.stroke();
    ctx.fillStyle = "#8aa0b0";
    ctx.font = `600 26px ${MONO}`;
    ctx.fillText(t[0], x + 30, y + 50);
    ctx.fillStyle = i === 2 ? "#5ad1e6" : "#ffb02e";
    // Auto-fit the big value: start at 68px and shrink until it fits with
    // comfortable padding on both sides of the tile (never near the right border).
    const valLeft = 30, valRightPad = 40;
    let valPx = 68;
    ctx.font = `800 ${valPx}px ${SANS}`;
    while (ctx.measureText(t[1]).width > tw - valLeft - valRightPad && valPx > 36) { valPx -= 2; ctx.font = `800 ${valPx}px ${SANS}`; }
    ctx.fillText(t[1], x + valLeft, y + 136);
    ctx.fillStyle = "#8aa0b0";
    let subPx = 24;
    ctx.font = `500 ${subPx}px ${SANS}`;
    while (ctx.measureText(t[2]).width > tw - 56 && subPx > 16) { subPx -= 1; ctx.font = `500 ${subPx}px ${SANS}`; }
    ctx.fillText(t[2], x + 30, y + 180);
  });

  // Recent checks grid
  const gyTop = 1040;
  ctx.fillStyle = "#8aa0b0";
  ctx.font = `600 26px ${MONO}`;
  ctx.fillText("RECENT CHECKS", 112, gyTop);
  const colors = { c: "#22c55e", w: "#f97316", u: "#64748b", s: "#3b82f6" };
  const cell = 62, gap = 14;
  if (s.recent.length) {
    s.recent.forEach((m, i) => {
      ctx.fillStyle = colors[m] || colors.s;
      roundRect(ctx, 112 + i * (cell + gap), gyTop + 22, cell, cell, 10);
      ctx.fill();
    });
  } else {
    ctx.fillStyle = "#8aa0b0";
    ctx.font = `500 28px ${SANS}`;
    ctx.fillText("Swipe a few cards to fill this row.", 112, gyTop + 64);
  }
  // Legend
  const legend = [["#22c55e", "Gold right"], ["#f97316", "Gold miss"], ["#64748b", "Not sure"], ["#3b82f6", "Map check"]];
  let lx = 112;
  ctx.font = `500 24px ${SANS}`;
  legend.forEach(([c, label]) => {
    ctx.fillStyle = c;
    roundRect(ctx, lx, gyTop + 108, 22, 22, 5); ctx.fill();
    ctx.fillStyle = "#8aa0b0";
    ctx.fillText(label, lx + 32, gyTop + 127);
    lx += 32 + ctx.measureText(label).width + 36;
  });

  // Footer
  ctx.strokeStyle = "#1e2e3b"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(110, 1212); ctx.lineTo(W - 110, 1212); ctx.stroke();
  ctx.fillStyle = "#ffb02e";
  ctx.font = `700 38px ${MONO}`;
  ctx.fillText(SHARE_URL_SHORT, 112, 1268);
  ctx.textAlign = "left";
  return cv;
}

function setShareFeedback(msg, ok) {
  const el = $("shareFeedback");
  el.textContent = msg || "";
  el.className = "share-feedback" + (ok ? " ok" : "");
}

function refreshShareCard() {
  const text = buildShareText();
  $("shareTextPreview").textContent = text;
  const cv = drawShareCard();
  sharePngBlob = null;
  $("sharePreview").src = cv.toDataURL("image/png");
  if (cv.toBlob) cv.toBlob(b => { sharePngBlob = b; }, "image/png");
  return cv;
}

function openShare(from) {
  shareReturnFocus = from || document.activeElement;
  if (!$("rankModal").hidden) closeModal();
  refreshShareCard();
  setShareFeedback("");
  $("shareModal").hidden = false;
  $("copyShareBtn").focus({ preventScroll: true });
}
function closeShare() {
  $("shareModal").hidden = true;
  if (shareReturnFocus && shareReturnFocus.focus) {
    try { shareReturnFocus.focus({ preventScroll: true }); } catch (e) {}
  }
}

function fallbackCopy(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch (e) { return false; }
}

function copyShareText() {
  const text = buildShareText();
  const done = ok => setShareFeedback(ok ? "Copied!" : "Copy failed · select the text above", ok);
  const btn = $("copyShareBtn");
  const flash = ok => {
    done(ok);
    if (ok) {
      btn.textContent = "Copied!";
      btn.classList.add("is-copied");
      setTimeout(() => { btn.textContent = "Copy text"; btn.classList.remove("is-copied"); }, 1800);
    }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => flash(true), () => flash(fallbackCopy(text)));
  } else {
    flash(fallbackCopy(text));
  }
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function saveOrShareCard() {
  const name = "analyst-eye-swipe-impact.png";
  let blob = sharePngBlob;
  if (!blob) {
    const cv = drawShareCard();
    blob = await new Promise(res => cv.toBlob(res, "image/png"));
  }
  if (!blob) { setShareFeedback("Could not build the image", false); return; }
  const file = new File([blob], name, { type: "image/png" });
  const coarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  if (coarse && navigator.share && navigator.canShare) {
    try {
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: "Analyst Eye · Swipe" });
        setShareFeedback("Shared", true);
        return;
      }
    } catch (e) {
      if (e && e.name === "AbortError") return;
    }
  }
  downloadBlob(blob, name);
  setShareFeedback("Card saved as PNG", true);
}

$("shareBtn").onclick = e => openShare(e.currentTarget);
$("rankShareBtn").onclick = e => openShare($("rankBtn"));
$("doneShareBtn").onclick = e => openShare(e.currentTarget);
$("closeShareBtn").onclick = closeShare;
$("shareModal").addEventListener("click", e => { if (e.target === $("shareModal")) closeShare(); });
$("copyShareBtn").onclick = copyShareText;
$("saveShareBtn").onclick = () => { saveOrShareCard(); };

// ---- State packs (Phase 2 preview) ------------------------------------------
// swipe/packs/index.json lists packs; each pack loads only when picked.
// Falls back to swipe/deck.json (the Gulf Coast deck) if the pack index is missing.
let packIndex = null;
let currentPack = null;
let packLoadSeq = 0;
const packCache = {};

function packSeenCount(cards) {
  const seenSet = new Set(state.seen || []);
  return cards.filter(c => seenSet.has(c.id)).length;
}

function startDeck(cards) {
  deck = cards || [];
  const seenSet = new Set(state.seen || []);
  queue = deck.filter(c => !seenSet.has(c.id));
  if (!queue.length && deck.length) queue = deck.slice();
  queue = scheduleGoldChecks(queue);
  cardNumber = packSeenCount(deck) + 1;
  awaitingGoldNext = false;
  busy = false;
  $("goldOverlay").hidden = true;

  const params = new URLSearchParams(location.search);
  if (params.get("card") === "gold-true") {
    const g = deck.find(c => c.gold && c.gold_answer === "yes");
    if (g) queue.unshift(g);
  } else if (params.get("card") === "gold-false") {
    const g = deck.find(c => c.gold && c.gold_answer === "no");
    if (g) queue.unshift(g);
  }
  renderCard(queue.shift() || null);
  if (params.get("modal") === "1") openModal();
}

function loadPack(id) {
  const seq = ++packLoadSeq;
  const meta = packIndex && packIndex.packs.find(p => p.id === id);
  const url = meta ? meta.manifest : "swipe/deck.json";
  const apply = data => {
    if (seq !== packLoadSeq) return;
    currentPack = meta || { id: "gulf", name: "Gulf Coast" };
    state.pack = currentPack.id;
    saveState(state);
    startDeck(data.cards || []);
    renderPackList();
  };
  if (packCache[url]) { apply(packCache[url]); return Promise.resolve(); }
  return fetch(url)
    .then(r => { if (!r.ok) throw new Error("Pack load failed"); return r.json(); })
    .then(data => { packCache[url] = data; apply(data); })
    .catch(() => {
      if (seq !== packLoadSeq) return;
      $("claimQ").textContent = "Could not load cards";
      $("claimSub").textContent = "Refresh the page to try again.";
      setActionsEnabled(false);
    });
}

function renderPackList() {
  const list = $("packList");
  if (!list || !packIndex) return;
  list.innerHTML = "";
  for (const p of packIndex.packs) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pack-opt";
    b.setAttribute("role", "radio");
    b.dataset.pack = p.id;
    const active = currentPack && currentPack.id === p.id;
    b.setAttribute("aria-checked", active ? "true" : "false");
    const left = document.createElement("span");
    const nm = document.createElement("span");
    nm.className = "pn";
    nm.textContent = p.name;
    const meta = document.createElement("span");
    meta.className = "pm";
    const cached = packCache[p.manifest];
    let prog = "";
    if (cached) prog = ` · ${packSeenCount(cached.cards || [])}/${(cached.cards || []).length} seen`;
    meta.textContent = `${p.cards} cards · ${p.gold} gold · ${p.imagery_label || ""}${prog}`;
    left.append(nm, meta);
    const tag = document.createElement("span");
    tag.className = "pk";
    tag.textContent = active ? "Current" : "Open";
    b.append(left, tag);
    b.onclick = () => { closePackPicker(); if (!active) loadPack(p.id); };
    list.append(b);
  }
}

let packReturnFocus = null;
function openPackPicker() {
  if (!$("packModal")) return;
  packReturnFocus = document.activeElement;
  renderPackList();
  $("packModal").hidden = false;
  const cur = $("packList").querySelector('[aria-checked="true"]') || $("packList").querySelector("button");
  if (cur) cur.focus();
}
function closePackPicker() {
  if (!$("packModal") || $("packModal").hidden) return;
  $("packModal").hidden = true;
  if (packReturnFocus && packReturnFocus.focus) packReturnFocus.focus();
}
if ($("packBtn")) $("packBtn").onclick = openPackPicker;

// Show the current mode on the existing picker button, including robot mode.
function syncModeButton() {
  const b = $("packBtn");
  if (!b) return;
  const name = modeDisplayName();
  for (const n of b.childNodes) {
    if (n.nodeType === 3 && n.nodeValue.trim() && n.nodeValue.trim() !== name) n.nodeValue = name + " ";
  }
  const label = "MODE: " + name + ". Switch modes";
  if (b.getAttribute("aria-label") !== label) b.setAttribute("aria-label", label);
}
if ($("packBtn")) {
  new MutationObserver(syncModeButton).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  new MutationObserver(syncModeButton).observe($("packBtn"), { childList: true, characterData: true, subtree: true });
  syncModeButton();

  // One-time, non-blocking hint for first-time visitors.
  const HINT_KEY = "ae:swipe:modeHintSeen";
  let seen = false;
  try { seen = localStorage.getItem(HINT_KEY) === "1"; } catch (e) {}
  if (!seen) {
    const b = $("packBtn");
    const hint = document.createElement("div");
    hint.id = "modeHint";
    hint.className = "mode-hint";
    hint.setAttribute("role", "status");
    hint.textContent = "Tap to switch modes";
    b.parentElement.appendChild(hint);
    b.classList.add("mode-hint-pulse");
    try { localStorage.setItem(HINT_KEY, "1"); } catch (e) {}
    let timer = null;
    const dismiss = e => {
      if (e && e.type === "keydown") {
        const target = e.target;
        if (!(target === b && (e.key === "Enter" || e.key === " "))) return;
      }
      hint.remove();
      b.classList.remove("mode-hint-pulse");
      clearTimeout(timer);
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("click", dismiss, true);
      document.removeEventListener("keydown", dismiss, true);
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("click", dismiss, true);
    document.addEventListener("keydown", dismiss, true);
    timer = setTimeout(() => dismiss(), 5000);
  }
}
function modeDisplayName() {
  const c = document.body.classList;
  if (c.contains("hurr-mode")) return "Hurricanes";
  if (c.contains("canopy-mode")) return "Trees";
  if (c.contains("robot-mode")) return "Robot missed";
  return "Map check";
}
if ($("closePackBtn")) $("closePackBtn").onclick = closePackPicker;
if ($("packModal")) $("packModal").addEventListener("click", e => { if (e.target === $("packModal")) closePackPicker(); });
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && $("packModal") && !$("packModal").hidden) { e.stopPropagation(); closePackPicker(); }
}, true);

// Load deck
setupGestures();
const _AE_LOCAL = location.hostname === "localhost" || location.hostname === "127.0.0.1" || location.hostname === "";
if (_AE_LOCAL) window.AE_SWIPE_DEBUG = {
  get scale() { return view.scale; },
  get tx() { return view.tx; },
  get ty() { return view.ty; },
  get outlineOn() { return outlineOn; },
  get cardId() { return currentCard && currentCard.id; },
  get reviewed() { return state.reviewed || 0; },
  get shareText() { return buildShareText(); },
  sharePng() { return drawShareCard().toDataURL("image/png"); },
  get cardNumber() { return cardNumber; },
  get goldIndices() {
    const seq = [];
    if (currentCard) seq.push(currentCard);
    for (const c of queue) seq.push(c);
    return seq.map((c, i) => (c && c.gold ? i : -1)).filter(i => i >= 0);
  },
  get orderLength() {
    return (currentCard ? 1 : 0) + queue.length;
  }
};
fetch("swipe/packs/index.json")
  .then(r => r.ok ? r.json() : null)
  .catch(() => null)
  .then(idx => {
    if (idx && Array.isArray(idx.packs) && idx.packs.length) {
      packIndex = idx;
      const want = idx.packs.some(p => p.id === state.pack) ? state.pack : (idx.default || idx.packs[0].id);
      return loadPack(want);
    }
    return loadPack("gulf");
  });
})();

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
    goldHistory: [],     // last 50 booleans
    dailyCounts: {},     // { "YYYY-MM-DD": number }
    reviewed: 0,
    staleReviewed: 0,
    statesSeen: [],
    mapperConfirmed: 0   // updated only if /stats reports mapper-confirmed fixes
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return defaultState();
    const s = JSON.parse(raw);
    return Object.assign(defaultState(), s || {});
  } catch (e) {
    return defaultState();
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

  if (currentCard) {
    $("modeLabel").textContent = `Map check · ${currentCard.region || "Gulf Coast"}`;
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
    $("mImpactText").textContent = `Your swipes helped review ${state.reviewed} features across Louisiana, Mississippi, and Alabama.`;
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

function renderCard(card) {
  currentCard = card;
  awaitingGoldNext = false;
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

  if (card.gold) {
    // Instant gold feedback
    const isCorrect = vote === card.gold_answer;
    if (vote !== "unsure") {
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

// Pointer / Touch swipe gestures
function setupGestures() {
  const cardEl = $("activeCard");
  const stamp = $("swipeStamp");
  let startX = 0, startY = 0, dx = 0, dy = 0, dragging = false;

  cardEl.addEventListener("pointerdown", e => {
    if (busy || awaitingGoldNext || !currentCard) return;
    if (e.target.closest("button")) return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    dx = 0; dy = 0;
    cardEl.classList.add("dragging");
    cardEl.setPointerCapture(e.pointerId);
  });

  cardEl.addEventListener("pointermove", e => {
    if (!dragging) return;
    dx = e.clientX - startX;
    dy = e.clientY - startY;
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
  });

  function finishDrag() {
    if (!dragging) return;
    dragging = false;
    cardEl.classList.remove("dragging");
    stamp.style.opacity = "0";

    if (dy < -85 && Math.abs(dy) > Math.abs(dx) * 1.15) {
      cardEl.style.transform = "";
      handleChoice("unsure");
    } else if (dx > 85) {
      cardEl.style.transform = "";
      handleChoice("yes");
    } else if (dx < -85) {
      cardEl.style.transform = "";
      handleChoice("no");
    } else {
      cardEl.style.transform = "";
    }
  }

  cardEl.addEventListener("pointerup", finishDrag);
  cardEl.addEventListener("pointercancel", finishDrag);
}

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

$("btnNo").onclick = () => handleChoice("no");
$("btnUnsure").onclick = () => handleChoice("unsure");
$("btnYes").onclick = () => handleChoice("yes");
$("goldNextBtn").onclick = nextAfterGold;
$("streakBtn").onclick = openModal;
$("rankBtn").onclick = openModal;
$("closeModalBtn").onclick = closeModal;
$("rankModal").addEventListener("click", e => { if (e.target === $("rankModal")) closeModal(); });
$("resetDeckBtn").onclick = () => {
  state.seen = [];
  saveState(state);
  queue = deck.slice();
  cardNumber = 1;
  renderCard(queue.shift() || null);
};

// Optional aggregate stats fetch (returns totals only)
if (API_URL) {
  fetch(API_URL + "/stats", { credentials: "omit" })
    .then(r => r.ok ? r.json() : null)
    .then(d => {
      if (d && typeof d.mapper_confirmed === "number" && d.mapper_confirmed > 0) {
        state.mapperConfirmed = d.mapper_confirmed;
        saveState(state);
        updateHUD();
      }
    })
    .catch(() => {});
}

// Load deck
setupGestures();
fetch("swipe/deck.json")
  .then(r => { if (!r.ok) throw new Error("Deck load failed"); return r.json(); })
  .then(data => {
    deck = data.cards || [];
    const seenSet = new Set(state.seen || []);
    queue = deck.filter(c => !seenSet.has(c.id));
    if (!queue.length && deck.length) queue = deck.slice();
    cardNumber = (state.seen || []).length + 1;

    // Optional preview hooks (?card=gold-true / ?card=gold-false / ?modal=1)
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
  })
  .catch(() => {
    $("claimQ").textContent = "Could not load cards";
    $("claimSub").textContent = "Refresh the page to try again.";
    setActionsEnabled(false);
  });
})();

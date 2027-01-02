/* Analyst Eye — "Which has more trees?" canopy mode.
   Tile pairs in swipe/packs/canopy/. Answers stay in localStorage and are also sent anonymously to the Analyst Eye label Worker when SWIPE_API_URL is set. */
(() => {
"use strict";
const $ = id => document.getElementById(id);
const MODE_KEY = "ae:robot:mode";
const H_KEY = "ae:hurricane:mode";
const C_KEY = "ae:canopy:mode";
const DATA_KEY = "ae:canopy:v1";
const POS_KEY = "ae:canopy:pos";

let on = false;
try { on = localStorage.getItem(C_KEY) === "1"; } catch (e) {}
const params = new URLSearchParams(location.search);
if (params.get("mode") === "canopy") on = true;
if (["swipe", "robot", "hurricane"].includes(params.get("mode"))) on = false;
if (on) { try { if (localStorage.getItem(H_KEY) === "1" && params.get("mode") !== "canopy") on = false; } catch (e) {} }

let tiles = {};
let pairs = [];
let idx = 0;
let pair = null;
let answered = false;

function loadData() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(DATA_KEY) || "null"); } catch (e) {}
  if (!d || !Array.isArray(d.records)) d = { schema: "ae-canopy-v1", records: [] };
  delete d.preview;
  d.storage = apiBase() ? "saved locally in your browser; a copy is sent anonymously to Analyst Eye" : "saved locally in your browser; nothing uploaded";
  return d;
}
function saveData(d) { try { localStorage.setItem(DATA_KEY, JSON.stringify(d)); } catch (e) {} }
// Anonymous upload to the Analyst Eye label Worker (separate tables; never OSM or MapRoulette).
// Local storage and JSON export keep working whether or not the upload succeeds.
function apiBase() {
  const c = window.AE_CONFIG || {};
  return typeof c.SWIPE_API_URL === "string" ? c.SWIPE_API_URL.replace(/\/$/, "") : "";
}
function sendLabel(path, payload) {
  const base = apiBase();
  if (!base) return;
  try {
    fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      credentials: "omit",
      keepalive: true
    }).catch(() => {});
  } catch (e) {}
}

function today() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function reloadClean() {
  const u = new URL(location.href);
  u.searchParams.delete("mode");
  history.replaceState(null, "", u.pathname + u.search + u.hash);
  location.reload();
}

function buildDom() {
  const stage = document.createElement("div");
  stage.id = "canopyStage";
  stage.className = "canopy-stage";
  stage.hidden = true;
  for (const side of ["left", "right"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "canopy-tile";
    b.id = side === "left" ? "canopyLeft" : "canopyRight";
    b.dataset.side = side;
    b.setAttribute("aria-label", side === "left" ? "Top photo has more trees" : "Bottom photo has more trees");
    const img = document.createElement("img");
    img.alt = "Aerial photo";
    img.draggable = false;
    b.appendChild(img);
    const pick = document.createElement("span");
    pick.className = "zoom-pick zc";
    // The enclosing tile is itself a button and supports keyboard activation.
    pick.setAttribute("aria-hidden", "true");
    pick.textContent = "✓";
    b.appendChild(pick);
    b.addEventListener("click", e => {
      e.stopPropagation();
      if (e.target.closest(".zoom-pick")) {
        if (window.AE_ZOOM.zoomed) answer(side);
        return;
      }
      if (e.detail === 0) { answer(side); return; }
      if (window.AE_ZOOM.blocked || window.AE_ZOOM.duration > 450) return;
      if (window.AE_ZOOM.zoomed) { window.AE_ZOOM.zoomedTap(b); return; }
      answer(side);
    });
    stage.appendChild(b);
  }
  const badge = document.createElement("div");
  badge.id = "canopyBadge";
  badge.className = "canopy-badge";
  badge.hidden = true;
  badge.setAttribute("role", "status");
  stage.appendChild(badge);
  $("deck").appendChild(stage);

  const actions = document.createElement("div");
  actions.id = "canopyActions";
  actions.className = "robot-actions canopy-actions";
  actions.hidden = true;
  const next = document.createElement("button");
  next.type = "button";
  next.className = "act robot-next";
  next.id = "canopyNextBtn";
  next.innerHTML = 'Next <span aria-hidden="true">→</span>';
  next.onclick = nextPair;
  actions.appendChild(next);
  $("deck").insertAdjacentElement("afterend", actions);

  const pick = $("modePick");
  if (pick) {
    pick.classList.add("mode-pick-4");
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mode-opt";
    b.dataset.mode = "canopy";
    b.id = "canopyModeBtn";
    b.setAttribute("role", "radio");
    b.textContent = "Which has more trees?";
    b.onclick = () => enterCanopy(true);
    pick.appendChild(b);
    const exp = document.createElement("button");
    exp.type = "button";
    exp.className = "robot-export";
    exp.id = "canopyExportBtn";
    exp.textContent = "Export tree cover records (JSON)";
    exp.hidden = true;
    exp.onclick = exportJson;
    pick.parentElement.appendChild(exp);
    pick.addEventListener("click", e => {
      const opt = e.target.closest(".mode-opt");
      if (!opt || opt.dataset.mode === "canopy") return;
      if (!on) return;
      e.stopPropagation();
      e.preventDefault();
      try { localStorage.setItem(C_KEY, "0"); } catch (err) {}
      try { localStorage.setItem(H_KEY, opt.dataset.mode === "hurricane" ? "1" : "0"); } catch (err) {}
      try { localStorage.setItem(MODE_KEY, opt.dataset.mode === "robot" ? "robot" : "swipe"); } catch (err) {}
      reloadClean();
    }, true);
  }
  syncPicker();
}

function closeSheet() {
  const m = $("packModal");
  if (m && !m.hidden) { const x = $("closePackBtn"); if (x) x.click(); else m.hidden = true; }
}

function setPackChip() {
  const b = $("packBtn");
  if (!b || !on) return;
  for (const n of b.childNodes) {
    if (n.nodeType === 3 && n.nodeValue.trim() && n.nodeValue.trim() !== "Trees") n.nodeValue = "Trees ";
  }
  b.setAttribute("aria-label", "Tree cover mode");
}

function syncPicker() {
  const b = $("canopyModeBtn");
  if (b) b.setAttribute("aria-checked", on ? "true" : "false");
  if (on) {
    document.querySelectorAll('#modePick .mode-opt:not([data-mode="canopy"])').forEach(x => x.setAttribute("aria-checked", "false"));
  }
  const exp = $("canopyExportBtn");
  if (exp) exp.hidden = !on;
  if (on) {
    for (const id of ["robotExportBtn", "hurrExportBtn"]) { const x = $(id); if (x) x.hidden = true; }
  }
}

async function loadPack() {
  const r = await fetch("swipe/packs/canopy/manifest.json");
  if (!r.ok) throw new Error("canopy pack missing");
  const man = await r.json();
  tiles = man.tiles || {};
  pairs = man.pairs || [];
  let seen = 0;
  try { seen = JSON.parse(localStorage.getItem(POS_KEY) || "0") || 0; } catch (e) {}
  idx = pairs.length ? seen % pairs.length : 0;
  showPair();
}

function setText() {
  if (!on || !pair) return;
  const q = answered ? verdictText() : "Which has more trees?";
  if ($("claimQ").textContent !== q) $("claimQ").textContent = q;
  const sp = $("swipePrompt");
  if (sp.textContent !== q) sp.textContent = q;
  if ($("claimSub").textContent !== "") $("claimSub").textContent = "";
  const mc = "Pair " + (idx + 1) + " of " + pairs.length;
  if ($("modeCount").textContent !== mc) $("modeCount").textContent = mc;
  setPackChip();
}
let lastCorrect = null;
function verdictText() {
  if (!pair.gold) return "Thanks";
  return lastCorrect ? "Correct" : "Not quite";
}

function showPair() {
  if (window.AE_ZOOM) window.AE_ZOOM.reset();
  pair = pairs[idx] || null;
  answered = false;
  lastCorrect = null;
  if (!pair) return;
  $("canopyLeft").querySelector("img").src = tiles[pair.left].image;
  $("canopyRight").querySelector("img").src = tiles[pair.right].image;
  for (const id of ["canopyLeft", "canopyRight"]) { $(id).classList.remove("is-answer", "is-picked", "is-wrong"); $(id).disabled = false; $(id).removeAttribute("aria-disabled"); }
  $("canopyBadge").hidden = true;
  $("canopyActions").hidden = true;
  $("activeCard").hidden = false;
  $("emptyCard").hidden = true;
  $("goldOverlay").hidden = true;
  setText();
}

function answer(side) {
  if (!on || !pair || answered) return;
  answered = true;
  const correct = side === pair.answer;
  lastCorrect = correct;
  const d = loadData();
  d.records.push({ pair_id: pair.id, area: pair.area, gold: !!pair.gold, left: pair.left, right: pair.right,
    choice: side, answer: pair.gold ? pair.answer : null, correct: pair.gold ? correct : null, gap: pair.gap, day: today() });
  saveData(d);
  sendLabel("/canopy-vote", {
    pair_id: pair.id, area: pair.area, choice: side, is_gold: !!pair.gold,
    correct: pair.gold ? correct : null,
    ml_source: pair.area === "atlanta" ? "usfs_only" : "usfs_plus_ccap",
    day: today()
  });
  const pick = side === "left" ? $("canopyLeft") : $("canopyRight");
  const other = side === "left" ? $("canopyRight") : $("canopyLeft");
  const ansEl = pair.answer === "left" ? $("canopyLeft") : $("canopyRight");
  pick.classList.add("is-picked");
  if (pair.gold) {
    ansEl.classList.add("is-answer");
    if (!correct) pick.classList.add("is-wrong");
    const badge = $("canopyBadge");
    badge.hidden = false;
    badge.textContent = correct ? "Correct" : "Not quite";
    badge.className = "canopy-badge " + (correct ? "ok" : "bad");
  }
  // Keep the tiles responsive to zoom and pan after answering; answer() prevents another vote.
  $("canopyLeft").setAttribute("aria-disabled", "true");
  $("canopyRight").setAttribute("aria-disabled", "true");
  $("canopyActions").hidden = false;
  setText();
}

function nextPair() {
  if (!pairs.length) return;
  idx = (idx + 1) % pairs.length;
  try { localStorage.setItem(POS_KEY, String(idx)); } catch (e) {}
  showPair();
}

function exportJson() {
  const d = loadData();
  const blob = new Blob([JSON.stringify(d, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "analyst-eye-tree-cover-records.json";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function enterCanopy(persist) {
  if (persist) {
    try { localStorage.setItem(C_KEY, "1"); } catch (e) {}
    try { localStorage.setItem(H_KEY, "0"); } catch (e) {}
    try { localStorage.setItem(MODE_KEY, "swipe"); } catch (e) {}
  }
  if (on && document.body.classList.contains("canopy-mode")) { syncPicker(); return; }
  const wasOther = document.body.classList.contains("robot-mode") || document.body.classList.contains("hurr-mode");
  on = true;
  if (wasOther && persist) { reloadClean(); return; }
  document.body.classList.add("canopy-mode");
  $("canopyStage").hidden = false;
  closeSheet();
  setPackChip();
  syncPicker();
  loadPack().catch(err => { $("claimQ").textContent = "Tree cover pack unavailable."; console.error(err); });
}

function setupEvents() {
  // swallow swipe-card gestures while canopy mode is on
  const cardEl = $("activeCard");
  for (const ev of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
    cardEl.addEventListener(ev, e => { if (on) e.stopPropagation(); }, true);
  }
  for (const id of ["btnYes", "btnNo", "btnUnsure"]) {
    $(id).addEventListener("click", e => { if (!on) return; e.stopPropagation(); e.preventDefault(); }, true);
  }
  document.addEventListener("keydown", e => {
    if (!on) return;
    if (["ArrowLeft", "ArrowRight", "ArrowUp"].includes(e.key)) { e.preventDefault(); e.stopPropagation(); }
    if (e.key === "ArrowRight" && answered && $("packModal").hidden) nextPair();
  }, true);
  // hurricane turns itself on from its stored flag; if canopy was chosen, keep hurricane off
  const pick = $("modePick");
  if (pick) pick.addEventListener("click", e => {
    const opt = e.target.closest(".mode-opt");
    if (opt && opt.dataset.mode !== "canopy") { try { localStorage.setItem(C_KEY, "0"); } catch (err) {} }
  }, true);
  const pb = $("packBtn");
  if (pb) new MutationObserver(() => { if (on) setPackChip(); }).observe(pb, { childList: true, characterData: true, subtree: true });
  for (const id of ["claimQ", "claimSub", "modeCount"]) {
    const el = $(id);
    new MutationObserver(() => setText()).observe(el, { childList: true, characterData: true, subtree: true });
  }
}

function init() {
  buildDom();
  setupEvents();
  if (on) {
    const start = () => enterCanopy(false);
    if (document.readyState === "complete") setTimeout(start, 400); else window.addEventListener("load", () => setTimeout(start, 400));
  }
  window.AE_CANOPY_DEBUG = {
    get on() { return on; },
    get pair() { return pair; },
    get answered() { return answered; },
    get records() { return loadData().records; },
    get order() { return pairs.map(p => p.id); },
    answer, nextPair
  };
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();

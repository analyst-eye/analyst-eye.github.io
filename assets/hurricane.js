/* Analyst Eye — hurricane damage mode.
   Before/after chips in swipe/packs/hurricane/. Answers and pins stay in localStorage and are also sent anonymously
   to the Analyst Eye label Worker (/hurricane-label) when SWIPE_API_URL is set. Proprietary: never OSM or MapRoulette. */
(() => {
"use strict";
const $ = id => document.getElementById(id);
const MODE_KEY = "ae:robot:mode";
const H_KEY = "ae:hurricane:mode";
const DATA_KEY = "ae:hurricane:v1";
const POS_KEY = "ae:hurricane:pos";
const LABELS = [["damaged roof", "Damaged roof"], ["flooded road", "Flooded road"], ["debris", "Debris"], ["other", "Other"]];
const SVGNS = "http://www.w3.org/2000/svg";

let on = false;
try { on = localStorage.getItem(H_KEY) === "1"; } catch (e) {}
const params = new URLSearchParams(location.search);
if (params.get("mode") === "hurricane") on = true;
if (params.get("mode") === "swipe" || params.get("mode") === "robot") on = false;

let cards = [];
let idx = 0;
let card = null;
let phase = "compare"; // compare | pin
let pending = null;
let lastAnswer = null;
let saved = null;
let holdTimer = null;
let showingBefore = false;

function loadData() {
  try { const d = JSON.parse(localStorage.getItem(DATA_KEY) || "null"); if (d && Array.isArray(d.records)) return d; } catch (e) {}
  return { schema: "ae-hurricane-v1", storage: apiBase() ? "saved locally in your browser; a copy is sent anonymously to Analyst Eye" : "saved locally in your browser; nothing uploaded", records: [] };
}
function saveData(d) { try { localStorage.setItem(DATA_KEY, JSON.stringify(d)); } catch (e) {} }
// Anonymous upload to the Analyst Eye label Worker (hurricane_labels table only; never OSM or MapRoulette).
// Local storage and JSON export keep working whether or not the upload succeeds.
function apiBase() {
  const c = window.AE_CONFIG || {};
  return typeof c.SWIPE_API_URL === "string" ? c.SWIPE_API_URL.replace(/\/$/, "") : "";
}
function sendLabel(payload) {
  const base = apiBase();
  if (!base) return;
  try {
    fetch(base + "/hurricane-label", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      credentials: "omit",
      keepalive: true
    }).catch(() => {});
  } catch (e) {}
}
const PIN_VALUE = { "damaged roof": "damaged_roof", "flooded road": "flooded_road", "debris": "debris", "other": "other" };

function today() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function toLatLon(c, px, py) {
  const gsd = c.gsd_m || (300 / 640);
  const lat = c.lat - (py - 320) * gsd / 110540;
  const lon = c.lon + (px - 320) * gsd / (111320 * Math.cos(c.lat * Math.PI / 180));
  return [Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6];
}

function buildDom() {
  const layer = $("zoomLayer");
  const before = document.createElement("img");
  before.id = "hurrBefore";
  before.alt = "";
  before.draggable = false;
  before.className = "hurr-img";
  const after = document.createElement("img");
  after.id = "hurrAfter";
  after.alt = "Aerial photo after the storm";
  after.draggable = false;
  after.className = "hurr-img";
  layer.appendChild(before);
  layer.appendChild(after);

  const tag = document.createElement("div");
  tag.id = "hurrWhen";
  tag.className = "hurr-when";
  tag.textContent = "After";
  $("photoBox").appendChild(tag);

  const badge = document.createElement("div");
  badge.id = "hurrBadge";
  badge.className = "hurr-badge";
  badge.hidden = true;
  $("photoBox").appendChild(badge);

  const pins = document.createElementNS(SVGNS, "svg");
  pins.setAttribute("id", "hurrPins");
  pins.setAttribute("class", "hurr-pins");
  pins.setAttribute("viewBox", "0 0 640 640");
  pins.setAttribute("preserveAspectRatio", "xMidYMid slice");
  pins.setAttribute("aria-hidden", "true");
  layer.appendChild(pins);

  const menu = document.createElement("div");
  menu.id = "hurrLabels";
  menu.className = "robot-labels hurr-labels";
  menu.hidden = true;
  menu.setAttribute("role", "group");
  menu.setAttribute("aria-label", "What is at the pin?");
  for (const [id, name] of LABELS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "rl";
    b.dataset.label = id;
    b.textContent = name;
    b.onclick = e => { e.stopPropagation(); commitPin(id); };
    menu.appendChild(b);
  }
  $("photoBox").appendChild(menu);

  const actions = document.createElement("div");
  actions.id = "hurrActions";
  actions.className = "robot-actions";
  actions.hidden = true;
  const next = document.createElement("button");
  next.type = "button";
  next.className = "act robot-next";
  next.id = "hurrNextBtn";
  next.innerHTML = 'Next <span aria-hidden="true">→</span>';
  next.onclick = nextCard;
  actions.appendChild(next);
  $("deck").insertAdjacentElement("afterend", actions);

  const pick = $("modePick");
  if (pick) {
    pick.classList.add("mode-pick-4");
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mode-opt";
    b.dataset.mode = "hurricane";
    b.id = "hurrModeBtn";
    b.setAttribute("role", "radio");
    b.textContent = "Hurricane damage";
    b.onclick = () => enterHurricane(true);
    pick.appendChild(b);
    const exp = document.createElement("button");
    exp.type = "button";
    exp.className = "robot-export";
    exp.id = "hurrExportBtn";
    exp.textContent = "Export hurricane records (JSON)";
    exp.hidden = true;
    exp.onclick = exportJson;
    pick.parentElement.appendChild(exp);
    pick.addEventListener("click", e => {
      const opt = e.target.closest(".mode-opt");
      if (!opt || opt.dataset.mode === "hurricane") return;
      if (!on) return;
      try { localStorage.setItem(H_KEY, "0"); } catch (err) {}
      try { localStorage.setItem(MODE_KEY, opt.dataset.mode === "robot" ? "robot" : "swipe"); } catch (err) {}
      const u = new URL(location.href);
      u.searchParams.delete("mode");
      location.href = u.toString();
    }, true);
  }
  syncPicker();
}


function setPackChip() {
  const b = $("packBtn");
  if (!b || !on) return;
  for (const n of b.childNodes) {
    if (n.nodeType === 3 && n.nodeValue.trim() && n.nodeValue.trim() !== "Hurricanes") n.nodeValue = "Hurricanes ";
  }
}

function syncPicker() {
  const b = $("hurrModeBtn");
  if (b) b.setAttribute("aria-checked", on ? "true" : "false");
  if (on) {
    document.querySelectorAll('#modePick .mode-opt:not([data-mode="hurricane"])').forEach(x => x.setAttribute("aria-checked", "false"));
  }
  const exp = $("hurrExportBtn");
  if (exp) exp.hidden = !on;
  const re = $("robotExportBtn");
  if (re && on) re.hidden = true;
}

async function loadPack() {
  const r = await fetch("swipe/packs/hurricane/manifest.json");
  if (!r.ok) throw new Error("hurricane pack missing");
  const man = await r.json();
  cards = man.cards || [];
  // Fallback switch: set "include_michael": false in the manifest to ship only the Ida + Francine cards.
  if (man.include_michael === false) cards = cards.filter(c => String(c.storm).toLowerCase() !== "michael");
  let seen = 0;
  try { seen = JSON.parse(localStorage.getItem(POS_KEY) || "0") || 0; } catch (e) {}
  idx = cards.length ? seen % cards.length : 0;
  showCard();
}

function showCard() {
  card = cards[idx] || null;
  phase = "compare";
  pending = null;
  lastAnswer = null;
  hideMenu();
  setBefore(false);
  if (!card) return;
  $("hurrBefore").src = card.before;
  $("hurrAfter").src = card.after;
  $("cardImg").removeAttribute("src");
  $("outlineSvg").innerHTML = "";
  $("naipDate").textContent = card.storm;
  $("swipePrompt").textContent = "Hold to see before. Swipe to answer.";
  $("claimQ").textContent = "Damaged since before?";
  $("claimSub").textContent = "Hold to see before.";
  $("gestureHint").textContent = "Hold the photo to compare · Swipe to answer";
  $("modeCount").textContent = "Pair " + (idx + 1) + " of " + cards.length;
  $("goldOverlay").hidden = true;
  $("activeCard").hidden = false;
  $("emptyCard").hidden = true;
  $("hurrBadge").hidden = true;
  $("hurrActions").hidden = true;
  document.body.classList.remove("hurr-pin");
  document.querySelector(".actions").hidden = false;
  drawPins();
  const no = $("btnNo"), yes = $("btnYes"), un = $("btnUnsure");
  const setLbl = (btn, text) => { for (const n of btn.childNodes) if (n.nodeType === 3 && n.nodeValue.trim()) n.nodeValue = text; };
  setLbl(no, "Not damaged");
  setLbl(yes, "Damaged");
  un.hidden = true;
  no.setAttribute("aria-label", "Not damaged, swipe left");
  yes.setAttribute("aria-label", "Damaged, swipe right");
}

function setBefore(v) {
  showingBefore = v;
  $("hurrAfter").style.opacity = v ? "0" : "1";
  $("hurrWhen").textContent = v ? "Before" : "After";
}

function drawPins() {
  const svg = $("hurrPins");
  svg.innerHTML = "";
  if (!card) return;
  const recs = loadData().records.filter(r => r.kind === "pin" && r.pair_id === card.id);
  for (const r of recs) addPin(svg, r.px, r.py, r.label, false);
  if (pending) addPin(svg, pending.px, pending.py, null, true);
}
function addPin(svg, px, py, label, isPending) {
  const g = document.createElementNS(SVGNS, "g");
  g.setAttribute("class", "rp" + (isPending ? " is-pending" : ""));
  const c = document.createElementNS(SVGNS, "circle");
  c.setAttribute("cx", px); c.setAttribute("cy", py); c.setAttribute("r", 11);
  g.appendChild(c);
  const dot = document.createElementNS(SVGNS, "circle");
  dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.setAttribute("r", 3.5);
  dot.setAttribute("class", "rp-dot");
  g.appendChild(dot);
  if (label) {
    const t = document.createElementNS(SVGNS, "text");
    t.setAttribute("x", px); t.setAttribute("y", py - 16);
    t.setAttribute("text-anchor", "middle");
    t.setAttribute("class", "rp-lbl");
    t.textContent = label;
    g.appendChild(t);
  }
  svg.appendChild(g);
}

function layerMatrix() {
  const cs = getComputedStyle($("zoomLayer"));
  if (cs.transform && cs.transform !== "none") return new DOMMatrixReadOnly(cs.transform);
  return new DOMMatrixReadOnly();
}
function screenToChip(clientX, clientY) {
  const box = $("photoBox");
  const rect = box.getBoundingClientRect();
  const W = box.clientWidth, H = box.clientHeight;
  const lx = clientX - rect.left - box.clientLeft;
  const ly = clientY - rect.top - box.clientTop;
  const m = layerMatrix();
  const ox = W / 2, oy = H / 2;
  const ux = lx - ox - m.e, uy = ly - oy - m.f;
  const det = m.a * m.d - m.b * m.c || 1;
  const px0 = (m.d * ux - m.c * uy) / det + ox;
  const py0 = (-m.b * ux + m.a * uy) / det + oy;
  const s = Math.max(W / 640, H / 640);
  return [(px0 - (W - 640 * s) / 2) / s, (py0 - (H - 640 * s) / 2) / s];
}
function chipToScreen(cx, cy) {
  const box = $("photoBox");
  const rect = box.getBoundingClientRect();
  const W = box.clientWidth, H = box.clientHeight;
  const s = Math.max(W / 640, H / 640);
  let x = cx * s + (W - 640 * s) / 2;
  let y = cy * s + (H - 640 * s) / 2;
  const m = layerMatrix();
  const ox = W / 2, oy = H / 2;
  const dx = x - ox, dy = y - oy;
  x = ox + m.a * dx + m.c * dy + m.e;
  y = oy + m.b * dx + m.d * dy + m.f;
  return [rect.left + box.clientLeft + x, rect.top + box.clientTop + y];
}

function answer(choice) {
  if (!card || phase !== "compare") return;
  const correct = card.gold ? choice === card.answer : null;
  const d = loadData();
  d.records.push({
    kind: "answer", pair_id: card.id, storm: card.storm, choice, gold: !!card.gold,
    gold_answer: card.gold ? card.answer : null, correct, day: today()
  });
  saveData(d);
  sendLabel({ kind: "answer", pair_id: card.id, storm: String(card.storm).toLowerCase(), value: choice, day: today() });
  lastAnswer = choice;
  phase = "pin";
  setBefore(false);
  document.body.classList.add("hurr-pin");
  document.querySelector(".actions").hidden = true;
  $("hurrActions").hidden = false;
  $("swipePrompt").textContent = "Optional: tap to pin damage.";
  $("claimQ").textContent = choice === "damaged" ? "Marked damaged" : "Marked not damaged";
  $("claimSub").textContent = "Tap a spot to pin it.";
  $("gestureHint").textContent = "Tap the photo to drop a pin";
  const badge = $("hurrBadge");
  if (card.gold) {
    badge.hidden = false;
    badge.textContent = correct ? "✓ Correct" : "✗ Not quite";
    badge.className = "hurr-badge " + (correct ? "ok" : "bad");
  } else {
    badge.hidden = true;
  }
  const stamp = $("swipeStamp");
  stamp.textContent = choice === "damaged" ? "Damaged" : "Not damaged";
  stamp.className = "swipe-stamp show " + (choice === "damaged" ? "no" : "yes");
  setTimeout(() => { stamp.className = "swipe-stamp"; }, 900);
}

function onPinTap(clientX, clientY) {
  if (!card || phase !== "pin") return;
  if (pending) { pending = null; hideMenu(); drawPins(); return; }
  const [px, py] = screenToChip(clientX, clientY);
  if (px < 0 || py < 0 || px > 640 || py > 640) return;
  const d = loadData();
  const near = d.records.find(r => r.kind === "pin" && r.pair_id === card.id && Math.hypot(r.px - px, r.py - py) < 14);
  if (near) { d.records = d.records.filter(r => r !== near); saveData(d); drawPins(); return; }
  pending = { px: Math.round(px * 10) / 10, py: Math.round(py * 10) / 10 };
  drawPins();
  showMenu(px, py);
}
function showMenu(px, py) {
  const menu = $("hurrLabels");
  menu.hidden = false;
  const box = $("photoBox");
  const rect = box.getBoundingClientRect();
  const [sx, sy] = chipToScreen(px, py);
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let left = sx - rect.left - mw / 2;
  let top = sy - rect.top + 18;
  if (top + mh > box.clientHeight - 6) top = sy - rect.top - mh - 18;
  left = Math.max(6, Math.min(box.clientWidth - mw - 6, left));
  top = Math.max(6, Math.min(box.clientHeight - mh - 6, top));
  menu.style.left = left + "px";
  menu.style.top = top + "px";
}
function hideMenu() { const m = $("hurrLabels"); if (m) m.hidden = true; }
function commitPin(label) {
  if (!pending || !card) return;
  const d = loadData();
  const [lat, lon] = toLatLon(card, pending.px, pending.py);
  d.records.push({ kind: "pin", pair_id: card.id, storm: card.storm, label, px: pending.px, py: pending.py, lat, lon, answer: lastAnswer, day: today() });
  saveData(d);
  sendLabel({ kind: "pin", pair_id: card.id, storm: String(card.storm).toLowerCase(), value: PIN_VALUE[label] || "other", px: pending.px, py: pending.py, lat, lon, day: today() });
  pending = null;
  hideMenu();
  drawPins();
}

function nextCard() {
  if (!cards.length) return;
  pending = null; hideMenu();
  idx = (idx + 1) % cards.length;
  try { localStorage.setItem(POS_KEY, String(idx)); } catch (e) {}
  showCard();
}

function exportJson() {
  const d = loadData();
  const blob = new Blob([JSON.stringify(d, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "analyst-eye-hurricane-records.json";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function enterHurricane(persist) {
  if (persist) { try { localStorage.setItem(H_KEY, "1"); } catch (e) {} }
  if (on && document.body.classList.contains("hurr-mode")) { syncPicker(); return; }
  on = true;
  if (document.body.classList.contains("robot-mode")) {
    try { localStorage.setItem(MODE_KEY, "swipe"); } catch (e) {}
    try { localStorage.setItem(H_KEY, "1"); } catch (e) {}
    const u = new URL(location.href);
    u.searchParams.delete("mode");
    location.href = u.toString();
    return;
  }
  saved = {
    prompt: $("swipePrompt").textContent,
    hint: $("gestureHint").textContent,
    q: $("claimQ").textContent,
    sub: $("claimSub").textContent
  };
  document.body.classList.add("hurr-mode");
  setPackChip();
  syncPicker();
  loadPack().catch(err => { $("claimQ").textContent = "Hurricane pack unavailable."; console.error(err); });
}

function setupEvents() {
  const cardEl = $("activeCard");
  let down = null;
  cardEl.addEventListener("pointerdown", e => {
    if (!on) return;
    if (e.target.closest("button")) return;
    e.stopPropagation();
    down = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId, moved: false, dx: 0 };
    clearTimeout(holdTimer);
    if (phase === "compare") {
      holdTimer = setTimeout(() => { if (down && !down.moved) setBefore(true); }, 160);
    }
  }, true);
  cardEl.addEventListener("pointermove", e => {
    if (!on || !down) return;
    e.stopPropagation();
    down.dx = e.clientX - down.x;
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 12) {
      down.moved = true;
      clearTimeout(holdTimer);
      if (showingBefore) setBefore(false);
      if (phase === "compare") {
        cardEl.style.transform = "translate3d(" + down.dx + "px,0,0) rotate(" + (down.dx / 30) + "deg)";
      }
    }
  }, true);
  const end = e => {
    if (!on) return;
    if (e.target.closest("button") && !down) return;
    e.stopPropagation();
    clearTimeout(holdTimer);
    if (!down || down.id !== e.pointerId) return;
    const dx = e.clientX - down.x;
    const moved = down.moved;
    const held = showingBefore;
    down = null;
    cardEl.style.transform = "";
    if (showingBefore) setBefore(false);
    if (phase === "compare" && moved && Math.abs(dx) > 70) {
      answer(dx > 0 ? "damaged" : "not_damaged");
      return;
    }
    if (phase === "pin" && !moved && !held && e.target.closest("#photoBox")) onPinTap(e.clientX, e.clientY);
  };
  cardEl.addEventListener("pointerup", end, true);
  cardEl.addEventListener("pointercancel", e => {
    if (!on) return;
    e.stopPropagation();
    clearTimeout(holdTimer);
    down = null;
    cardEl.style.transform = "";
    setBefore(false);
  }, true);

  $("btnYes").addEventListener("click", e => { if (!on) return; e.stopPropagation(); e.preventDefault(); answer("damaged"); }, true);
  $("btnNo").addEventListener("click", e => { if (!on) return; e.stopPropagation(); e.preventDefault(); answer("not_damaged"); }, true);
  $("btnUnsure").addEventListener("click", e => { if (!on) return; e.stopPropagation(); e.preventDefault(); }, true);

  document.addEventListener("keydown", e => {
    if (!on) return;
    if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); if (phase === "compare") answer("damaged"); else nextCard(); }
    if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); if (phase === "compare") answer("not_damaged"); }
    if (e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); }
  }, true);

  const pb = $("packBtn");
  if (pb) new MutationObserver(() => { if (on) setPackChip(); }).observe(pb, { childList: true, characterData: true, subtree: true });

  // keep hurricane text if swipe code re-renders later
  const cq = $("claimQ");
  new MutationObserver(() => {
    if (!on || !card) return;
    const want = phase === "pin" ? (lastAnswer === "damaged" ? "Marked damaged" : "Marked not damaged") : "Damaged since before?";
    if (cq.textContent !== want) cq.textContent = want;
  }).observe(cq, { childList: true, characterData: true, subtree: true });
}

function init() {
  buildDom();
  setupEvents();
  if (on) {
    const start = () => enterHurricane(false);
    if (document.readyState === "complete") setTimeout(start, 350); else window.addEventListener("load", () => setTimeout(start, 350));
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  if (local) window.AE_HURR_DEBUG = {
    get on() { return on; },
    get phase() { return phase; },
    get pair() { return card && card.id; },
    get card() { return card; },
    get records() { return loadData().records; },
    get order() { return cards.map(c => c.id); },
    answer, nextCard
  };
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();

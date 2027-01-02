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
let tiles = [];
let goldPairs = [];
let goldEvery = 4;
let shown = 0;
let current = null; // { left, right, gold, winner }
let locked = false;
let cmpCounts = {};
let cmpRating = {};
let recentPairs = [];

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

  const cmp = document.createElement("div");
  cmp.id = "hurrCompare";
  cmp.className = "hurr-cmp";
  const tilesWrap = document.createElement("div");
  tilesWrap.className = "hurr-cmp-tiles";
  for (const side of ["left", "right"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "hurr-tile";
    b.id = side === "left" ? "hurrTileLeft" : "hurrTileRight";
    b.dataset.side = side;
    b.setAttribute("aria-label", side === "left" ? "Left photo, more damaged" : "Right photo, more damaged");
    const img = document.createElement("img");
    img.alt = "Aerial photo after the storm";
    img.draggable = false;
    img.id = side === "left" ? "hurrLeftImg" : "hurrRightImg";
    const tag = document.createElement("span");
    tag.className = "hurr-side";
    tag.hidden = true;
    tag.textContent = "Before";
    b.appendChild(img);
    b.appendChild(tag);
    tilesWrap.appendChild(b);
  }
  cmp.appendChild(tilesWrap);
  const same = document.createElement("button");
  same.type = "button";
  same.id = "hurrSameBtn";
  same.className = "hurr-same";
  same.textContent = "About the same";
  cmp.appendChild(same);
  const badge2 = document.createElement("div");
  badge2.id = "hurrCmpBadge";
  badge2.className = "hurr-badge";
  badge2.hidden = true;
  cmp.appendChild(badge2);
  $("photoBox").appendChild(cmp);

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
  const r = await fetch("swipe/packs/hurricane/compare.json");
  if (!r.ok) throw new Error("hurricane compare pack missing");
  const man = await r.json();
  tiles = man.tiles || [];
  goldPairs = man.gold_pairs || [];
  goldEvery = man.gold_every || 4;
  // Fallback switch lives on the card manifest: include_michael false drops Michael tiles.
  try {
    const mr = await fetch("swipe/packs/hurricane/manifest.json");
    if (mr.ok) {
      const cardsMan = await mr.json();
      if (cardsMan.include_michael === false) {
        tiles = tiles.filter(c => String(c.storm).toLowerCase() !== "michael");
        const keep = new Set(tiles.map(c => c.id));
        goldPairs = goldPairs.filter(g => keep.has(g.a) && keep.has(g.b));
      }
    }
  } catch (e) {}
  cards = tiles;
  shown = 0;
  showPair();
}

function tileById(id) { return tiles.find(t => t.id === id) || null; }
function pairKey(a, b) { return [a, b].sort().join("|"); }

function pickGold() {
  if (!goldPairs.length) return null;
  const g = goldPairs[Math.floor(Math.random() * goldPairs.length)];
  const flip = Math.random() < 0.5;
  const left = tileById(flip ? g.b : g.a);
  const right = tileById(flip ? g.a : g.b);
  if (!left || !right) return null;
  return { left, right, gold: true, winner: g.winner };
}

function pickUnknown() {
  if (tiles.length < 2) return null;
  const ranked = tiles.slice().sort((a, b) => (cmpCounts[a.id] || 0) - (cmpCounts[b.id] || 0) || Math.random() - 0.5);
  const first = ranked[0];
  const others = tiles.filter(t => t.id !== first.id);
  others.sort((a, b) => {
    const ca = cmpCounts[a.id] || 0, cb = cmpCounts[b.id] || 0;
    const da = Math.abs((cmpRating[a.id] || 1000) - (cmpRating[first.id] || 1000));
    const db = Math.abs((cmpRating[b.id] || 1000) - (cmpRating[first.id] || 1000));
    const ra = recentPairs.includes(pairKey(first.id, a.id)) ? 1 : 0;
    const rb = recentPairs.includes(pairKey(first.id, b.id)) ? 1 : 0;
    return ra - rb || ca - cb || da - db || Math.random() - 0.5;
  });
  const second = others[0];
  const flip = Math.random() < 0.5;
  const left = flip ? second : first;
  const right = flip ? first : second;
  const key = pairKey(left.id, right.id);
  const gold = goldPairs.find(g => pairKey(g.a, g.b) === key);
  return { left, right, gold: !!gold, winner: gold ? gold.winner : null };
}

function showPair() {
  if (window.AE_ZOOM) window.AE_ZOOM.reset();
  locked = false;
  const wantGold = goldPairs.length && (shown % goldEvery === 0);
  current = wantGold ? pickGold() : pickUnknown();
  if (!current) current = pickGold() || pickUnknown();
  card = current ? current.left : null;
  phase = "compare";
  if (!current) return;
  const leftImg = $("hurrLeftImg"), rightImg = $("hurrRightImg");
  leftImg.src = current.left.after;
  rightImg.src = current.right.after;
  leftImg.dataset.before = current.left.before || "";
  rightImg.dataset.before = current.right.before || "";
  $("hurrTileLeft").classList.remove("picked");
  $("hurrTileRight").classList.remove("picked");
  document.querySelectorAll(".hurr-tile .hurr-side").forEach(s => { s.hidden = true; });
  $("cardImg").removeAttribute("src");
  $("outlineSvg").innerHTML = "";
  $("naipDate").textContent = current.left.storm === current.right.storm ? current.left.storm : "Hurricanes";
  $("claimQ").textContent = "Which is more damaged?";
  $("claimSub").textContent = "Tap a photo.";
  $("modeCount").textContent = "Comparison " + (shown + 1);
  $("goldOverlay").hidden = true;
  $("activeCard").hidden = false;
  $("emptyCard").hidden = true;
  $("hurrCmpBadge").hidden = true;
  $("hurrActions").hidden = true;
  document.body.classList.remove("hurr-pin");
}

function showTileBefore(side, on) {
  const img = side === "left" ? $("hurrLeftImg") : $("hurrRightImg");
  const tile = side === "left" ? current && current.left : current && current.right;
  const tag = (side === "left" ? $("hurrTileLeft") : $("hurrTileRight")).querySelector(".hurr-side");
  if (!tile) return;
  if (on && tile.before) {
    img.src = tile.before;
    tag.hidden = false;
  } else {
    img.src = tile.after;
    tag.hidden = true;
  }
}

function choose(winner) {
  if (!current || locked) return;
  locked = true;
  const left = current.left, right = current.right;
  let correct = null;
  if (current.gold) {
    if (winner === "same") correct = false;
    else {
      const picked = winner === "left" ? left.id : right.id;
      correct = picked === current.winner;
    }
  }
  const d = loadData();
  d.records.push({
    kind: "compare", left_id: left.id, right_id: right.id, winner,
    gold: !!current.gold, correct, day: today()
  });
  saveData(d);
  sendCompare({ left_id: left.id, right_id: right.id, winner, day: today() });

  cmpCounts[left.id] = (cmpCounts[left.id] || 0) + 1;
  cmpCounts[right.id] = (cmpCounts[right.id] || 0) + 1;
  const rl = cmpRating[left.id] || 1000, rr = cmpRating[right.id] || 1000;
  const el = 1 / (1 + Math.pow(10, (rr - rl) / 400));
  const sl = winner === "left" ? 1 : winner === "right" ? 0 : 0.5;
  cmpRating[left.id] = rl + 24 * (sl - el);
  cmpRating[right.id] = rr + 24 * ((1 - sl) - (1 - el));
  recentPairs.push(pairKey(left.id, right.id));
  if (recentPairs.length > 12) recentPairs.shift();

  if (winner === "left") $("hurrTileLeft").classList.add("picked");
  if (winner === "right") $("hurrTileRight").classList.add("picked");

  const badge = $("hurrCmpBadge");
  let delay = 280;
  if (current.gold) {
    badge.hidden = false;
    badge.textContent = correct ? "Matches the survey" : "Doesn't match the survey";
    badge.className = "hurr-badge " + (correct ? "ok" : "bad");
    delay = 1100;
  } else {
    badge.hidden = true;
  }
  shown += 1;
  setTimeout(() => showPair(), delay);
}

function sendCompare(payload) {
  const base = apiBase();
  if (!base) return;
  try {
    fetch(base + "/hurricane-compare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      credentials: "omit",
      keepalive: true
    }).catch(() => {});
  } catch (e) {}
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
  if (!tiles.length) return;
  showPair();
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
  const cmp = $("hurrCompare");
  let holdSide = null;
  let holdPointer = null;
  let holdMoved = false;
  let holdStart = null;
  let heldBefore = false;

  function sideOf(el) {
    if (!el || !el.closest || el.closest(".zoom-pick, #zoomCtrls")) return null;
    const tile = el.closest(".hurr-tile");
    return tile ? tile.dataset.side : null;
  }
  function clearHold() {
    clearTimeout(holdTimer);
    if (holdSide) showTileBefore(holdSide, false);
    holdSide = null;
    holdPointer = null;
    holdStart = null;
    heldBefore = false;
  }

  for (const side of ["left", "right"]) {
    const tile = $(side === "left" ? "hurrTileLeft" : "hurrTileRight");
    const pick = document.createElement("span");
    pick.className = "zoom-pick zc";
    pick.setAttribute("role", "button");
    pick.setAttribute("tabindex", "0");
    pick.setAttribute("aria-label", side === "left" ? "Pick first photo as more damaged" : "Pick second photo as more damaged");
    pick.textContent = "✓";
    pick.addEventListener("click", e => {
      e.stopPropagation();
      if (on && !locked && window.AE_ZOOM.zoomed) choose(side);
    });
    pick.addEventListener("keydown", e => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); pick.click(); }
    });
    tile.appendChild(pick);
  }

  document.addEventListener("ae:zoom-gesture", () => {
    if (!on || !holdSide) return;
    clearTimeout(holdTimer);
    showTileBefore(holdSide, false);
    holdMoved = true;
    heldBefore = false;
  });

  cmp.addEventListener("pointerdown", e => {
    if (!on || locked) return;
    const side = sideOf(e.target);
    if (!side) return;
    e.stopPropagation();
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (holdSide || window.AE_ZOOM.blocked) {
      clearTimeout(holdTimer);
      if (holdSide) showTileBefore(holdSide, false);
      holdMoved = true;
      return;
    }
    holdSide = side;
    holdPointer = e.pointerId;
    holdMoved = false;
    heldBefore = false;
    holdStart = { x: e.clientX, y: e.clientY, t: performance.now(), pair: current };
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      if (holdSide && !holdMoved && !window.AE_ZOOM.blocked) {
        heldBefore = true;
        showTileBefore(holdSide, true);
      }
    }, 180);
  });
  cmp.addEventListener("pointermove", e => {
    if (!on || !holdSide || !holdStart) return;
    if (e.pointerId === holdPointer && Math.hypot(e.clientX - holdStart.x, e.clientY - holdStart.y) > 12) {
      holdMoved = true;
      clearTimeout(holdTimer);
      showTileBefore(holdSide, false);
      heldBefore = false;
    }
  });
  function endHold(e) {
    if (!on || !holdSide) return;
    if (e.pointerId !== holdPointer) {
      holdMoved = true;
      return;
    }
    const side = holdSide;
    const moved = holdMoved || window.AE_ZOOM.blocked || Math.hypot(e.clientX - holdStart.x, e.clientY - holdStart.y) > 12;
    const held = heldBefore;
    const samePair = holdStart.pair === current;
    const elapsed = performance.now() - holdStart.t;
    const releasedOn = sideOf(e.target);
    clearHold();
    if (moved || held || locked || !samePair || elapsed > 450 || releasedOn !== side) return;
    if (window.AE_ZOOM.zoomed) {
      window.AE_ZOOM.zoomedTap($(side === "left" ? "hurrTileLeft" : "hurrTileRight"));
      return;
    }
    choose(side);
  }
  cmp.addEventListener("pointerup", endHold);
  cmp.addEventListener("pointercancel", () => { clearHold(); });
  window.addEventListener("pointerup", e => {
    // Release outside the comparison must not leave the before-image showing.
    if (holdSide && e.pointerId === holdPointer && !cmp.contains(e.target)) clearHold();
  });
  cmp.addEventListener("click", e => {
    // Keyboard activation of a tile button has detail 0; pointer choices are handled on pointerup.
    if (!on || e.detail !== 0) return;
    const side = sideOf(e.target);
    if (side) choose(side);
  });
  $("hurrSameBtn").addEventListener("click", e => {
    if (!on) return;
    e.stopPropagation();
    choose("same");
  });

  const cardEl = $("activeCard");
  cardEl.addEventListener("pointerdown", e => {
    if (!on) return;
    if (e.target.closest("#hurrCompare")) return;
    e.stopPropagation();
  }, true);

  $("btnYes").addEventListener("click", e => { if (!on) return; e.stopPropagation(); e.preventDefault(); }, true);
  $("btnNo").addEventListener("click", e => { if (!on) return; e.stopPropagation(); e.preventDefault(); }, true);
  $("btnUnsure").addEventListener("click", e => { if (!on) return; e.stopPropagation(); e.preventDefault(); }, true);

  document.addEventListener("keydown", e => {
    if (!on) return;
    if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); choose("right"); }
    if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); choose("left"); }
    if (e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); choose("same"); }
  }, true);

  const pb = $("packBtn");
  if (pb) new MutationObserver(() => { if (on) setPackChip(); }).observe(pb, { childList: true, characterData: true, subtree: true });

  const cq = $("claimQ");
  new MutationObserver(() => {
    if (!on || !current) return;
    const want = "Which is more damaged?";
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
    get pair() { return current && (current.left.id + "|" + current.right.id); },
    get current() { return current && { left: current.left.id, right: current.right.id, gold: current.gold, winner: current.winner }; },
    get card() { return card; },
    get records() { return loadData().records; },
    get order() { return tiles.map(c => c.id); },
    get goldCount() { return goldPairs.length; },
    choose, nextCard
  };
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();

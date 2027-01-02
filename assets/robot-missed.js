/* Analyst Eye — "Find what the robot missed" mode.
   Precomputed building boxes (swipe/packs/<pack>/robot.json) drawn over the Swipe photo.
   Pins and corrections stay in localStorage and are also sent anonymously to the Analyst Eye label Worker when SWIPE_API_URL is set. */
(() => {
"use strict";
const $ = id => document.getElementById(id);
const MODE_KEY = "ae:robot:mode";
const DATA_KEY = "ae:robot:v1";
let FEATURE_TYPES = [["building", "Building"], ["other", "Other"]];
let editing = null;
let menuOpenedAt = 0;
let shownPin = null;
const SVGNS = "http://www.w3.org/2000/svg";

let mode = "swipe";
try { mode = localStorage.getItem(MODE_KEY) === "robot" ? "robot" : "swipe"; } catch (e) {}
const params = new URLSearchParams(location.search);
if (params.get("mode") === "robot") mode = "robot";
if (params.get("mode") === "swipe") mode = "swipe";

let packIndex = null;
const manifestCache = {};
const robotCache = {};
let pack = null;
let cards = [];
let robot = null;
let idx = 0;
let card = null;
let pending = null;

function loadData() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(DATA_KEY) || "null"); } catch (e) {}
  if (!d || !Array.isArray(d.records)) d = { schema: "ae-robot-missed-v1", records: [] };
  delete d.preview;
  d.storage = apiBase() ? "saved locally in your browser; a copy is sent anonymously to Analyst Eye" : "saved locally in your browser; nothing uploaded";
  return d;
}
function saveData(d) { try { localStorage.setItem(DATA_KEY, JSON.stringify(d)); } catch (e) {} }
function currentPackId() {
  try { const s = JSON.parse(localStorage.getItem("ae:swipe:v1") || "{}"); return s.pack || "gulf"; } catch (e) { return "gulf"; }
}
// Anonymous upload to the Analyst Eye label Worker (separate tables; never OSM or MapRoulette).
// Local storage and JSON export keep working whether or not the upload succeeds.
function apiBase() {
  const c = window.AE_CONFIG || {};
  return typeof c.SWIPE_API_URL === "string" ? c.SWIPE_API_URL.replace(/\/$/, "") : "";
}
let labelChain = Promise.resolve();
function sendLabel(path, payload) {
  const base = apiBase();
  if (!base) return;
  // Keep pin, type change, and undo in send order so a retract cannot land before its insert.
  labelChain = labelChain.then(() => fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    credentials: "omit",
    keepalive: true
  })).catch(() => {});
}
function retractLabel(rec) {
  sendLabel("/robot-label", {
    action: "retract",
    kind: rec.kind,
    tile_id: rec.tile_id,
    pack: rec.pack,
    px: rec.px,
    py: rec.py,
    box_id: rec.kind === "wrong_box" ? rec.box_id : null,
    day: rec.day
  });
}

function today() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

// chip pixel -> WGS84 (chip centre lat/lon, gsd_m, 640 px), per assessment
function toLatLon(c, px, py) {
  const gsd = c.gsd_m || 0.6;
  const lat = c.lat - (py - 320) * gsd / 110540;
  const lon = c.lon + (px - 320) * gsd / (111320 * Math.cos(c.lat * Math.PI / 180));
  return [Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6];
}

function buildDom() {
  const layer = $("zoomLayer");
  for (const id of ["robotSvg", "robotPins"]) {
    const svg = document.createElementNS(SVGNS, "svg");
    svg.setAttribute("id", id);
    svg.setAttribute("class", "robot-svg");
    svg.setAttribute("viewBox", "0 0 640 640");
    svg.setAttribute("preserveAspectRatio", "xMidYMid slice");
    svg.setAttribute("aria-hidden", "true");
    layer.appendChild(svg);
  }

  const menu = document.createElement("div");
  menu.id = "robotLabels";
  menu.className = "robot-labels";
  menu.hidden = true;
  menu.setAttribute("role", "group");
  menu.setAttribute("aria-label", "What did the robot miss?");
  menu.classList.add("robot-type-sheet");
  fetch("assets/robot-feature-types.json").then(r => r.json()).then(rows => {
    if (Array.isArray(rows) && rows.length) FEATURE_TYPES = rows;
    fillTypeMenu();
  }).catch(() => fillTypeMenu());
  fillTypeMenu();
  $("photoBox").appendChild(menu);

  const actions = document.createElement("div");
  actions.id = "robotActions";
  actions.className = "robot-actions";
  actions.hidden = true;
  const next = document.createElement("button");
  next.type = "button";
  next.className = "act robot-next";
  next.id = "robotNextBtn";
  next.innerHTML = 'Next photo <span aria-hidden="true">→</span>';
  next.onclick = nextTile;
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "act robot-undo";
  undo.id = "robotUndoBtn";
  undo.textContent = "Undo";
  undo.hidden = true;
  undo.onclick = e => { e.stopPropagation(); undoLast(); };
  actions.appendChild(undo);
  actions.appendChild(next);
  $("deck").insertAdjacentElement("afterend", actions);

  // mode picker lives inside the existing pack sheet: no new buttons on the swipe screen
  const sheet = document.querySelector("#packModal .pack-sheet");
  if (sheet) {
    const row = document.createElement("div");
    row.className = "mode-pick";
    row.id = "modePick";
    row.setAttribute("role", "radiogroup");
    row.setAttribute("aria-label", "Mode");
    for (const [id, name] of [["swipe", "Map check"], ["robot", "Find what the robot missed"]]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mode-opt";
      b.dataset.mode = id;
      b.setAttribute("role", "radio");
      b.textContent = name;
      b.onclick = () => setMode(id);
      row.appendChild(b);
    }
    sheet.querySelector(".modal-head").insertAdjacentElement("afterend", row);
    const exp = document.createElement("button");
    exp.type = "button";
    exp.className = "robot-export";
    exp.id = "robotExportBtn";
    exp.textContent = "Export pins (JSON)";
    exp.hidden = true;
    exp.onclick = exportJson;
    sheet.appendChild(exp);
  }
  updateModeButtons();
}

function updateModeButtons() {
  document.querySelectorAll("#modePick .mode-opt").forEach(b => {
    b.setAttribute("aria-checked", b.dataset.mode === mode ? "true" : "false");
  });
  const exp = $("robotExportBtn");
  if (exp) exp.hidden = mode !== "robot";
}

async function getIndex() {
  if (packIndex) return packIndex;
  try { const r = await fetch("swipe/packs/index.json"); if (r.ok) packIndex = await r.json(); } catch (e) {}
  if (!packIndex) packIndex = { default: "gulf", packs: [{ id: "gulf", name: "Gulf Coast", manifest: "swipe/deck.json" }] };
  return packIndex;
}
async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("load failed " + url);
  return r.json();
}

async function loadRobotPack(id) {
  const index = await getIndex();
  const meta = index.packs.find(p => p.id === id) || index.packs[0];
  pack = meta;
  const man = manifestCache[meta.id] || (manifestCache[meta.id] = await getJson(meta.manifest));
  let rb = robotCache[meta.id];
  if (rb === undefined) {
    const url = meta.manifest.replace(/manifest\.json$/, "robot.json").replace("swipe/deck.json", "swipe/packs/gulf/robot.json");
    try { rb = await getJson(url); } catch (e) { rb = null; }
    robotCache[meta.id] = rb;
  }
  robot = rb;
  const all = (man.cards || []).filter(c => !c.gold);
  const info = c => (robot && robot.tiles[c.id]) || { b: [], e: 0 };
  // Pre-sort: tiles with robot boxes first; tiles with no boxes last; empty low-content tiles at the very back.
  const withBoxes = all.filter(c => info(c).b.length > 0);
  const noBoxes = all.filter(c => info(c).b.length === 0 && !info(c).e);
  const empty = all.filter(c => info(c).b.length === 0 && info(c).e);
  cards = withBoxes.concat(noBoxes, empty);
  let seen = 0;
  try { seen = JSON.parse(localStorage.getItem(DATA_KEY + ":pos:" + meta.id) || "0") || 0; } catch (e) {}
  idx = cards.length ? seen % cards.length : 0;
  showTile();
}

function boxesFor(c) {
  if (!robot || !c) return [];
  const t = robot.tiles[c.id];
  return t ? t.b : [];
}

function tileRecords() {
  if (!card) return [];
  return loadData().records.filter(r => r.tile_id === card.id);
}

function showTile() {
  if (window.AE_ZOOM) window.AE_ZOOM.reset();
  card = cards[idx] || null;
  pending = null;
  editing = null;
  shownPin = null;
  hideMenu();
  if (!card) return;
  $("cardImg").src = card.image;
  $("cardImg").alt = "USDA NAIP aerial photo";
  $("naipDate").textContent = "NAIP " + (card.naip_date || "") + " · " + (card.gsd_m || 0.6) + " m/px";
  $("claimQ").textContent = robot ? "Find the buildings the robot missed." : "No robot boxes for this pack yet.";
  $("claimSub").textContent = robot ? "Tap a missed spot to pin it, or tap a wrong box." : "Pick another pack.";
  $("modeCount").textContent = "Photo " + (idx + 1) + " of " + cards.length;
  $("goldOverlay").hidden = true;
  $("activeCard").hidden = false;
  $("emptyCard").hidden = true;
  draw();
}

function draw() {
  const svg = $("robotSvg");
  const pins = $("robotPins");
  svg.innerHTML = "";
  pins.innerHTML = "";
  if (!card) return;
  const recs = tileRecords();
  const wrong = new Set(recs.filter(r => r.kind === "wrong_box").map(r => r.box_id));
  for (const b of boxesFor(card)) {
    const [id, x1, y1, x2, y2] = b;
    const r = document.createElementNS(SVGNS, "rect");
    r.setAttribute("x", x1); r.setAttribute("y", y1);
    r.setAttribute("width", Math.max(1, x2 - x1)); r.setAttribute("height", Math.max(1, y2 - y1));
    r.setAttribute("class", "rb" + (wrong.has(id) ? " is-wrong" : ""));
    r.dataset.box = id;
    svg.appendChild(r);
    if (wrong.has(id)) {
      const x = document.createElementNS(SVGNS, "path");
      const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, s = 9;
      x.setAttribute("d", "M" + (cx - s) + " " + (cy - s) + "L" + (cx + s) + " " + (cy + s) + "M" + (cx + s) + " " + (cy - s) + "L" + (cx - s) + " " + (cy + s));
      x.setAttribute("class", "rb-x");
      svg.appendChild(x);
      const t = document.createElementNS(SVGNS, "text");
      t.setAttribute("x", cx + 12);
      t.setAttribute("y", cy + 4);
      t.setAttribute("class", "rb-wrong-lbl");
      t.textContent = "Wrong box";
      svg.appendChild(t);
    }
  }
  for (const r of recs.filter(r => r.kind === "miss")) {
    const name = shownPin && shownPin.tile_id === r.tile_id && shownPin.px === r.px && shownPin.py === r.py ? typeName(r.feature_type || r.label || "building") : null;
    addPin(pins, r.px, r.py, name, false);
  }
  syncUndo();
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

// screen point -> chip pixel, undoing object-fit: cover (xMidYMid slice) and the zoom transform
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
  const cx = (px0 - (W - 640 * s) / 2) / s;
  const cy = (py0 - (H - 640 * s) / 2) / s;
  return [cx, cy];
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

function boxAt(px, py) {
  let best = null, bestArea = Infinity;
  for (const b of boxesFor(card)) {
    const [, x1, y1, x2, y2] = b;
    const pad = 4;
    if (px >= x1 - pad && px <= x2 + pad && py >= y1 - pad && py <= y2 + pad) {
      const area = (x2 - x1) * (y2 - y1);
      if (area < bestArea) { best = b; bestArea = area; }
    }
  }
  return best;
}

function onTap(clientX, clientY) {
  if (!card) return;
  if (!$("robotLabels").hidden) { hideMenu(); editing = null; draw(); return; }
  const [px, py] = screenToChip(clientX, clientY);
  if (px < 0 || py < 0 || px > 640 || py > 640) return;
  const d = loadData();
  const near = d.records.find(r => r.kind === "miss" && r.tile_id === card.id && Math.hypot(r.px - px, r.py - py) < 14);
  if (near) {
    editing = near;
    shownPin = near;
    draw();
    showMenu(near.px, near.py);
    return;
  }
  const hit = boxAt(px, py);
  if (hit) { toggleWrong(hit); return; }
  const [lat, lon] = toLatLon(card, px, py);
  const rec = {
    kind: "miss", tile_id: card.id, pack: pack.id, label: "building", feature_type: "building",
    px: Math.round(px * 10) / 10, py: Math.round(py * 10) / 10, lat, lon, box_id: null,
    model_version: robot ? robot.model_version : null, day: today()
  };
  d.records.push(rec);
  saveData(d);
  sendLabel("/robot-label", rec);
  editing = rec;
  shownPin = rec;
  draw();
  showMenu(rec.px, rec.py);
}

function showMenu(px, py) {
  menuOpenedAt = performance.now();
  const menu = $("robotLabels");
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
function hideMenu() { const m = $("robotLabels"); if (m) m.hidden = true; }
function typeName(id) {
  const row = FEATURE_TYPES.find(r => r[0] === id);
  return row ? row[1] : id;
}

function fillTypeMenu() {
  const menu = $("robotLabels");
  if (!menu) return;
  menu.innerHTML = "";
  for (const row of FEATURE_TYPES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "rl";
    b.dataset.label = row[0];
    b.textContent = row[1];
    b.onclick = e => { e.stopPropagation(); chooseType(row[0]); };
    menu.appendChild(b);
  }
}

function chooseType(type) {
  if (performance.now() - menuOpenedAt < 450) return;
  if (!editing || !card) { hideMenu(); return; }
  const d = loadData();
  const rec = d.records.find(r => r.kind === "miss" && r.tile_id === editing.tile_id && r.px === editing.px && r.py === editing.py);
  if (!rec) { hideMenu(); return; }
  rec.feature_type = type;
  rec.label = ["building", "water", "road", "tower", "other"].includes(type) ? type : "other";
  saveData(d);
  sendLabel("/robot-label", rec);
  shownPin = rec;
  editing = null;
  hideMenu();
  draw();
}

function undoLast() {
  if (!card) return;
  const d = loadData();
  for (let i = d.records.length - 1; i >= 0; i--) {
    if (d.records[i].tile_id === card.id) {
      const gone = d.records[i];
      d.records.splice(i, 1);
      retractLabel(gone);
      break;
    }
  }
  saveData(d);
  editing = null;
  shownPin = null;
  hideMenu();
  draw();
}

function syncUndo() {
  const b = $("robotUndoBtn");
  if (!b) return;
  const has = !!(card && tileRecords().length);
  b.hidden = !has;
}

function commitPin(label) {
  if (!pending || !card) return;
  const d = loadData();
  const [lat, lon] = toLatLon(card, pending.px, pending.py);
  d.records.push({
    kind: "miss", tile_id: card.id, pack: pack.id, label,
    px: pending.px, py: pending.py, lat, lon, box_id: null,
    model_version: robot ? robot.model_version : null, day: today()
  });
  saveData(d);
  sendLabel("/robot-label", d.records[d.records.length - 1]);
  pending = null;
  hideMenu();
  draw();
}

function toggleWrong(b) {
  const d = loadData();
  const i = d.records.findIndex(r => r.kind === "wrong_box" && r.tile_id === card.id && r.box_id === b[0]);
  if (i >= 0) {
    const gone = d.records[i];
    d.records.splice(i, 1);
    retractLabel(gone);
  }
  else {
    const cx = (b[1] + b[3]) / 2, cy = (b[2] + b[4]) / 2;
    const [lat, lon] = toLatLon(card, cx, cy);
    const rec = {
      kind: "wrong_box", tile_id: card.id, pack: pack.id, label: "building",
      px: Math.round(cx * 10) / 10, py: Math.round(cy * 10) / 10, lat, lon, box_id: b[0],
      model_version: robot ? robot.model_version : null, day: today()
    };
    d.records.push(rec);
    sendLabel("/robot-label", rec);
  }
  saveData(d);
  draw();
}

function nextTile() {
  if (!cards.length) return;
  pending = null; hideMenu();
  idx = (idx + 1) % cards.length;
  try { localStorage.setItem(DATA_KEY + ":pos:" + pack.id, String(idx)); } catch (e) {}
  showTile();
}

function exportJson() {
  const d = loadData();
  const blob = new Blob([JSON.stringify(d, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "analyst-eye-robot-missed-pins.json";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function setMode(next) {
  if (next === mode) return;
  mode = next;
  try { localStorage.setItem(MODE_KEY, mode); } catch (e) {}
  updateModeButtons();
  if (mode === "robot") { enterRobot(); closeModeSheet(); }
  else leaveRobot();
}

function enterRobot() {
  document.body.classList.add("robot-mode");
  $("robotActions").hidden = false;
  $("outlineSvg").innerHTML = "";
  loadRobotPack(currentPackId());
}

function closeModeSheet() {
  const m = $("packModal");
  if (m) m.hidden = true;
}

function reloadWithoutModeParam() {
  // location.href = same URL is ignored by some mobile browsers, so the switch never finishes.
  // replaceState drops ?mode=robot, then reload always loads the stored destination.
  try {
    const u = new URL(location.href);
    if (u.searchParams.has("mode")) {
      u.searchParams.delete("mode");
      history.replaceState(null, "", u.pathname + u.search + u.hash);
    }
  } catch (e) {}
  location.reload();
}

function leaveRobot() {
  document.body.classList.remove("robot-mode");
  $("robotActions").hidden = true;
  hideMenu();
  pending = null;
  closeModeSheet();
  // reload so the swipe deck, outline and counters come back exactly as the swipe code renders them
  reloadWithoutModeParam();
}

function setupEvents() {
  if (window.MutationObserver) {
    new MutationObserver(() => {
      if (mode === "robot" && pending && !$("robotLabels").hidden) showMenu(pending.px, pending.py);
    }).observe($("zoomLayer"), { attributes: true, attributeFilter: ["style"] });
  }
  const cardEl = $("activeCard");
  let down = null;
  cardEl.addEventListener("pointerdown", e => {
    if (mode !== "robot") return;
    if (e.target.closest("button")) return;
    e.stopPropagation();
    if (down || window.AE_ZOOM.blocked) {
      if (down) down.moved = true;
      return;
    }
    down = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId, moved: false };
  }, true);
  cardEl.addEventListener("pointermove", e => {
    if (mode !== "robot") return;
    if (e.target.closest("button") && !down) return;
    e.stopPropagation();
    if (down && (window.AE_ZOOM.blocked || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 12)) down.moved = true;
  }, true);
  cardEl.addEventListener("pointerup", e => {
    if (mode !== "robot") return;
    if (e.target.closest("button") && !down) return;
    e.stopPropagation();
    if (!down || down.id !== e.pointerId) return;
    const wasTap = !down.moved && !window.AE_ZOOM.blocked && performance.now() - down.t < 600;
    down = null;
    if (wasTap && e.target.closest("#photoBox")) onTap(e.clientX, e.clientY);
  }, true);
  cardEl.addEventListener("pointercancel", e => { if (mode === "robot") { e.stopPropagation(); down = null; } }, true);
  window.addEventListener("pointerup", e => {
    if (mode === "robot" && down && e.pointerId === down.id && !cardEl.contains(e.target)) down = null;
  });
  document.addEventListener("keydown", e => {
    if (mode !== "robot") return;
    if (["ArrowLeft", "ArrowRight", "ArrowUp"].includes(e.key)) { e.preventDefault(); e.stopPropagation(); }
    if (e.key === "ArrowRight" && $("packModal").hidden) nextTile();
  }, true);
  const list = $("packList");
  if (list) list.addEventListener("click", e => {
    if (mode !== "robot") return;
    const b = e.target.closest("[data-pack]");
    if (b) setTimeout(() => loadRobotPack(b.dataset.pack), 80);
  }, true);
  // keep robot text/photo if the swipe code re-renders after its own async pack load
  const mc = $("modeCount");
  new MutationObserver(() => {
    if (mode !== "robot" || !cards.length) return;
    const want = "Photo " + (idx + 1) + " of " + cards.length;
    if (mc.textContent !== want) mc.textContent = want;
  }).observe(mc, { childList: true, characterData: true, subtree: true });
  const ci = $("cardImg");
  new MutationObserver(() => {
    if (mode !== "robot" || !card) return;
    if (!ci.getAttribute("src") || !ci.src.endsWith(card.image)) ci.src = card.image;
  }).observe(ci, { attributes: true, attributeFilter: ["src"] });
  const cq = $("claimQ");
  new MutationObserver(() => {
    if (mode !== "robot" || !card) return;
    const want = robot ? "Find the buildings the robot missed." : "No robot boxes for this pack yet.";
    if (cq.textContent !== want) cq.textContent = want;
  }).observe(cq, { childList: true, characterData: true, subtree: true });
  const cs = $("claimSub");
  new MutationObserver(() => {
    if (mode !== "robot" || !card) return;
    const want = robot ? "Tap a missed spot to pin it, or tap a wrong box." : "Pick another pack.";
    if (cs.textContent !== want) cs.textContent = want;
  }).observe(cs, { childList: true, characterData: true, subtree: true });
}

function init() {
  buildDom();
  setupEvents();
  if (mode === "robot") {
    const start = () => enterRobot();
    if (document.readyState === "complete") setTimeout(start, 300); else window.addEventListener("load", () => setTimeout(start, 300));
  }
  window.AE_ROBOT_DEBUG = {
    get mode() { return mode; },
    get tile() { return card && card.id; },
    get boxes() { return boxesFor(card); },
    get records() { return loadData().records; },
    get order() { return cards.map(c => c.id); },
    get emptyFlags() { return cards.map(c => (robot && robot.tiles[c.id] && robot.tiles[c.id].e) || 0); },
    chipToScreen, screenToChip,
    exportData() { return loadData(); }
  };
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();

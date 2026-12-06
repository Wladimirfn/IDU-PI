/**
 * Self-contained Floorplan HTML template compiled into `idu-pi` and served
 * exclusively from RAM (`127.0.0.1:<port>`).
 *
 * Invariants:
 * - Zero temporary `.html` files are ever written to disk.
 * - Zero external network requests / CDNs (compatible with strict CSP).
 * - Safe JSON embedding (`</script>` escaped as `<\/script>`).
 * - Never promises `window.close()` will close OS-opened tabs: renders an
 *   explicit "Server closed — you may close this tab" confirmation screen.
 */

export interface FloorplanRenderInput {
	/** Serialized JSON payload (< 15 KiB target). */
	payloadJson: string;
	/** Single-use CSRF action token required on `POST /decide`. */
	actionToken: string;
	/** Idle auto-shutdown seconds shown in the header. */
	idleTimeoutSec: number;
}

function escapeJsonForInlineScript(json: string): string {
	return json
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

export function renderFloorplanHtml(input: FloorplanRenderInput): string {
	const safePayload = escapeJsonForInlineScript(input.payloadJson);
	const safeToken = escapeJsonForInlineScript(JSON.stringify(input.actionToken));
	const idleMin = Math.max(1, Math.round(input.idleTimeoutSec / 60));

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>IDU-PI · Disk Floorplan</title>
<style>
:root {
  --bg: #111318;
  --panel: #181b22;
  --panel-2: #1f232d;
  --border: #2a303d;
  --text: #e6e9ef;
  --muted: #939bb0;
  --active: #2e8b7d;
  --active-hi: #3fb5a3;
  --aging: #c6862e;
  --aging-hi: #e0a043;
  --cold: #b54d45;
  --cold-hi: #d6655c;
  --accent: #7aa2f7;
  --keep: #3fb5a3;
  --warn: #e0a043;
  --danger: #d6655c;
}
* { box-sizing: border-box; }
html, body {
  margin: 0; height: 100%; background: var(--bg); color: var(--text);
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: 13px; line-height: 1.4; overflow: hidden;
}
.app { display: grid; grid-template-rows: 52px 1fr 56px; height: 100vh; }
header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 0 18px; background: var(--panel); border-bottom: 1px solid var(--border);
  gap: 12px;
}
.brand { display: flex; align-items: center; gap: 10px; font-weight: 600; letter-spacing: .2px; }
.pill {
  font-size: 11px; padding: 2px 8px; border-radius: 999px;
  background: var(--panel-2); border: 1px solid var(--border); color: var(--muted);
}
.controls { display: flex; align-items: center; gap: 8px; }
.seg {
  display: inline-flex; background: var(--bg); border: 1px solid var(--border);
  border-radius: 8px; padding: 2px;
}
.seg button {
  background: transparent; color: var(--muted); border: 0; padding: 5px 11px;
  border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 12px;
}
.seg button.on { background: var(--accent); color: #0e1116; }
.legend { display: flex; align-items: center; gap: 10px; font-size: 11px; color: var(--muted); }
.dot { width: 9px; height: 9px; border-radius: 3px; display: inline-block; margin-right: 4px; vertical-align: middle; }
main { display: grid; grid-template-columns: 1fr 360px; min-height: 0; }
.stage-wrap {
  position: relative; overflow: hidden; padding: 16px;
  display: flex; align-items: center; justify-content: center;
  background: radial-gradient(circle at 30% 20%, #191d27, #111318 70%);
}
.stage {
  position: relative; width: 100%; height: 100%;
  transition: transform 360ms cubic-bezier(.22,1,.36,1);
  transform-style: preserve-3d;
}
.stage.is-3d {
  width: 82%; height: 78%;
  transform: perspective(1200px) rotateX(52deg) rotateZ(-32deg) translateY(-10px);
}
.tile {
  position: absolute; border-radius: 6px; padding: 8px; cursor: pointer;
  border: 1px solid rgba(255,255,255,.12); overflow: hidden;
  transition: transform 260ms ease, box-shadow 220ms ease, border-color 160ms ease;
  display: flex; flex-direction: column; justify-content: space-between;
  user-select: none;
}
.tile:hover { border-color: rgba(255,255,255,.55); z-index: 40; }
.tile.selected { border: 2px solid #fff; z-index: 50; box-shadow: 0 0 0 2px var(--accent); }
.tile.age-active { background: linear-gradient(145deg, var(--active-hi), var(--active)); }
.tile.age-aging { background: linear-gradient(145deg, var(--aging-hi), var(--aging)); }
.tile.age-cold { background: linear-gradient(145deg, var(--cold-hi), var(--cold)); }
.tile.decided-keep { opacity: .55; outline: 2px dashed var(--keep); }
.tile.decided-clean_duplicate { outline: 2px solid #fff; }
.tile.decided-move_cold { outline: 2px solid var(--accent); }
.tile.decided-mark_cloud { outline: 2px dotted var(--warn); }
.tile-title { font-weight: 700; font-size: 12px; color: #fff; text-shadow: 0 1px 2px rgba(0,0,0,.45); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tile-meta { font-size: 11px; color: rgba(255,255,255,.9); display: flex; justify-content: space-between; gap: 4px; }
.tile-badge {
  position: absolute; top: 5px; right: 5px; font-size: 10px; font-weight: 700;
  padding: 1px 5px; border-radius: 4px; background: rgba(17,19,24,.72); color: #fff;
}
aside {
  background: var(--panel); border-left: 1px solid var(--border);
  display: grid; grid-template-rows: auto 1fr; min-height: 0;
}
.inspector { padding: 14px; border-bottom: 1px solid var(--border); }
.inspector h2 { margin: 0 0 4px; font-size: 14px; word-break: break-word; }
.path {
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 11px; color: var(--muted); word-break: break-all; margin-bottom: 8px;
}
.kv { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; margin-bottom: 10px; }
.kv div { background: var(--panel-2); border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; }
.kv span { display: block; font-size: 10px; color: var(--muted); text-transform: uppercase; }
.kv strong { font-size: 12px; }
.actions { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.btn {
  padding: 7px 10px; border-radius: 6px; border: 1px solid var(--border);
  background: var(--panel-2); color: var(--text); cursor: pointer;
  font-weight: 600; font-size: 12px; text-align: center;
}
.btn:hover:not(:disabled) { border-color: var(--accent); }
.btn:disabled { opacity: .4; cursor: not-allowed; }
.btn.chosen-keep { background: var(--keep); color: #0c1212; border-color: var(--keep); }
.btn.chosen-clean_duplicate { background: var(--danger); color: #fff; border-color: var(--danger); }
.btn.chosen-move_cold { background: var(--accent); color: #0e1116; border-color: var(--accent); }
.btn.chosen-mark_cloud { background: var(--warn); color: #16120b; border-color: var(--warn); }
.list { overflow-y: auto; padding: 8px; }
.row {
  display: grid; grid-template-columns: 10px 1fr auto; align-items: center; gap: 8px;
  padding: 7px 8px; border-radius: 6px; cursor: pointer; border: 1px solid transparent;
}
.row:hover { background: var(--panel-2); }
.row.selected { background: var(--panel-2); border-color: var(--accent); }
.row-name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.row-sub { font-size: 11px; color: var(--muted); }
.row-tag { font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--bg); border: 1px solid var(--border); }
footer {
  display: flex; align-items: center; justify-content: space-between; padding: 0 18px;
  background: var(--panel); border-top: 1px solid var(--border); gap: 12px;
}
.submit {
  background: var(--accent); color: #0e1116; border: 0; padding: 9px 16px;
  border-radius: 7px; font-weight: 700; cursor: pointer; font-size: 13px;
}
.submit:disabled { opacity: .45; cursor: not-allowed; }
.done-overlay {
  position: fixed; inset: 0; background: rgba(17,19,24,.94);
  display: none; align-items: center; justify-content: center; z-index: 200; padding: 24px;
}
.done-overlay.show { display: flex; }
.done-card {
  max-width: 560px; width: 100%; background: var(--panel); border: 1px solid var(--border);
  border-radius: 12px; padding: 22px;
}
.done-card h1 { margin: 0 0 8px; font-size: 18px; }
.done-card pre {
  background: var(--bg); border: 1px solid var(--border); border-radius: 8px;
  padding: 10px; font-size: 11px; overflow-x: auto; max-height: 220px;
}
.empty { color: var(--muted); text-align: center; padding: 32px; }
@media (max-width: 900px) {
  main { grid-template-columns: 1fr; grid-template-rows: 1fr 300px; }
  aside { border-left: 0; border-top: 1px solid var(--border); }
}
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="brand">
      <span>IDU-PI Disk Floorplan</span>
      <span class="pill" id="focusPill"></span>
      <span class="pill">RAM-only · auto-close ${idleMin}m</span>
    </div>
    <div class="legend">
      <span><i class="dot" style="background:var(--active-hi)"></i>&lt;30d</span>
      <span><i class="dot" style="background:var(--aging-hi)"></i>30–180d</span>
      <span><i class="dot" style="background:var(--cold-hi)"></i>&gt;180d</span>
    </div>
    <div class="controls">
      <div class="seg" role="group" aria-label="View mode">
        <button id="btn2d" class="on" type="button">2D Treemap</button>
        <button id="btn3d" type="button">3D Isometric</button>
      </div>
    </div>
  </header>
  <main>
    <div class="stage-wrap">
      <div id="stage" class="stage"></div>
    </div>
    <aside>
      <div class="inspector" id="inspector"></div>
      <div class="list" id="nodeList"></div>
    </aside>
  </main>
  <footer>
    <div id="footerSummary" class="row-sub">Select any block to keep, clean duplicate, move to cold_vault, or mark for cloud staging.</div>
    <button id="submitBtn" class="submit" type="button" disabled>Confirm &amp; Close Server</button>
  </footer>
</div>
<div id="doneOverlay" class="done-overlay">
  <div class="done-card">
    <h1 id="doneTitle">Decisions saved &amp; server closed</h1>
    <p id="doneSubtitle" class="row-sub">The ephemeral RAM server has released its port. You may safely close this browser tab.</p>
    <pre id="doneDetail"></pre>
  </div>
</div>
<script>
const DATA = ${safePayload};
const ACTION_TOKEN = ${safeToken};
const decisions = new Map();
let selectedId = DATA.nodes[0] ? DATA.nodes[0].id : null;
let mode3d = false;

function fmtBytes(b) {
  const GiB = 1024 ** 3, MiB = 1024 ** 2;
  if (b >= GiB) return (b / GiB).toFixed(2) + " GiB";
  if (b >= MiB) return (b / MiB).toFixed(1) + " MiB";
  if (b >= 1024) return (b / 1024).toFixed(1) + " KiB";
  return b + " B";
}

function layoutTreemap(items, x, y, w, h) {
  const out = [];
  if (!items.length || w <= 0 || h <= 0) return out;
  const total = items.reduce((s, n) => s + Math.max(1, n.sizeBytes), 0);
  let cx = x, cy = y, cw = w, ch = h, rem = total;
  for (let i = 0; i < items.length; i++) {
    const n = items[i];
    const weight = Math.max(1, n.sizeBytes);
    const ratio = rem > 0 ? weight / rem : 1 / (items.length - i);
    const horizontal = cw >= ch;
    if (horizontal) {
      const rw = i === items.length - 1 ? cw : Math.max(24, Math.min(cw, cw * ratio));
      out.push({ node: n, x: cx, y: cy, w: rw, h: ch });
      cx += rw; cw -= rw;
    } else {
      const rh = i === items.length - 1 ? ch : Math.max(22, Math.min(ch, ch * ratio));
      out.push({ node: n, x: cx, y: cy, w: cw, h: rh });
      cy += rh; ch -= rh;
    }
    rem -= weight;
  }
  return out;
}

function renderStage() {
  const stage = document.getElementById("stage");
  stage.className = mode3d ? "stage is-3d" : "stage";
  stage.innerHTML = "";
  if (!DATA.nodes.length) {
    stage.innerHTML = '<div class="empty">No ambiguous disk nodes found in storage_index.db.</div>';
    return;
  }
  const rect = stage.getBoundingClientRect();
  const w = Math.max(300, rect.width || 720);
  const h = Math.max(240, rect.height || 460);
  const rects = layoutTreemap(DATA.nodes, 0, 0, w, h);
  for (const r of rects) {
    const n = r.node;
    const dec = decisions.get(n.id);
    const el = document.createElement("div");
    el.className = "tile age-" + n.ageBand + (n.id === selectedId ? " selected" : "") + (dec ? " decided-" + dec : "");
    el.style.left = (r.x + 2) + "px";
    el.style.top = (r.y + 2) + "px";
    el.style.width = Math.max(12, r.w - 4) + "px";
    el.style.height = Math.max(12, r.h - 4) + "px";
    if (mode3d) {
      const lift = Math.min(54, 6 + (n.copyCount > 1 ? n.copyCount * 10 : 0) + (n.onPrimaryOs ? 12 : 0) + (n.ageBand === "cold" ? 12 : 0));
      el.style.transform = "translateZ(" + lift + "px)";
      el.style.boxShadow = "0 " + Math.round(lift * 0.6) + "px " + Math.round(lift * 1.1) + "px rgba(0,0,0,.55)";
    }
    const badge = dec ? dec.replace("_", " ") : (n.copyCount > 1 ? n.copyCount + "x" : n.category);
    el.innerHTML =
      '<div class="tile-badge">' + badge + '</div>' +
      '<div class="tile-title">' + escapeHtml(n.label) + '</div>' +
      '<div class="tile-meta"><span>' + fmtBytes(n.sizeBytes) + '</span><span>' + n.ageDays + 'd</span></div>';
    el.addEventListener("click", () => { selectedId = n.id; renderAll(); });
    stage.appendChild(el);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function setDecision(id, action) {
  if (decisions.get(id) === action) decisions.delete(id);
  else decisions.set(id, action);
  renderAll();
}

function renderInspector() {
  const box = document.getElementById("inspector");
  const n = DATA.nodes.find((x) => x.id === selectedId);
  if (!n) {
    box.innerHTML = '<div class="row-sub">No node selected.</div>';
    return;
  }
  const dec = decisions.get(n.id);
  const canClean = !n.isAggregate && (n.copyCount > 1 || (n.duplicatePaths && n.duplicatePaths.length > 0));
  const canMove = !n.isAggregate && Boolean(DATA.coldVaultMount) && !n.hardlinkSensitive;
  const canAct = !n.isAggregate;
  box.innerHTML =
    '<h2>' + escapeHtml(n.label) + '</h2>' +
    '<div class="path">' + escapeHtml(n.path) + '</div>' +
    '<div class="kv">' +
      '<div><span>Size</span><strong>' + fmtBytes(n.sizeBytes) + '</strong></div>' +
      '<div><span>Age (mtime)</span><strong>' + n.ageDays + ' days (' + n.ageBand + ')</strong></div>' +
      '<div><span>Category</span><strong>' + escapeHtml(n.category) + '</strong></div>' +
      '<div><span>Volume</span><strong>' + escapeHtml(n.volId) + (n.onPrimaryOs ? ' · primary_os' : '') + '</strong></div>' +
    '</div>' +
    '<div class="actions">' +
      '<button class="btn ' + (dec === "keep" ? "chosen-keep" : "") + '" data-act="keep" ' + (canAct ? "" : "disabled") + '>Conservar</button>' +
      '<button class="btn ' + (dec === "clean_duplicate" ? "chosen-clean_duplicate" : "") + '" data-act="clean_duplicate" ' + (canClean ? "" : "disabled") + '>Limpiar duplicado</button>' +
      '<button class="btn ' + (dec === "move_cold" ? "chosen-move_cold" : "") + '" data-act="move_cold" ' + (canMove ? "" : "disabled") + '>Mover a cold_vault</button>' +
      '<button class="btn ' + (dec === "mark_cloud" ? "chosen-mark_cloud" : "") + '" data-act="mark_cloud" ' + (canAct ? "" : "disabled") + '>Marcar Nube (staging)</button>' +
    '</div>';
  for (const btn of box.querySelectorAll("button[data-act]")) {
    btn.addEventListener("click", () => setDecision(n.id, btn.getAttribute("data-act")));
  }
}

function renderList() {
  const list = document.getElementById("nodeList");
  list.innerHTML = "";
  for (const n of DATA.nodes) {
    const dec = decisions.get(n.id);
    const color = n.ageBand === "active" ? "var(--active-hi)" : n.ageBand === "aging" ? "var(--aging-hi)" : "var(--cold-hi)";
    const row = document.createElement("div");
    row.className = "row" + (n.id === selectedId ? " selected" : "");
    row.innerHTML =
      '<span class="dot" style="background:' + color + '"></span>' +
      '<div><div class="row-name">' + escapeHtml(n.label) + '</div><div class="row-sub">' + fmtBytes(n.sizeBytes) + ' · ' + n.ageDays + 'd · ' + escapeHtml(n.category) + '</div></div>' +
      '<span class="row-tag">' + (dec ? dec : (n.copyCount > 1 ? n.copyCount + "x" : n.volId)) + '</span>';
    row.addEventListener("click", () => { selectedId = n.id; renderAll(); });
    list.appendChild(row);
  }
}

function renderFooter() {
  const btn = document.getElementById("submitBtn");
  const summary = document.getElementById("footerSummary");
  btn.disabled = decisions.size === 0;
  let bytes = 0;
  for (const [id, act] of decisions.entries()) {
    if (act === "clean_duplicate" || act === "move_cold") {
      const n = DATA.nodes.find((x) => x.id === id);
      if (n) bytes += n.sizeBytes;
    }
  }
  summary.textContent = decisions.size === 0
    ? DATA.nodes.length + " nodes loaded · " + fmtBytes(DATA.totalBytes) + " total"
    : decisions.size + " decision(s) staged · " + fmtBytes(bytes) + " planned for cleanup/move";
}

function renderAll() {
  renderStage();
  renderInspector();
  renderList();
  renderFooter();
}

document.getElementById("focusPill").textContent = "focus: " + DATA.focus + " · " + DATA.nodes.length + " nodes";
document.getElementById("btn2d").addEventListener("click", () => {
  mode3d = false;
  document.getElementById("btn2d").classList.add("on");
  document.getElementById("btn3d").classList.remove("on");
  renderStage();
});
document.getElementById("btn3d").addEventListener("click", () => {
  mode3d = true;
  document.getElementById("btn3d").classList.add("on");
  document.getElementById("btn2d").classList.remove("on");
  renderStage();
});
document.getElementById("submitBtn").addEventListener("click", async () => {
  const btn = document.getElementById("submitBtn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  const payload = {
    decisions: Array.from(decisions.entries()).map(([nodeId, action]) => ({ nodeId, action })),
  };
  try {
    const res = await fetch("/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Idu-Action-Token": ACTION_TOKEN },
      body: JSON.stringify(payload),
    });
    const body = await res.json();
    const overlay = document.getElementById("doneOverlay");
    const detail = document.getElementById("doneDetail");
    if (!res.ok) {
      document.getElementById("doneTitle").textContent = "Could not record decisions";
      document.getElementById("doneSubtitle").textContent = body.error || "Request rejected.";
    }
    detail.textContent = JSON.stringify(body, null, 2);
    overlay.classList.add("show");
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "Confirm & Close Server";
    alert("Failed to submit decisions: " + err);
  }
});
window.addEventListener("resize", () => renderStage());
renderAll();
</script>
</body>
</html>`;
}

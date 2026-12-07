/**
 * Self-contained Floorplan HTML template compiled into `idu-pi` and served
 * exclusively from RAM (`127.0.0.1:<port>`).
 *
 * Visual & algorithmic guarantees:
 * - Real Bruls–Huizing–van Wijk Squarified Treemap (aspect ratios near 1:1,
 *   zero container overflow, tail < 1.5% grouped into expandable "Otros (N)").
 * - Hierarchical drill-down via `GET /children?path=...` with interactive
 *   breadcrumb trail and automatic single-child chain collapse.
 * - True 3D isometric extruded prisms (`::before` front wall + `::after` right
 *   wall) driven by logarithmic byte size (`14px`..`92px`) + duplicate/cold
 *   elevation bonus, resting on a crisp floor grid.
 * - Content-type palette (SDK/Toolchain, Cache, Installer/Archive, Duplicate,
 *   Git Repo, Folder, File) paired with age accent strip + toggleable color mode,
 *   plus a razor-sharp un-rotated screen-space hover tooltip.
 * - Zero temporary `.html` files, zero external CDNs, strict CSP.
 */

export interface FloorplanRenderInput {
	/** Serialized JSON payload (< 15 KiB target). */
	payloadJson: string;
	/** Single-use CSRF action token required on `POST /decide` and `GET /children`. */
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
  --bg: #0f1218;
  --panel: #161a22;
  --panel-2: #1e2430;
  --border: #2a3140;
  --text: #e8ecf4;
  --muted: #8f99ae;
  --accent: #7aa2f7;

  /* Age badges & top accent strips */
  --age-active: #34d399;
  --age-aging: #f59e0b;
  --age-cold: #f43f5e;

  /* Content-type palette */
  --kind-sdk: #5c5fd6;
  --kind-cache: #1d9688;
  --kind-installer: #c67c28;
  --kind-duplicate: #c44458;
  --kind-git: #2d8f66;
  --kind-folder: #3b6399;
  --kind-file: #525d73;
  --kind-other: #374054;
}
* { box-sizing: border-box; }
html, body {
  margin: 0; height: 100%; background: var(--bg); color: var(--text);
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: 13px; line-height: 1.4; overflow: hidden;
}
.app { display: grid; grid-template-rows: 52px auto 38px 1fr 56px; height: 100vh; }
header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 0 18px; background: var(--panel); border-bottom: 1px solid var(--border);
  gap: 12px;
}
.brand { display: flex; align-items: center; gap: 8px; font-weight: 700; letter-spacing: .2px; }
.pill {
  font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 500;
  background: var(--panel-2); border: 1px solid var(--border); color: var(--muted);
}
.controls { display: flex; align-items: center; gap: 8px; }
.seg {
  display: inline-flex; background: var(--bg); border: 1px solid var(--border);
  border-radius: 8px; padding: 2px;
}
.seg button {
  background: transparent; color: var(--muted); border: 0; padding: 4px 10px;
  border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 12px;
}
.seg button.on { background: var(--accent); color: #0b0e14; }
.legend { display: flex; align-items: center; gap: 9px; font-size: 11px; color: var(--muted); flex-wrap: wrap; }
.dot { width: 9px; height: 9px; border-radius: 3px; display: inline-block; margin-right: 4px; vertical-align: middle; }

.crumbbar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 0 18px; background: #131720; border-bottom: 1px solid var(--border);
  font-size: 12px; overflow: hidden;
}
.crumbs { display: flex; align-items: center; gap: 5px; overflow-x: auto; white-space: nowrap; }
.crumb {
  background: transparent; border: 1px solid transparent; color: var(--muted);
  padding: 3px 8px; border-radius: 5px; cursor: pointer; font-size: 12px; font-weight: 600;
}
.crumb:hover { background: var(--panel-2); color: var(--text); }
.crumb.current { color: var(--text); background: var(--panel-2); border-color: var(--border); cursor: default; }
.crumb-sep { color: #566078; user-select: none; }
.crumb-meta { font-size: 11px; color: var(--muted); white-space: nowrap; display: flex; align-items: center; gap: 8px; }

.volbar {
  display: flex; align-items: stretch; gap: 8px; padding: 8px 18px;
  background: #121620; border-bottom: 1px solid var(--border);
  overflow-x: auto;
}
.volbar.hidden { display: none; }
.vol-card {
  flex: 0 0 auto; min-width: 168px; max-width: 225px;
  background: var(--panel); border: 1px solid var(--border); border-radius: 8px;
  padding: 7px 10px; cursor: pointer; text-align: left; color: var(--text);
  display: flex; flex-direction: column; gap: 4px;
  transition: border-color 140ms ease, background 140ms ease;
}
.vol-card:hover { border-color: rgba(122,162,247,.65); background: var(--panel-2); }
.vol-card.active { border-color: var(--accent); background: var(--panel-2); box-shadow: 0 0 0 1px var(--accent); }
.vol-card.alert { border-color: rgba(244,63,94,.65); }
.vol-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; }
.vol-name { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.vol-role {
  font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: .3px;
  padding: 1px 5px; border-radius: 4px; background: rgba(122,162,247,.16); color: var(--accent);
  flex-shrink: 0;
}
.vol-role.cold { background: rgba(52,211,153,.16); color: var(--age-active); }
.vol-role.scratch { background: rgba(245,158,11,.16); color: var(--age-aging); }
.vol-bar { height: 5px; border-radius: 999px; background: rgba(255,255,255,.08); overflow: hidden; }
.vol-bar-fill { height: 100%; border-radius: 999px; background: var(--age-active); transition: width 260ms ease; }
.vol-bar-fill.warn { background: var(--age-aging); }
.vol-bar-fill.crit { background: var(--age-cold); }
.vol-sub { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 10px; color: var(--muted); white-space: nowrap; }
.vol-st { font-weight: 600; }
.vol-st.complete { color: var(--age-active); }
.vol-st.partial { color: var(--age-aging); }
.vol-st.unindexed { color: var(--muted); }
.vol-st.scanning { color: var(--accent); }
.vol-actions { display: flex; align-items: center; margin-left: auto; flex-shrink: 0; }
.scan-btn {
  background: rgba(122,162,247,.14); color: var(--accent); border: 1px solid rgba(122,162,247,.45);
  border-radius: 7px; padding: 6px 11px; font-weight: 700; font-size: 11px; cursor: pointer;
  white-space: nowrap;
}
.scan-btn:hover:not(:disabled) { background: var(--accent); color: #0b0e14; }
.scan-btn:disabled { opacity: .45; cursor: not-allowed; }
.scan-btn.primary { background: var(--accent); color: #0b0e14; padding: 9px 16px; font-size: 13px; }
.scan-btn.primary:hover:not(:disabled) { filter: brightness(1.08); }
.scan-card {
  max-width: 460px; width: 100%; background: var(--panel); border: 1px solid var(--border);
  border-radius: 12px; padding: 22px; text-align: left; display: flex; flex-direction: column; gap: 12px;
}
.scan-card h2 { margin: 0; font-size: 16px; }
.scan-card p { margin: 0; color: var(--muted); font-size: 12px; }
.scan-progress { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; color: var(--accent); word-break: break-all; }

main { display: grid; grid-template-columns: 1fr 370px; min-height: 0; }
.stage-wrap {
  position: relative; overflow: hidden; padding: 18px;
  display: flex; align-items: center; justify-content: center;
  background: radial-gradient(circle at 30% 18%, #181e2c, #0f1218 72%);
}
.stage {
  position: relative; width: 100%; height: 100%;
  transition: transform 380ms cubic-bezier(.22,1,.36,1), width 320ms ease, height 320ms ease;
  transform-style: preserve-3d;
}
.stage.is-empty { display: flex; align-items: center; justify-content: center; }
.stage.is-3d {
  width: 72%; height: 70%;
  transform: perspective(1350px) rotateX(54deg) rotateZ(-34deg) translateY(8px);
  background-color: rgba(18, 23, 34, 0.85);
  background-image:
    linear-gradient(to right, rgba(122,162,247,.11) 1px, transparent 1px),
    linear-gradient(to bottom, rgba(122,162,247,.11) 1px, transparent 1px);
  background-size: 28px 28px;
  border: 1px solid rgba(122,162,247,.25);
  box-shadow: 0 32px 60px rgba(0,0,0,.65);
}

.tile {
  position: absolute; border-radius: 5px; padding: 6px 8px; cursor: pointer;
  background: var(--tile-bg, #3b6399);
  border: 1px solid rgba(255,255,255,.15);
  border-top: 3px solid var(--age-color, var(--age-active));
  display: flex; flex-direction: column; justify-content: space-between;
  user-select: none;
  transition: transform 220ms ease, box-shadow 180ms ease, border-color 140ms ease;
}
.stage:not(.is-3d) .tile { overflow: hidden; }
.tile:hover { border-color: rgba(255,255,255,.72); z-index: 40; }
.tile.selected { border: 2px solid #fff; border-top: 3px solid var(--age-color, #fff); z-index: 50; box-shadow: 0 0 0 2px var(--accent); }
.tile.decided-keep { opacity: .52; outline: 2px dashed var(--age-active); }
.tile.decided-clean_duplicate { outline: 2px solid #fff; }
.tile.decided-move_cold { outline: 2px solid var(--accent); }
.tile.decided-mark_cloud { outline: 2px dotted var(--age-aging); }
.tile.is-other { border-style: dashed; }

/* True 3D isometric extruded prism walls */
.stage.is-3d .tile {
  transform-style: preserve-3d;
  transform: translateZ(var(--z, 18px));
  border-radius: 2px;
  box-shadow: none;
}
.stage.is-3d .tile:hover {
  transform: translateZ(calc(var(--z, 18px) + 7px));
}
.stage.is-3d .tile::before,
.stage.is-3d .tile::after {
  content: "";
  position: absolute;
  pointer-events: none;
  background: var(--tile-bg, #3b6399);
}
/* Front/bottom wall hanging straight down from top face (+Z) to floor (0) */
.stage.is-3d .tile::before {
  left: -1px;
  top: 100%;
  width: calc(100% + 2px);
  height: var(--z, 18px);
  transform-origin: top center;
  transform: rotateX(-90deg);
  filter: brightness(0.66);
  border-bottom: 1px solid rgba(0,0,0,.45);
}
/* Right side wall hanging straight down from top face (+Z) to floor (0) */
.stage.is-3d .tile::after {
  top: -3px;
  left: 100%;
  width: var(--z, 18px);
  height: calc(100% + 4px);
  transform-origin: left center;
  transform: rotateY(90deg);
  filter: brightness(0.50);
  border-right: 1px solid rgba(0,0,0,.45);
}

.tile-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 4px; min-width: 0; }
.tile-title {
  font-weight: 700; font-size: 12px; color: #fff;
  text-shadow: 0 1px 2px rgba(0,0,0,.55);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.tile-badge {
  flex-shrink: 0; font-size: 10px; font-weight: 700; padding: 1px 5px;
  border-radius: 4px; background: rgba(12,15,22,.72); color: #fff;
}
.tile-meta {
  font-size: 11px; color: rgba(255,255,255,.92);
  display: flex; justify-content: space-between; gap: 4px; white-space: nowrap;
}
.tile.compact-title .tile-head,
.tile.compact-title .tile-meta { display: none; }
.tile.compact-meta .tile-meta { display: none; }

/* Crisp un-rotated screen-space hover tooltip */
.tooltip {
  position: fixed; pointer-events: none; z-index: 300; display: none;
  max-width: 340px; padding: 9px 11px; border-radius: 8px;
  background: rgba(15, 18, 26, 0.96); border: 1px solid var(--accent);
  box-shadow: 0 12px 28px rgba(0,0,0,.55); color: var(--text);
}
.tooltip.show { display: block; }
.tt-name { font-weight: 700; font-size: 12px; margin-bottom: 2px; word-break: break-word; }
.tt-path { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10px; color: var(--muted); word-break: break-all; margin-bottom: 6px; }
.tt-row { display: flex; gap: 10px; font-size: 11px; color: #d5dceb; flex-wrap: wrap; }
.tt-hint { font-size: 10px; color: var(--accent); margin-top: 4px; }

aside {
  background: var(--panel); border-left: 1px solid var(--border);
  display: grid; grid-template-rows: auto 1fr; min-height: 0;
}
.inspector { padding: 14px; border-bottom: 1px solid var(--border); }
.insp-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.inspector h2 { margin: 0 0 4px; font-size: 14px; word-break: break-word; }
.drill-btn {
  flex-shrink: 0; background: var(--accent); color: #0b0e14; border: 0;
  padding: 5px 10px; border-radius: 6px; font-weight: 700; font-size: 11px; cursor: pointer;
}
.drill-btn:hover { filter: brightness(1.08); }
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
.btn:disabled { opacity: .38; cursor: not-allowed; }
.btn.chosen-keep { background: var(--age-active); color: #091310; border-color: var(--age-active); }
.btn.chosen-clean_duplicate { background: var(--age-cold); color: #fff; border-color: var(--age-cold); }
.btn.chosen-move_cold { background: var(--accent); color: #0b0e14; border-color: var(--accent); }
.btn.chosen-mark_cloud { background: var(--age-aging); color: #161108; border-color: var(--age-aging); }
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
  background: var(--accent); color: #0b0e14; border: 0; padding: 9px 16px;
  border-radius: 7px; font-weight: 700; cursor: pointer; font-size: 13px;
}
.submit:disabled { opacity: .45; cursor: not-allowed; }
.done-overlay {
  position: fixed; inset: 0; background: rgba(15,18,24,.94);
  display: none; align-items: center; justify-content: center; z-index: 400; padding: 24px;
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
@media (max-width: 920px) {
  main { grid-template-columns: 1fr; grid-template-rows: 1fr 310px; }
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
      <span class="pill">RAM · ${idleMin}m</span>
    </div>
    <div class="legend" id="legendBox"></div>
    <div class="controls">
      <div class="seg" role="group" aria-label="Color mode">
        <button id="colKind" class="on" type="button">Tipo</button>
        <button id="colAge" type="button">Antigüedad</button>
      </div>
      <div class="seg" role="group" aria-label="View mode">
        <button id="btn2d" class="on" type="button">2D Squarified</button>
        <button id="btn3d" type="button">3D Prisms</button>
      </div>
    </div>
  </header>
  <section class="volbar" id="volbar" aria-label="Machine storage volumes"></section>
  <div class="crumbbar">
    <div class="crumbs" id="crumbs"></div>
    <div class="crumb-meta" id="crumbMeta"></div>
  </div>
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
    <div id="footerSummary" class="row-sub">Clic selecciona · Doble clic entra a carpetas · Confirmar cierra el servidor RAM.</div>
    <button id="submitBtn" class="submit" type="button" disabled>Confirm &amp; Close Server</button>
  </footer>
</div>
<div id="tooltip" class="tooltip"></div>
<div id="doneOverlay" class="done-overlay">
  <div class="done-card">
    <h1 id="doneTitle">Decisions saved &amp; server closed</h1>
    <p id="doneSubtitle" class="row-sub">The ephemeral RAM server has released its port. You may safely close this browser tab.</p>
    <pre id="doneDetail"></pre>
  </div>
</div>
<script>
const INITIAL_DATA = ${safePayload};
const ACTION_TOKEN = ${safeToken};
let DATA = INITIAL_DATA;
const decisions = new Map();
const nodeRegistry = new Map();
for (const n of DATA.nodes) nodeRegistry.set(n.id, n);

let activeVolId = DATA.volId || null;
let scanPollTimer = null;
let scanState = { scanning: false, activeVolId: null, queue: [], completed: [], progress: null, error: null };

function rootLabelFor(volId) {
  if (!volId) return "Todos los discos";
  const vol = (DATA.volumes || []).find((v) => v.id === volId);
  return vol && vol.label ? vol.id + " (" + vol.label + ")" : volId;
}

const viewStack = [{
  label: rootLabelFor(activeVolId),
  path: null,
  nodes: DATA.nodes,
  totalBytes: DATA.totalBytes,
}];
let selectedId = DATA.nodes[0] ? DATA.nodes[0].id : null;
let mode3d = false;
let colorMode = "kind";

const KIND_META = {
  "sdk-toolchain": { label: "SDK / Toolchain", color: "var(--kind-sdk)" },
  "tool-cache": { label: "Caché", color: "var(--kind-cache)" },
  "installer-archive": { label: "Instalador / Archivo", color: "var(--kind-installer)" },
  "duplicate": { label: "Duplicado", color: "var(--kind-duplicate)" },
  "git-repo": { label: "Repo Git", color: "var(--kind-git)" },
  "folder": { label: "Carpeta", color: "var(--kind-folder)" },
  "file": { label: "Archivo", color: "var(--kind-file)" },
};
const AGE_META = {
  "active": { label: "<30d", color: "var(--age-active)" },
  "aging": { label: "30–180d", color: "var(--age-aging)" },
  "cold": { label: ">180d", color: "var(--age-cold)" },
};

function currentView() { return viewStack[viewStack.length - 1]; }

function fmtBytes(b) {
  const TiB = 1024 ** 4, GiB = 1024 ** 3, MiB = 1024 ** 2;
  if (b >= TiB) return (b / TiB).toFixed(2) + " TiB";
  if (b >= GiB) return (b / GiB).toFixed(2) + " GiB";
  if (b >= MiB) return (b / MiB).toFixed(1) + " MiB";
  if (b >= 1024) return (b / 1024).toFixed(1) + " KiB";
  return b + " B";
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function tileColor(n) {
  if (n.isAggregate) return "var(--kind-other)";
  if (colorMode === "age") {
    return (AGE_META[n.ageBand] || AGE_META.active).color;
  }
  return (KIND_META[n.contentKind] || KIND_META.folder).color;
}

function ageAccent(n) {
  return (AGE_META[n.ageBand] || AGE_META.active).color;
}

/** Logarithmic Z extrusion height (14px..92px) scaled by real byte weight + duplicate/cold bonus. */
function computeHeightPx(n) {
  const mib = Math.max(1, n.sizeBytes / (1024 * 1024));
  const base = 14 + Math.log10(mib) * 18;
  const bonus = (n.copyCount > 1 ? 14 : 0) + (n.ageBand === "cold" ? 10 : 0);
  return Math.max(14, Math.min(92, Math.round(base + bonus)));
}

/**
 * Collapses tiny tail items (< 1.5% of view bytes) into one interactive
 * "Otros (N)" tile so every rendered rectangle stays legible.
 */
function prepareDisplayNodes(nodes) {
  const sorted = [...nodes].sort((a, b) => b.sizeBytes - a.sizeBytes);
  if (sorted.length <= 8) return sorted;
  const total = sorted.reduce((s, n) => s + Math.max(1, n.sizeBytes), 0);
  const kept = [];
  const tail = [];
  for (let i = 0; i < sorted.length; i++) {
    const n = sorted[i];
    const share = n.sizeBytes / total;
    if (kept.length < 26 && (share >= 0.015 || kept.length < 6)) {
      kept.push(n);
    } else {
      tail.push(n);
    }
  }
  if (tail.length <= 1) return sorted.slice(0, 28);
  const tailBytes = tail.reduce((s, n) => s + n.sizeBytes, 0);
  kept.push({
    id: "otros-" + viewStack.length + "-" + tail.length,
    label: "Otros (" + tail.length + ")",
    path: tail.length + " elementos menores (<1.5%)",
    volId: "mixed",
    sizeBytes: Math.max(1, tailBytes),
    mtimeMs: Date.now(),
    ageDays: 0,
    ageBand: "aging",
    contentKind: "folder",
    category: "heavy-dir",
    copyCount: 1,
    onPrimaryOs: false,
    isAggregate: true,
    _tailItems: tail,
  });
  return kept;
}

/**
 * Bruls–Huizing–van Wijk Squarified Treemap layout.
 * Strictly clamps every tile inside [x..x+w, y..y+h] with zero overflow.
 */
function squarifyTreemap(items, x, y, w, h) {
  const out = [];
  if (!items.length || w <= 1 || h <= 1) return out;
  const total = items.reduce((s, n) => s + Math.max(1, n.sizeBytes), 0);
  const totalArea = w * h;
  const scaled = items.map((n) => ({
    node: n,
    area: (Math.max(1, n.sizeBytes) / total) * totalArea,
  }));

  function worstAspect(row, sideLen) {
    if (!row.length || sideLen <= 0) return Infinity;
    let sum = 0, maxA = 0, minA = Infinity;
    for (const r of row) {
      sum += r.area;
      if (r.area > maxA) maxA = r.area;
      if (r.area < minA) minA = r.area;
    }
    if (minA <= 0 || sum <= 0) return Infinity;
    const s2 = sideLen * sideLen;
    return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
  }

  let rx = x, ry = y, rw = w, rh = h;
  let idx = 0;

  while (idx < scaled.length && rw > 0.5 && rh > 0.5) {
    const horizontal = rw >= rh;
    const sideLen = horizontal ? rh : rw;
    const row = [scaled[idx++]];
    while (idx < scaled.length) {
      const next = scaled[idx];
      const curWorst = worstAspect(row, sideLen);
      const nextWorst = worstAspect([...row, next], sideLen);
      if (nextWorst <= curWorst) {
        row.push(next);
        idx++;
      } else {
        break;
      }
    }
    const rowArea = row.reduce((s, r) => s + r.area, 0);
    if (horizontal) {
      const stripW = Math.min(rw, rowArea / Math.max(1, rh));
      let cy = ry;
      for (let i = 0; i < row.length; i++) {
        const item = row[i];
        const ih = i === row.length - 1 ? Math.max(0, ry + rh - cy) : Math.max(0, item.area / Math.max(1, stripW));
        out.push({ node: item.node, x: rx, y: cy, w: stripW, h: ih });
        cy += ih;
      }
      rx += stripW;
      rw = Math.max(0, rw - stripW);
    } else {
      const stripH = Math.min(rh, rowArea / Math.max(1, rw));
      let cx = rx;
      for (let i = 0; i < row.length; i++) {
        const item = row[i];
        const iw = i === row.length - 1 ? Math.max(0, rx + rw - cx) : Math.max(0, item.area / Math.max(1, stripH));
        out.push({ node: item.node, x: cx, y: ry, w: iw, h: stripH });
        cx += iw;
      }
      ry += stripH;
      rh = Math.max(0, rh - stripH);
    }
  }
  return out;
}

async function drillInto(node) {
  if (node._tailItems && node._tailItems.length) {
    const bytes = node._tailItems.reduce((s, n) => s + n.sizeBytes, 0);
    viewStack.push({ label: node.label, path: null, nodes: node._tailItems, totalBytes: bytes });
    selectedId = node._tailItems[0] ? node._tailItems[0].id : null;
    renderAll();
    return;
  }
  if (!node.isDirectory) return;
  try {
    const res = await fetch("/children?path=" + encodeURIComponent(node.path), {
      headers: { "X-Idu-Action-Token": ACTION_TOKEN },
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!data.nodes || !data.nodes.length) return;
    for (const c of data.nodes) nodeRegistry.set(c.id, c);
    const label = data.collapsedSegments && data.collapsedSegments.length
      ? node.label + " / " + data.collapsedSegments.join(" / ")
      : node.label;
    viewStack.push({
      label,
      path: data.resolvedPath,
      nodes: data.nodes,
      totalBytes: data.totalBytes,
    });
    selectedId = data.nodes[0] ? data.nodes[0].id : null;
    renderAll();
  } catch {
    /* ignore transient fetch error */
  }
}

function showTooltip(e, n, total) {
  const tt = document.getElementById("tooltip");
  const pct = total > 0 ? ((n.sizeBytes / total) * 100).toFixed(1) : "0.0";
  const kindLabel = (KIND_META[n.contentKind] || KIND_META.folder).label;
  const hint = n._tailItems
    ? "Clic para expandir este grupo"
    : (n.isDirectory && n.hasChildren !== false ? "Doble clic para explorar subcarpetas" : "Clic para seleccionar acción");
  tt.innerHTML =
    '<div class="tt-name">' + escapeHtml(n.label) + '</div>' +
    '<div class="tt-path">' + escapeHtml(n.path) + '</div>' +
    '<div class="tt-row">' +
      '<span><strong>' + fmtBytes(n.sizeBytes) + '</strong> (' + pct + '%)</span>' +
      '<span>' + escapeHtml(kindLabel) + '</span>' +
      '<span>' + n.ageDays + 'd (' + n.ageBand + ')</span>' +
      (n.copyCount > 1 ? '<span>' + n.copyCount + ' copias</span>' : '') +
    '</div>' +
    '<div class="tt-hint">' + hint + '</div>';
  tt.classList.add("show");
  moveTooltip(e);
}

function moveTooltip(e) {
  const tt = document.getElementById("tooltip");
  const pad = 14;
  const maxX = window.innerWidth - tt.offsetWidth - pad;
  const maxY = window.innerHeight - tt.offsetHeight - pad;
  tt.style.left = Math.max(pad, Math.min(maxX, e.clientX + 14)) + "px";
  tt.style.top = Math.max(pad, Math.min(maxY, e.clientY + 14)) + "px";
}

function hideTooltip() {
  document.getElementById("tooltip").classList.remove("show");
}

function activeVolumeSummary() {
  if (!activeVolId) return null;
  return (DATA.volumes || []).find((v) => v.id === activeVolId) || null;
}

async function selectVolume(volId) {
  const target = volId || null;
  const focusParam = target ? "all" : INITIAL_DATA.focus;
  const qs = "vol=" + encodeURIComponent(target || "all") + "&focus=" + encodeURIComponent(focusParam);
  try {
    const res = await fetch("/payload?" + qs, {
      headers: { "X-Idu-Action-Token": ACTION_TOKEN },
    });
    if (!res.ok) return;
    const next = await res.json();
    DATA = next;
    activeVolId = target;
    for (const n of DATA.nodes) {
      if (!n.isAggregate) nodeRegistry.set(n.id, n);
    }
    viewStack.length = 0;
    viewStack.push({
      label: rootLabelFor(activeVolId),
      path: null,
      nodes: DATA.nodes,
      totalBytes: DATA.totalBytes,
    });
    selectedId = DATA.nodes[0] ? DATA.nodes[0].id : null;
    document.getElementById("focusPill").textContent = "focus: " + DATA.focus;
    renderAll();
  } catch {
    /* ignore transient fetch error */
  }
}

async function triggerScan(payloadBody) {
  if (scanState.scanning) return;
  try {
    const res = await fetch("/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Idu-Action-Token": ACTION_TOKEN,
      },
      body: JSON.stringify(payloadBody),
    });
    const body = await res.json();
    if (body && body.status) {
      scanState = body.status;
    }
    renderVolBar();
    renderCrumbs();
    renderStage();
    startScanPolling();
  } catch {
    /* ignore transient scan start error */
  }
}

function startScanPolling() {
  if (scanPollTimer) clearInterval(scanPollTimer);
  scanPollTimer = setInterval(async () => {
    try {
      const res = await fetch("/scan-status", {
        headers: { "X-Idu-Action-Token": ACTION_TOKEN },
      });
      if (!res.ok) return;
      const st = await res.json();
      const wasScanning = scanState.scanning;
      scanState = st;
      renderVolBar();
      renderCrumbs();
      if (activeVolumeSummary() && activeVolumeSummary().scanStatus === "unindexed") {
        renderStage();
      }
      if (wasScanning && !st.scanning) {
        clearInterval(scanPollTimer);
        scanPollTimer = null;
        await selectVolume(activeVolId);
      }
    } catch {
      /* ignore transient poll error */
    }
  }, 700);
}

function roleLabel(role) {
  if (role === "primary_os") return { text: "OS", cls: "" };
  if (role === "fast_scratch") return { text: "SCRATCH", cls: "scratch" };
  if (role === "cold_vault") return { text: "VAULT", cls: "cold" };
  return null;
}

function statusLabel(v) {
  if (scanState.scanning && scanState.activeVolId === v.id) {
    return { text: "⟳ Escaneando…", cls: "scanning" };
  }
  if (v.scanStatus === "complete") return { text: "● Indexado", cls: "complete" };
  if (v.scanStatus === "partial") return { text: "◐ Parcial", cls: "partial" };
  return { text: "○ Sin indexar", cls: "unindexed" };
}

function renderVolBar() {
  const bar = document.getElementById("volbar");
  const vols = DATA.volumes || [];
  if (!vols.length) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  bar.classList.remove("hidden");
  bar.innerHTML = "";

  const totals = DATA.machineTotals || {
    totalBytes: 0, freeBytes: 0, usedBytes: 0, indexedBytes: 0,
    volumeCount: vols.length, indexedVolumeCount: 0,
  };
  const allPct = totals.totalBytes > 0 ? Math.round((totals.usedBytes / totals.totalBytes) * 100) : 0;
  const allCard = document.createElement("button");
  allCard.type = "button";
  allCard.className = "vol-card" + (activeVolId === null ? " active" : "");
  allCard.innerHTML =
    '<div class="vol-top"><span class="vol-name">Todos (' + vols.length + ' discos)</span>' +
    '<span class="vol-role">' + totals.indexedVolumeCount + '/' + vols.length + '</span></div>' +
    '<div class="vol-bar"><div class="vol-bar-fill ' + (allPct >= 85 ? "crit" : allPct >= 75 ? "warn" : "") + '" style="width:' + Math.min(100, allPct) + '%"></div></div>' +
    '<div class="vol-sub"><span>' + (totals.totalBytes > 0 ? fmtBytes(totals.freeBytes) + ' libres / ' + fmtBytes(totals.totalBytes) : fmtBytes(totals.indexedBytes) + ' indexados') + '</span></div>';
  allCard.addEventListener("click", () => { void selectVolume(null); });
  bar.appendChild(allCard);

  for (const v of vols) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "vol-card" + (activeVolId === v.id ? " active" : "") + (v.alert ? " alert" : "");
    const role = roleLabel(v.role);
    const st = statusLabel(v);
    const pct = Math.min(100, Math.round(v.usedPct || 0));
    const fillCls = v.alert || pct >= 85 ? "crit" : pct >= 75 ? "warn" : "";
    const title = v.label ? v.id + " " + v.label : v.id + (v.busType ? " (" + v.busType + ")" : "");
    const capText = v.totalBytes > 0
      ? fmtBytes(v.freeBytes) + " / " + fmtBytes(v.totalBytes)
      : fmtBytes(v.indexedBytes) + " idx";
    card.innerHTML =
      '<div class="vol-top"><span class="vol-name" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</span>' +
      (role ? '<span class="vol-role ' + role.cls + '">' + role.text + '</span>' : '') + '</div>' +
      '<div class="vol-bar"><div class="vol-bar-fill ' + fillCls + '" style="width:' + pct + '%"></div></div>' +
      '<div class="vol-sub"><span>' + capText + '</span><span class="vol-st ' + st.cls + '">' + st.text + '</span></div>';
    card.addEventListener("click", () => { void selectVolume(v.id); });
    bar.appendChild(card);
  }

  const hasPending = vols.some((v) => v.scanStatus !== "complete");
  if (hasPending || scanState.scanning) {
    const act = document.createElement("div");
    act.className = "vol-actions";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "scan-btn";
    btn.disabled = scanState.scanning;
    btn.textContent = scanState.scanning
      ? "Escaneando " + (scanState.activeVolId || "...") + "…"
      : "Escanear todos";
    btn.addEventListener("click", () => { void triggerScan({ all: true }); });
    act.appendChild(btn);
    bar.appendChild(act);
  }
}

function renderLegend() {
  const box = document.getElementById("legendBox");
  const map = colorMode === "age" ? AGE_META : KIND_META;
  box.innerHTML = Object.values(map).map((m) =>
    '<span><i class="dot" style="background:' + m.color + '"></i>' + escapeHtml(m.label) + '</span>'
  ).join("");
}

function renderCrumbs() {
  const bar = document.getElementById("crumbs");
  const meta = document.getElementById("crumbMeta");
  const view = currentView();
  bar.innerHTML = "";
  viewStack.forEach((entry, idx) => {
    if (idx > 0) {
      const sep = document.createElement("span");
      sep.className = "crumb-sep";
      sep.textContent = "›";
      bar.appendChild(sep);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "crumb" + (idx === viewStack.length - 1 ? " current" : "");
    btn.textContent = entry.label;
    if (idx < viewStack.length - 1) {
      btn.addEventListener("click", () => {
        viewStack.length = idx + 1;
        const v = currentView();
        selectedId = v.nodes[0] ? v.nodes[0].id : null;
        renderAll();
      });
    }
    bar.appendChild(btn);
  });
  meta.innerHTML = "";
  const infoSpan = document.createElement("span");
  if (scanState.scanning && scanState.progress) {
    infoSpan.textContent =
      "⟳ Escaneando " + (scanState.activeVolId || "") + " · " +
      scanState.progress.dirsScanned.toLocaleString() + " dirs · " +
      scanState.progress.filesScanned.toLocaleString() + " archivos · " +
      fmtBytes(scanState.progress.totalBytes);
  } else {
    infoSpan.textContent = view.nodes.length + " elementos · " + fmtBytes(view.totalBytes);
  }
  meta.appendChild(infoSpan);
  const activeVol = activeVolumeSummary();
  if (activeVol && activeVol.scanStatus === "partial" && !scanState.scanning) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "scan-btn";
    btn.textContent = "Escanear " + activeVol.id + " completo";
    btn.addEventListener("click", () => { void triggerScan({ volId: activeVol.id }); });
    meta.appendChild(btn);
  }
}

function renderStage() {
  const stage = document.getElementById("stage");
  stage.className = mode3d ? "stage is-3d" : "stage";
  stage.innerHTML = "";
  const view = currentView();
  const displayNodes = prepareDisplayNodes(view.nodes);
  if (!displayNodes.length) {
    stage.className = "stage is-empty";
    const vol = activeVolumeSummary();
    if (vol) {
      const pct = Math.min(100, Math.round(vol.usedPct || 0));
      const fillCls = vol.alert || pct >= 85 ? "crit" : pct >= 75 ? "warn" : "";
      const isThisScanning = scanState.scanning && scanState.activeVolId === vol.id;
      const progText = isThisScanning && scanState.progress
        ? scanState.progress.dirsScanned.toLocaleString() + " carpetas · " +
          scanState.progress.filesScanned.toLocaleString() + " archivos · " +
          fmtBytes(scanState.progress.totalBytes) + " · " + scanState.progress.currentPath
        : "";
      const card = document.createElement("div");
      card.className = "scan-card";
      card.innerHTML =
        '<h2>' + escapeHtml(vol.id + (vol.label ? " · " + vol.label : "")) + '</h2>' +
        '<p>' + (vol.totalBytes > 0
          ? fmtBytes(vol.usedBytes) + " usados · " + fmtBytes(vol.freeBytes) + " libres de " + fmtBytes(vol.totalBytes) + " (" + pct + "%)"
          : "Volumen detectado sin datos indexados.") + '</p>' +
        '<div class="vol-bar"><div class="vol-bar-fill ' + fillCls + '" style="width:' + pct + '%"></div></div>' +
        '<p>Este disco ya está detectado en el perfil de hardware, pero todavía no tiene sus carpetas indexadas en <code>storage_index.db</code>. El escaneo es de solo lectura, baja prioridad y omite carpetas internas del sistema.</p>' +
        (progText ? '<div class="scan-progress">' + escapeHtml(progText) + '</div>' : '') +
        (scanState.error ? '<div class="scan-progress" style="color:var(--age-cold)">Error: ' + escapeHtml(scanState.error) + '</div>' : '') +
        '<div><button id="scanVolBtn" class="scan-btn primary" type="button" ' + (scanState.scanning ? "disabled" : "") + '>' +
          (isThisScanning ? "Escaneando " + escapeHtml(vol.id) + "…" : "Escanear " + escapeHtml(vol.id) + " ahora") +
        '</button></div>';
      stage.appendChild(card);
      const sbtn = document.getElementById("scanVolBtn");
      if (sbtn) sbtn.addEventListener("click", () => { void triggerScan({ volId: vol.id }); });
      return;
    }
    stage.innerHTML = '<div class="empty">No disk nodes found at this level.</div>';
    return;
  }
  const rect = stage.getBoundingClientRect();
  const w = Math.max(300, stage.clientWidth || rect.width || 720);
  const h = Math.max(220, stage.clientHeight || rect.height || 460);
  const rects = squarifyTreemap(displayNodes, 0, 0, w, h);
  const total = view.totalBytes || displayNodes.reduce((s, n) => s + n.sizeBytes, 0);

  for (const r of rects) {
    const n = r.node;
    const gap = 3;
    const tw = Math.max(4, r.w - gap);
    const th = Math.max(4, r.h - gap);
    const dec = decisions.get(n.id);
    const el = document.createElement("div");
    let cls = "tile";
    if (n.id === selectedId) cls += " selected";
    if (dec) cls += " decided-" + dec;
    if (n.isAggregate) cls += " is-other";
    if (tw < 64 || th < 38) cls += " compact-title";
    else if (tw < 88 || th < 54) cls += " compact-meta";
    el.className = cls;
    el.style.left = Math.round(r.x + gap / 2) + "px";
    el.style.top = Math.round(r.y + gap / 2) + "px";
    el.style.width = Math.round(tw) + "px";
    el.style.height = Math.round(th) + "px";
    el.style.setProperty("--tile-bg", tileColor(n));
    el.style.setProperty("--age-color", ageAccent(n));
    if (mode3d) {
      el.style.setProperty("--z", computeHeightPx(n) + "px");
    }
    const badge = dec
      ? dec.replace("_", " ")
      : (n.copyCount > 1 ? n.copyCount + "x" : (n.isDirectory && n.hasChildren !== false ? "▸" : n.ageDays + "d"));
    el.innerHTML =
      '<div class="tile-head"><div class="tile-title">' + escapeHtml(n.label) + '</div><div class="tile-badge">' + escapeHtml(badge) + '</div></div>' +
      '<div class="tile-meta"><span>' + fmtBytes(n.sizeBytes) + '</span><span>' + n.ageDays + 'd</span></div>';
    el.addEventListener("mouseenter", (e) => showTooltip(e, n, total));
    el.addEventListener("mousemove", moveTooltip);
    el.addEventListener("mouseleave", hideTooltip);
    el.addEventListener("click", () => {
      if (n._tailItems) { void drillInto(n); return; }
      selectedId = n.id;
      renderAll();
    });
    el.addEventListener("dblclick", () => { void drillInto(n); });
    stage.appendChild(el);
  }
}

function setDecision(id, action) {
  if (decisions.get(id) === action) decisions.delete(id);
  else decisions.set(id, action);
  renderAll();
}

function renderInspector() {
  const box = document.getElementById("inspector");
  const view = currentView();
  const n = view.nodes.find((x) => x.id === selectedId) || nodeRegistry.get(selectedId);
  if (!n) {
    box.innerHTML = '<div class="row-sub">Select a block to inspect or double-click a folder to drill in.</div>';
    return;
  }
  const dec = decisions.get(n.id);
  const canClean = !n.isAggregate && (n.copyCount > 1 || (n.duplicatePaths && n.duplicatePaths.length > 0));
  const canMove = !n.isAggregate && Boolean(DATA.coldVaultMount) && !n.hardlinkSensitive;
  const canAct = !n.isAggregate;
  const canDrill = Boolean(n.isDirectory && n.hasChildren !== false);
  const kindLabel = (KIND_META[n.contentKind] || KIND_META.folder).label;

  box.innerHTML =
    '<div class="insp-head"><h2>' + escapeHtml(n.label) + '</h2>' +
      (canDrill ? '<button id="drillBtn" class="drill-btn" type="button">Entrar →</button>' : '') +
    '</div>' +
    '<div class="path">' + escapeHtml(n.path) + '</div>' +
    '<div class="kv">' +
      '<div><span>Size</span><strong>' + fmtBytes(n.sizeBytes) + '</strong></div>' +
      '<div><span>Age (mtime)</span><strong>' + n.ageDays + 'd · ' + n.ageBand + '</strong></div>' +
      '<div><span>Content</span><strong>' + escapeHtml(kindLabel) + '</strong></div>' +
      '<div><span>Volume</span><strong>' + escapeHtml(n.volId) + (n.onPrimaryOs ? ' · primary_os' : '') + '</strong></div>' +
    '</div>' +
    '<div class="actions">' +
      '<button class="btn ' + (dec === "keep" ? "chosen-keep" : "") + '" data-act="keep" ' + (canAct ? "" : "disabled") + '>Conservar</button>' +
      '<button class="btn ' + (dec === "clean_duplicate" ? "chosen-clean_duplicate" : "") + '" data-act="clean_duplicate" ' + (canClean ? "" : "disabled") + '>Limpiar duplicado</button>' +
      '<button class="btn ' + (dec === "move_cold" ? "chosen-move_cold" : "") + '" data-act="move_cold" ' + (canMove ? "" : "disabled") + '>Mover a cold_vault</button>' +
      '<button class="btn ' + (dec === "mark_cloud" ? "chosen-mark_cloud" : "") + '" data-act="mark_cloud" ' + (canAct ? "" : "disabled") + '>Marcar Nube (staging)</button>' +
    '</div>';
  const drillBtn = document.getElementById("drillBtn");
  if (drillBtn) drillBtn.addEventListener("click", () => { void drillInto(n); });
  for (const btn of box.querySelectorAll("button[data-act]")) {
    btn.addEventListener("click", () => setDecision(n.id, btn.getAttribute("data-act")));
  }
}

function renderList() {
  const list = document.getElementById("nodeList");
  const view = currentView();
  list.innerHTML = "";
  for (const n of view.nodes) {
    const dec = decisions.get(n.id);
    const row = document.createElement("div");
    row.className = "row" + (n.id === selectedId ? " selected" : "");
    row.innerHTML =
      '<span class="dot" style="background:' + tileColor(n) + '"></span>' +
      '<div><div class="row-name">' + escapeHtml(n.label) + (n.isDirectory && n.hasChildren !== false ? ' ▸' : '') + '</div>' +
      '<div class="row-sub">' + fmtBytes(n.sizeBytes) + ' · ' + n.ageDays + 'd · ' + escapeHtml((KIND_META[n.contentKind] || KIND_META.folder).label) + '</div></div>' +
      '<span class="row-tag">' + escapeHtml(dec || (n.copyCount > 1 ? n.copyCount + "x" : n.volId)) + '</span>';
    row.addEventListener("click", () => { selectedId = n.id; renderAll(); });
    row.addEventListener("dblclick", () => { void drillInto(n); });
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
      const n = nodeRegistry.get(id);
      if (n) bytes += n.sizeBytes;
    }
  }
  const view = currentView();
  summary.textContent = decisions.size === 0
    ? view.nodes.length + " elementos en este nivel · " + fmtBytes(view.totalBytes) + " · Doble clic en carpetas para bajar"
    : decisions.size + " decisión(es) lista(s) · " + fmtBytes(bytes) + " planificados para mover/limpiar";
}

function renderAll() {
  renderVolBar();
  renderLegend();
  renderCrumbs();
  renderStage();
  renderInspector();
  renderList();
  renderFooter();
}

document.getElementById("focusPill").textContent = "focus: " + DATA.focus;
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
document.getElementById("colKind").addEventListener("click", () => {
  colorMode = "kind";
  document.getElementById("colKind").classList.add("on");
  document.getElementById("colAge").classList.remove("on");
  renderAll();
});
document.getElementById("colAge").addEventListener("click", () => {
  colorMode = "age";
  document.getElementById("colAge").classList.add("on");
  document.getElementById("colKind").classList.remove("on");
  renderAll();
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

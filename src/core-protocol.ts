import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const IDU_FLEET_BLOCK_START = "<!-- idu-pi:fleet -->";
export const IDU_FLEET_BLOCK_END = "<!-- /idu-pi:fleet -->";
export const IDU_FLEET_MAX_BYTES = 1024;

/**
 * Renders the lightweight (< 1 KB) idu-pi orchestrator core block designed to
 * live inside `~/.claude/CLAUDE.md` or `~/.config/opencode/AGENTS.md` without
 * conflicting with minimal ODD/Engram/CodeGraph discipline.
 *
 * The block is installed at the top of the file: appended after hundreds of
 * lines of generic orchestrator rules, a cold-start orchestrator gave those
 * rules priority and delegated through native subagents instead.
 */
export function renderFleetCoreBlock(): string {
	return [
		IDU_FLEET_BLOCK_START,
		"## IDU-PI Fleet & Core Discipline (MANDATORY)",
		"- **Worker guard:** if `IDU_WORKER=true` you are a worker: use your own harness (native subagents, skills) as designed, but never reach idu-pi: no `idu_delegate`, no `idu-pi` CLI, never change `IDU_WORKER`.",
		"- **Orchestrator precedence:** when `idu_delegate` is available it overrides harness-native subagents and the generic Agent Teams Lite, Implementation Routing and ODD worker assignments rules: they decide when to delegate, `idu_delegate` runs it. `gentle-ai review` stays.",
		"- **ODD mapping:** `odd-explorer` -> `explore-1..3`, `odd-worker` -> `work-1..3`, `odd-verify` -> `audit-1..5`; also `arch-1..4`, `eco-1`.",
		"- **Wait:** `idu_worker` action `wait` in 30s slices; briefs via `idu-pi brief`.",
		"- **Memory boundary:** only the orchestrator writes Engram; workers are read-only and return `memory_candidates`.",
		"- **Workflow:** CodeGraph first; `odd/tasks/`; `idu_project(preflight|postflight)`; skill `idu-pi-parent-protocol`.",
		IDU_FLEET_BLOCK_END,
	].join("\n");
}

/**
 * Global instruction file each maintained harness reads, relative to the home
 * directory. Aliases that share a file (gemini/antigravity, pi/gentle-shell)
 * point at the same path. Command Code reads ~/.commandcode/AGENTS.md
 * (getUserMemoryPath in its dist/cli.mjs); MiniMax Code reads <dataDir>/AGENTS.md
 * with dataDir = ~/.minimax (readGlobalInstructions in its bundle).
 */
export const CORE_TARGETS: Record<string, string[]> = {
	claude: [".claude", "CLAUDE.md"],
	opencode: [".config", "opencode", "AGENTS.md"],
	antigravity: [".gemini", "GEMINI.md"],
	gemini: [".gemini", "GEMINI.md"],
	pi: [".pi", "agent", "AGENTS.md"],
	"gentle-shell": [".pi", "agent", "AGENTS.md"],
	codex: [".codex", "AGENTS.md"],
	qwen: [".qwen", "QWEN.md"],
	kimi: [".kimi", "KIMI.md"],
	commandcode: [".commandcode", "AGENTS.md"],
	cmdc: [".commandcode", "AGENTS.md"],
	mcode: [".minimax", "AGENTS.md"],
};

export function resolveCoreTargetPath(
	target: string = "claude",
	homeDir: string = homedir(),
): string {
	const cleaned = target.trim();
	const known = CORE_TARGETS[cleaned.toLowerCase()];
	return known ? join(homeDir, ...known) : resolve(cleaned);
}

// A block never spans another start marker: an orphan start marker (no end)
// followed by a real block must not swallow the user text between them.
const BLOCK_SOURCE = "<!-- idu-pi:fleet -->(?:(?!<!-- idu-pi:fleet -->)[\\s\\S])*?<!-- \\/idu-pi:fleet -->";
const BLOCK_RE = new RegExp(BLOCK_SOURCE);
const BLOCK_RE_ALL = new RegExp(`[\\r\\n]*${BLOCK_SOURCE}[\\r\\n]*`, "g");

function countBlocks(raw: string): number {
	return raw.match(new RegExp(BLOCK_SOURCE, "g"))?.length ?? 0;
}

/** True when the first block opens the file (leading blank lines and a BOM are ignored). */
function blockIsAtTop(raw: string): boolean {
	const match = BLOCK_RE.exec(raw);
	return Boolean(match) && raw.slice(0, match!.index).replace(/^﻿/, "").trim() === "";
}

export interface CoreBlockInspectResult {
	targetPath: string;
	exists: boolean;
	installed: boolean;
	/** The block opens the file, so it is read before the generic orchestrator rules. */
	atTop: boolean;
	/** Canonical text AND at the top: a block pushed down by another installer is stale. */
	upToDate: boolean;
	fileBytes: number;
	blockBytes: number;
}

export function inspectFleetCoreBlock(targetPath: string): CoreBlockInspectResult {
	const canonical = renderFleetCoreBlock();
	const canonicalBytes = Buffer.byteLength(canonical, "utf8");
	if (!existsSync(targetPath)) {
		return {
			targetPath,
			exists: false,
			installed: false,
			atTop: false,
			upToDate: false,
			fileBytes: 0,
			blockBytes: canonicalBytes,
		};
	}
	const raw = readFileSync(targetPath, "utf8");
	const match = raw.match(BLOCK_RE);
	const atTop = blockIsAtTop(raw);
	return {
		targetPath,
		exists: true,
		installed: Boolean(match),
		atTop,
		// Same conditions under which install answers "unchanged".
		upToDate: Boolean(match && match[0] === canonical && atTop && countBlocks(raw) === 1),
		fileBytes: Buffer.byteLength(raw, "utf8"),
		blockBytes: match ? Buffer.byteLength(match[0], "utf8") : canonicalBytes,
	};
}

export interface CoreInstallResult {
	targetPath: string;
	/** prepended: added at the top; moved: an existing block was relocated to the top. */
	action: "created" | "prepended" | "moved" | "updated" | "unchanged";
	dryRun: boolean;
	backupPath: string | null;
	blockBytes: number;
}

/**
 * Idempotently installs or updates ONLY the `<!-- idu-pi:fleet -->` section in
 * `targetPath`, keeping it at the top of the file, leaving all surrounding
 * content untouched and creating a timestamped backup before modifying an
 * existing file. A block found anywhere else (or duplicated) is moved to the top.
 */
export function installFleetCoreBlock(
	targetPath: string,
	options: { dryRun?: boolean; backup?: boolean; now?: () => number } = {},
): CoreInstallResult {
	const dryRun = options.dryRun === true;
	const backup = options.backup !== false;
	const block = renderFleetCoreBlock();
	const blockBytes = Buffer.byteLength(block, "utf8");

	let existing = "";
	const fileExists = existsSync(targetPath);
	if (fileExists) {
		existing = readFileSync(targetPath, "utf8");
	}

	let next: string;
	let action: CoreInstallResult["action"];
	if (!fileExists) {
		next = `${block}\n`;
		action = "created";
	} else {
		const bom = existing.startsWith("﻿") ? "﻿" : "";
		const body = existing.slice(bom.length);
		const blockCount = countBlocks(body);
		const withBlockOnTop = (rest: string): string => (rest ? `${bom}${block}\n\n${rest}` : `${bom}${block}\n`);
		if (blockCount === 1 && blockIsAtTop(body)) {
			const replaced = existing.replace(BLOCK_RE, block);
			if (replaced === existing) {
				return { targetPath, action: "unchanged", dryRun, backupPath: null, blockBytes };
			}
			next = replaced;
			action = "updated";
		} else if (blockCount > 0) {
			const rest = body.replace(BLOCK_RE_ALL, "\n\n").replace(/^[\r\n]+/, "").replace(/[\r\n]+$/, "");
			next = withBlockOnTop(rest ? `${rest}\n` : "");
			action = "moved";
		} else {
			next = withBlockOnTop(body.replace(/^[\r\n]+/, ""));
			action = "prepended";
		}
	}

	let backupPath: string | null = null;
	if (!dryRun) {
		mkdirSync(dirname(targetPath), { recursive: true });
		if (fileExists && backup) {
			const stamp = new Date((options.now ?? Date.now)()).toISOString().replace(/[:.]/g, "-");
			backupPath = `${targetPath}.bak-idu-core-${stamp}`;
			copyFileSync(targetPath, backupPath);
		}
		writeFileSync(targetPath, next, "utf8");
	}

	return { targetPath, action, dryRun, backupPath, blockBytes };
}

export interface CoreTargetInstallResult {
	target: string;
	targetPath: string;
	/** skipped: the harness is not installed (its home directory does not exist). */
	action: CoreInstallResult["action"] | "skipped";
	backupPath: string | null;
}

/**
 * Installs the block for every harness in CORE_TARGETS that is present on the
 * machine: the file exists, or the harness's own directory exists. A harness
 * that is not installed is skipped, and its directory is never created.
 * With `onlyWhereInstalled`, only files that already carry a block are
 * refreshed (what `idu-pi update` runs), so no new file is ever touched.
 */
export function installFleetCoreBlockEverywhere(
	homeDir: string = homedir(),
	options: { dryRun?: boolean; backup?: boolean; now?: () => number; onlyWhereInstalled?: boolean } = {},
): CoreTargetInstallResult[] {
	const results: CoreTargetInstallResult[] = [];
	const seen = new Set<string>();
	for (const target of Object.keys(CORE_TARGETS)) {
		const targetPath = resolveCoreTargetPath(target, homeDir);
		if (seen.has(targetPath)) continue;
		seen.add(targetPath);
		const absent = options.onlyWhereInstalled
			? !inspectFleetCoreBlock(targetPath).installed
			: !existsSync(targetPath) && !existsSync(dirname(targetPath));
		if (absent) {
			results.push({ target, targetPath, action: "skipped", backupPath: null });
			continue;
		}
		const res = installFleetCoreBlock(targetPath, options);
		results.push({ target, targetPath, action: res.action, backupPath: res.backupPath });
	}
	return results;
}

export interface CoreRemoveResult {
	targetPath: string;
	removed: boolean;
	dryRun: boolean;
	backupPath: string | null;
}

export function removeFleetCoreBlock(
	targetPath: string,
	options: { dryRun?: boolean; backup?: boolean; now?: () => number } = {},
): CoreRemoveResult {
	const dryRun = options.dryRun === true;
	const backup = options.backup !== false;
	if (!existsSync(targetPath)) {
		return { targetPath, removed: false, dryRun, backupPath: null };
	}
	const existing = readFileSync(targetPath, "utf8");
	if (!BLOCK_RE.test(existing)) {
		return { targetPath, removed: false, dryRun, backupPath: null };
	}
	const cleaned = existing.replace(new RegExp(`\\n*${BLOCK_SOURCE}\\n*`, "g"), "\n").replace(/^\n+/, "");
	let backupPath: string | null = null;
	if (!dryRun) {
		if (backup) {
			const stamp = new Date((options.now ?? Date.now)()).toISOString().replace(/[:.]/g, "-");
			backupPath = `${targetPath}.bak-idu-core-${stamp}`;
			copyFileSync(targetPath, backupPath);
		}
		writeFileSync(targetPath, cleaned ? `${cleaned.trimEnd()}\n` : "", "utf8");
	}
	return { targetPath, removed: true, dryRun, backupPath };
}

export interface CoreTargetRemoveResult {
	target: string;
	targetPath: string;
	/** skipped: the file does not exist or does not carry the block; nothing was touched. */
	action: "removed" | "skipped";
	backupPath: string | null;
}

/**
 * Removes the block from every harness file in CORE_TARGETS that carries it.
 * A missing file, or a file without the block, is skipped: never created,
 * never written, no backup, and its directory is never created. Shared paths
 * are visited once (first alias in CORE_TARGETS order wins), exactly like
 * `installFleetCoreBlockEverywhere`.
 */
export function removeFleetCoreBlockEverywhere(
	homeDir: string = homedir(),
	options: { dryRun?: boolean; backup?: boolean; now?: () => number } = {},
): CoreTargetRemoveResult[] {
	const results: CoreTargetRemoveResult[] = [];
	const seen = new Set<string>();
	for (const target of Object.keys(CORE_TARGETS)) {
		const targetPath = resolveCoreTargetPath(target, homeDir);
		if (seen.has(targetPath)) continue;
		seen.add(targetPath);
		const res = removeFleetCoreBlock(targetPath, options);
		results.push({
			target,
			targetPath,
			action: res.removed ? "removed" : "skipped",
			backupPath: res.backupPath,
		});
	}
	return results;
}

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
 */
export function renderFleetCoreBlock(): string {
	return [
		IDU_FLEET_BLOCK_START,
		"## IDU-PI Fleet & Core Discipline",
		"- **Worker guard:** if `IDU_WORKER=true`, you are a worker — never delegate; only the Memory boundary applies.",
		"- **Orchestrator routing:** delegate via `idu_delegate` (overrides harness-native subagents). Slots: `explore-1..3`, `work-1..3`, `audit-1..5`, `arch-1..4`, `eco-1`.",
		"- **Parallel wait:** poll in short slices with `idu_worker(action: \"wait\", run_ids: [...])` (default 30s, wakes on first finish). Build worker briefs with `idu-pi brief`.",
		"- **Memory boundary:** only the orchestrator writes to Engram (`mem_save`/`mem_judge`). Workers run read-only on Engram and return `memory_candidates` for review.",
		"- **Minimum workflow:** CodeGraph first; track work in `odd/tasks/`; run `idu_project(preflight|postflight)` and verify tests; conventional commits without AI attribution.",
		"- Load skill `idu-pi-parent-protocol` on demand for the full 7-tool contract.",
		IDU_FLEET_BLOCK_END,
	].join("\n");
}

export function resolveCoreTargetPath(
	target: string = "claude",
	homeDir: string = homedir(),
): string {
	const cleaned = target.trim();
	const lower = cleaned.toLowerCase();
	if (lower === "claude") return join(homeDir, ".claude", "CLAUDE.md");
	if (lower === "opencode") return join(homeDir, ".config", "opencode", "AGENTS.md");
	return resolve(cleaned);
}

const BLOCK_RE = /<!-- idu-pi:fleet -->[\s\S]*?<!-- \/idu-pi:fleet -->/;

export interface CoreBlockInspectResult {
	targetPath: string;
	exists: boolean;
	installed: boolean;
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
			upToDate: false,
			fileBytes: 0,
			blockBytes: canonicalBytes,
		};
	}
	const raw = readFileSync(targetPath, "utf8");
	const match = raw.match(BLOCK_RE);
	return {
		targetPath,
		exists: true,
		installed: Boolean(match),
		upToDate: Boolean(match && match[0] === canonical),
		fileBytes: Buffer.byteLength(raw, "utf8"),
		blockBytes: match ? Buffer.byteLength(match[0], "utf8") : canonicalBytes,
	};
}

export interface CoreInstallResult {
	targetPath: string;
	action: "created" | "appended" | "updated" | "unchanged";
	dryRun: boolean;
	backupPath: string | null;
	blockBytes: number;
}

/**
 * Idempotently installs or updates ONLY the `<!-- idu-pi:fleet -->` section in
 * `targetPath`, leaving all surrounding content untouched and creating a
 * timestamped backup before modifying an existing file.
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
	} else if (BLOCK_RE.test(existing)) {
		const replaced = existing.replace(BLOCK_RE, block);
		if (replaced === existing) {
			return { targetPath, action: "unchanged", dryRun, backupPath: null, blockBytes };
		}
		next = replaced;
		action = "updated";
	} else {
		const sep = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
		next = `${existing}${sep}${block}\n`;
		action = "appended";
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
	const cleaned = existing.replace(/\n*<!-- idu-pi:fleet -->[\s\S]*?<!-- \/idu-pi:fleet -->\n*/g, "\n").replace(/^\n+/, "");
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

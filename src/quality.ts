import { execSync } from "node:child_process";
import { basename } from "node:path";
import { recordDecision } from "./decision-ledger.js";

export type ChangeMode = "additive" | "modification" | "refactor" | "destructive";

export type RiskLevel = "low" | "medium" | "high";

export const TCB_PROTECTED_PATTERNS: readonly string[] = [
	"src/mcp-server.ts",
	"src/security-scan.ts",
	"src/worker-memory.ts",
	"src/engram-readonly-shim.ts",
	"src/cmdline.ts",
	"src/quality.ts",
	"src/runner.ts",
	"src/process-manager.ts",
	"src/summary.ts",
	"src/failure-miner.ts",
	"src/optimizer/runner.ts",
	"scripts/check-*.mjs",
	"bench/**",
];

export interface PreflightInput {
	request: string;
	expectedFiles?: string[];
	changeMode?: ChangeMode;
	cwd?: string;
}

export interface PreflightResult {
	okToProceed: boolean;
	risk: RiskLevel;
	request: string;
	changeMode: ChangeMode;
	expectedFiles: string[];
	uncommittedCount: number;
	uncommittedFiles: string[];
	gitAvailable: boolean;
	tcbTouched: boolean;
	tcbTouchedFiles: string[];
	advisory: string;
}

export interface PostflightInput {
	taskId?: string;
	expectedFiles?: string[];
	cwd?: string;
}

export interface PostflightResult {
	taskId: string;
	matchesIntent: boolean;
	observedChangedCount: number;
	observedChangedFiles: string[];
	unexpectedFiles: string[];
	blastRadiusSafe: boolean;
	gitAvailable: boolean;
	tcbTouched: boolean;
	tcbTouchedFiles: string[];
	summary: string;
}

interface GitProbeResult {
	ok: boolean;
	files: string[];
	error?: string;
}

function resolveProjectId(cwd: string): string {
	try {
		const root = execSync("git rev-parse --show-toplevel", {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		}).trim();
		if (root) return basename(root);
	} catch {
		// fall back to cwd basename
	}
	return basename(cwd) || "quality-gate";
}

function getGitStatus(cwd: string): GitProbeResult {
	try {
		const out = execSync("git status --porcelain", {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const lines = out
			.replace(/\r?\n$/, "")
			.split(/\r?\n/)
			.filter((l) => l.length > 0);
		return { ok: true, files: lines };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, files: [], error: msg };
	}
}

export function parsePorcelainLine(line: string): string | null {
	if (!line || line.length < 4) return null;
	// git status --porcelain format: XY <path> or XY <path1> -> <path2>
	// Col 0: index status, Col 1: worktree status, Col 2: separator space, Col 3+: file path
	let filePath = line.slice(3).trim();
	if (filePath.includes(" -> ")) {
		filePath = filePath.split(" -> ")[1].trim();
	}
	if (filePath.startsWith('"') && filePath.endsWith('"')) {
		filePath = filePath.slice(1, -1);
	}
	return filePath ? filePath.replace(/\\/g, "/") : null;
}

function probeObservedChangedFiles(cwd: string): GitProbeResult {
	const set = new Set<string>();
	let statusOk = false;
	let statusError: string | undefined;

	// 1. Untracked and staged/unstaged files from porcelain status (authoritative git repo probe)
	try {
		const statusOut = execSync("git status --porcelain -uall", {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		statusOk = true;
		if (statusOut) {
			statusOut.split(/\r?\n/).forEach((line) => {
				const parsed = parsePorcelainLine(line);
				if (parsed) {
					set.add(parsed);
				}
			});
		}
	} catch (err) {
		statusError = err instanceof Error ? err.message : String(err);
	}

	if (!statusOk) {
		return { ok: false, files: [], error: statusError ?? "git status failed" };
	}

	// 2. Modified / staged files against HEAD (best-effort for unborn HEAD repos)
	try {
		const diffOut = execSync("git diff --name-only HEAD", {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		}).trim();
		if (diffOut) {
			diffOut.split(/\r?\n/).forEach((f) => {
				const clean = f.trim();
				if (clean) set.add(clean.replace(/\\/g, "/"));
			});
		}
	} catch {
		// Unborn HEAD in freshly initialized git repository
	}

	return { ok: true, files: Array.from(set).sort() };
}

export function getObservedChangedFiles(cwd: string): string[] {
	return probeObservedChangedFiles(cwd).files;
}

function globToRegExp(pattern: string): RegExp {
	let re = "^";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				if (pattern[i + 2] === "/") {
					re += "(?:.*/)?";
					i += 2;
				} else {
					re += ".*";
					i += 1;
				}
			} else {
				re += "[^/]*";
			}
		} else if (ch === "?") {
			re += "[^/]";
		} else {
			re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	re += "$";
	return new RegExp(re);
}

export function matchesExpectedFile(observedFile: string, expectedPattern: string): boolean {
	const normObserved = observedFile.replace(/\\/g, "/").replace(/^\.\//, "");
	const normExpected = expectedPattern.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!normObserved || !normExpected) return false;

	// 1. Exact path match
	if (normObserved === normExpected) return true;

	// 2. Glob pattern match (e.g. `src/*.ts`, `bench/**`, `scripts/check-*.mjs`)
	if (normExpected.includes("*") || normExpected.includes("?")) {
		return globToRegExp(normExpected).test(normObserved);
	}

	// 3. Directory prefix match (explicit trailing slash or directory segment)
	const dirPrefix = normExpected.endsWith("/") ? normExpected : normExpected + "/";
	if (normObserved.startsWith(dirPrefix)) return true;

	return false;
}

export function isTcbProtectedPath(filePath: string): boolean {
	return TCB_PROTECTED_PATTERNS.some((pattern) => matchesExpectedFile(filePath, pattern));
}

export function runPreflight(input: PreflightInput): PreflightResult {
	const cwd = input.cwd || process.cwd();
	const gitStatus = getGitStatus(cwd);
	const dirtyFiles = gitStatus.files;
	const changeMode = input.changeMode || "modification";
	const expectedFiles = input.expectedFiles || [];
	const tcbTouchedFiles = expectedFiles.filter((f) => isTcbProtectedPath(f));
	const tcbTouched = tcbTouchedFiles.length > 0;

	if (!gitStatus.ok) {
		return {
			okToProceed: false,
			risk: "high",
			request: input.request,
			changeMode,
			expectedFiles,
			uncommittedCount: 0,
			uncommittedFiles: [],
			gitAvailable: false,
			tcbTouched,
			tcbTouchedFiles,
			advisory: `High risk: git status unavailable in "${cwd}" (fail-closed). Verify this is a valid git repository before proceeding.`,
		};
	}

	const risk: RiskLevel =
		dirtyFiles.length > 15 || changeMode === "destructive" || tcbTouched
			? "high"
			: dirtyFiles.length > 0 || changeMode === "refactor"
				? "medium"
				: "low";

	const causes: string[] = [];
	if (dirtyFiles.length > 15) causes.push(`large uncommitted set (${dirtyFiles.length} files)`);
	if (changeMode === "destructive") causes.push("destructive change mode");
	if (tcbTouched) causes.push(`protected TCB path(s): ${tcbTouchedFiles.join(", ")}`);

	let advisory: string;
	if (risk === "low") {
		advisory = "Working tree is clean. Low risk change; safe to proceed.";
	} else if (risk === "medium") {
		advisory = `Working tree has ${dirtyFiles.length} uncommitted file(s). Review git status before applying refactors.`;
	} else {
		advisory = `High risk: ${causes.join(" and ")}. Confirm scope or isolate before proceeding.`;
	}

	return {
		okToProceed: risk !== "high",
		risk,
		request: input.request,
		changeMode,
		expectedFiles,
		uncommittedCount: dirtyFiles.length,
		uncommittedFiles: dirtyFiles.slice(0, 20),
		gitAvailable: true,
		tcbTouched,
		tcbTouchedFiles,
		advisory,
	};
}

export function runPostflight(input: PostflightInput): PostflightResult {
	const cwd = input.cwd || process.cwd();
	const projectId = resolveProjectId(cwd);
	const observed = probeObservedChangedFiles(cwd);
	const expectedFiles = input.expectedFiles || [];

	if (!observed.ok) {
		const summary = `Postflight failed closed: git status unavailable in "${cwd}" (${observed.error ?? "git error"}).`;
		try {
			recordDecision({
				projectId,
				decision: "postflight_git_unavailable",
				decidedBy: "postflight-gate",
				targetKind: "postflight",
				targetId: input.taskId || "unspecified",
				rationale: summary,
			});
		} catch {
			// Decision ledger write is non-blocking
		}
		return {
			taskId: input.taskId || "unspecified",
			matchesIntent: false,
			observedChangedCount: 0,
			observedChangedFiles: [],
			unexpectedFiles: [],
			blastRadiusSafe: false,
			gitAvailable: false,
			tcbTouched: false,
			tcbTouchedFiles: [],
			summary,
		};
	}

	const observedChangedFiles = observed.files;
	const unexpectedFiles = observedChangedFiles.filter((f) => {
		return !expectedFiles.some((ef) => matchesExpectedFile(f, ef));
	});
	const tcbTouchedFiles = observedChangedFiles.filter((f) => isTcbProtectedPath(f));
	const tcbTouched = tcbTouchedFiles.length > 0;
	const matchesIntent = unexpectedFiles.length === 0;

	const tcbNote = tcbTouched ? ` [TCB touched: ${tcbTouchedFiles.join(", ")}]` : "";
	const summary = matchesIntent
		? `Postflight passed: ${observedChangedFiles.length} file(s) modified, zero blast-radius violations.${tcbNote}`
		: `Postflight warning: ${unexpectedFiles.length} file(s) modified outside expected scope: ${unexpectedFiles.join(", ")}${tcbNote}`;

	// Always write audit record to decision ledger
	try {
		recordDecision({
			projectId,
			decision: matchesIntent ? "postflight_passed" : "postflight_blast_radius_violation",
			decidedBy: "postflight-gate",
			targetKind: "postflight",
			targetId: input.taskId || "unspecified",
			rationale: summary,
		});
	} catch {
		// Decision ledger write is non-blocking
	}

	return {
		taskId: input.taskId || "unspecified",
		matchesIntent,
		observedChangedCount: observedChangedFiles.length,
		observedChangedFiles,
		unexpectedFiles,
		blastRadiusSafe: matchesIntent,
		gitAvailable: true,
		tcbTouched,
		tcbTouchedFiles,
		summary,
	};
}

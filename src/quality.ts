import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { getIduHome } from "./config.js";
import { recordDecision } from "./decision-ledger.js";
import { evaluateProjectChecks, type CouplingViolation } from "./project-checks.js";

export type ChangeMode = "additive" | "modification" | "refactor" | "destructive";

export type RiskLevel = "low" | "medium" | "high";

export const TCB_PROTECTED_PATTERNS: readonly string[] = [
	"src/mcp-server.ts",
	"src/security-scan.ts",
	"src/worker-memory.ts",
	"src/engram-readonly-shim.ts",
	"src/cmdline.ts",
	"src/cli-fingerprint.ts",
	"src/remediations.ts",
	"src/project-checks.ts",
	"src/quality.ts",
	"src/runner.ts",
	"src/process-manager.ts",
	"src/summary.ts",
	"src/failure-miner.ts",
	"src/optimizer/runner.ts",
	"src/optimizer/rollback.ts",
	"scripts/check-*.mjs",
	"bench/**",
];

export interface PreflightInput {
	request: string;
	expectedFiles?: string[];
	changeMode?: ChangeMode;
	cwd?: string;
	/** Optional override for where preflight baseline snapshots are stored (defaults to getIduHome()). */
	iduHome?: string;
}

export interface PreflightResult {
	okToProceed: boolean;
	risk: RiskLevel;
	request: string;
	changeMode: ChangeMode;
	expectedFiles: string[];
	uncommittedCount: number;
	uncommittedFiles: string[];
	/** Normalized relative paths dirty before this task started (saved for postflight diffing). */
	baselineFiles: string[];
	gitAvailable: boolean;
	tcbTouched: boolean;
	tcbTouchedFiles: string[];
	advisory: string;
}

export interface PostflightInput {
	taskId?: string;
	expectedFiles?: string[];
	cwd?: string;
	/** Optional explicit pre-run dirty file baseline (overrides persisted preflight baseline). */
	baselineFiles?: string[];
	/** Optional override for where preflight baseline snapshots are read from (defaults to getIduHome()). */
	iduHome?: string;
}

export interface PostflightResult {
	taskId: string;
	matchesIntent: boolean;
	observedChangedCount: number;
	observedChangedFiles: string[];
	/** Files that were already dirty during preflight and were excluded from blast-radius violations. */
	preExistingDirtyFiles: string[];
	/** True when postflight subtracted a pre-run baseline snapshot. */
	baselineUsed: boolean;
	unexpectedFiles: string[];
	blastRadiusSafe: boolean;
	gitAvailable: boolean;
	tcbTouched: boolean;
	tcbTouchedFiles: string[];
	/** Protected TCB paths modified without an explicit non-wildcard declaration in expectedFiles. */
	unauthorizedTcbFiles: string[];
	/** Declarative coupling rule violations from git-versioned .idu/checks.json (zero arbitrary code). */
	couplingViolations: CouplingViolation[];
	/** Allowlisted package.json script names recommended by triggered .idu/checks.json rules. */
	recommendedScripts: string[];
	summary: string;
}

interface GitProbeResult {
	ok: boolean;
	files: string[];
	error?: string;
}

const BASELINE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BASELINES = 32;

interface PreflightBaselineEntry {
	repoKey: string;
	files: string[];
	capturedAt: string;
}

function resolveRepoRoot(cwd: string): string {
	try {
		const root = execSync("git rev-parse --show-toplevel", {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		}).trim();
		if (root) return resolve(root);
	} catch {
		// fall back to cwd
	}
	return resolve(cwd);
}

function normalizeRepoKey(repoRoot: string): string {
	return process.platform === "win32" ? repoRoot.toLowerCase() : repoRoot;
}

function getBaselineStorePath(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "preflight-baselines.json");
}

function savePreflightBaseline(repoRoot: string, files: string[], iduHome?: string): void {
	const storePath = getBaselineStorePath(iduHome);
	try {
		const dir = join(iduHome ?? getIduHome());
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		let entries: PreflightBaselineEntry[] = [];
		if (existsSync(storePath)) {
			try {
				const parsed = JSON.parse(readFileSync(storePath, "utf8"));
				if (Array.isArray(parsed)) entries = parsed as PreflightBaselineEntry[];
			} catch {
				entries = [];
			}
		}
		const nowMs = Date.now();
		const repoKey = normalizeRepoKey(repoRoot);
		entries = entries.filter((e) => {
			if (!e || typeof e.repoKey !== "string" || e.repoKey === repoKey) return false;
			const ts = new Date(e.capturedAt).getTime();
			return Number.isFinite(ts) && nowMs - ts <= BASELINE_TTL_MS;
		});
		entries.push({ repoKey, files: [...files].sort(), capturedAt: new Date(nowMs).toISOString() });
		if (entries.length > MAX_BASELINES) {
			entries = entries.slice(entries.length - MAX_BASELINES);
		}
		writeFileSync(storePath, JSON.stringify(entries, null, 2), "utf8");
	} catch {
		// best effort; never block preflight on disk cache write
	}
}

function loadPreflightBaseline(repoRoot: string, iduHome?: string): string[] | null {
	const storePath = getBaselineStorePath(iduHome);
	if (!existsSync(storePath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(storePath, "utf8"));
		if (!Array.isArray(parsed)) return null;
		const repoKey = normalizeRepoKey(repoRoot);
		const nowMs = Date.now();
		for (let i = parsed.length - 1; i >= 0; i--) {
			const entry = parsed[i] as PreflightBaselineEntry;
			if (!entry || entry.repoKey !== repoKey || !Array.isArray(entry.files)) continue;
			const ts = new Date(entry.capturedAt).getTime();
			if (Number.isFinite(ts) && nowMs - ts <= BASELINE_TTL_MS) {
				return entry.files.filter((f): f is string => typeof f === "string");
			}
		}
	} catch {
		// ignore corrupt baseline cache
	}
	return null;
}

function resolveProjectId(cwd: string): string {
	return basename(resolveRepoRoot(cwd)) || "quality-gate";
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

/**
 * Protected TCB files require an explicit non-wildcard declaration (exact path
 * or a specific TCB path pattern, never catch-all globs like `*`, `**`, `src/**`,
 * or a bare directory prefix like `src`).
 */
export function isTcbExplicitlyAuthorized(filePath: string, expectedFiles: string[]): boolean {
	const normObserved = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
	return expectedFiles.some((raw) => {
		const normExpected = raw.replace(/\\/g, "/").replace(/^\.\//, "");
		if (!normExpected) return false;
		if (normExpected === normObserved) return true;
		// Allow specific file-scoped patterns only if they do NOT use broad wildcards or directory prefixes
		if (normExpected.includes("*")) return false;
		return false;
	});
}

export function runPreflight(input: PreflightInput): PreflightResult {
	const cwd = input.cwd || process.cwd();
	const gitStatus = getGitStatus(cwd);
	const dirtyFiles = gitStatus.files;
	const changeMode = input.changeMode || "modification";
	const expectedFiles = input.expectedFiles || [];
	const observedBaseline = gitStatus.ok ? probeObservedChangedFiles(cwd).files : [];
	const tcbDeclared = expectedFiles.filter((f) => isTcbProtectedPath(f));
	const tcbAlreadyDirty = observedBaseline.filter((f) => isTcbProtectedPath(f));
	const tcbTouchedFiles = Array.from(new Set([...tcbDeclared, ...tcbAlreadyDirty])).sort();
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
			baselineFiles: [],
			gitAvailable: false,
			tcbTouched,
			tcbTouchedFiles,
			advisory: `High risk: git status unavailable in "${cwd}" (fail-closed). Verify this is a valid git repository before proceeding.`,
		};
	}

	const repoRoot = resolveRepoRoot(cwd);
	savePreflightBaseline(repoRoot, observedBaseline, input.iduHome);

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
		baselineFiles: observedBaseline,
		gitAvailable: true,
		tcbTouched,
		tcbTouchedFiles,
		advisory,
	};
}

function recordQualityDecision(
	entry: Parameters<typeof recordDecision>[0],
	iduHome?: string,
): void {
	if (!iduHome) {
		recordDecision(entry);
		return;
	}
	const prevIduHome = process.env.IDU_HOME;
	process.env.IDU_HOME = iduHome;
	try {
		recordDecision(entry);
	} finally {
		if (prevIduHome === undefined) {
			delete process.env.IDU_HOME;
		} else {
			process.env.IDU_HOME = prevIduHome;
		}
	}
}

export function runPostflight(input: PostflightInput): PostflightResult {
	const cwd = input.cwd || process.cwd();
	const projectId = resolveProjectId(cwd);
	const observed = probeObservedChangedFiles(cwd);
	const expectedFiles = input.expectedFiles || [];

	if (!observed.ok) {
		const summary = `Postflight failed closed: git status unavailable in "${cwd}" (${observed.error ?? "git error"}).`;
		try {
			recordQualityDecision(
				{
					projectId,
					decision: "postflight_git_unavailable",
					decidedBy: "postflight-gate",
					targetKind: "postflight",
					targetId: input.taskId || "unspecified",
					rationale: summary,
				},
				input.iduHome,
			);
		} catch {
			// Decision ledger write is non-blocking
		}
		return {
			taskId: input.taskId || "unspecified",
			matchesIntent: false,
			observedChangedCount: 0,
			observedChangedFiles: [],
			preExistingDirtyFiles: [],
			baselineUsed: false,
			unexpectedFiles: [],
			blastRadiusSafe: false,
			gitAvailable: false,
			tcbTouched: false,
			tcbTouchedFiles: [],
			unauthorizedTcbFiles: [],
			couplingViolations: [],
			recommendedScripts: [],
			summary,
		};
	}

	const repoRoot = resolveRepoRoot(cwd);
	const resolvedBaseline =
		Array.isArray(input.baselineFiles)
			? input.baselineFiles
			: loadPreflightBaseline(repoRoot, input.iduHome);
	const baselineUsed = resolvedBaseline !== null;
	const baselineSet = new Set(
		(resolvedBaseline ?? []).map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "")),
	);

	const preExistingDirtyFiles = baselineUsed
		? observed.files.filter(
				(f) => baselineSet.has(f) && !expectedFiles.some((ef) => matchesExpectedFile(f, ef)),
			)
		: [];
	const preExistingSet = new Set(preExistingDirtyFiles);
	const observedChangedFiles = observed.files.filter((f) => !preExistingSet.has(f));

	const unexpectedFiles = observedChangedFiles.filter((f) => {
		return !expectedFiles.some((ef) => matchesExpectedFile(f, ef));
	});
	const tcbTouchedFiles = observedChangedFiles.filter((f) => isTcbProtectedPath(f));
	const tcbTouched = tcbTouchedFiles.length > 0;
	const unauthorizedTcbFiles = tcbTouchedFiles.filter(
		(f) => !isTcbExplicitlyAuthorized(f, expectedFiles),
	);
	const checksEval = evaluateProjectChecks(observedChangedFiles, repoRoot);
	const blockingCouplingViolations = checksEval.violations.filter((v) => v.severity === "error");
	const matchesIntent = unexpectedFiles.length === 0;
	const blastRadiusSafe =
		matchesIntent && unauthorizedTcbFiles.length === 0 && blockingCouplingViolations.length === 0;

	const baselineNote =
		preExistingDirtyFiles.length > 0
			? ` (${preExistingDirtyFiles.length} pre-existing dirty file(s) excluded via preflight baseline)`
			: "";
	const tcbNote =
		unauthorizedTcbFiles.length > 0
			? ` [UNAUTHORIZED TCB touched: ${unauthorizedTcbFiles.join(", ")}]`
			: tcbTouched
				? ` [TCB touched: ${tcbTouchedFiles.join(", ")}]`
				: "";
	const couplingNote =
		checksEval.violations.length > 0
			? ` [Coupling rules violated: ${checksEval.violations.map((v) => v.ruleId).join(", ")}]`
			: checksEval.checksFilePresent && !checksEval.checksFileValid
				? ` [Warning: .idu/checks.json invalid: ${checksEval.parseError ?? "parse error"}]`
				: "";

	let summary: string;
	if (!matchesIntent) {
		summary = `Postflight warning: ${unexpectedFiles.length} file(s) modified outside expected scope: ${unexpectedFiles.join(", ")}${baselineNote}${tcbNote}${couplingNote}`;
	} else if (unauthorizedTcbFiles.length > 0) {
		summary = `Postflight blocked: protected TCB path(s) modified without explicit non-wildcard declaration: ${unauthorizedTcbFiles.join(", ")}${baselineNote}`;
	} else if (blockingCouplingViolations.length > 0) {
		summary = `Postflight blocked: declarative .idu/checks.json coupling violation(s): ${blockingCouplingViolations.map((v) => `${v.ruleId} (missing ${v.missingPatterns.join(" | ")})`).join("; ")}${baselineNote}`;
	} else {
		summary = `Postflight passed: ${observedChangedFiles.length} file(s) modified, zero blast-radius violations.${baselineNote}${tcbNote}${couplingNote}`;
	}

	const decision = !matchesIntent
		? "postflight_blast_radius_violation"
		: unauthorizedTcbFiles.length > 0
			? "postflight_tcb_unauthorized"
			: blockingCouplingViolations.length > 0
				? "postflight_coupling_violation"
				: "postflight_passed";

	// Always write audit record to decision ledger
	try {
		recordQualityDecision(
			{
				projectId,
				decision,
				decidedBy: "postflight-gate",
				targetKind: "postflight",
				targetId: input.taskId || "unspecified",
				rationale: summary,
			},
			input.iduHome,
		);
	} catch {
		// Decision ledger write is non-blocking
	}

	return {
		taskId: input.taskId || "unspecified",
		matchesIntent,
		observedChangedCount: observedChangedFiles.length,
		observedChangedFiles,
		preExistingDirtyFiles,
		baselineUsed,
		unexpectedFiles,
		blastRadiusSafe,
		gitAvailable: true,
		tcbTouched,
		tcbTouchedFiles,
		unauthorizedTcbFiles,
		couplingViolations: checksEval.violations,
		recommendedScripts: checksEval.recommendedScripts,
		summary,
	};
}

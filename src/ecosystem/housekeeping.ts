/**
 * Machine-ecosystem housekeeping.
 *
 * Retention and safe reclamation of `~/.idu` state. Every path is resolved from
 * an explicit `iduHome` option or `getIduHome()` at call time, never from an
 * import-time constant, so an isolated test home can never touch the real home.
 *
 * Safety invariants enforced here:
 * - Active (`running`/`pending`) or live-PID runs are never touched.
 * - A run summary is persisted into `sessions/<runId>.json` before its raw log
 *   is deleted, so `idu_worker_result` keeps working after retention.
 * - Manually named profile backups are never deleted.
 * - Locks are reclaimed only when old and their owner identity is dead.
 * - JSONL compaction is atomic and keeps active sessions and unreleased claims.
 */

import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import { getIduHome } from "../config-defaults.js";
import { errorCode, errorMessage } from "../errors.js";
import { readJsonFile, writeJsonAtomic } from "../json-file.js";
import { withHomeLock } from "../home-lock.js";
import { reclaimStaleLock } from "../session-lock.js";
import { compactRegistry } from "./registry.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MI_B = 1024 * 1024;

/**
 * A declared running/pending run is treated as active while it started within
 * this window and its PID is alive. Past it, a live PID may be a recycled one.
 */
const RUNNING_GRACE_MS = 4 * HOUR_MS;

/** Hard cap: a declared run older than this with no closed-log marker is stale. */
const RUNNING_HARD_CAP_MS = 24 * HOUR_MS;

/** A run with no PID at all is only trustworthy while it is this fresh. */
const MISSING_PID_FRESH_MS = 5 * 60 * 1000;

export interface HousekeepingPolicy {
	/** Prune logs whose completed run is older than this. */
	maxLogAgeDays: number;
	/** Hard cap on the bytes occupied by retained run logs. */
	maxTotalLogBytes: number;
	/**
	 * Optional secondary cap: a fraction of the `primary_os` volume's free
	 * space. When set (and a hardware profile is available) the effective cap
	 * is the smaller of `maxTotalLogBytes` and this fraction.
	 */
	maxTotalLogFractionOfFree?: number;
	/** Never prune the newest N completed runs. */
	keepRecentRuns: number;
	/** Keep the newest N auto-timestamped profile backups. */
	keepTimestampedProfileBackups: number;
	/** Locks older than this may be reclaimed, and only if their owner is dead. */
	staleLockMaxAgeMs: number;
	/** Compact `sessions.jsonl` / `claims.jsonl` once they exceed this size. */
	jsonlMaxBytes: number;
}

export const DEFAULT_RETENTION_POLICY: HousekeepingPolicy = {
	maxLogAgeDays: 14,
	maxTotalLogBytes: 512 * MI_B,
	keepRecentRuns: 50,
	keepTimestampedProfileBackups: 5,
	staleLockMaxAgeMs: 60 * 60 * 1000,
	jsonlMaxBytes: 5 * MI_B,
};

/** Alias kept for callers that name the constant after the feature. */
export const DEFAULT_HOUSEKEEPING_POLICY = DEFAULT_RETENTION_POLICY;

export type HousekeepingMode = "auto" | "dry-run" | "apply";
export type EffectiveHousekeepingMode = "dry-run" | "apply";

export interface HousekeepingOptions extends Partial<HousekeepingPolicy> {
	mode?: HousekeepingMode;
	iduHome?: string;
	/** Nested form; takes precedence over policy fields set directly. */
	policy?: Partial<HousekeepingPolicy>;
	now?: () => number;
	/** Grace window for treating a freshly declared run as active (default 4 h). */
	maxRunningGraceMs?: number;
	/** Injectable PID liveness probe (defaults to `process.kill(pid, 0)`). */
	isPidAlive?: (pid: number) => boolean;
	/**
	 * Injectable owner inspection. Returning `null` means the owner is dead.
	 * Used only when `isPidAlive` is not supplied.
	 */
	inspectProcess?: (pid: number) => { pid?: number } | null;
}

export interface HousekeepingReport {
	mode: EffectiveHousekeepingMode;
	iduHome: string;
	reclaimedBytes: number;
	logsPruned: number;
	summariesPreserved: number;
	runtimeFilesPruned: number;
	locksReclaimed: number;
	profileBackupsPruned: number;
	namedBackupsKept: number;
	jsonlCompacted: number;
	skippedActive: number;
	errors: string[];
}

export type ProfileBackupKind = "primary" | "timestamped" | "manual" | "other";

interface HousekeepingState {
	schemaVersion?: number;
	lastRunAt?: string;
	hasAppliedOnce?: boolean;
}

interface SessionInfo {
	path: string;
	record: Record<string, unknown>;
}

const TERMINAL_STATUSES = new Set(["completed", "failed", "timeout"]);

const TIMESTAMPED_BACKUP_PATTERNS = [
	/^profiles(\.json)?\.bak-\d+$/,
	/^profiles\.backup-\d{8}-\d{6}\.json$/,
	/^profiles\.json\.bak-\d{8}$/,
];

/**
 * Classifies a top-level `profiles*` file. Timestamped backups are the only
 * kind housekeeping may prune; `profiles.json`, manually named backups and
 * unrelated files are never candidates.
 */
export function classifyProfileBackup(fileName: string): ProfileBackupKind {
	if (fileName === "profiles.json") return "primary";
	if (TIMESTAMPED_BACKUP_PATTERNS.some((pattern) => pattern.test(fileName))) {
		return "timestamped";
	}
	if (/^profiles(\.json)?\.(bak|backup)-/.test(fileName)) return "manual";
	return "other";
}

export function getHousekeepingStatePath(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "ecosystem", "housekeeping-state.json");
}

function resolveHome(iduHome?: string): string {
	return iduHome ?? getIduHome();
}

function readdirSafe(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function mtimeOf(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

function sizeOf(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

function parsePid(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function defaultIsPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM means the process exists but belongs to another user/elevation.
		return errorCode(err) === "EPERM";
	}
}

function makePidChecker(options: HousekeepingOptions): (pid: number) => boolean {
	if (options.isPidAlive) return options.isPidAlive;
	if (options.inspectProcess) {
		const inspect = options.inspectProcess;
		return (pid: number) => inspect(pid) !== null;
	}
	return defaultIsPidAlive;
}

function numericPolicy(
	partial: Partial<HousekeepingPolicy> | undefined,
): Partial<HousekeepingPolicy> {
	const out: Partial<HousekeepingPolicy> = {};
	if (!partial) return out;
	const keys: Array<keyof HousekeepingPolicy> = [
		"maxLogAgeDays",
		"maxTotalLogBytes",
		"maxTotalLogFractionOfFree",
		"keepRecentRuns",
		"keepTimestampedProfileBackups",
		"staleLockMaxAgeMs",
		"jsonlMaxBytes",
	];
	for (const key of keys) {
		const value = partial[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
			(out as Record<string, number>)[key] = value;
		}
	}
	return out;
}

function resolvePolicy(home: string, overrides?: Partial<HousekeepingPolicy>): HousekeepingPolicy {
	const config = readJsonFile<{ housekeeping?: Partial<HousekeepingPolicy> }>(
		join(home, "config.json"),
	);
	const fromConfig = numericPolicy(config?.housekeeping);
	const fromOverrides = numericPolicy(overrides);
	return {
		...DEFAULT_RETENTION_POLICY,
		...fromConfig,
		...fromOverrides,
	};
}

function effectiveLogCap(home: string, policy: HousekeepingPolicy): number {
	const fraction = policy.maxTotalLogFractionOfFree;
	if (typeof fraction !== "number" || fraction <= 0) return policy.maxTotalLogBytes;
	const profile = readJsonFile<{
		volumeRoles?: { primaryOs?: string | null };
		volumes?: Array<{ id: string; freeBytes: number }>;
	}>(join(home, "ecosystem", "hardware_profile.json"));
	const primaryId = profile?.volumeRoles?.primaryOs;
	if (!profile || !primaryId) return policy.maxTotalLogBytes;
	const primary = profile.volumes?.find((volume) => volume.id === primaryId);
	if (!primary || !Number.isFinite(primary.freeBytes) || primary.freeBytes <= 0) {
		return policy.maxTotalLogBytes;
	}
	const derived = Math.floor(primary.freeBytes * fraction);
	return Math.min(policy.maxTotalLogBytes, derived);
}

function loadSessions(
	home: string,
	report: HousekeepingReport,
): Map<string, SessionInfo> {
	const sessionsDir = join(home, "sessions");
	const sessions = new Map<string, SessionInfo>();
	for (const name of readdirSafe(sessionsDir)) {
		if (!name.endsWith(".json")) continue;
		const path = join(sessionsDir, name);
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			const record = raw as Record<string, unknown>;
			const runId = typeof record.runId === "string" ? record.runId : name.slice(0, -5);
			sessions.set(runId, { path, record });
		} catch (err) {
			report.errors.push(`session ${name}: ${errorMessage(err)}`);
		}
	}
	return sessions;
}

function recordStartMs(record: Record<string, unknown>): number | null {
	for (const key of ["startedAt", "createdAt", "updatedAt"]) {
		const value = record[key];
		if (typeof value !== "string") continue;
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

/** True only when the run's own log tail ends with the closed-process marker. */
function runLogClosed(
	record: Record<string, unknown>,
	home: string,
	runId: string,
): boolean {
	const logPath =
		typeof record.logPath === "string" && record.logPath.length > 0
			? record.logPath
			: join(home, "logs", `${runId}.log`);
	if (!existsSync(logPath)) return false;
	try {
		const tail = readFileTail(logPath, 1024);
		const lines = tail
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0);
		const last = lines[lines.length - 1] ?? "";
		return /PROCESS CLOSED WITH CODE/i.test(last);
	} catch {
		return false;
	}
}

/**
 * Decides whether a *declared* running/pending run may still be active.
 *
 * Terminal runs are never passed here: they already finished, so any live PID
 * at their old number is a recycled PID. For declared runs:
 * - fresh (<= grace) with a live PID, or with no PID at all and only minutes old;
 * - a live PID, no closed-log marker, and younger than the hard cap.
 *
 * Only when this returns true are the run and its live PIDs protected. Old
 * crashed runs therefore stop inflating `skippedActive` and stop protecting
 * locks or runtime files forever.
 */
function declaredRunIsActive(
	record: Record<string, unknown>,
	runId: string,
	home: string,
	nowMs: number,
	isPidAlive: (pid: number) => boolean,
	graceMs: number,
): { active: boolean; alivePids: number[] } {
	const startMs = recordStartMs(record);
	const alivePids: number[] = [];
	let hasPid = false;
	for (const key of ["pid", "runnerPid"]) {
		const pid = parsePid(record[key]);
		if (pid === null) continue;
		hasPid = true;
		if (isPidAlive(pid)) alivePids.push(pid);
	}
	if (startMs === null) return { active: false, alivePids };
	const ageMs = nowMs - startMs;

	if (ageMs <= graceMs) {
		if (alivePids.length > 0) return { active: true, alivePids };
		if (!hasPid && ageMs <= MISSING_PID_FRESH_MS) return { active: true, alivePids };
	}
	if (
		alivePids.length > 0 &&
		ageMs < RUNNING_HARD_CAP_MS &&
		!runLogClosed(record, home, runId)
	) {
		return { active: true, alivePids };
	}
	return { active: false, alivePids };
}

function runtimeRunId(name: string): { runId: string; kind: string } | null {
	// Longest suffixes first: `.runner.pid` also ends with `.pid`.
	for (const [suffix, kind] of [
		[".runner.pid", "runner.pid"],
		[".spec.json", "spec.json"],
		[".pid", "pid"],
	] as const) {
		if (name.endsWith(suffix)) {
			return { runId: name.slice(0, -suffix.length), kind };
		}
	}
	return null;
}

function recordCompletionMs(record: Record<string, unknown>, fallbackMs: number): number {
	for (const key of ["completedAt", "startedAt"]) {
		const value = record[key];
		if (typeof value === "string") {
			const parsed = Date.parse(value);
			if (Number.isFinite(parsed)) return parsed;
		}
	}
	return fallbackMs;
}

function readFileTail(filePath: string, maxBytes: number): string {
	const fd = openSync(filePath, "r");
	try {
		const total = statSync(filePath).size;
		const start = Math.max(0, total - maxBytes);
		const length = total - start;
		if (length <= 0) return "";
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, start);
		return buffer.toString("utf8");
	} finally {
		closeSync(fd);
	}
}

const ANSI_ESCAPE = /\x1b\[[0-9;]*m/g;

/**
 * Extracts the human-meaningful tail of a raw log. Wrapper header/footer lines
 * are discarded, and the remaining clean tail is capped so a session record
 * never grows because housekeeping wrote a whole log into it.
 */
export function extractLogTailSummary(content: string): string {
	const tail = content.slice(-2048).replace(ANSI_ESCAPE, "");
	const cleaned = tail
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.filter((line) => {
			if (/^=+.*=+$/.test(line)) return false;
			if (/^=== PROCESS (CLOSED|EXITED|ERROR)\b/i.test(line)) return false;
			if (/^(Time|Session|Harness|Command|WorkingDir|Runner PID):/i.test(line)) return false;
			return true;
		});
	return cleaned.slice(-6).join("\n").slice(-2000).trim();
}

function fallbackSummary(record: Record<string, unknown>): string {
	const exitCode = record.exitCode;
	return typeof exitCode === "number" && exitCode === 0
		? "Task completed successfully (summary recovered from log)"
		: "Run finished (summary recovered from log)";
}

function backupSortKey(fileName: string, mtimeMs: number): number {
	const dateTime = /\.backup-(\d{8})-(\d{6})\.json$/.exec(fileName);
	if (dateTime) {
		const value = Number(`${dateTime[1]}${dateTime[2]}`);
		if (Number.isFinite(value)) return value;
	}
	const digits = /\.bak-(\d+)$/.exec(fileName);
	if (digits) {
		const raw = digits[1];
		const value = Number(raw);
		if (Number.isFinite(value)) {
			// A date-only suffix is widened so it sorts against full timestamps.
			return raw.length === 8 ? value * 1_000_000 : value;
		}
	}
	return mtimeMs;
}

function pruneProfileBackups(
	home: string,
	policy: HousekeepingPolicy,
	dryRun: boolean,
	report: HousekeepingReport,
): void {
	let entries: Array<{ name: string; path: string; size: number; mtimeMs: number }>;
	try {
		entries = readdirSync(home, { withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => {
				const path = join(home, entry.name);
				return { name: entry.name, path, size: sizeOf(path), mtimeMs: mtimeOf(path) };
			});
	} catch (err) {
		report.errors.push(`profiles scan: ${errorMessage(err)}`);
		return;
	}

	const timestamped: Array<{ name: string; path: string; size: number; key: number; mtimeMs: number }> = [];
	for (const entry of entries) {
		const kind = classifyProfileBackup(entry.name);
		if (kind === "manual") {
			report.namedBackupsKept += 1;
			continue;
		}
		if (kind !== "timestamped") continue;
		timestamped.push({
			name: entry.name,
			path: entry.path,
			size: entry.size,
			key: backupSortKey(entry.name, entry.mtimeMs),
			mtimeMs: entry.mtimeMs,
		});
	}

	timestamped.sort((a, b) => b.key - a.key || b.mtimeMs - a.mtimeMs);
	const keep = Math.max(0, Math.floor(policy.keepTimestampedProfileBackups));
	for (const entry of timestamped.slice(keep)) {
		if (dryRun) {
			report.profileBackupsPruned += 1;
			report.reclaimedBytes += entry.size;
			continue;
		}
		try {
			unlinkSync(entry.path);
			report.profileBackupsPruned += 1;
			report.reclaimedBytes += entry.size;
		} catch (err) {
			report.errors.push(`profile backup ${entry.name}: ${errorMessage(err)}`);
		}
	}
}

function pruneLocks(
	home: string,
	policy: HousekeepingPolicy,
	nowMs: number,
	dryRun: boolean,
	isPidAlive: (pid: number) => boolean,
	protectedPids: Set<number>,
	report: HousekeepingReport,
): void {
	const locksDir = join(home, "locks");
	for (const name of readdirSafe(locksDir)) {
		if (!name.endsWith(".lock")) continue;
		const path = join(locksDir, name);
		const size = sizeOf(path);

		let lock: { pid?: unknown; time?: unknown } | null = null;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				lock = parsed as { pid?: unknown; time?: unknown };
			}
		} catch {
			lock = null;
		}

		const pid = lock ? parsePid(lock.pid) : null;
		if (pid !== null && (protectedPids.has(pid) || isPidAlive(pid))) {
			continue;
		}

		const fileTimeMs = mtimeOf(path);
		let lockTimeMs = fileTimeMs;
		if (lock && typeof lock.time === "string") {
			const parsed = Date.parse(lock.time);
			if (Number.isFinite(parsed)) lockTimeMs = parsed;
		}
		// Never sweep a recent lock, even when its PID looks dead: a process may
		// still be starting up or the file may just have been rewritten.
		if (nowMs - lockTimeMs < policy.staleLockMaxAgeMs) continue;

		if (dryRun) {
			report.locksReclaimed += 1;
			report.reclaimedBytes += size;
			continue;
		}
		if (reclaimStaleLock(path)) {
			report.locksReclaimed += 1;
			report.reclaimedBytes += size;
		}
	}
}

function pruneLogsAndRuntime(
	home: string,
	policy: HousekeepingPolicy,
	nowMs: number,
	dryRun: boolean,
	sessions: Map<string, SessionInfo>,
	protectedRunIds: Set<string>,
	crashedRunIds: Set<string>,
	report: HousekeepingReport,
): void {
	const logsDir = join(home, "logs");
	const runtimeDir = join(home, "runtime");

	const logEntries = readdirSafe(logsDir)
		.filter((name) => name.endsWith(".log"))
		.map((name) => {
			const runId = name.slice(0, -4);
			const path = join(logsDir, name);
			return {
				runId,
				path,
				size: sizeOf(path),
				mtimeMs: mtimeOf(path),
			};
		});

	// Only logs whose session record proves a terminal status are candidates.
	// An orphan log cannot be proven inactive, so it is left untouched.
	const candidates = logEntries
		.filter((entry) => {
			if (protectedRunIds.has(entry.runId)) return false;
			const info = sessions.get(entry.runId);
			if (!info) return false;
			const status = typeof info.record.status === "string" ? info.record.status : "";
			if (TERMINAL_STATUSES.has(status)) return true;
			// A declared run that failed the activity check is a crashed run:
			// its log is no longer protected and becomes eligible for retention.
			return crashedRunIds.has(entry.runId);
		})
		.map((entry) => {
			const info = sessions.get(entry.runId);
			return {
				...entry,
				completionMs: info
					? recordCompletionMs(info.record, entry.mtimeMs)
					: entry.mtimeMs,
			};
		});

	const newestFirst = [...candidates].sort((a, b) => b.completionMs - a.completionMs);
	const keepRecent = Math.max(0, Math.floor(policy.keepRecentRuns));
	const protectedRecent = new Set(newestFirst.slice(0, keepRecent).map((entry) => entry.runId));

	const maxAgeMs = policy.maxLogAgeDays * DAY_MS;
	const toPrune = new Set<string>();
	for (const entry of candidates) {
		if (protectedRecent.has(entry.runId)) continue;
		if (nowMs - entry.completionMs > maxAgeMs) toPrune.add(entry.runId);
	}

	let totalBytes = logEntries.reduce((sum, entry) => sum + entry.size, 0);
	for (const entry of candidates) {
		if (toPrune.has(entry.runId)) totalBytes -= entry.size;
	}
	const cap = effectiveLogCap(home, policy);
	if (cap > 0 && totalBytes > cap) {
		const oldestFirst = [...candidates]
			.filter((entry) => !protectedRecent.has(entry.runId) && !toPrune.has(entry.runId))
			.sort((a, b) => a.completionMs - b.completionMs);
		for (const entry of oldestFirst) {
			if (totalBytes <= cap) break;
			toPrune.add(entry.runId);
			totalBytes -= entry.size;
		}
	}

	const prunedRunIds = new Set<string>();
	for (const entry of candidates) {
		if (!toPrune.has(entry.runId)) continue;
		const info = sessions.get(entry.runId);
		prunedRunIds.add(entry.runId);

		let canDelete = true;
		if (info) {
			const existing = typeof info.record.resultSummary === "string" ? info.record.resultSummary.trim() : "";
			if (!existing) {
				try {
					const tail = readFileTail(entry.path, 2048);
					const summary = extractLogTailSummary(tail) || fallbackSummary(info.record);
					if (!dryRun) {
						// Persist the summary BEFORE the raw log is unlinked so a
						// crash between the two steps never loses the run result.
						writeJsonAtomic(info.path, { ...info.record, resultSummary: summary });
						info.record.resultSummary = summary;
					}
					report.summariesPreserved += 1;
				} catch (err) {
					report.errors.push(`summary ${entry.runId}: ${errorMessage(err)}`);
					// Never delete the raw log when the replacement summary could
					// not be persisted: idu_worker_result would lose the result.
					canDelete = false;
				}
			}
		}
		if (!canDelete) continue;

		if (dryRun) {
			report.logsPruned += 1;
			report.reclaimedBytes += entry.size;
			continue;
		}
		try {
			unlinkSync(entry.path);
			report.logsPruned += 1;
			report.reclaimedBytes += entry.size;
		} catch (err) {
			report.errors.push(`log ${entry.runId}: ${errorMessage(err)}`);
		}
	}

	for (const runId of prunedRunIds) {
		for (const suffix of [".pid", ".runner.pid", ".spec.json"]) {
			const path = join(runtimeDir, `${runId}${suffix}`);
			if (!existsSync(path)) continue;
			const size = sizeOf(path);
			if (dryRun) {
				report.runtimeFilesPruned += 1;
				report.reclaimedBytes += size;
				continue;
			}
			try {
				unlinkSync(path);
				report.runtimeFilesPruned += 1;
				report.reclaimedBytes += size;
			} catch (err) {
				report.errors.push(`runtime ${runId}${suffix}: ${errorMessage(err)}`);
			}
		}
	}

	// Sweep any orphaned runtime *.spec.json files from past runs that are not
	// active and older than 60s (spec files are transient daemon startup handoffs
	// and may hold unredacted CLI arguments from older versions).
	const ORPHAN_SPEC_MIN_AGE_MS = 60_000;
	for (const name of readdirSafe(runtimeDir)) {
		const parsed = runtimeRunId(name);
		if (!parsed || parsed.kind !== "spec.json") continue;
		if (protectedRunIds.has(parsed.runId) || prunedRunIds.has(parsed.runId)) continue;
		const specFile = join(runtimeDir, name);
		let mtimeMs = 0;
		let size = 0;
		try {
			const st = statSync(specFile);
			mtimeMs = st.mtimeMs;
			size = st.size;
		} catch {
			continue;
		}
		if (nowMs - mtimeMs < ORPHAN_SPEC_MIN_AGE_MS) continue;
		if (dryRun) {
			report.runtimeFilesPruned += 1;
			report.reclaimedBytes += size;
			continue;
		}
		try {
			unlinkSync(specFile);
			report.runtimeFilesPruned += 1;
			report.reclaimedBytes += size;
		} catch (err) {
			report.errors.push(`runtime ${name}: ${errorMessage(err)}`);
		}
	}
}

export type JsonlRecord = Record<string, unknown>;

export interface JsonlCompactionContext {
	nowMs: number;
	maxRecordAgeMs: number;
}

export interface CompactJsonlOptions {
	filePath: string;
	shouldKeep: (record: JsonlRecord, context: JsonlCompactionContext) => boolean;
	/**
	 * Identity of a record for last-wins replay. Defaults to `claimId` then
	 * `sessionId`, the append-only registry keys. Records without a key are
	 * never collapsed.
	 */
	keyOf?: (record: JsonlRecord) => string | null;
	/** Compact only when the file is larger than this. 0 forces compaction. */
	maxBytes?: number;
	nowMs?: number;
	maxRecordAgeMs?: number;
	dryRun?: boolean;
	staleLockMaxAgeMs?: number;
}

export interface JsonlCompactionResult {
	compacted: boolean;
	elected: boolean;
	keptRecords: number;
	droppedRecords: number;
	bytesFreed: number;
}

/**
 * Default append-only identity: claims replay by `claimId`, sessions by
 * `sessionId`. Compaction must replay last-wins on this key before filtering,
 * otherwise an older "open" line survives after its "released" line is dropped
 * and the released claim is resurrected in `loadRegistryState`.
 */
function defaultJsonlRecordKey(record: JsonlRecord): string | null {
	if (typeof record.claimId === "string") return `claim:${record.claimId}`;
	if (typeof record.sessionId === "string") return `session:${record.sessionId}`;
	return null;
}

function timestampOf(record: JsonlRecord, keys: string[]): number | null {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string") {
			const parsed = Date.parse(value);
			if (Number.isFinite(parsed)) return parsed;
		}
	}
	return null;
}

/** Default retention predicate for `ecosystem/sessions.jsonl`. */
export function shouldKeepSessionRecord(
	record: JsonlRecord,
	context: JsonlCompactionContext,
): boolean {
	const status = typeof record.status === "string" ? record.status.toLowerCase() : "";
	if (status === "running" || status === "pending" || status === "active") return true;
	const endedAt = timestampOf(record, ["endedAt", "completedAt", "updatedAt", "startedAt", "createdAt"]);
	if (endedAt === null) return true;
	const terminal =
		status === "ended" ||
		status === "closed" ||
		status === "completed" ||
		status === "failed" ||
		status === "timeout";
	if (!terminal) return true;
	return context.nowMs - endedAt <= context.maxRecordAgeMs;
}

/**
 * Default retention predicate for `ecosystem/claims.jsonl`. Unreleased claims
 * are always kept, even when their `expiresAt` elapsed: dropping one could
 * release a resource another live process still believes it owns.
 */
export function shouldKeepClaimRecord(record: JsonlRecord): boolean {
	const status = typeof record.status === "string" ? record.status.toLowerCase() : "";
	if (status === "released") return false;
	if (record.released === true) return false;
	if (typeof record.releasedAt === "string" && record.releasedAt.trim().length > 0) {
		return false;
	}
	return true;
}

function writeTextAtomic(filePath: string, text: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.${randomUUID()}.tmp`;
	writeFileSync(tmpPath, text, "utf8");
	let retries = 5;
	while (retries > 0) {
		try {
			renameSync(tmpPath, filePath);
			return;
		} catch (err) {
			retries -= 1;
			if (retries === 0) {
				// Last resort for a Windows reader holding the target open.
				try {
					unlinkSync(filePath);
				} catch {
					/* already gone */
				}
				renameSync(tmpPath, filePath);
				return;
			}
			const start = Date.now();
			while (Date.now() - start < 10) {
				/* brief spin, the handle is usually released in microseconds */
			}
			void err;
		}
	}
}

function acquireCompactionLock(
	lockPath: string,
	nowMs: number,
	staleLockMaxAgeMs: number,
): number | null {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			return openSync(lockPath, "wx");
		} catch (err) {
			if (errorCode(err) !== "EEXIST") return null;
			if (attempt === 1) return null;
			const age = nowMs - mtimeOf(lockPath);
			if (age <= staleLockMaxAgeMs) return null;
			if (!reclaimStaleLock(lockPath)) return null;
		}
	}
	return null;
}

/**
 * Atomically compacts a JSONL file: kept lines are written to a temp file in
 * the same directory and renamed over the original, under an elected `wx`
 * lock. Unparseable lines are preserved verbatim rather than discarded.
 */
export function compactJsonlFile(options: CompactJsonlOptions): JsonlCompactionResult;
export function compactJsonlFile(
	filePath: string,
	options: Omit<CompactJsonlOptions, "filePath">,
): JsonlCompactionResult;
export function compactJsonlFile(
	filePathOrOptions: string | CompactJsonlOptions,
	maybeOptions?: Omit<CompactJsonlOptions, "filePath">,
): JsonlCompactionResult {
	const options: CompactJsonlOptions =
		typeof filePathOrOptions === "string"
			? { ...(maybeOptions as CompactJsonlOptions), filePath: filePathOrOptions }
			: filePathOrOptions;
	const empty: JsonlCompactionResult = {
		compacted: false,
		elected: false,
		keptRecords: 0,
		droppedRecords: 0,
		bytesFreed: 0,
	};
	const filePath = options.filePath;
	if (!existsSync(filePath)) return empty;

	const originalBytes = sizeOf(filePath);
	const maxBytes = options.maxBytes ?? DEFAULT_RETENTION_POLICY.jsonlMaxBytes;
	if (maxBytes > 0 && originalBytes <= maxBytes) return empty;

	const nowMs = options.nowMs ?? Date.now();
	const context: JsonlCompactionContext = {
		nowMs,
		maxRecordAgeMs: options.maxRecordAgeMs ?? DEFAULT_RETENTION_POLICY.maxLogAgeDays * DAY_MS,
	};

	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return empty;
	}

	const trailingNewline = raw.endsWith("\n");
	// Replay last-wins on the record identity BEFORE filtering. A claim log can
	// hold `open` then `released` lines for the same claimId; filtering line by
	// line would drop `released` and keep `open`, resurrecting the claim after
	// compaction. Unparseable/unique lines are preserved verbatim.
	const replay = new Map<string, { line: string; record: JsonlRecord | null }>();
	let uniqueSeq = 0;
	for (const line of raw.split(/\r?\n/)) {
		if (line.trim().length === 0) continue;
		let record: JsonlRecord | null = null;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				record = parsed as JsonlRecord;
			}
		} catch {
			record = null;
		}
		if (record === null) {
			replay.set(`\u0000raw:${uniqueSeq++}`, { line, record: null });
			continue;
		}
		const key = options.keyOf
			? options.keyOf(record)
			: defaultJsonlRecordKey(record);
		replay.set(key ?? `\u0000seq:${uniqueSeq++}`, { line, record });
	}

	const keptLines: string[] = [];
	let droppedRecords = 0;
	for (const entry of replay.values()) {
		if (entry.record === null || options.shouldKeep(entry.record, context)) {
			keptLines.push(entry.line);
		} else {
			droppedRecords += 1;
		}
	}

	if (droppedRecords === 0) return empty;

	const output = keptLines.length > 0 ? `${keptLines.join("\n")}${trailingNewline ? "\n" : ""}` : "";
	const bytesFreed = Math.max(0, originalBytes - Buffer.byteLength(output, "utf8"));
	const result: JsonlCompactionResult = {
		compacted: true,
		elected: options.dryRun === true,
		keptRecords: keptLines.length,
		droppedRecords,
		bytesFreed,
	};

	if (options.dryRun) return result;

	const lockPath = `${filePath}.compact.lock`;
	const fd = acquireCompactionLock(
		lockPath,
		nowMs,
		options.staleLockMaxAgeMs ?? DEFAULT_RETENTION_POLICY.staleLockMaxAgeMs,
	);
	if (fd === null) return { ...empty, keptRecords: keptLines.length, droppedRecords };

	try {
		try {
			writeFileSync(fd, JSON.stringify({ pid: process.pid, time: new Date(nowMs).toISOString() }), "utf8");
		} finally {
			closeSync(fd);
		}
		writeTextAtomic(filePath, output);
		return { ...result, elected: true };
	} finally {
		try {
			unlinkSync(lockPath);
		} catch {
			/* best effort */
		}
	}
}

/**
 * Runs one housekeeping pass. `auto` defaults to a dry run until this machine
 * has applied once, so the first invocation is always an explicit preview.
 */
export async function runHousekeeping(
	options: HousekeepingOptions = {},
): Promise<HousekeepingReport> {
	const home = resolveHome(options.iduHome);
	const nowFn = options.now ?? Date.now;
	const nowMs = nowFn();
	// Policy overrides may be supplied directly or under `policy`. The nested
	// form wins when both are present.
	const policy = resolvePolicy(home, {
		...numericPolicy(options),
		...numericPolicy(options.policy),
	});
	const isPidAlive = makePidChecker(options);

	const state = readJsonFile<HousekeepingState>(getHousekeepingStatePath(home));
	const requested: HousekeepingMode = options.mode ?? "auto";
	const mode: EffectiveHousekeepingMode =
		requested === "apply"
			? "apply"
			: requested === "dry-run"
				? "dry-run"
				: state?.hasAppliedOnce === true
					? "apply"
					: "dry-run";
	const dryRun = mode === "dry-run";

	const report: HousekeepingReport = {
		mode,
		iduHome: home,
		reclaimedBytes: 0,
		logsPruned: 0,
		summariesPreserved: 0,
		runtimeFilesPruned: 0,
		locksReclaimed: 0,
		profileBackupsPruned: 0,
		namedBackupsKept: 0,
		jsonlCompacted: 0,
		skippedActive: 0,
		errors: [],
	};

	const sessions = loadSessions(home, report);
	const protectedRunIds = new Set<string>();
	const crashedRunIds = new Set<string>();
	const protectedPids = new Set<number>();
	const graceMs = options.maxRunningGraceMs ?? RUNNING_GRACE_MS;

	for (const [runId, info] of sessions) {
		const status = typeof info.record.status === "string" ? info.record.status : "";
		// Terminal/ended runs are never active: a live PID at their old number
		// is a recycled PID and must not protect logs, runtime files or locks.
		if (status !== "running" && status !== "pending") continue;
		const { active, alivePids } = declaredRunIsActive(
			info.record,
			runId,
			home,
			nowMs,
			isPidAlive,
			graceMs,
		);
		if (active) {
			protectedRunIds.add(runId);
			for (const pid of alivePids) protectedPids.add(pid);
		} else {
			// Declared but not active: a crashed/stale run. Its log becomes
			// eligible for retention instead of inflating `skippedActive`.
			crashedRunIds.add(runId);
		}
	}

	// A live runtime pid file protects a run even when its session record is
	// missing or was never written. A run already known to be terminal is
	// exempt: the pid file is stale and its PID may have been recycled.
	const runtimeDir = join(home, "runtime");
	for (const name of readdirSafe(runtimeDir)) {
		const parsed = runtimeRunId(name);
		if (!parsed) continue;
		if (parsed.kind !== "pid" && parsed.kind !== "runner.pid") continue;
		const session = sessions.get(parsed.runId);
		const sessionStatus =
			session && typeof session.record.status === "string" ? session.record.status : "";
		if (TERMINAL_STATUSES.has(sessionStatus)) continue;
		let pid: number | null = null;
		try {
			pid = parsePid(Number(readFileSync(join(runtimeDir, name), "utf8").trim()));
		} catch {
			pid = null;
		}
		if (pid !== null && isPidAlive(pid)) {
			protectedRunIds.add(parsed.runId);
			protectedPids.add(pid);
		}
	}

	report.skippedActive = protectedRunIds.size;

	try {
		withHomeLock(() => pruneLocks(home, policy, nowMs, dryRun, isPidAlive, protectedPids, report), home);
	} catch (err) {
		report.errors.push(`locks: ${errorMessage(err)}`);
	}
	pruneProfileBackups(home, policy, dryRun, report);
	pruneLogsAndRuntime(
		home,
		policy,
		nowMs,
		dryRun,
		sessions,
		protectedRunIds,
		crashedRunIds,
		report,
	);

	const ecosystemDir = join(home, "ecosystem");
	const sessionsLog = join(ecosystemDir, "sessions.jsonl");
	const claimsLog = join(ecosystemDir, "claims.jsonl");
	const jsonlTargets: Array<{ filePath: string; shouldKeep: CompactJsonlOptions["shouldKeep"] }> = [
		{ filePath: sessionsLog, shouldKeep: shouldKeepSessionRecord },
		{ filePath: claimsLog, shouldKeep: (record) => shouldKeepClaimRecord(record) },
	];
	const oversized = jsonlTargets.filter(
		(file) => existsSync(file.filePath) && sizeOf(file.filePath) > policy.jsonlMaxBytes,
	);

	if (oversized.length > 0) {
		try {
			if (dryRun) {
				// Preview only: replay-and-filter in memory so the reported bytes
				// are accurate and neither JSONL file is rewritten.
				for (const file of oversized) {
					const result = compactJsonlFile({
						filePath: file.filePath,
						shouldKeep: file.shouldKeep,
						maxBytes: policy.jsonlMaxBytes,
						nowMs,
						maxRecordAgeMs: policy.maxLogAgeDays * DAY_MS,
						dryRun: true,
						staleLockMaxAgeMs: policy.staleLockMaxAgeMs,
					});
					if (result.compacted) {
						report.jsonlCompacted += 1;
						report.reclaimedBytes += result.bytesFreed;
					}
				}
			} else {
				// The canonical registry compactor replays last-wins per key and
				// holds the single-writer lock, so a released claim can never be
				// resurrected by dropping only its `releasedAt` line.
				const before = new Map(
					oversized.map((file) => [file.filePath, sizeOf(file.filePath)]),
				);
				const result = compactRegistry({ iduHome: home, now: nowFn });
				if (result.reason !== "locked") {
					for (const file of oversized) {
						const previous = before.get(file.filePath) ?? 0;
						const next = existsSync(file.filePath) ? sizeOf(file.filePath) : 0;
						if (next < previous) {
							report.jsonlCompacted += 1;
							report.reclaimedBytes += previous - next;
						}
					}
				}
			}
		} catch (err) {
			report.errors.push(`jsonl compaction: ${errorMessage(err)}`);
		}
	}

	if (!dryRun) {
		try {
			mkdirSync(ecosystemDir, { recursive: true });
			writeJsonAtomic(getHousekeepingStatePath(home), {
				schemaVersion: 1,
				lastRunAt: new Date(nowMs).toISOString(),
				hasAppliedOnce: true,
			} satisfies HousekeepingState);
		} catch (err) {
			report.errors.push(`housekeeping state: ${errorMessage(err)}`);
		}
	}

	return report;
}

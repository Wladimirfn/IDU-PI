import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIduHome } from "../config.js";
import { recordDecision } from "../decision-ledger.js";
import type { RunRecord } from "../types.js";
import { withHomeLock } from "../home-lock.js";

export interface CooldownPromotionEntry {
	appliedAt: string;
	fleetName: string;
	runId: string;
	harness: string;
	model?: string;
	backupPath?: string | null;
	previousHarness?: string;
	previousModel?: string;
	rolledBackAt?: string;
	suppressedUntil?: string;
}

export interface CooldownLedgerDocument {
	schemaVersion: 1;
	entries: Record<string, CooldownPromotionEntry>;
}

export interface PromotionRegressionEvaluation {
	cooldownKey: string;
	fleetName: string;
	profileName: string;
	appliedAt: string;
	harness: string;
	model?: string;
	backupPath: string | null;
	backupExists: boolean;
	alreadyRolledBack: boolean;
	preWindow: { total: number; failures: number; failureRate: number; excludedNoise: number };
	postWindow: { total: number; failures: number; failureRate: number; excludedNoise: number };
	deltaFailureRate: number;
	regressed: boolean;
	canRollback: boolean;
	reason: string;
	rollbackCommand?: string;
}

export interface RollbackExecutionResult {
	ok: boolean;
	cooldownKey: string;
	restoredFrom: string | null;
	profilesPath: string;
	suppressedUntil?: string;
	reason: string;
}

const EXCLUDED_NOISE_ERROR_CLASSES = new Set([
	"QUOTA_EXHAUSTED",
	"AUTH_EXPIRED",
	"MODEL_NOT_IN_PLAN",
	"PROVIDER_UNAVAILABLE",
	"HOST_WINDOWS_FS_OR_DEFENDER",
	"SPAWN_BINARY_NOT_FOUND",
	"SPAWN_FAILED",
]);

function isExcludedAliasingOrHostNoise(rec: RunRecord): boolean {
	if (rec.failureOrigin === "provider_or_account" || rec.failureOrigin === "host_os") {
		return true;
	}
	if (rec.errorClass && EXCLUDED_NOISE_ERROR_CLASSES.has(rec.errorClass)) {
		return true;
	}
	return false;
}

function loadSessions(iduHome: string): RunRecord[] {
	const sessionsDir = join(iduHome, "sessions");
	if (!existsSync(sessionsDir)) return [];
	const out: RunRecord[] = [];
	let files: string[] = [];
	try {
		files = readdirSync(sessionsDir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	for (const file of files) {
		try {
			const rec = JSON.parse(readFileSync(join(sessionsDir, file), "utf8")) as RunRecord;
			if (rec && typeof rec.runId === "string" && typeof rec.status === "string") {
				out.push(rec);
			}
		} catch {
			// skip unreadable session
		}
	}
	return out;
}

function getCooldownsPath(iduHome: string, optimizeDir?: string): string {
	return join(optimizeDir ?? join(iduHome, "optimize"), "cooldowns.json");
}

function loadCooldowns(cooldownsPath: string): CooldownLedgerDocument {
	if (!existsSync(cooldownsPath)) return { schemaVersion: 1, entries: {} };
	try {
		const parsed = JSON.parse(readFileSync(cooldownsPath, "utf8")) as Partial<CooldownLedgerDocument>;
		if (parsed && parsed.entries && typeof parsed.entries === "object") {
			return { schemaVersion: 1, entries: { ...parsed.entries } };
		}
	} catch {
		// fall back to empty
	}
	return { schemaVersion: 1, entries: {} };
}

function writeJsonAtomicLocal(filePath: string, data: unknown): void {
	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
	try {
		renameSync(tmp, filePath);
	} catch {
		writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
	}
}

/**
 * Compares pre-promotion vs post-promotion failure rates for every entry in
 * `cooldowns.json`, explicitly excluding `provider_or_account` quota/auth
 * failures and `host_os` (Windows Defender/EPERM) errors so 7-day weekly quota
 * resets never cause false rollbacks.
 */
export function evaluatePromotionRegressions(opts?: {
	iduHome?: string;
	optimizeDir?: string;
	windowDays?: number;
	minPostRuns?: number;
	regressionDeltaThreshold?: number;
	nowMs?: number;
}): PromotionRegressionEvaluation[] {
	const iduHome = opts?.iduHome ?? getIduHome();
	const cooldownsPath = getCooldownsPath(iduHome, opts?.optimizeDir);
	const ledger = loadCooldowns(cooldownsPath);
	const sessions = loadSessions(iduHome);
	const windowMs = (opts?.windowDays ?? 10) * 24 * 60 * 60 * 1000;
	const minPostRuns = Math.max(1, opts?.minPostRuns ?? 3);
	const deltaThreshold = opts?.regressionDeltaThreshold ?? 0.2;
	const nowMs = opts?.nowMs ?? Date.now();

	const results: PromotionRegressionEvaluation[] = [];

	for (const [cooldownKey, entry] of Object.entries(ledger.entries)) {
		const parts = cooldownKey.split("::");
		const fleetName = entry.fleetName || parts[0] || "default";
		const profileName = parts[1] || cooldownKey;
		const appliedMs = new Date(entry.appliedAt).getTime();
		if (!Number.isFinite(appliedMs)) continue;

		const pre = { total: 0, failures: 0, excludedNoise: 0 };
		const post = { total: 0, failures: 0, excludedNoise: 0 };

		for (const rec of sessions) {
			if (rec.request?.profile !== profileName) continue;
			if (rec.status === "running" || rec.status === "pending") continue;
			const tsStr = rec.completedAt || rec.startedAt;
			const tsMs = tsStr ? new Date(tsStr).getTime() : NaN;
			if (!Number.isFinite(tsMs)) continue;

			const inPre = tsMs >= appliedMs - windowMs && tsMs < appliedMs;
			const inPost = tsMs >= appliedMs && tsMs <= Math.min(nowMs, appliedMs + windowMs);
			if (!inPre && !inPost) continue;

			const bucket = inPre ? pre : post;
			if (rec.status !== "completed" && isExcludedAliasingOrHostNoise(rec)) {
				bucket.excludedNoise += 1;
				continue;
			}
			bucket.total += 1;
			if (rec.status !== "completed") {
				bucket.failures += 1;
			}
		}

		const preRate = pre.total > 0 ? pre.failures / pre.total : 0;
		const postRate = post.total > 0 ? post.failures / post.total : 0;
		const delta = postRate - preRate;
		const backupPath = entry.backupPath ?? null;
		const backupExists = Boolean(backupPath && existsSync(backupPath));
		const alreadyRolledBack = Boolean(entry.rolledBackAt);

		const regressed =
			!alreadyRolledBack &&
			post.total >= minPostRuns &&
			delta >= deltaThreshold &&
			post.failures > 0;
		const canRollback = regressed && backupExists;

		let reason: string;
		if (alreadyRolledBack) {
			reason = `Already rolled back at ${entry.rolledBackAt}.`;
		} else if (post.total < minPostRuns) {
			reason = `Insufficient clean post-promotion runs (${post.total}/${minPostRuns}; excluded ${post.excludedNoise} provider/host noise runs).`;
		} else if (!regressed) {
			reason = `No quality regression (pre=${(preRate * 100).toFixed(1)}%, post=${(postRate * 100).toFixed(1)}%, excluded=${post.excludedNoise}).`;
		} else if (!backupExists) {
			reason = `Regression detected (+${(delta * 100).toFixed(1)}%), but backupPath is missing or pruned by housekeeping.`;
		} else {
			reason = `Quality regression detected: failure rate rose from ${(preRate * 100).toFixed(1)}% to ${(postRate * 100).toFixed(1)}% over ${post.total} clean runs.`;
		}

		results.push({
			cooldownKey,
			fleetName,
			profileName,
			appliedAt: entry.appliedAt,
			harness: entry.harness,
			model: entry.model,
			backupPath,
			backupExists,
			alreadyRolledBack,
			preWindow: { ...pre, failureRate: preRate },
			postWindow: { ...post, failureRate: postRate },
			deltaFailureRate: delta,
			regressed,
			canRollback,
			reason,
			...(canRollback ? { rollbackCommand: `idu-pi remediations rollback ${cooldownKey}` } : {}),
		});
	}

	return results;
}

/**
 * Verified 1-command rollback: checks `backupPath` exists on disk, restores it,
 * marks a 14-day anti-ping-pong suppression in `cooldowns.json`, and records the
 * event in `decisions.jsonl` (isolated to `iduHome`).
 */
export function executeVerifiedRollback(opts: {
	cooldownKey: string;
	profilesPath?: string;
	iduHome?: string;
	optimizeDir?: string;
	suppressionDays?: number;
	nowMs?: number;
}): RollbackExecutionResult {
	return withHomeLock(() => {
		const iduHome = opts.iduHome ?? getIduHome();
		const profilesPath = opts.profilesPath ?? join(iduHome, "profiles.json");
		const cooldownsPath = getCooldownsPath(iduHome, opts.optimizeDir);
		const ledger = loadCooldowns(cooldownsPath);
		const entry = ledger.entries[opts.cooldownKey];

		if (!entry) {
			return {
				ok: false,
				cooldownKey: opts.cooldownKey,
				restoredFrom: null,
				profilesPath,
				reason: `No promotion entry found for "${opts.cooldownKey}" in ${cooldownsPath}.`,
			};
		}

		if (!entry.backupPath || !existsSync(entry.backupPath)) {
			return {
				ok: false,
				cooldownKey: opts.cooldownKey,
				restoredFrom: entry.backupPath ?? null,
				profilesPath,
				reason: `Refusing rollback: backupPath "${entry.backupPath ?? "none"}" does not exist on disk (may have been pruned by housekeeping).`,
			};
		}

		const nowMs = opts.nowMs ?? Date.now();
		const suppressionDays = Math.max(7, opts.suppressionDays ?? 14);
		const suppressedUntil = new Date(nowMs + suppressionDays * 24 * 60 * 60 * 1000).toISOString();

		copyFileSync(entry.backupPath, profilesPath);

		entry.rolledBackAt = new Date(nowMs).toISOString();
		entry.suppressedUntil = suppressedUntil;
		ledger.entries[opts.cooldownKey] = entry;
		writeJsonAtomicLocal(cooldownsPath, ledger);

		const prevIduHome = process.env.IDU_HOME;
		process.env.IDU_HOME = iduHome;
		try {
			recordDecision({
				projectId: "optimizer-rollback",
				decision: "optimizer_promotion_rolled_back",
				decidedBy: "remediations-rollback",
				targetKind: "profile",
				targetId: opts.cooldownKey,
				rationale: `Restored ${profilesPath} from ${entry.backupPath}; re-promotion suppressed until ${suppressedUntil}.`,
			});
		} finally {
			if (prevIduHome === undefined) delete process.env.IDU_HOME;
			else process.env.IDU_HOME = prevIduHome;
		}

		return {
			ok: true,
			cooldownKey: opts.cooldownKey,
			restoredFrom: entry.backupPath,
			profilesPath,
			suppressedUntil,
			reason: `Rolled back ${opts.cooldownKey} from ${entry.backupPath} and suppressed re-promotion until ${suppressedUntil}.`,
		};
	}, opts.iduHome);
}

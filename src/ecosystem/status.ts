import { userInfo } from "node:os";

import { createNativeOsAdapter } from "./adapters/index.js";
import { isProtectedProcess } from "./denylist.js";
import { evaluateLeaseLiveness, normalizeExePath, sameProcess } from "./identity.js";
import { getHardwareProfile, getLiveSnapshot } from "./probe.js";
import {
	createPiLensInstanceProvider,
	discoverHarnessExecutables,
	KNOWN_ECOSYSTEM_SERVICES,
	matchKnownEcosystemService,
	normalizeExecutableName,
	resolveHarnessForProcess,
	type ExternalClaimProvider,
	type HarnessExecutableDiscoveryOptions,
	type HarnessExecutableMap,
	type KnownEcosystemService,
} from "./providers.js";
import { DEFAULT_SESSION_TTL_MS, loadRegistryState } from "./registry.js";
import type {
	EcosystemClaimRecord,
	EcosystemSessionRecord,
	ExternalClaimEntry,
	HardwareProfile,
	LeaseLivenessStatus,
	LiveProcessInfo,
	LiveSnapshot,
	ListeningPortInfo,
	OsAdapter,
	ProcessIdentity,
	SupportedPlatform,
} from "./types.js";

/**
 * Versioned classifier contract. The category order below is the strict
 * precedence: a process is classified by the first tier that matches.
 */
export const STATUS_CLASSIFIER_VERSION = 1;

export type ProcessCategory =
	| "protected"
	| "owned-live"
	| "owned-residual"
	| "ecosystem-service"
	| "unclaimed-agent"
	| "user-active-heavy"
	| "suspicious-anomaly"
	| "third-party";

export const PROCESS_CATEGORY_ORDER: readonly ProcessCategory[] = [
	"protected",
	"owned-live",
	"owned-residual",
	"ecosystem-service",
	"unclaimed-agent",
	"user-active-heavy",
	"suspicious-anomaly",
	"third-party",
];

export interface ClassificationThresholds {
	heavyRamBytes: number;
	heavyCpuPct: number;
	suspiciousRamBytes: number;
	suspiciousCpuPct: number;
}

export const DEFAULT_CLASSIFICATION_THRESHOLDS: ClassificationThresholds = {
	heavyRamBytes: 2 * 1024 ** 3,
	heavyCpuPct: 50,
	suspiciousRamBytes: 1024 ** 3,
	suspiciousCpuPct: 20,
};

/**
 * Foreground applications whose purpose is to consume most of the machine.
 * They are recognized by executable name, and only with a visible window, so
 * a headless helper with the same name never wins priority.
 */
export const HEAVY_APPLICATION_CATALOG_VERSION = 1;
export const HEAVY_APPLICATION_EXECUTABLES: readonly string[] = [
	"obs",
	"obs64",
	"devenv",
	"idea64",
	"studio64",
	"pycharm64",
	"webstorm64",
	"rider64",
	"code",
	"unity",
	"unrealeditor",
	"ue4editor",
	"resolve",
	"premiere",
	"afterfx",
	"photoshop",
	"cs2",
	"valorant",
	"fortniteclient-win64-shipping",
	"gta5",
	"leagueclient",
	"dota2",
	"cyberpunk2077",
	"eldenring",
];

export interface ClaimEvaluation {
	claim: EcosystemClaimRecord;
	session: EcosystemSessionRecord | null;
	liveness: LeaseLivenessStatus;
	isResidual: boolean;
	reason: string;
}

export interface ClassificationContext {
	platform: SupportedPlatform;
	currentBootId: string;
	currentUser: string | null;
	/** Absolute epoch milliseconds; defaults to Date.now(). */
	nowMs?: number;
	callerTreePids?: Iterable<number>;
	sessions?: ReadonlyMap<string, EcosystemSessionRecord>;
	claims?: readonly EcosystemClaimRecord[];
	observedIdentities?: ReadonlyMap<number, ProcessIdentity | null>;
	externalClaims?: readonly ExternalClaimEntry[];
	harnessExecutables?: HarnessExecutableMap;
	listeningPorts?: readonly ListeningPortInfo[];
	processTable?: ReadonlyMap<number, LiveProcessInfo>;
	serviceCatalog?: readonly KnownEcosystemService[];
	thresholds?: Partial<ClassificationThresholds>;
}

export interface ClassifiedProcess extends LiveProcessInfo {
	category: ProcessCategory;
	reason: string;
	isResidual: boolean;
	liveness?: LeaseLivenessStatus;
	claimId?: string;
	sessionId?: string;
	service?: string;
	serviceEvidence?: string;
	externalProvider?: string;
	harness?: string;
}

function heartbeatTtl(claim: EcosystemClaimRecord, session: EcosystemSessionRecord | null): number {
	const ttl = session?.ttlMs ?? claim.ttlMs ?? DEFAULT_SESSION_TTL_MS;
	return Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_SESSION_TTL_MS;
}

function isHeartbeatStale(
	claim: EcosystemClaimRecord,
	session: EcosystemSessionRecord | null,
	nowMs: number,
): boolean {
	const lastBeat = Date.parse(session?.lastHeartbeatAt ?? claim.createdAt);
	if (!Number.isFinite(lastBeat)) return false;
	return nowMs - lastBeat > heartbeatTtl(claim, session);
}

function aliveEvaluation(
	stale: boolean,
	reasonWhenFresh: string,
	reasonWhenStale: string,
): Pick<ClaimEvaluation, "liveness" | "isResidual" | "reason"> {
	return {
		liveness: stale ? "alive-stale-heartbeat" : "alive",
		isResidual: false,
		reason: stale ? reasonWhenStale : reasonWhenFresh,
	};
}

/**
 * Evaluates one registry claim against observed OS evidence. A heartbeat that
 * expired during sleep or heavy load is reported as `alive-stale-heartbeat`
 * with `isResidual: false`, never as a residual: only a confirmed identity
 * mismatch or absence may release ownership.
 */
export function evaluateEcosystemClaim(
	claim: EcosystemClaimRecord,
	context: ClassificationContext,
): ClaimEvaluation | null {
	if (claim.releasedAt) return null;
	const identity = claim.identity;
	if (!identity || !Number.isInteger(identity.pid) || identity.pid <= 0) return null;

	const session = context.sessions?.get(claim.sessionId) ?? null;
	if (session?.endedAt) {
		return {
			claim,
			session,
			liveness: "dead",
			isResidual: true,
			reason: "Owning session ended without releasing its claim",
		};
	}

	const nowMs = context.nowMs ?? Date.now();
	const stale = isHeartbeatStale(claim, session, nowMs);
	const observedIdentities = context.observedIdentities;
	const observedKnown = observedIdentities?.has(identity.pid) ?? false;
	const observed = observedKnown ? (observedIdentities?.get(identity.pid) ?? null) : null;
	const live = context.processTable?.get(identity.pid) ?? null;
	const partialIdentity = !identity.startTime || !identity.exePath;

	if (observed) {
		if (partialIdentity) {
			return {
				claim,
				session,
				...aliveEvaluation(
					stale,
					"Claimed PID is alive; identity comparison skipped because the claim lacks a full identity",
					"Claimed PID is alive after an expired heartbeat; identity comparison skipped because the claim lacks a full identity",
				),
			};
		}
		const evaluation = evaluateLeaseLiveness({
			claimed: identity,
			observed,
			currentBootId: context.currentBootId,
			lastHeartbeatAt: session?.lastHeartbeatAt ?? claim.createdAt,
			nowMs,
			ttlMs: heartbeatTtl(claim, session),
			platform: context.platform,
		});
		return {
			claim,
			session,
			liveness: evaluation.status,
			isResidual: evaluation.isResidual,
			reason: evaluation.reason,
		};
	}

	if (observedKnown) {
		// Inspection completed and found no identity. A process still present in
		// the listing keeps its claim: absence of identity proof is not proof of death.
		if (live) {
			return {
				claim,
				session,
				...aliveEvaluation(
					stale,
					"Claimed PID is still present in the process table",
					"Claimed PID is still present after an expired heartbeat (possible sleep or heavy load)",
				),
			};
		}
		return {
			claim,
			session,
			liveness: "dead",
			isResidual: true,
			reason: "Claimed PID is no longer present in the process table",
		};
	}

	// No inspection was attempted. Fall back to the live listing when present.
	if (live) {
		if (partialIdentity) {
			return {
				claim,
				session,
				...aliveEvaluation(
					stale,
					"Claimed PID is present in the live listing",
					"Claimed PID is present after an expired heartbeat (possible sleep or heavy load)",
				),
			};
		}
		const observedFromLive: ProcessIdentity = {
			bootId: live.bootId,
			pid: live.pid,
			startTime: live.startTime,
			exePath: live.exePath,
		};
		const evaluation = evaluateLeaseLiveness({
			claimed: identity,
			observed: observedFromLive,
			currentBootId: context.currentBootId,
			lastHeartbeatAt: session?.lastHeartbeatAt ?? claim.createdAt,
			nowMs,
			ttlMs: heartbeatTtl(claim, session),
			platform: context.platform,
		});
		return {
			claim,
			session,
			liveness: evaluation.status,
			isResidual: evaluation.isResidual,
			reason: evaluation.reason,
		};
	}

	return {
		claim,
		session,
		liveness: "dead",
		isResidual: true,
		reason: "Claimed PID is no longer present on the machine",
	};
}

/**
 * Liveness results that prove the claim belongs to a different, already-dead
 * incarnation of the PID. Such a claim is never evidence about the live
 * process currently holding that PID: attaching it would turn an innocent
 * process into a default-scope reap target.
 */
const PID_REUSE_LIVENESS: ReadonlySet<LeaseLivenessStatus> = new Set([
	"pid-reused",
	"previous-boot",
	"exe-mismatch",
]);

function liveIdentityOf(proc: LiveProcessInfo): ProcessIdentity {
	return {
		bootId: proc.bootId,
		pid: proc.pid,
		startTime: proc.startTime,
		exePath: proc.exePath,
	};
}

/**
 * A residual claim may describe the live process at its PID only when the full
 * captured identity matches it. A claim without a complete identity cannot be
 * compared, so it keeps the historical benefit of the doubt.
 */
function residualClaimBelongsToProcess(
	claim: EcosystemClaimRecord,
	proc: LiveProcessInfo,
	context: ClassificationContext,
): boolean {
	const identity = claim.identity;
	if (!identity || !identity.startTime || !identity.exePath) return true;
	// The identity inspection is authoritative when it produced a result; the
	// live listing is the fallback for platforms that cannot inspect a PID.
	const observed = context.observedIdentities?.get(proc.pid) ?? null;
	return sameProcess(
		identity,
		observed ?? liveIdentityOf(proc),
		context.platform,
	);
}

function claimEvaluationsForProcess(
	proc: LiveProcessInfo,
	context: ClassificationContext,
): ClaimEvaluation[] {
	const evaluations: ClaimEvaluation[] = [];
	for (const claim of context.claims ?? []) {
		if (claim.identity?.pid !== proc.pid) continue;
		const evaluation = evaluateEcosystemClaim(claim, context);
		if (!evaluation) continue;
		if (evaluation.isResidual) {
			// Never bind a dead incarnation's claim to the process that recycled
			// its PID. The claim stays visible through `snapshot.residualClaims`
			// and the live process falls through to normal classification.
			if (PID_REUSE_LIVENESS.has(evaluation.liveness)) continue;
			if (!residualClaimBelongsToProcess(claim, proc, context)) continue;
		}
		evaluations.push(evaluation);
	}
	return evaluations;
}

function portsForProcess(
	pid: number,
	ports: readonly ListeningPortInfo[] | undefined,
): ListeningPortInfo[] {
	if (!ports || ports.length === 0) return [];
	return ports.filter((port) => port.pid === pid);
}

function externalClaimMatchesProcess(
	claim: ExternalClaimEntry,
	proc: LiveProcessInfo,
	ports: readonly ListeningPortInfo[],
	platform: SupportedPlatform,
): boolean {
	if (claim.pid === proc.pid) return true;
	if (claim.identity?.pid === proc.pid) {
		if (!claim.identity.exePath) return true;
		return (
			normalizeExePath(claim.identity.exePath, platform) ===
			normalizeExePath(proc.exePath, platform)
		);
	}
	if (claim.port !== undefined && ports.some((port) => port.port === claim.port)) {
		return true;
	}
	return false;
}

function resolveHarnessAncestor(
	proc: LiveProcessInfo,
	context: ClassificationContext,
	map: HarnessExecutableMap,
): { harness: string; ancestorPid: number } | null {
	const table = context.processTable;
	if (!table || proc.ppid <= 0) return null;
	const visited = new Set<number>([proc.pid]);
	let currentPid = proc.ppid;
	while (currentPid > 0 && !visited.has(currentPid)) {
		visited.add(currentPid);
		const parent = table.get(currentPid);
		if (!parent) break;
		const harness = resolveHarnessForProcess(parent, map);
		if (harness) return { harness, ancestorPid: parent.pid };
		currentPid = parent.ppid;
	}
	return null;
}

function matchesExecutableList(proc: LiveProcessInfo, executables: readonly string[]): boolean {
	const keys = new Set(
		[normalizeExecutableName(proc.exePath), normalizeExecutableName(proc.name)].filter(Boolean),
	);
	for (const executable of executables) {
		if (keys.has(normalizeExecutableName(executable))) return true;
	}
	return false;
}

function isUserActiveHeavy(
	proc: LiveProcessInfo,
	thresholds: ClassificationThresholds,
): boolean {
	if (proc.hasWindow !== true) return false;
	if (matchesExecutableList(proc, HEAVY_APPLICATION_EXECUTABLES)) return true;
	if (proc.rssBytes >= thresholds.heavyRamBytes) return true;
	return proc.cpuPct !== null && proc.cpuPct >= thresholds.heavyCpuPct;
}

const TEMPORARY_LOCATION_RE = /(?:^|[\\/])(?:temp|tmp|downloads)(?:[\\/]|$)/i;

function isSuspiciousAnomaly(
	proc: LiveProcessInfo,
	thresholds: ClassificationThresholds,
): boolean {
	if (proc.hasWindow !== false) return false;
	if (!proc.exePath || !TEMPORARY_LOCATION_RE.test(proc.exePath.replace(/\//g, "\\"))) return false;
	if (matchesExecutableList(proc, HEAVY_APPLICATION_EXECUTABLES)) return false;
	const highMemory = proc.rssBytes >= thresholds.suspiciousRamBytes;
	const highCpu = proc.cpuPct !== null && proc.cpuPct >= thresholds.suspiciousCpuPct;
	return highMemory || highCpu;
}

function classifyResult(
	proc: LiveProcessInfo,
	category: ProcessCategory,
	reason: string,
	extra: Partial<ClassifiedProcess> = {},
): ClassifiedProcess {
	return {
		...proc,
		category,
		reason,
		isResidual: extra.isResidual ?? false,
		...extra,
	};
}

/**
 * Strict 8-tier precedence classifier. Every input is pre-collected by the
 * caller, so this function is pure, synchronous, and directly testable.
 */
export function classifyProcess(
	proc: LiveProcessInfo,
	context: ClassificationContext,
): ClassifiedProcess {
	const protection = isProtectedProcess(proc, {
		platform: context.platform,
		currentUser: context.currentUser,
		callerTreePids: context.callerTreePids,
	});
	if (protection.protected) {
		return classifyResult(proc, "protected", protection.reason ?? "Protected process");
	}

	const evaluations = claimEvaluationsForProcess(proc, context);
	const liveClaim = evaluations.find((evaluation) => !evaluation.isResidual);
	if (liveClaim) {
		return classifyResult(proc, "owned-live", liveClaim.reason, {
			isResidual: false,
			liveness: liveClaim.liveness,
			claimId: liveClaim.claim.claimId,
			sessionId: liveClaim.claim.sessionId,
		});
	}
	const residualClaim = evaluations.find((evaluation) => evaluation.isResidual);
	if (residualClaim) {
		return classifyResult(proc, "owned-residual", residualClaim.reason, {
			isResidual: true,
			liveness: residualClaim.liveness,
			claimId: residualClaim.claim.claimId,
			sessionId: residualClaim.claim.sessionId,
		});
	}

	const ports = portsForProcess(proc.pid, context.listeningPorts);
	const service = matchKnownEcosystemService(
		proc,
		ports,
		context.serviceCatalog ?? KNOWN_ECOSYSTEM_SERVICES,
	);
	if (service) {
		return classifyResult(proc, "ecosystem-service", `Known ecosystem service (${service.service})`, {
			service: service.service,
			serviceEvidence: service.evidence,
		});
	}

	const externalClaim = (context.externalClaims ?? []).find((claim) =>
		externalClaimMatchesProcess(claim, proc, ports, context.platform),
	);
	if (externalClaim) {
		return classifyResult(
			proc,
			"ecosystem-service",
			`Externally claimed service (${externalClaim.name} via ${externalClaim.provider})`,
			{ service: externalClaim.name, externalProvider: externalClaim.provider },
		);
	}

	const harnessMap = context.harnessExecutables;
	if (harnessMap) {
		const directHarness = resolveHarnessForProcess(proc, harnessMap);
		if (directHarness) {
			return classifyResult(proc, "unclaimed-agent", `Unclaimed ${directHarness} agent process`, {
				harness: directHarness,
			});
		}
		const ancestor = resolveHarnessAncestor(proc, context, harnessMap);
		if (ancestor) {
			return classifyResult(
				proc,
				"unclaimed-agent",
				`Unclaimed ${ancestor.harness} agent descendant (parent pid ${ancestor.ancestorPid})`,
				{ harness: ancestor.harness },
			);
		}
	}

	const thresholds: ClassificationThresholds = {
		...DEFAULT_CLASSIFICATION_THRESHOLDS,
		...context.thresholds,
	};

	if (isUserActiveHeavy(proc, thresholds)) {
		return classifyResult(
			proc,
			"user-active-heavy",
			"Human foreground application is using significant resources; reclamation yields priority",
		);
	}

	if (isSuspiciousAnomaly(proc, thresholds)) {
		return classifyResult(
			proc,
			"suspicious-anomaly",
			"Advisory only: unknown executable in a temporary or download directory is using significant resources without a window",
		);
	}

	return classifyResult(proc, "third-party", "User-scope process with no claim or known role");
}

// --- Shared machine snapshot -------------------------------------------------

export interface ResidualClaimReport {
	claimId: string;
	sessionId: string;
	pid: number | null;
	purpose: string;
	liveness: LeaseLivenessStatus;
	reason: string;
}

export interface MachineStatusSnapshot {
	schemaVersion: 1;
	classifierVersion: number;
	capturedAt: string;
	platform: SupportedPlatform;
	bootId: string;
	currentUser: string | null;
	hardware: HardwareProfile | null;
	live: LiveSnapshot | null;
	activeSessions: EcosystemSessionRecord[];
	unreleasedClaimsCount: number;
	processes: ClassifiedProcess[];
	listeningPorts: ListeningPortInfo[];
	counts: Record<ProcessCategory, number>;
	residuals: ClassifiedProcess[];
	residualClaims: ResidualClaimReport[];
	flags: {
		userActiveHeavy: ClassifiedProcess[];
		suspiciousAnomalies: ClassifiedProcess[];
	};
	externalClaims: ExternalClaimEntry[];
	warnings: string[];
}

export interface BuildMachineStatusSnapshotOptions {
	iduHome?: string;
	adapter?: OsAdapter;
	fresh?: boolean;
	now?: number | (() => number);
	providers?: ExternalClaimProvider[];
	harnessExecutables?: HarnessExecutableMap;
	harnessDiscovery?: HarnessExecutableDiscoveryOptions;
	serviceCatalog?: readonly KnownEcosystemService[];
	thresholds?: Partial<ClassificationThresholds>;
	currentUser?: string | null;
	callerPid?: number;
	/** When false the snapshot omits the process array but still counts tiers. */
	includeProcesses?: boolean;
	/** Test/embedding override for `~/.pi-lens/instances.json`. */
	piLensInstancesPath?: string;
}

const PROCESS_PROBE_TIMEOUT_MS = 2_000;

function resolveClock(now: number | (() => number) | undefined): () => number {
	if (typeof now === "function") return now;
	return () => now ?? Date.now();
}

function currentOsUser(): string | null {
	try {
		return userInfo().username || null;
	} catch {
		return process.env.USERNAME || process.env.USER || null;
	}
}

function isSessionActive(session: EcosystemSessionRecord, nowMs: number): boolean {
	if (session.endedAt) return false;
	const lastBeat = Date.parse(session.lastHeartbeatAt);
	const ttl = Number.isFinite(session.ttlMs) && session.ttlMs > 0 ? session.ttlMs : DEFAULT_SESSION_TTL_MS;
	if (!Number.isFinite(lastBeat)) return false;
	return nowMs - lastBeat <= ttl;
}

function withTimeout<T>(promise: Promise<T>, fallback: T, timeoutMs: number): Promise<T> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve(fallback);
		}, timeoutMs);
		timer.unref?.();
		promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			() => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(fallback);
			},
		);
	});
}

/**
 * Returns the caller's pid, every ancestor, and every descendant. The caller's
 * own process tree is protected as tier 1: reclamation must never kill the
 * process asking the question.
 */
export function collectProcessTreePids(
	processes: readonly LiveProcessInfo[],
	rootPid: number,
): Set<number> {
	const result = new Set<number>();
	if (!Number.isInteger(rootPid) || rootPid <= 0) return result;
	const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
	if (!byPid.has(rootPid)) {
		result.add(rootPid);
		return result;
	}

	result.add(rootPid);
	let current = byPid.get(rootPid);
	while (current && current.ppid > 0 && !result.has(current.ppid)) {
		// Only walk ancestors the listing actually contains. An unknown parent
		// pid (1, or an exited process) is not part of the caller's tree.
		const parent = byPid.get(current.ppid);
		if (!parent) break;
		result.add(parent.pid);
		current = parent;
	}

	for (const proc of processes) {
		if (result.has(proc.pid)) continue;
		const visited = new Set<number>();
		let parentPid = proc.ppid;
		while (parentPid > 0 && !visited.has(parentPid)) {
			if (parentPid === rootPid) {
				result.add(proc.pid);
				break;
			}
			visited.add(parentPid);
			parentPid = byPid.get(parentPid)?.ppid ?? 0;
		}
	}

	return result;
}

function sortClassifiedProcesses(processes: ClassifiedProcess[]): ClassifiedProcess[] {
	const order = new Map(PROCESS_CATEGORY_ORDER.map((category, index) => [category, index]));
	return [...processes].sort((a, b) => {
		const categoryDelta = (order.get(a.category) ?? 99) - (order.get(b.category) ?? 99);
		if (categoryDelta !== 0) return categoryDelta;
		if (a.rssBytes !== b.rssBytes) return b.rssBytes - a.rssBytes;
		return a.pid - b.pid;
	});
}

function emptyCounts(): Record<ProcessCategory, number> {
	return {
		protected: 0,
		"owned-live": 0,
		"owned-residual": 0,
		"ecosystem-service": 0,
		"unclaimed-agent": 0,
		"user-active-heavy": 0,
		"suspicious-anomaly": 0,
		"third-party": 0,
	};
}

/**
 * Collects every source the CLI, TUI, and MCP surface need into one reusable
 * snapshot. A broken probe, registry, or provider degrades to a warning and a
 * partial snapshot instead of throwing.
 */
export async function buildMachineStatusSnapshot(
	options: BuildMachineStatusSnapshotOptions = {},
): Promise<MachineStatusSnapshot> {
	const nowFn = resolveClock(options.now);
	const nowMs = nowFn();
	const adapter = options.adapter ?? createNativeOsAdapter();
	const warnings: string[] = [];

	let hardware: HardwareProfile | null = null;
	let live: LiveSnapshot | null = null;
	try {
		hardware = await getHardwareProfile({
			iduHome: options.iduHome,
			adapter,
			fresh: options.fresh,
			now: nowFn,
		});
	} catch {
		warnings.push("Hardware profile probe unavailable.");
	}
	try {
		live = await getLiveSnapshot({
			iduHome: options.iduHome,
			adapter,
			fresh: options.fresh,
			now: nowFn,
		});
	} catch {
		if (!hardware) warnings.push("Live RAM and GPU metrics unavailable.");
	}

	let sessions = new Map<string, EcosystemSessionRecord>();
	let claims = new Map<string, EcosystemClaimRecord>();
	try {
		const state = loadRegistryState({ iduHome: options.iduHome, now: nowFn });
		sessions = state.sessions;
		claims = state.claims;
	} catch {
		warnings.push("Ecosystem registry unavailable; ownership is partial.");
	}

	let processes: LiveProcessInfo[] = [];
	let listeningPorts: ListeningPortInfo[] = [];
	const [listedProcesses, listedPorts] = await Promise.all([
		(async () => {
			if (!adapter.listProcesses) {
				warnings.push("This platform adapter cannot list processes; process tiers are empty.");
				return null;
			}
			try {
				return await adapter.listProcesses();
			} catch {
				warnings.push("Live process listing failed; process tiers are empty.");
				return null;
			}
		})(),
		(async () => {
			if (!adapter.listListeningPorts) return null;
			try {
				return await adapter.listListeningPorts();
			} catch {
				warnings.push("Listening-port listing failed; port evidence is empty.");
				return null;
			}
		})(),
	]);
	if (listedProcesses) processes = listedProcesses;
	if (listedPorts) listeningPorts = listedPorts;
	if (listedProcesses && listedProcesses.length === 0) {
		// This process is running, so an empty table means the listing failed in
		// a way it could not report. Never present it as a healthy machine.
		warnings.push("Live process listing returned no rows; process tiers may be incomplete.");
	}

	const providers =
		options.providers ??
		[
			createPiLensInstanceProvider(
				options.piLensInstancesPath ? { filePath: options.piLensInstancesPath } : {},
			),
		];
	const externalClaims: ExternalClaimEntry[] = [];
	for (const provider of providers) {
		try {
			if (!provider.detect()) continue;
			externalClaims.push(...provider.readClaims());
		} catch {
			warnings.push(`External claim provider "${provider.name}" failed; its claims were ignored.`);
		}
	}

	const harnessExecutables =
		options.harnessExecutables ?? discoverHarnessExecutables(options.harnessDiscovery);

	const claimPids = new Set<number>();
	for (const claim of claims.values()) {
		if (!claim.releasedAt && claim.identity?.pid) claimPids.add(claim.identity.pid);
	}
	for (const claim of externalClaims) {
		if (claim.pid) claimPids.add(claim.pid);
		if (claim.identity?.pid) claimPids.add(claim.identity.pid);
	}

	const observedIdentities = new Map<number, ProcessIdentity | null>();
	await Promise.all(
		[...claimPids].map(async (pid) => {
			const identity = await withTimeout(
				adapter.inspectProcess(pid).catch(() => null),
				null,
				PROCESS_PROBE_TIMEOUT_MS,
			);
			observedIdentities.set(pid, identity);
		}),
	);

	const processTable = new Map(processes.map((proc) => [proc.pid, proc]));
	const bootId = hardware?.bootId ?? live?.bootId ?? processes[0]?.bootId ?? "";
	const currentUser = options.currentUser !== undefined ? options.currentUser : currentOsUser();
	const callerTreePids = collectProcessTreePids(processes, options.callerPid ?? process.pid);

	const context: ClassificationContext = {
		platform: adapter.platform,
		currentBootId: bootId,
		currentUser,
		nowMs,
		callerTreePids,
		sessions,
		claims: [...claims.values()],
		observedIdentities,
		externalClaims,
		harnessExecutables,
		listeningPorts,
		processTable,
		serviceCatalog: options.serviceCatalog ?? KNOWN_ECOSYSTEM_SERVICES,
		thresholds: options.thresholds,
	};

	const classified = processes.map((proc) => classifyProcess(proc, context));
	const sorted = sortClassifiedProcesses(classified);
	const counts = emptyCounts();
	const residuals: ClassifiedProcess[] = [];
	const userActiveHeavy: ClassifiedProcess[] = [];
	const suspiciousAnomalies: ClassifiedProcess[] = [];
	for (const proc of classified) {
		counts[proc.category] += 1;
		if (proc.category === "owned-residual") residuals.push(proc);
		if (proc.category === "user-active-heavy") userActiveHeavy.push(proc);
		if (proc.category === "suspicious-anomaly") suspiciousAnomalies.push(proc);
	}

	const residualClaims: ResidualClaimReport[] = [];
	for (const claim of claims.values()) {
		const evaluation = evaluateEcosystemClaim(claim, context);
		if (!evaluation?.isResidual) continue;
		residualClaims.push({
			claimId: claim.claimId,
			sessionId: claim.sessionId,
			pid: claim.identity?.pid ?? null,
			purpose: claim.purpose,
			liveness: evaluation.liveness,
			reason: evaluation.reason,
		});
	}

	return {
		schemaVersion: 1,
		classifierVersion: STATUS_CLASSIFIER_VERSION,
		capturedAt: new Date(nowMs).toISOString(),
		platform: adapter.platform,
		bootId,
		currentUser,
		hardware,
		live,
		activeSessions: [...sessions.values()].filter((session) => isSessionActive(session, nowMs)),
		unreleasedClaimsCount: [...claims.values()].filter((claim) => !claim.releasedAt).length,
		processes: options.includeProcesses === false ? [] : sorted,
		listeningPorts,
		counts,
		residuals: sortClassifiedProcesses(residuals),
		residualClaims,
		flags: {
			userActiveHeavy: sortClassifiedProcesses(userActiveHeavy),
			suspiciousAnomalies: sortClassifiedProcesses(suspiciousAnomalies),
		},
		externalClaims,
		warnings,
	};
}

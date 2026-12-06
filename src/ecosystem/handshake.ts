import { readJsonFile } from "../json-file.js";
import { createNativeOsAdapter } from "./adapters/index.js";
import { sameProcess } from "./identity.js";
import {
	getHardwareProfile,
	getHardwareProfilePath,
	getLiveSnapshot,
	getLiveSnapshotPath,
} from "./probe.js";
import {
	heartbeatSession,
	loadRegistryState,
	registerSession,
	releaseAllSessionClaims,
} from "./registry.js";
import { DEFAULT_THRESHOLDS, evaluateDiskAlert } from "./roles.js";
import type {
	EcosystemClaimRecord,
	EcosystemSessionRecord,
	HardwareProfile,
	LiveSnapshot,
	MachineAudit,
	MachineCheck,
	OsAdapter,
	ProcessIdentity,
	SupportedPlatform,
} from "./types.js";

const PROCESS_PROBE_TIMEOUT_MS = 2_000;

export type MachineProbeMode = "auto" | "cached";

export interface BuildMachineCheckInput {
	sessionId: string;
	harness?: string;
	model?: string;
	projectPath?: string;
	parentSessionId?: string;
	iduHome?: string;
	adapter?: OsAdapter;
	/** Absolute epoch milliseconds or a clock, matching the other ecosystem APIs. */
	now?: number | (() => number);
	/**
	 * "cached" reads only the persisted live snapshot and hardware profile, so
	 * an MCP status call never shells out to the OS. "auto" probes on a cold
	 * cache and degrades to registry-only health on failure.
	 */
	probe?: MachineProbeMode;
	/** Injected process identity for tests and embedded callers. */
	identity?: ProcessIdentity | null;
	ttlMs?: number;
}

export interface BuildMachineAuditInput {
	sessionId: string;
	iduHome?: string;
	adapter?: OsAdapter;
	now?: number | (() => number);
	probe?: MachineProbeMode;
}

function resolveClock(now: number | (() => number) | undefined): () => number {
	if (typeof now === "function") return now;
	return () => now ?? Date.now();
}

interface ResolvedProbe {
	live: LiveSnapshot | null;
	profile: HardwareProfile | null;
	warnings: string[];
}

function roundPct(value: number): number {
	const clamped = Math.min(100, Math.max(0, value));
	return Math.round(clamped * 10) / 10;
}

function withTimeout<T>(promise: Promise<T>, fallback: T, timeoutMs: number): Promise<T> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				resolve(fallback);
			}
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

/** Best-effort identity of one process; never throws and never blocks forever. */
export async function captureProcessIdentity(
	pid: number,
	adapter?: OsAdapter,
): Promise<ProcessIdentity | null> {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	try {
		const active = adapter ?? createNativeOsAdapter();
		return await withTimeout(active.inspectProcess(pid), null, PROCESS_PROBE_TIMEOUT_MS);
	} catch {
		return null;
	}
}

async function resolveSelfIdentity(
	adapter: OsAdapter,
	probe: MachineProbeMode,
): Promise<ProcessIdentity | null> {
	if (probe === "cached") return null;
	return captureProcessIdentity(process.pid, adapter);
}

function isSessionActive(record: EcosystemSessionRecord, nowMs: number): boolean {
	if (record.endedAt) return false;
	const lastBeat = Date.parse(record.lastHeartbeatAt);
	const ttl = Number.isFinite(record.ttlMs) && record.ttlMs > 0
		? record.ttlMs
		: 15 * 60 * 1000;
	if (!Number.isFinite(lastBeat)) return false;
	return nowMs - lastBeat <= ttl;
}

async function readProbes(input: {
	iduHome?: string;
	adapter: OsAdapter;
	now: () => number;
	probe: MachineProbeMode;
}): Promise<ResolvedProbe> {
	const warnings: string[] = [];
	let live: LiveSnapshot | null = null;
	let profile: HardwareProfile | null = null;

	if (input.probe === "cached") {
		live = readJsonFile<LiveSnapshot>(getLiveSnapshotPath(input.iduHome));
		profile = readJsonFile<HardwareProfile>(getHardwareProfilePath(input.iduHome));
		if (!live || !profile) {
			warnings.push(
				"Machine probe cache is empty; run `idu-pi machine probe` for full hardware health.",
			);
		}
		return { live, profile, warnings };
	}

	try {
		live = await getLiveSnapshot({
			iduHome: input.iduHome,
			adapter: input.adapter,
			now: input.now,
		});
	} catch {
		warnings.push("Machine probe unavailable: live RAM/GPU/disk metrics could not be read.");
	}
	try {
		profile = await getHardwareProfile({
			iduHome: input.iduHome,
			adapter: input.adapter,
			now: input.now,
		});
	} catch {
		if (warnings.length === 0) {
			warnings.push("Machine probe unavailable: hardware profile could not be read.");
		}
	}
	return { live, profile, warnings };
}

/**
 * Registers/heartbeats the calling session, then returns a compact machine
 * snapshot. Every step degrades instead of throwing: a broken OS probe or an
 * unreadable registry returns partial health, never an exception to the caller.
 */
export async function buildMachineCheck(
	input: BuildMachineCheckInput,
): Promise<MachineCheck> {
	const nowFn = resolveClock(input.now);
	const nowMs = nowFn();
	const probe = input.probe ?? "auto";
	const registryOptions = { iduHome: input.iduHome, now: nowFn };
	const warnings: string[] = [];

	let identity: ProcessIdentity | null = null;
	try {
		const adapter = input.adapter ?? createNativeOsAdapter();
		identity =
			input.identity !== undefined
				? input.identity
				: await resolveSelfIdentity(adapter, probe);

		const state = loadRegistryState(registryOptions);
		const existing = state.sessions.get(input.sessionId);
		if (existing && !existing.endedAt) {
			heartbeatSession(input.sessionId, registryOptions);
		} else {
			registerSession(
				{
					sessionId: input.sessionId,
					harness: input.harness ?? "mcp",
					model: input.model,
					projectPath: input.projectPath ?? process.cwd(),
					parentSessionId: input.parentSessionId,
					rootIdentity: identity ?? undefined,
					ttlMs: input.ttlMs,
				},
				registryOptions,
			);
		}
	} catch {
		warnings.push("Session registry unavailable; machine check is partial.");
	}

	let state: ReturnType<typeof loadRegistryState> = {
		sessions: new Map<string, EcosystemSessionRecord>(),
		claims: new Map<string, EcosystemClaimRecord>(),
	};
	try {
		state = loadRegistryState(registryOptions);
	} catch {
		/* already reported through the registration warning */
	}

	const activeOtherSessionIds = [...state.sessions.values()]
		.filter(
			(record) =>
				record.sessionId !== input.sessionId && isSessionActive(record, nowMs),
		)
		.map((record) => record.sessionId)
		.sort();
	const unreleasedClaimsCount = [...state.claims.values()].filter(
		(claim) => !claim.releasedAt,
	).length;

	let live: LiveSnapshot | null = null;
	let profile: HardwareProfile | null = null;
	try {
		const adapter = input.adapter ?? createNativeOsAdapter();
		const probes = await readProbes({
			iduHome: input.iduHome,
			adapter,
			now: nowFn,
			probe,
		});
		live = probes.live;
		profile = probes.profile;
		warnings.push(...probes.warnings);
	} catch {
		warnings.push("Machine probe unavailable; reporting registry-only health.");
	}

	const memory = live?.memory ?? profile?.memory ?? null;
	const ramUsedPct = memory ? roundPct(memory.usedPercent) : 0;
	const ramFreePct = memory ? roundPct(100 - ramUsedPct) : 100;

	const thresholds = profile?.thresholds ?? DEFAULT_THRESHOLDS;
	const volumeStatuses = profile
		? profile.volumes.map((volume) => evaluateDiskAlert(volume, thresholds))
		: (live?.volumes ?? []).map((volume) => evaluateDiskAlert(volume, thresholds));
	const diskAlerts = volumeStatuses.filter((status) => status.alert);

	if (memory) {
		const alertAt = thresholds.ramAlertFraction * 100;
		if (ramUsedPct >= alertAt) {
			warnings.push(`RAM usage is high: ${ramUsedPct}% used.`);
		}
	}
	for (const alert of diskAlerts) {
		warnings.push(
			`Disk ${alert.mount} is low on free space: ${(alert.freeFraction * 100).toFixed(1)}% free.`,
		);
	}

	let health: MachineCheck["health"] = "ok";
	if (memory && (ramFreePct < 10 || ramUsedPct >= 95)) health = "critical";
	else if (warnings.length > 0) health = "warn";

	return {
		health,
		ramFreePct,
		ramUsedPct,
		activeOtherSessions: activeOtherSessionIds.length,
		activeOtherSessionIds,
		unreleasedClaimsCount,
		diskAlerts,
		warnings,
		capturedAt: new Date(nowMs).toISOString(),
	};
}

async function isIdentityAlive(
	identity: ProcessIdentity,
	adapter: OsAdapter,
	probe: MachineProbeMode,
): Promise<boolean> {
	// A claim recorded from a PID alone (process inspection was unavailable)
	// cannot be compared field by field; fall back to the cheap liveness check.
	const partialIdentity = !identity.startTime || !identity.exePath;
	if (probe === "auto" && !partialIdentity) {
		try {
			const observed = await withTimeout(
				adapter.inspectProcess(identity.pid),
				null,
				PROCESS_PROBE_TIMEOUT_MS,
			);
			if (observed) {
				return sameProcess(identity, observed, process.platform as SupportedPlatform);
			}
			return false;
		} catch {
			/* fall through to the cheap liveness check */
		}
	}
	if (!Number.isInteger(identity.pid) || identity.pid <= 0) return false;
	try {
		process.kill(identity.pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Releases the calling session's claims, then audits what the session left
 * behind: live processes whose claim said they should be gone, unreleased
 * artifacts, and RAM/GPU pressure.
 */
export async function buildMachineAudit(
	input: BuildMachineAuditInput,
): Promise<MachineAudit> {
	const nowFn = resolveClock(input.now);
	const nowMs = nowFn();
	const probe = input.probe ?? "auto";
	const registryOptions = { iduHome: input.iduHome, now: nowFn };
	const warnings: string[] = [];

	let ownedClaims: EcosystemClaimRecord[] = [];
	let state: ReturnType<typeof loadRegistryState> = {
		sessions: new Map<string, EcosystemSessionRecord>(),
		claims: new Map<string, EcosystemClaimRecord>(),
	};
	try {
		state = loadRegistryState(registryOptions);
		ownedClaims = [...state.claims.values()].filter(
			(claim) => claim.sessionId === input.sessionId && !claim.releasedAt,
		);
	} catch {
		warnings.push("Session registry unavailable; audit is partial.");
	}

	let releasedClaimsCount = 0;
	try {
		releasedClaimsCount = releaseAllSessionClaims(input.sessionId, registryOptions);
	} catch {
		warnings.push("Session claims could not be released.");
	}

	let zombieProcessesCount = 0;
	const adapter = input.adapter ?? createNativeOsAdapter();
	for (const claim of ownedClaims) {
		if (claim.kind !== "process" || !claim.identity) continue;
		if (await isIdentityAlive(claim.identity, adapter, probe)) {
			zombieProcessesCount += 1;
			warnings.push(
				`Zombie process ${claim.identity.pid} is still alive for purpose "${claim.purpose}".`,
			);
		}
	}

	let leftoverArtifacts = 0;
	try {
		const after = loadRegistryState(registryOptions);
		leftoverArtifacts = [...after.claims.values()].filter(
			(claim) =>
				claim.sessionId === input.sessionId &&
				!claim.releasedAt &&
				claim.kind === "artifact",
		).length;
	} catch {
		/* release path already reported any registry failure */
	}
	if (leftoverArtifacts > 0) {
		warnings.push(`${leftoverArtifacts} artifact claim(s) could not be released.`);
	}

	let live: LiveSnapshot | null = null;
	try {
		if (probe === "cached") {
			live = readJsonFile<LiveSnapshot>(getLiveSnapshotPath(input.iduHome));
		} else {
			live = await getLiveSnapshot({
				iduHome: input.iduHome,
				adapter,
				now: nowFn,
			});
		}
	} catch {
		warnings.push("Machine probe unavailable: RAM/GPU status could not be verified.");
	}
	const ramUsedPct = live?.memory ? roundPct(live.memory.usedPercent) : 0;
	const thresholds = readJsonFile<HardwareProfile>(getHardwareProfilePath(input.iduHome))
		?.thresholds ?? DEFAULT_THRESHOLDS;
	if (live?.memory && ramUsedPct >= thresholds.ramAlertFraction * 100) {
		warnings.push(`RAM usage is high: ${ramUsedPct}% used.`);
	}
	for (const gpu of live?.gpus ?? []) {
		if (gpu.temperatureC !== null && gpu.temperatureC >= thresholds.gpuTempAlertC) {
			warnings.push(
				`GPU ${gpu.model} is hot: ${gpu.temperatureC}°C (alert at ${thresholds.gpuTempAlertC}°C).`,
			);
		}
	}

	const clean =
		zombieProcessesCount === 0 &&
		leftoverArtifacts === 0 &&
		ramUsedPct < thresholds.ramAlertFraction * 100;

	return {
		clean,
		releasedClaimsCount,
		zombieProcessesCount,
		warnings,
		ramUsedPct,
		capturedAt: new Date(nowMs).toISOString(),
	};
}

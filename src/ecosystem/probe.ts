import { join } from "node:path";

import { getIduHome } from "../config-defaults.js";
import { readJsonFile, writeJsonAtomic } from "../json-file.js";
import { createNativeOsAdapter } from "./adapters/index.js";
import { assignVolumeRoles, computeRelativeThresholds } from "./roles.js";
import type {
	HardwareProfile,
	LiveSnapshot,
	OsAdapter,
	ThresholdOverrides,
	VolumeRoleOverrides,
} from "./types.js";

export const STATIC_PROFILE_TTL_MS = 24 * 60 * 60 * 1000;
export const LIVE_SNAPSHOT_TTL_MS = 8_000;

/**
 * Deduplicates concurrent cold/expired live probes per cache file path so
 * parallel calls (e.g. `idu_delegate_parallel` or simultaneous MCP calls)
 * spawn only one OS probe instead of a stampede of PowerShell/ps processes.
 */
const inFlightLiveProbes = new Map<string, Promise<LiveSnapshot>>();

export function getEcosystemDir(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "ecosystem");
}

export function getHardwareProfilePath(iduHome?: string): string {
	return join(getEcosystemDir(iduHome), "hardware_profile.json");
}

export function getLiveSnapshotPath(iduHome?: string): string {
	return join(getEcosystemDir(iduHome), "live-snapshot.json");
}

export interface LiveSnapshotOptions {
	adapter?: OsAdapter;
	iduHome?: string;
	ttlMs?: number;
	fresh?: boolean;
	now?: () => number;
}

/**
 * Returns live RAM, CPU load, GPU, and volume free-space metrics.
 * Shares a short-TTL cache (default 8 s) across processes in live-snapshot.json so
 * burst calls (idu_status -> idu_preflight -> idu_delegate) reuse one batched OS probe
 * and stay under < 1% average CPU.
 */
export async function getLiveSnapshot(
	options: LiveSnapshotOptions = {},
): Promise<LiveSnapshot> {
	const adapter = options.adapter ?? createNativeOsAdapter();
	const ttlMs = options.ttlMs ?? LIVE_SNAPSHOT_TTL_MS;
	const nowFn = options.now ?? Date.now;
	const checkMs = nowFn();
	const cachePath = getLiveSnapshotPath(options.iduHome);

	if (!options.fresh) {
		const cached = readJsonFile<LiveSnapshot>(cachePath);
		if (cached && cached.schemaVersion === 1) {
			const capturedMs = Date.parse(cached.capturedAt);
			if (Number.isFinite(capturedMs) && checkMs - capturedMs >= 0 && checkMs - capturedMs < ttlMs) {
				return cached;
			}
		}
		const pending = inFlightLiveProbes.get(cachePath);
		if (pending) return pending;
	}

	const probePromise = (async (): Promise<LiveSnapshot> => {
		const live = await adapter.probeLive();
		// Stamp capturedAt at completion so a slow OS probe never writes an already-expired cache entry.
		const normalized: LiveSnapshot = {
			...live,
			capturedAt: new Date(nowFn()).toISOString(),
		};
		writeJsonAtomic(cachePath, normalized);
		return normalized;
	})();

	if (!options.fresh) {
		inFlightLiveProbes.set(cachePath, probePromise);
	}
	try {
		return await probePromise;
	} finally {
		if (inFlightLiveProbes.get(cachePath) === probePromise) {
			inFlightLiveProbes.delete(cachePath);
		}
	}
}

export interface HardwareProfileOptions {
	adapter?: OsAdapter;
	iduHome?: string;
	staticTtlMs?: number;
	liveTtlMs?: number;
	fresh?: boolean;
	roleOverrides?: VolumeRoleOverrides;
	thresholdOverrides?: ThresholdOverrides;
	now?: () => number;
}

function volumeSetKey(ids: string[]): string {
	return [...ids].sort().join("|");
}

interface EcosystemConfigFile {
	ecosystem?: {
		roleOverrides?: VolumeRoleOverrides;
		thresholdOverrides?: ThresholdOverrides;
	};
}

/**
 * Explicit call arguments win. When a caller does not pass them, read the
 * optional `ecosystem.roleOverrides` / `ecosystem.thresholdOverrides` from
 * `<iduHome>/config.json` so machine owners can pin roles and thresholds
 * without editing every call site. Purely best-effort.
 */
function resolveProbeOverrides(options: HardwareProfileOptions): {
	roleOverrides?: VolumeRoleOverrides;
	thresholdOverrides?: ThresholdOverrides;
} {
	let roleOverrides = options.roleOverrides;
	let thresholdOverrides = options.thresholdOverrides;
	if (roleOverrides && thresholdOverrides) return { roleOverrides, thresholdOverrides };

	const config = readJsonFile<EcosystemConfigFile>(
		join(options.iduHome ?? getIduHome(), "config.json"),
	);
	if (!roleOverrides && config?.ecosystem?.roleOverrides) {
		roleOverrides = config.ecosystem.roleOverrides;
	}
	if (!thresholdOverrides && config?.ecosystem?.thresholdOverrides) {
		thresholdOverrides = config.ecosystem.thresholdOverrides;
	}
	return { roleOverrides, thresholdOverrides };
}

/**
 * Returns the machine's HardwareProfile (persisted in hardware_profile.json) merged
 * with fresh live metrics. Automatically re-probes static hardware when:
 * - cache is missing or older than staticTtlMs (default 24 h),
 * - bootId changed (machine rebooted), or
 * - mounted volume set changed (e.g. external USB drive plugged/unplugged).
 */
export async function getHardwareProfile(
	options: HardwareProfileOptions = {},
): Promise<HardwareProfile> {
	const adapter = options.adapter ?? createNativeOsAdapter();
	const staticTtlMs = options.staticTtlMs ?? STATIC_PROFILE_TTL_MS;
	const nowFn = options.now ?? Date.now;
	const nowMs = nowFn();
	const profilePath = getHardwareProfilePath(options.iduHome);
	const overrides = resolveProbeOverrides(options);

	const live = await getLiveSnapshot({
		adapter,
		iduHome: options.iduHome,
		ttlMs: options.liveTtlMs,
		fresh: options.fresh,
		now: nowFn,
	});

	if (!options.fresh) {
		const cached = readJsonFile<HardwareProfile>(profilePath);
		if (cached && cached.schemaVersion === 1) {
			const capturedMs = Date.parse(cached.capturedAt);
			const withinTtl =
				Number.isFinite(capturedMs) &&
				nowMs - capturedMs >= 0 &&
				nowMs - capturedMs < staticTtlMs;
			const sameBoot = cached.bootId === live.bootId;
			const sameVolumes =
				volumeSetKey(cached.volumes.map((v) => v.id)) ===
				volumeSetKey(live.volumes.map((v) => v.id));

			if (withinTtl && sameBoot && sameVolumes) {
				const liveVolById = new Map(live.volumes.map((v) => [v.id, v]));
				const mergedVolumes = cached.volumes.map((v) => {
					const lv = liveVolById.get(v.id);
					return lv ? { ...v, totalBytes: lv.totalBytes, freeBytes: lv.freeBytes } : v;
				});
				return {
					...cached,
					memory: live.memory,
					gpus: live.gpus.length > 0 ? live.gpus : cached.gpus,
					volumes: mergedVolumes,
					volumeRoles: assignVolumeRoles(mergedVolumes, overrides.roleOverrides),
					thresholds: computeRelativeThresholds(overrides.thresholdOverrides),
				};
			}
		}
	}

	const raw = await adapter.probeStatic();
	const profile: HardwareProfile = {
		schemaVersion: 1,
		capturedAt: new Date(nowMs).toISOString(),
		platform: adapter.platform,
		arch: raw.arch,
		bootId: raw.bootId,
		cpu: raw.cpu,
		memory: live.memory,
		gpus: live.gpus.length > 0 ? live.gpus : raw.gpus,
		volumes: raw.volumes,
		volumeRoles: assignVolumeRoles(raw.volumes, overrides.roleOverrides),
		thresholds: computeRelativeThresholds(overrides.thresholdOverrides),
	};

	writeJsonAtomic(profilePath, profile);
	return profile;
}

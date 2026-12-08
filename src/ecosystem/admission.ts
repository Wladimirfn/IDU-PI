/**
 * Deterministic, zero-token machine pressure sensor and delegate admission control.
 *
 * Everything here is pure and synchronous: it reads an already-collected
 * `MachineStatusSnapshot` (or a lightweight subset) and derives a decision.
 * No process is ever spawned, probed, or terminated by this module.
 */

import { freemem } from "node:os";
import { readJsonFile, writeJsonAtomic } from "../json-file.js";
import { getEcosystemDir, getHardwareProfilePath, getLiveSnapshotPath } from "./probe.js";
import { DEFAULT_THRESHOLDS, evaluateDiskAlert } from "./roles.js";
import type { MachineStatusSnapshot } from "./status.js";
import type {
	DiskAlertStatus,
	GpuInfo,
	HardwareProfile,
	LiveSnapshot,
	MemoryInfo,
	RelativeThresholds,
} from "./types.js";

/** Fallback per-worker RSS when a profile has never been measured (~350 MiB). */
export const DEFAULT_PROFILE_FOOTPRINT_BYTES = 350 * 1024 * 1024;

/**
 * Instant hard free-RAM floor (1.5 GiB). Below this threshold new worker spawns
 * are queued immediately without waiting for the 120 s `ramSustainedMs` window,
 * preventing burst OOMs when multiple terminals launch at once on 16 GiB hosts.
 */
export const HARD_FREE_RAM_FLOOR_BYTES = Math.round(1.5 * 1024 * 1024 * 1024);

/** GPU utilization that counts as "high" for the human-priority signal. */
export const GPU_UTIL_HIGH_PCT = 70;

/** Remaining quota below this percentage is treated as a low-quota advisory. */
export const LOW_QUOTA_REMAINING_PCT = 10;

export type PressureLevel = "none" | "elevated" | "critical";

export interface PressureState {
	/** Epoch ms when RAM first crossed the alert fraction in the current run, or null. */
	ramHighSinceMs: number | null;
	/** Epoch ms when a GPU first reported a temperature at or above the alert threshold, or null. */
	gpuHotSinceMs: number | null;
	/** Epoch ms of the last evaluation. */
	lastEvaluatedAt: number | null;
	/** Whether disk scanning should be paused under the current pressure. */
	scanPaused: boolean;
}

export interface PressureSensorInput {
	hardware?: HardwareProfile | null;
	live?: LiveSnapshot | null;
	flags?: { userActiveHeavy?: ReadonlyArray<unknown> } | null;
}

export interface PressureEvaluation {
	evaluatedAt: number;
	thresholds: RelativeThresholds;
	ramUsedFraction: number | null;
	ramElevated: boolean;
	ramAlert: boolean;
	ramLevel: PressureLevel;
	ramSustainedMs: number;
	gpuHot: boolean;
	gpuHotSinceMs: number | null;
	maxGpuTempC: number | null;
	gpuUtilHigh: boolean;
	diskAlerts: DiskAlertStatus[];
	diskAlertActive: boolean;
	userLoadSpike: boolean;
	scanPaused: boolean;
	state: PressureState;
}

export type AdmissionAction = "proceed" | "throttle" | "queue";

export interface AdmissionDecision {
	action: AdmissionAction;
	allowedConcurrency: number;
	pauseDiskScan: boolean;
	lowerWorkerPriority: boolean;
	reasons: string[];
	advisories: string[];
}

export interface PressureSensorOptions {
	snapshot: PressureSensorInput;
	previousState?: PressureState | null;
	nowMs?: number;
	/** When provided, the next pressure state is persisted here (unless `persist` is false). */
	iduHome?: string;
	persist?: boolean;
}

export interface AdmissionOptions {
	requestedWorkers: number;
	profileName?: string;
	snapshot: PressureSensorInput;
	pressureState?: PressureState | null;
	/** Precomputed pressure evaluation; avoids evaluating the sensor twice. */
	pressure?: PressureEvaluation;
	/** Measured per-worker footprint for this profile, when known. */
	profileFootprintBytes?: number | null;
	remainingQuotaPct?: number | null;
	nowMs?: number;
	iduHome?: string;
	/** Preloaded footprints, useful for pure tests. */
	footprints?: ProfileFootprintMap;
	/** Instant free-RAM hard floor override in bytes (default: HARD_FREE_RAM_FLOOR_BYTES = 1.5 GiB). */
	hardFreeRamFloorBytes?: number;
}

export interface ProfileFootprintEntry {
	profile: string;
	peakRssBytes: number;
	avgRssBytes: number;
	samples: number;
	updatedAt: string;
}

export type ProfileFootprintMap = Record<string, ProfileFootprintEntry>;

export interface ProfileFootprintsFile {
	schemaVersion: 1;
	updatedAt: string;
	profiles: ProfileFootprintMap;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function clampFraction(value: number): number {
	if (value < 0) return 0;
	if (value > 1) return 1;
	return value;
}

function resolveThresholds(snapshot: PressureSensorInput): RelativeThresholds {
	const raw = snapshot.hardware?.thresholds;
	if (!raw) return { ...DEFAULT_THRESHOLDS };
	return {
		ramAlertFraction: isFiniteNumber(raw.ramAlertFraction)
			? raw.ramAlertFraction
			: DEFAULT_THRESHOLDS.ramAlertFraction,
		ramSustainedMs: isFiniteNumber(raw.ramSustainedMs)
			? raw.ramSustainedMs
			: DEFAULT_THRESHOLDS.ramSustainedMs,
		diskAlertFreeFraction: isFiniteNumber(raw.diskAlertFreeFraction)
			? raw.diskAlertFreeFraction
			: DEFAULT_THRESHOLDS.diskAlertFreeFraction,
		diskAlertMinFreeBytes: isFiniteNumber(raw.diskAlertMinFreeBytes)
			? raw.diskAlertMinFreeBytes
			: DEFAULT_THRESHOLDS.diskAlertMinFreeBytes,
		gpuTempAlertC: isFiniteNumber(raw.gpuTempAlertC)
			? raw.gpuTempAlertC
			: DEFAULT_THRESHOLDS.gpuTempAlertC,
	};
}

function ramUsedFraction(memory: MemoryInfo | null | undefined): number | null {
	if (!memory) return null;
	if (isFiniteNumber(memory.usedPercent)) return clampFraction(memory.usedPercent / 100);
	if (isFiniteNumber(memory.totalBytes) && memory.totalBytes > 0) {
		const used = memory.totalBytes - memory.availableBytes;
		return clampFraction(used / memory.totalBytes);
	}
	return null;
}

function collectDiskAlerts(
	snapshot: PressureSensorInput,
	thresholds: RelativeThresholds,
): DiskAlertStatus[] {
	const liveById = new Map(
		(snapshot.live?.volumes ?? []).map((volume) => [volume.id, volume]),
	);
	const volumes: Array<{
		id: string;
		mount: string;
		totalBytes: number;
		freeBytes: number;
	}> = [];

	// Static hardware carries the stable volume identity; live metrics carry
	// fresher free bytes. Prefer live freeBytes whenever the same volume id is
	// present, otherwise the alert lags a filling disk by up to a day.
	for (const volume of snapshot.hardware?.volumes ?? []) {
		const liveVolume = liveById.get(volume.id);
		volumes.push({
			id: volume.id,
			mount: volume.mount,
			totalBytes: liveVolume?.totalBytes ?? volume.totalBytes,
			freeBytes: liveVolume?.freeBytes ?? volume.freeBytes,
		});
	}

	// Volumes that exist only in the live snapshot still matter (e.g. a newly
	// mounted drive), so include them rather than dropping the alert entirely.
	const known = new Set(volumes.map((volume) => volume.id));
	for (const liveVolume of snapshot.live?.volumes ?? []) {
		if (known.has(liveVolume.id)) continue;
		volumes.push({
			id: liveVolume.id,
			mount: liveVolume.mount,
			totalBytes: liveVolume.totalBytes,
			freeBytes: liveVolume.freeBytes,
		});
	}

	return volumes.map((volume) => evaluateDiskAlert(volume, thresholds));
}

function gpuStats(gpus: ReadonlyArray<GpuInfo> | undefined): {
	maxTempC: number | null;
	utilHigh: boolean;
} {
	let maxTempC: number | null = null;
	let utilHigh = false;
	for (const gpu of gpus ?? []) {
		if (isFiniteNumber(gpu.temperatureC)) {
			maxTempC = maxTempC === null ? gpu.temperatureC : Math.max(maxTempC, gpu.temperatureC);
		}
		if (isFiniteNumber(gpu.utilizationPct) && gpu.utilizationPct >= GPU_UTIL_HIGH_PCT) {
			utilHigh = true;
		}
	}
	return { maxTempC, utilHigh };
}

export function getPressureStatePath(iduHome?: string): string {
	return `${getEcosystemDir(iduHome)}/pressure-state.json`;
}

export function getProfileFootprintsPath(iduHome?: string): string {
	return `${getEcosystemDir(iduHome)}/profile-footprints.json`;
}

export function loadPressureState(options: { iduHome?: string } = {}): PressureState | null {
	const parsed = readJsonFile<Partial<PressureState>>(getPressureStatePath(options.iduHome));
	if (!parsed || typeof parsed !== "object") return null;
	return {
		ramHighSinceMs: isFiniteNumber(parsed.ramHighSinceMs) ? parsed.ramHighSinceMs : null,
		gpuHotSinceMs: isFiniteNumber(parsed.gpuHotSinceMs) ? parsed.gpuHotSinceMs : null,
		lastEvaluatedAt: isFiniteNumber(parsed.lastEvaluatedAt) ? parsed.lastEvaluatedAt : null,
		scanPaused: parsed.scanPaused === true,
	};
}

export function savePressureState(
	state: PressureState,
	options: { iduHome?: string } = {},
): void {
	writeJsonAtomic(getPressureStatePath(options.iduHome), state);
}

/**
 * Evaluates sustained RAM, compound disk, GPU temperature, and human-priority
 * pressure. RAM only escalates to an alert when the used fraction has stayed
 * at or above the threshold for the full `ramSustainedMs` window.
 */
export function evaluatePressureSensor(options: PressureSensorOptions): PressureEvaluation {
	const nowMs = isFiniteNumber(options.nowMs) ? options.nowMs : Date.now();
	const thresholds = resolveThresholds(options.snapshot);
	const previous =
		options.previousState ??
		(options.iduHome ? loadPressureState({ iduHome: options.iduHome }) : null);

	const usedFraction = ramUsedFraction(options.snapshot.live?.memory ?? options.snapshot.hardware?.memory);
	const ramElevated = usedFraction !== null && usedFraction >= thresholds.ramAlertFraction;

	let ramHighSinceMs = previous?.ramHighSinceMs ?? null;
	if (ramElevated) {
		if (ramHighSinceMs === null) ramHighSinceMs = nowMs;
	} else {
		ramHighSinceMs = null;
	}
	const ramSustainedMs =
		ramElevated && ramHighSinceMs !== null ? Math.max(0, nowMs - ramHighSinceMs) : 0;
	const ramAlert = ramElevated && ramSustainedMs >= thresholds.ramSustainedMs;
	const ramLevel: PressureLevel = ramAlert ? "critical" : ramElevated ? "elevated" : "none";

	const gpus = options.snapshot.live?.gpus ?? options.snapshot.hardware?.gpus;
	const { maxTempC, utilHigh } = gpuStats(gpus);
	const gpuHot = maxTempC !== null && maxTempC >= thresholds.gpuTempAlertC;
	const gpuHotSinceMs = gpuHot ? (previous?.gpuHotSinceMs ?? nowMs) : null;

	const heavyCount = options.snapshot.flags?.userActiveHeavy?.length ?? 0;
	const userLoadSpike = heavyCount > 0 && (ramElevated || utilHigh);

	const diskAlerts = collectDiskAlerts(options.snapshot, thresholds);
	const diskAlertActive = diskAlerts.some((alert) => alert.alert);

	const scanPaused = userLoadSpike || ramAlert || gpuHot;

	const state: PressureState = {
		ramHighSinceMs,
		gpuHotSinceMs,
		lastEvaluatedAt: nowMs,
		scanPaused,
	};

	if (options.iduHome && options.persist !== false) {
		try {
			savePressureState(state, { iduHome: options.iduHome });
		} catch {
			/* persistence is advisory; the decision still stands */
		}
	}

	return {
		evaluatedAt: nowMs,
		thresholds,
		ramUsedFraction: usedFraction,
		ramElevated,
		ramAlert,
		ramLevel,
		ramSustainedMs,
		gpuHot,
		gpuHotSinceMs,
		maxGpuTempC: maxTempC,
		gpuUtilHigh: utilHigh,
		diskAlerts,
		diskAlertActive,
		userLoadSpike,
		scanPaused,
		state,
	};
}

function readProfileFootprintsFile(options: { iduHome?: string } = {}): ProfileFootprintsFile {
	const parsed = readJsonFile<Partial<ProfileFootprintsFile>>(
		getProfileFootprintsPath(options.iduHome),
	);
	if (parsed && parsed.schemaVersion === 1 && parsed.profiles && typeof parsed.profiles === "object") {
		return {
			schemaVersion: 1,
			updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
			profiles: parsed.profiles,
		};
	}
	return { schemaVersion: 1, updatedAt: new Date().toISOString(), profiles: {} };
}

/** Reads the persisted rolling per-profile RSS footprint map. */
export function loadProfileFootprints(options: { iduHome?: string } = {}): ProfileFootprintMap {
	return readProfileFootprintsFile(options).profiles;
}

/**
 * Persists one sampled footprint, merging it into the rolling average so the
 * empirical cost converges as more worker runs are observed.
 */
export function recordProfileFootprint(input: {
	profile: string;
	peakRssBytes: number;
	avgRssBytes: number;
	samples: number;
	iduHome?: string;
	nowMs?: number;
}): ProfileFootprintEntry {
	const profile = input.profile?.trim();
	if (!profile) throw new Error("recordProfileFootprint requires a non-empty profile name");

	const file = readProfileFootprintsFile({ iduHome: input.iduHome });
	const previous = file.profiles[profile];
	const addedSamples = Math.max(1, Math.floor(isFiniteNumber(input.samples) ? input.samples : 1));
	const previousSamples = previous?.samples ?? 0;
	const totalSamples = previousSamples + addedSamples;
	const previousAvg = previous?.avgRssBytes ?? 0;
	const previousPeak = previous?.peakRssBytes ?? 0;
	const avgRssBytes =
		totalSamples > 0
			? Math.round((previousAvg * previousSamples + input.avgRssBytes * addedSamples) / totalSamples)
			: Math.round(input.avgRssBytes);

	const nowMs = isFiniteNumber(input.nowMs) ? input.nowMs : Date.now();
	const entry: ProfileFootprintEntry = {
		profile,
		peakRssBytes: Math.max(previousPeak, Math.round(input.peakRssBytes)),
		avgRssBytes,
		samples: totalSamples,
		updatedAt: new Date(nowMs).toISOString(),
	};
	file.profiles[profile] = entry;
	file.updatedAt = entry.updatedAt;
	writeJsonAtomic(getProfileFootprintsPath(input.iduHome), file);
	return entry;
}

/** Resolves the measured per-worker footprint for one profile, or null when unmeasured. */
export function resolveProfileFootprintBytes(options: {
	profileName?: string;
	iduHome?: string;
	footprints?: ProfileFootprintMap;
}): number | null {
	if (!options.profileName) return null;
	const map = options.footprints ?? loadProfileFootprints({ iduHome: options.iduHome });
	const entry = map[options.profileName];
	if (!entry || !isFiniteNumber(entry.avgRssBytes) || entry.avgRssBytes <= 0) return null;
	return entry.avgRssBytes;
}

/**
 * Deterministic admission decision. Combines sustained pressure, the human
 * priority flag, measured per-profile footprint, and optional remaining quota.
 * It only ever recommends throttling or queueing; it never kills a process.
 */
export function evaluateAdmission(options: AdmissionOptions): AdmissionDecision {
	const nowMs = isFiniteNumber(options.nowMs) ? options.nowMs : Date.now();
	const pressure =
		options.pressure ??
		evaluatePressureSensor({
			snapshot: options.snapshot,
			previousState: options.pressureState,
			nowMs,
			iduHome: options.iduHome,
			// Admission callers persist pressure explicitly; avoid a hidden double write.
			persist: false,
		});

	const requested = Math.max(0, Math.floor(isFiniteNumber(options.requestedWorkers) ? options.requestedWorkers : 0));
	const reasons: string[] = [];
	const advisories: string[] = [];

	let cap = requested;
	let lowerWorkerPriority = pressure.userLoadSpike || pressure.ramAlert;
	let pauseDiskScan = pressure.scanPaused;

	if (pressure.userLoadSpike) {
		cap = Math.min(cap, 1);
		reasons.push("human priority: an active heavy foreground application needs the machine");
	}
	if (pressure.ramAlert) {
		cap = Math.min(cap, 1);
		reasons.push("sustained critical RAM pressure");
	}
	if (pressure.gpuHot) {
		cap = Math.min(cap, 1);
		reasons.push(
			`GPU temperature ${pressure.maxGpuTempC ?? "unknown"}C is at or above the alert threshold`,
		);
		advisories.push("GPU temperature is high; workers are throttled but no process is terminated.");
	}

	const perWorkerBytes =
		options.profileFootprintBytes ??
		resolveProfileFootprintBytes({
			profileName: options.profileName,
			iduHome: options.iduHome,
			footprints: options.footprints,
		}) ??
		DEFAULT_PROFILE_FOOTPRINT_BYTES;

	const hardFloorBytes = isFiniteNumber(options.hardFreeRamFloorBytes)
		? Math.max(0, options.hardFreeRamFloorBytes)
		: HARD_FREE_RAM_FLOOR_BYTES;
	const availableBytes = options.snapshot.live?.memory?.availableBytes;
	if (isFiniteNumber(availableBytes) && hardFloorBytes > 0 && availableBytes < hardFloorBytes) {
		cap = 0;
		lowerWorkerPriority = true;
		pauseDiskScan = true;
		reasons.push(
			`instant RAM floor: only ${(availableBytes / (1024 ** 3)).toFixed(2)} GiB free (< ${(hardFloorBytes / (1024 ** 3)).toFixed(2)} GiB); queueing new spawns immediately`,
		);
	} else if (perWorkerBytes > 0 && isFiniteNumber(availableBytes)) {
		const fit = Math.max(0, Math.floor(availableBytes / perWorkerBytes));
		if (fit < cap) {
			cap = fit;
			reasons.push(
				`RAM headroom fits ${fit} worker(s) at ~${Math.round(perWorkerBytes / (1024 ** 2))} MiB each`,
			);
		}
	}

	if (isFiniteNumber(options.remainingQuotaPct)) {
		if (options.remainingQuotaPct <= 0) {
			cap = 0;
			reasons.push("remaining quota is exhausted");
		} else if (options.remainingQuotaPct < LOW_QUOTA_REMAINING_PCT) {
			cap = Math.min(cap, 1);
			advisories.push(
				`remaining quota is low (${options.remainingQuotaPct.toFixed(0)}%); keeping concurrency minimal`,
			);
		}
	}

	const allowedConcurrency = Math.max(0, Math.min(requested, cap));
	let action: AdmissionAction = "proceed";
	if (requested > 0 && allowedConcurrency === 0) action = "queue";
	else if (allowedConcurrency < requested) action = "throttle";

	return {
		action,
		allowedConcurrency,
		pauseDiskScan,
		lowerWorkerPriority,
		reasons,
		advisories,
	};
}

/**
 * Reads only already-cached probe files, so the delegation path never triggers
 * a fresh OS probe. Returns null when no live snapshot exists, which keeps
 * mocked/test environments fully offline.
 */
export function readCachedPressureInput(options: { iduHome?: string } = {}): PressureSensorInput | null {
	const live = readJsonFile<LiveSnapshot>(getLiveSnapshotPath(options.iduHome));
	if (!live || live.schemaVersion !== 1) return null;
	const hardware = readJsonFile<HardwareProfile>(getHardwareProfilePath(options.iduHome));
	return {
		live,
		hardware: hardware && hardware.schemaVersion === 1 ? hardware : null,
		// The cached path never lists processes, so human-priority detection is
		// unavailable here; RAM and GPU pressure still apply.
		flags: { userActiveHeavy: [] },
	};
}

/**
 * Best-effort admission check for a delegation. Returns null when admission is
 * explicitly skipped or when no cached machine snapshot exists.
 */
export function evaluateDelegationAdmission(options: {
	profileName?: string;
	requestedWorkers?: number;
	iduHome?: string;
	nowMs?: number;
	/** Optional live free-RAM override in bytes (defaults to OS `freemem()`). */
	liveFreeRamBytes?: number;
} = {}): AdmissionDecision | null {
	if (process.env.IDU_SKIP_MACHINE_ADMISSION === "1") return null;
	const snapshot = readCachedPressureInput({ iduHome: options.iduHome });
	if (!snapshot) return null;

	// Blend the cached snapshot with an instant zero-spawn `os.freemem()` read so
	// a 20-second startup burst cannot hide behind a minutes-old snapshot file.
	const liveFree = isFiniteNumber(options.liveFreeRamBytes) ? options.liveFreeRamBytes : freemem();
	if (snapshot.live?.memory && isFiniteNumber(liveFree) && liveFree >= 0) {
		const conservativeAvailable = Math.min(snapshot.live.memory.availableBytes, liveFree);
		const total = snapshot.live.memory.totalBytes;
		snapshot.live = {
			...snapshot.live,
			memory: {
				...snapshot.live.memory,
				availableBytes: conservativeAvailable,
				usedPercent:
					total > 0
						? Number((((total - conservativeAvailable) / total) * 100).toFixed(2))
						: snapshot.live.memory.usedPercent,
			},
		};
	}

	return evaluateAdmission({
		requestedWorkers: options.requestedWorkers ?? 1,
		profileName: options.profileName,
		snapshot,
		iduHome: options.iduHome,
		nowMs: options.nowMs,
	});
}

/** Convenience re-export so callers can render a summary without importing status. */
export type { MachineStatusSnapshot };

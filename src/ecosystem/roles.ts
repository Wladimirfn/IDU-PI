import type {
	DiskAlertStatus,
	RelativeThresholds,
	ThresholdOverrides,
	VolumeInfo,
	VolumeRoleOverrides,
	VolumeRoles,
} from "./types.js";

const GiB = 1024 ** 3;

export const DEFAULT_THRESHOLDS: RelativeThresholds = {
	ramAlertFraction: 0.9,
	ramSustainedMs: 120_000,
	diskAlertFreeFraction: 0.15,
	diskAlertMinFreeBytes: 40 * GiB,
	gpuTempAlertC: 85,
};

function mediaSpeedRank(mediaType: VolumeInfo["mediaType"]): number {
	if (mediaType === "nvme") return 3;
	if (mediaType === "ssd") return 2;
	if (mediaType === "hdd") return 1;
	return 0;
}

/**
 * Assigns dynamic, hardware-portable volume roles from detected volumes.
 *
 * Rules:
 * - primaryOs: volume hosting the OS (fallback: largest local non-removable volume).
 * - fastScratch: local, non-removable, non-network NVMe/SSD volume with highest free space
 *   (preferring non-system local SSD/NVMe when available, or highest free space among local SSD/NVMe;
 *   never picks removable/USB/network; collapses onto primaryOs on single-volume or HDD-only machines).
 * - coldVault: largest total-capacity writable non-network volume (removable/USB allowed).
 */
export function assignVolumeRoles(
	volumes: VolumeInfo[],
	overrides: VolumeRoleOverrides = {},
): VolumeRoles {
	if (volumes.length === 0) {
		return { primaryOs: null, fastScratch: null, coldVault: null };
	}

	const byId = new Map(volumes.map((v) => [v.id, v]));

	const systemVol =
		volumes.find((v) => v.isSystem) ??
		volumes.find((v) => !v.isRemovable && !v.isNetwork) ??
		volumes[0];

	const primaryOs =
		overrides.primaryOs && byId.has(overrides.primaryOs)
			? overrides.primaryOs
			: systemVol.id;

	const localFastCandidates = volumes.filter(
		(v) =>
			!v.isRemovable &&
			!v.isNetwork &&
			(v.mediaType === "nvme" || v.mediaType === "ssd"),
	);

	// Prefer the fastest local SSD/NVMe with the most free space.
	// If multiple local fast volumes exist, rank by freeBytes (tie-breaking on NVMe > SSD).
	const sortedFast = [...localFastCandidates].sort((a, b) => {
		if (b.freeBytes !== a.freeBytes) return b.freeBytes - a.freeBytes;
		return mediaSpeedRank(b.mediaType) - mediaSpeedRank(a.mediaType);
	});

	let fastScratch = sortedFast[0]?.id ?? primaryOs;
	if (overrides.fastScratch && byId.has(overrides.fastScratch)) {
		const target = byId.get(overrides.fastScratch)!;
		if (!target.isRemovable && !target.isNetwork) {
			fastScratch = target.id;
		}
	}

	const writableColdCandidates = volumes.filter((v) => !v.isNetwork);
	const sortedCold = [...writableColdCandidates].sort((a, b) => {
		if (b.totalBytes !== a.totalBytes) return b.totalBytes - a.totalBytes;
		return b.freeBytes - a.freeBytes;
	});

	const coldVault =
		overrides.coldVault && byId.has(overrides.coldVault)
			? overrides.coldVault
			: (sortedCold[0]?.id ?? primaryOs);

	return { primaryOs, fastScratch, coldVault };
}

export function computeRelativeThresholds(
	overrides: ThresholdOverrides = {},
): RelativeThresholds {
	return {
		ramAlertFraction: overrides.ramAlertFraction ?? DEFAULT_THRESHOLDS.ramAlertFraction,
		ramSustainedMs: overrides.ramSustainedMs ?? DEFAULT_THRESHOLDS.ramSustainedMs,
		diskAlertFreeFraction:
			overrides.diskAlertFreeFraction ?? DEFAULT_THRESHOLDS.diskAlertFreeFraction,
		diskAlertMinFreeBytes:
			overrides.diskAlertMinFreeBytes ?? DEFAULT_THRESHOLDS.diskAlertMinFreeBytes,
		gpuTempAlertC: overrides.gpuTempAlertC ?? DEFAULT_THRESHOLDS.gpuTempAlertC,
	};
}

/**
 * Compound disk alert: a volume only triggers a critical alert when BOTH its
 * free fraction is below threshold AND its absolute free space is below the floor.
 * Prevents false alarms on large drives (e.g. 20% of 2 TB = 400 GB still free).
 */
export function evaluateDiskAlert(
	volume: { id: string; mount: string; totalBytes: number; freeBytes: number },
	thresholds: RelativeThresholds = DEFAULT_THRESHOLDS,
): DiskAlertStatus {
	const freeFraction =
		volume.totalBytes > 0 ? volume.freeBytes / volume.totalBytes : 1;
	const alert =
		freeFraction < thresholds.diskAlertFreeFraction &&
		volume.freeBytes < thresholds.diskAlertMinFreeBytes;

	return {
		volumeId: volume.id,
		mount: volume.mount,
		freeFraction,
		freeBytes: volume.freeBytes,
		alert,
	};
}

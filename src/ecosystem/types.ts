/**
 * Core types for idu-pi's universal machine-ecosystem layer (S1: probe, roles, identity).
 */

export type SupportedPlatform = "win32" | "darwin" | "linux";

export type CpuVendor = "intel" | "amd" | "apple" | "other";
export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "other";
export type MediaType = "nvme" | "ssd" | "hdd" | null;

export interface CpuInfo {
	vendor: CpuVendor;
	model: string;
	physicalCores: number | null;
	logicalCores: number;
	temperatureC: number | null;
	temperatureReason: string | null;
}

export interface MemoryInfo {
	totalBytes: number;
	availableBytes: number;
	usedPercent: number;
}

export interface GpuInfo {
	vendor: GpuVendor;
	model: string;
	vramTotalMb: number | null;
	vramUsedMb: number | null;
	vramReason: string | null;
	sharedMemory: boolean;
	utilizationPct: number | null;
	temperatureC: number | null;
	temperatureReason: string | null;
}

export interface VolumeInfo {
	id: string;
	mount: string;
	label: string;
	filesystem: string | null;
	totalBytes: number;
	freeBytes: number;
	isSystem: boolean;
	isRemovable: boolean;
	isNetwork: boolean;
	mediaType: MediaType;
	mediaTypeReason: string | null;
	busType: string | null;
}

export interface VolumeRoles {
	primaryOs: string | null;
	fastScratch: string | null;
	coldVault: string | null;
}

export interface VolumeRoleOverrides {
	primaryOs?: string;
	fastScratch?: string;
	coldVault?: string;
}

export interface RelativeThresholds {
	ramAlertFraction: number;
	ramSustainedMs: number;
	diskAlertFreeFraction: number;
	diskAlertMinFreeBytes: number;
	gpuTempAlertC: number;
}

export interface ThresholdOverrides {
	ramAlertFraction?: number;
	ramSustainedMs?: number;
	diskAlertFreeFraction?: number;
	diskAlertMinFreeBytes?: number;
	gpuTempAlertC?: number;
}

export interface DiskAlertStatus {
	volumeId: string;
	mount: string;
	freeFraction: number;
	freeBytes: number;
	alert: boolean;
}

export interface HardwareProfile {
	schemaVersion: 1;
	capturedAt: string;
	platform: SupportedPlatform;
	arch: string;
	bootId: string;
	cpu: CpuInfo;
	memory: MemoryInfo;
	gpus: GpuInfo[];
	volumes: VolumeInfo[];
	volumeRoles: VolumeRoles;
	thresholds: RelativeThresholds;
}

export interface LiveSnapshot {
	schemaVersion: 1;
	capturedAt: string;
	bootId: string;
	memory: MemoryInfo;
	cpuLoadPct: number | null;
	gpus: GpuInfo[];
	volumes: Array<{
		id: string;
		mount: string;
		totalBytes: number;
		freeBytes: number;
	}>;
}

export interface ProcessIdentity {
	bootId: string;
	pid: number;
	startTime: string;
	exePath: string;
}

export type LeaseLivenessStatus =
	| "alive"
	| "alive-stale-heartbeat"
	| "dead"
	| "pid-reused"
	| "previous-boot"
	| "exe-mismatch";

export interface LeaseLivenessEvaluation {
	status: LeaseLivenessStatus;
	isResidual: boolean;
	reason: string;
}

/** One live idu-pi session in the machine-wide append-only registry. */
export interface EcosystemSessionRecord {
	sessionId: string;
	harness: string;
	model?: string;
	projectPath: string;
	parentSessionId?: string;
	osUser: string;
	rootIdentity?: ProcessIdentity;
	startedAt: string;
	lastHeartbeatAt: string;
	endedAt?: string;
	ttlMs: number;
}

export type EcosystemClaimKind = "process" | "port" | "artifact";

/** One resource claimed by a session for as long as it is running. */
export interface EcosystemClaimRecord {
	claimId: string;
	sessionId: string;
	kind: EcosystemClaimKind;
	identity?: ProcessIdentity;
	port?: number;
	path?: string;
	purpose: string;
	regenerable?: boolean;
	stopHint?: string;
	createdAt: string;
	releasedAt?: string;
	ttlMs: number;
}

/** Compact machine state attached to idu_status and idu_preflight. */
export interface MachineCheck {
	health: "ok" | "warn" | "critical";
	ramFreePct: number;
	ramUsedPct: number;
	activeOtherSessions: number;
	activeOtherSessionIds: string[];
	unreleasedClaimsCount: number;
	diskAlerts: DiskAlertStatus[];
	warnings: string[];
	capturedAt: string;
}

/** Post-run cleanliness report attached to idu_postflight. */
export interface MachineAudit {
	clean: boolean;
	releasedClaimsCount: number;
	zombieProcessesCount: number;
	warnings: string[];
	ramUsedPct: number;
	capturedAt: string;
}

export interface OsAdapter {
	readonly platform: SupportedPlatform;
	probeStatic(): Promise<{
		bootId: string;
		arch: string;
		cpu: CpuInfo;
		memory: MemoryInfo;
		gpus: GpuInfo[];
		volumes: VolumeInfo[];
	}>;
	probeLive(): Promise<LiveSnapshot>;
	inspectProcess(pid: number): Promise<ProcessIdentity | null>;
}

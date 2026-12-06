import type {
	LeaseLivenessEvaluation,
	ProcessIdentity,
	SupportedPlatform,
} from "./types.js";

/**
 * Normalizes an executable path for identity comparison.
 * Windows paths are case-insensitive and may mix slash separators.
 */
export function normalizeExePath(
	exePath: string,
	platform: SupportedPlatform = process.platform as SupportedPlatform,
): string {
	const trimmed = exePath.trim();
	if (platform === "win32") {
		return trimmed.replace(/\//g, "\\").toLowerCase();
	}
	return trimmed;
}

/**
 * Two process records represent the same OS process if and only if
 * bootId, pid, startTime, and normalized exePath all match.
 */
export function sameProcess(
	expected: ProcessIdentity,
	observed: ProcessIdentity | null | undefined,
	platform: SupportedPlatform = process.platform as SupportedPlatform,
): boolean {
	if (!observed) return false;
	return (
		expected.bootId === observed.bootId &&
		expected.pid === observed.pid &&
		expected.startTime === observed.startTime &&
		normalizeExePath(expected.exePath, platform) ===
			normalizeExePath(observed.exePath, platform)
	);
}

export interface EvaluateLeaseLivenessInput {
	claimed: ProcessIdentity;
	observed: ProcessIdentity | null;
	currentBootId: string;
	lastHeartbeatAt: string;
	nowMs: number;
	ttlMs: number;
	platform?: SupportedPlatform;
}

/**
 * Evaluates whether a claimed root process is still alive or safely residual.
 *
 * Critical invariant (sleep/hibernation & load guard):
 * An expired heartbeat TTL NEVER classifies a process as residual on wall clock
 * alone. If the exact (bootId, pid, startTime, exePath) identity is still alive
 * in the OS, it is classified `alive-stale-heartbeat` (isResidual: false).
 */
export function evaluateLeaseLiveness(
	input: EvaluateLeaseLivenessInput,
): LeaseLivenessEvaluation {
	const platform = input.platform ?? (process.platform as SupportedPlatform);

	if (input.claimed.bootId !== input.currentBootId) {
		return {
			status: "previous-boot",
			isResidual: true,
			reason: "Claim belongs to an earlier OS boot",
		};
	}

	if (!input.observed) {
		return {
			status: "dead",
			isResidual: true,
			reason: "Claimed PID is no longer present in the process table",
		};
	}

	if (input.observed.bootId !== input.claimed.bootId) {
		return {
			status: "previous-boot",
			isResidual: true,
			reason: "Observed bootId differs from claimed bootId",
		};
	}

	if (input.observed.startTime !== input.claimed.startTime) {
		return {
			status: "pid-reused",
			isResidual: true,
			reason: "PID was recycled by a different process with a newer startTime",
		};
	}

	if (
		normalizeExePath(input.observed.exePath, platform) !==
		normalizeExePath(input.claimed.exePath, platform)
	) {
		return {
			status: "exe-mismatch",
			isResidual: true,
			reason: "Executable path at PID no longer matches claimed identity",
		};
	}

	const lastBeatMs = Date.parse(input.lastHeartbeatAt);
	const ageMs = Number.isFinite(lastBeatMs) ? input.nowMs - lastBeatMs : Infinity;

	if (ageMs > input.ttlMs) {
		return {
			status: "alive-stale-heartbeat",
			isResidual: false,
			reason:
				"Heartbeat exceeded TTL (possible sleep/hibernation or heavy load), but process identity is still alive",
		};
	}

	return {
		status: "alive",
		isResidual: false,
		reason: "Process identity matches and heartbeat is fresh",
	};
}

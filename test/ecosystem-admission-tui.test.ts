import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	DEFAULT_PROFILE_FOOTPRINT_BYTES,
	evaluateAdmission,
	evaluatePressureSensor,
	loadProfileFootprints,
	recordProfileFootprint,
} from "../src/ecosystem/admission.js";
import { DEFAULT_THRESHOLDS } from "../src/ecosystem/roles.js";
import type { MachineStatusSnapshot } from "../src/ecosystem/status.js";
import type {
	GpuInfo,
	HardwareProfile,
	LiveSnapshot,
	MemoryInfo,
	VolumeInfo,
} from "../src/ecosystem/types.js";
import {
	buildAgentTuiSnapshot,
	createTuiState,
	reduceTuiState,
	renderAgentTui,
} from "../src/tui.js";
import { DEFAULT_CONFIG } from "../src/config-defaults.js";
import type { CapabilitiesResult } from "../src/types.js";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

function memory(usedPercent: number, totalBytes = 16 * GiB): MemoryInfo {
	const usedBytes = Math.round((usedPercent / 100) * totalBytes);
	return {
		totalBytes,
		availableBytes: Math.max(0, totalBytes - usedBytes),
		usedPercent,
	};
}

function gpu(overrides: Partial<GpuInfo> = {}): GpuInfo {
	return {
		vendor: "nvidia",
		model: "Test GPU",
		vramTotalMb: 12_288,
		vramUsedMb: 1024,
		vramReason: null,
		sharedMemory: false,
		utilizationPct: 10,
		temperatureC: 55,
		temperatureReason: null,
		...overrides,
	};
}

function hardware(thresholds = DEFAULT_THRESHOLDS): HardwareProfile {
	return {
		schemaVersion: 1,
		capturedAt: "2026-12-06T12:00:00.000Z",
		platform: "win32",
		arch: "x64",
		bootId: "boot-test",
		cpu: {
			vendor: "intel",
			model: "Test CPU",
			physicalCores: 8,
			logicalCores: 16,
			temperatureC: null,
			temperatureReason: "unavailable in test",
		},
		memory: memory(20),
		gpus: [gpu()],
		volumes: [],
		volumeRoles: { primaryOs: null, fastScratch: null, coldVault: null },
		thresholds,
	};
}

function emptyCounts(): MachineStatusSnapshot["counts"] {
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

function live(overrides: Partial<LiveSnapshot> = {}): LiveSnapshot {
	return {
		schemaVersion: 1,
		capturedAt: "2026-12-06T12:00:00.000Z",
		bootId: "boot-test",
		memory: memory(20),
		cpuLoadPct: 10,
		gpus: [gpu()],
		volumes: [],
		...overrides,
	};
}

function snapshot(overrides: Partial<MachineStatusSnapshot> = {}): MachineStatusSnapshot {
	const baseHardware = hardware();
	return {
		schemaVersion: 1,
		classifierVersion: 1,
		capturedAt: "2026-12-06T12:00:00.000Z",
		platform: "win32",
		bootId: "boot-test",
		currentUser: "tester",
		hardware: baseHardware,
		live: live(),
		activeSessions: [],
		unreleasedClaimsCount: 0,
		processes: [],
		listeningPorts: [],
		counts: emptyCounts(),
		residuals: [],
		residualClaims: [],
		flags: { userActiveHeavy: [], suspiciousAnomalies: [] },
		externalClaims: [],
		warnings: [],
		...overrides,
	};
}

test("brief RAM spike does not trigger sustained pressure, sustained RAM >= 2 min does", () => {
	const thresholds = { ...DEFAULT_THRESHOLDS, ramAlertFraction: 0.9, ramSustainedMs: 120_000 };
	const high = snapshot({ hardware: hardware(thresholds), live: live({ memory: memory(95) }) });

	const startMs = 1_000_000;
	const brief = evaluatePressureSensor({ snapshot: high, nowMs: startMs });
	assert.equal(brief.ramAlert, false, "a single first sample must not be sustained");
	assert.equal(brief.ramElevated, true);
	assert.equal(brief.state.ramHighSinceMs, startMs);

	const stillBrief = evaluatePressureSensor({
		snapshot: high,
		previousState: brief.state,
		nowMs: startMs + 60_000,
	});
	assert.equal(stillBrief.ramAlert, false, "60s of pressure is still below the 2 minute window");

	const sustained = evaluatePressureSensor({
		snapshot: high,
		previousState: stillBrief.state,
		nowMs: startMs + 120_000,
	});
	assert.equal(sustained.ramAlert, true, "pressure held for 2 minutes must alert");
	assert.equal(sustained.ramLevel, "critical");
	assert.equal(sustained.scanPaused, true);

	// A drop below the fraction resets the window entirely.
	const recovered = evaluatePressureSensor({
		snapshot: snapshot({ hardware: hardware(thresholds), live: live({ memory: memory(40) }) }),
		previousState: sustained.state,
		nowMs: startMs + 130_000,
	});
	assert.equal(recovered.ramAlert, false);
	assert.equal(recovered.state.ramHighSinceMs, null);
});

test("user-active-heavy plus elevated pressure pauses disk scan, lowers priority, and throttles workers", () => {
	const thresholds = { ...DEFAULT_THRESHOLDS, ramAlertFraction: 0.9 };
	const heavy = snapshot({
		hardware: hardware(thresholds),
		live: live({ memory: memory(94) }),
		flags: {
			userActiveHeavy: [{ pid: 4242, name: "devenv" } as MachineStatusSnapshot["flags"]["userActiveHeavy"][number]],
			suspiciousAnomalies: [],
		},
	});

	const pressure = evaluatePressureSensor({ snapshot: heavy, nowMs: 5_000 });
	assert.equal(pressure.userLoadSpike, true);

	const decision = evaluateAdmission({
		requestedWorkers: 4,
		profileName: "work-1",
		snapshot: heavy,
		pressureState: pressure.state,
		nowMs: 5_000,
	});

	assert.equal(decision.pauseDiskScan, true);
	assert.equal(decision.lowerWorkerPriority, true);
	assert.ok(decision.allowedConcurrency < 4, "concurrency must be reduced under human priority");
	assert.ok(
		decision.action === "throttle" || decision.action === "queue",
		`expected throttle or queue, got ${decision.action}`,
	);
	assert.ok(decision.reasons.length > 0);
});

test("high GPU temperature throttles cleanly without ever recommending a kill; null temps never error", () => {
	const thresholds = { ...DEFAULT_THRESHOLDS, gpuTempAlertC: 85 };
	const hotGpu = snapshot({
		hardware: hardware(thresholds),
		live: live({ memory: memory(30), gpus: [gpu({ temperatureC: 97, utilizationPct: 12 })] }),
	});

	const pressure = evaluatePressureSensor({ snapshot: hotGpu, nowMs: 7_000 });
	assert.equal(pressure.gpuHot, true);
	assert.equal(pressure.state.gpuHotSinceMs, 7_000);

	const decision = evaluateAdmission({
		requestedWorkers: 3,
		profileName: "work-1",
		snapshot: hotGpu,
		pressureState: pressure.state,
		nowMs: 7_000,
	});
	assert.ok(decision.allowedConcurrency < 3, "hot GPU must reduce concurrency");
	assert.equal(decision.action, "throttle");
	assert.doesNotMatch(JSON.stringify(decision), /kill/i, "admission must never recommend killing processes");

	// Null CPU and GPU temperature must be handled without throwing or alerting.
	const nullTemps = snapshot({
		hardware: hardware(thresholds),
		live: live({
			memory: memory(25),
			gpus: [gpu({ temperatureC: null, utilizationPct: null })],
		}),
	});
	const noTemp = evaluatePressureSensor({ snapshot: nullTemps, nowMs: 9_000 });
	assert.equal(noTemp.gpuHot, false);
	assert.equal(noTemp.maxGpuTempC, null);
	assert.equal(noTemp.ramAlert, false);
});

test("disk pressure prefers fresher live volume freeBytes over stale static hardware bytes", () => {
	const staleDisk: VolumeInfo = {
		id: "C:",
		mount: "C:\\",
		label: "OS",
		filesystem: "NTFS",
		totalBytes: 256 * GiB,
		// Static scan says 100 GiB free (~39%): no alert on stale data.
		freeBytes: 100 * GiB,
		isSystem: true,
		isRemovable: false,
		isNetwork: false,
		mediaType: "nvme",
		mediaTypeReason: null,
		busType: "NVMe",
	};
	const probe = snapshot({
		hardware: { ...hardware(), volumes: [staleDisk] },
		live: live({
			volumes: [
				// Live probe says only 10 GiB free: < 15% and < 40 GiB floor.
				{ id: "C:", mount: "C:\\", totalBytes: 256 * GiB, freeBytes: 10 * GiB },
			],
		}),
	});

	const pressure = evaluatePressureSensor({ snapshot: probe, nowMs: 1_000 });
	const alert = pressure.diskAlerts.find((entry) => entry.volumeId === "C:");
	assert.ok(alert);
	assert.equal(alert?.freeBytes, 10 * GiB, "live free bytes must override the static snapshot");
	assert.equal(alert?.alert, true, "the fresher live pressure must raise the disk alert");
});

test("recordProfileFootprint and loadProfileFootprints persist rolling per-profile averages in an isolated iduHome", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-admission-footprint-"));
	try {
		recordProfileFootprint({
			profile: "work-1",
			peakRssBytes: 500 * MiB,
			avgRssBytes: 400 * MiB,
			samples: 4,
			iduHome,
		});
		recordProfileFootprint({
			profile: "work-1",
			peakRssBytes: 600 * MiB,
			avgRssBytes: 600 * MiB,
			samples: 2,
			iduHome,
		});

		const profiles = loadProfileFootprints({ iduHome });
		const entry = profiles["work-1"];
		assert.ok(entry, "work-1 footprint must be persisted");
		assert.equal(entry.samples, 6);
		assert.equal(entry.peakRssBytes, 600 * MiB);
		// Rolling mean: (400*4 + 600*2) / 6 = 466.67 MiB.
		assert.ok(Math.abs(entry.avgRssBytes - 466.67 * MiB) < 1 * MiB, `unexpected rolling average ${entry.avgRssBytes}`);

		// A profile with no measurement must fall back to the safe default, never block admission.
		const decision = evaluateAdmission({
			requestedWorkers: 1,
			profileName: "unknown-profile",
			snapshot: snapshot(),
			iduHome,
		});
		assert.equal(decision.action, "proceed");
		assert.ok(decision.allowedConcurrency >= 0);
		assert.ok(DEFAULT_PROFILE_FOOTPRINT_BYTES > 0);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("reduceTuiState toggles the m key between agents and machine, and renderAgentTui renders the machine view", () => {
	const capabilities: CapabilitiesResult = {
		installedClis: [{ name: "pi", command: "pi", available: true }],
		profiles: {
			"work-1": {
				harness: "pi",
				provider: "nan",
				model: "deepseek-v4-flash",
				permissions: "workspace",
				description: "ROL TRABAJO (1º): fast worker.",
			},
		},
		oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false, configurable: false },
	};
	const base = buildAgentTuiSnapshot({
		capabilities,
		config: DEFAULT_CONFIG,
		replaceDefaults: true,
		version: "2.3.0",
		activeFleet: "default",
	});

	let state = createTuiState();
	assert.equal(state.view, "agents");

	const toMachine = reduceTuiState(state, base, { name: "m" });
	assert.equal(toMachine.action, "stay");
	assert.equal(toMachine.state.view, "machine");

	state = reduceTuiState(toMachine.state, base, { name: "m" }).state;
	assert.equal(state.view, "agents");

	const machine: MachineStatusSnapshot = snapshot({
		hardware: hardware(),
		live: live({
			memory: memory(73),
			gpus: [gpu({ model: "RTX Test", utilizationPct: 64, temperatureC: 71 })],
		}),
		activeSessions: [
			{
				sessionId: "ses-1",
				harness: "pi",
				projectPath: "C:/proj",
				osUser: "tester",
				startedAt: "2026-12-06T11:00:00.000Z",
				lastHeartbeatAt: "2026-12-06T12:00:00.000Z",
				ttlMs: 600_000,
			},
		],
		counts: { ...emptyCounts(), "third-party": 3, "user-active-heavy": 1 },
		residualClaims: [
			{
				claimId: "claim-1",
				sessionId: "ses-1",
				pid: 999,
				purpose: "stale worker",
				liveness: "dead",
				reason: "process gone",
			},
		],
		warnings: ["Live process listing returned no rows; process tiers may be incomplete."],
	});

	const withMachine = { ...base, machine };
	const machineState = { ...createTuiState(), view: "machine" as const };
	const frame = renderAgentTui(withMachine, machineState, { width: 120, height: 34, useColor: false });

	assert.match(frame, /IDU-PI Machine/);
	assert.match(frame, /CPU:/);
	assert.match(frame, /RAM:/);
	assert.match(frame, /RTX Test/);
	assert.match(frame, /Sessions:/);
	assert.match(frame, /ses-1/);
	assert.match(frame, /Residual claims:/);
	assert.match(frame, /Live process listing returned no rows/);
	assert.match(frame, /m Volver/i);
});

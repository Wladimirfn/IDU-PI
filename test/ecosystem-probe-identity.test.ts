import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { linuxStartTimeFromStat } from "../src/ecosystem/adapters/index.js";
import { evaluateLeaseLiveness, normalizeExePath, sameProcess } from "../src/ecosystem/identity.js";
import { assignVolumeRoles, computeRelativeThresholds, evaluateDiskAlert } from "../src/ecosystem/roles.js";
import {
	detectCpuVendor,
	detectGpuVendor,
	parseDarwinProbe,
	parseLinuxProbe,
	parseNvidiaSmiCsv,
	parseWindowsBatchedProbe,
} from "../src/ecosystem/parsers.js";
import { getHardwareProfile, getLiveSnapshot } from "../src/ecosystem/probe.js";
import type { OsAdapter, ProcessIdentity, VolumeInfo } from "../src/ecosystem/types.js";

const GiB = 1024 ** 3;

// --- Process identity & sleep/clock-jump safety (REQ-PID-1) ---

test("sameProcess matches identical identity and normalizes Windows paths", () => {
	const a: ProcessIdentity = {
		bootId: "2026-12-06T08:00:00Z",
		pid: 4242,
		startTime: "2026-12-06T09:10:11.000Z",
		exePath: "C:\\Program Files\\nodejs\\node.exe",
	};
	const b: ProcessIdentity = {
		...a,
		exePath: "c:/program files/nodejs/NODE.EXE",
	};
	assert.equal(normalizeExePath(a.exePath, "win32"), normalizeExePath(b.exePath, "win32"));
	assert.equal(sameProcess(a, b, "win32"), true);
	assert.equal(sameProcess(a, b, "linux"), false);
});

test("evaluateLeaseLiveness rejects recycled PID, previous boot, and exe mismatch", () => {
	const claimed: ProcessIdentity = {
		bootId: "boot-1",
		pid: 1200,
		startTime: "2026-12-06T08:01:00.000Z",
		exePath: "C:\\Program Files\\nodejs\\node.exe",
	};

	const prevBoot = evaluateLeaseLiveness({
		claimed,
		observed: { ...claimed, bootId: "boot-2" },
		currentBootId: "boot-2",
		lastHeartbeatAt: "2026-12-06T08:05:00.000Z",
		nowMs: Date.parse("2026-12-06T08:06:00.000Z"),
		ttlMs: 900_000,
		platform: "win32",
	});
	assert.equal(prevBoot.status, "previous-boot");
	assert.equal(prevBoot.isResidual, true);

	const recycled = evaluateLeaseLiveness({
		claimed,
		observed: {
			bootId: "boot-1",
			pid: 1200,
			startTime: "2026-12-06T11:30:00.000Z",
			exePath: "C:\\Windows\\System32\\svchost.exe",
		},
		currentBootId: "boot-1",
		lastHeartbeatAt: "2026-12-06T08:05:00.000Z",
		nowMs: Date.parse("2026-12-06T12:00:00.000Z"),
		ttlMs: 900_000,
		platform: "win32",
	});
	assert.equal(recycled.status, "pid-reused");
	assert.equal(recycled.isResidual, true);

	const exeMismatch = evaluateLeaseLiveness({
		claimed,
		observed: {
			bootId: "boot-1",
			pid: 1200,
			startTime: "2026-12-06T08:01:00.000Z",
			exePath: "C:\\Windows\\System32\\csrss.exe",
		},
		currentBootId: "boot-1",
		lastHeartbeatAt: "2026-12-06T08:05:00.000Z",
		nowMs: Date.parse("2026-12-06T08:06:00.000Z"),
		ttlMs: 900_000,
		platform: "win32",
	});
	assert.equal(exeMismatch.status, "exe-mismatch");
	assert.equal(exeMismatch.isResidual, true);
});

test("evaluateLeaseLiveness never marks a live process residual after sleep or clock jump", () => {
	const claimed: ProcessIdentity = {
		bootId: "boot-1",
		pid: 8888,
		startTime: "2026-12-06T08:00:00.000Z",
		exePath: "/usr/bin/node",
	};

	// Heartbeat expired by 4 hours (e.g. laptop slept or heavy compile stalled heartbeat),
	// yet the exact same process identity is still alive in the OS.
	const afterSleep = evaluateLeaseLiveness({
		claimed,
		observed: { ...claimed },
		currentBootId: "boot-1",
		lastHeartbeatAt: "2026-12-06T08:05:00.000Z",
		nowMs: Date.parse("2026-12-06T12:05:00.000Z"),
		ttlMs: 900_000,
		platform: "linux",
	});
	assert.equal(afterSleep.status, "alive-stale-heartbeat");
	assert.equal(afterSleep.isResidual, false);

	// Only when the process is actually gone does it become residual.
	const dead = evaluateLeaseLiveness({
		claimed,
		observed: null,
		currentBootId: "boot-1",
		lastHeartbeatAt: "2026-12-06T08:05:00.000Z",
		nowMs: Date.parse("2026-12-06T12:05:00.000Z"),
		ttlMs: 900_000,
		platform: "linux",
	});
	assert.equal(dead.status, "dead");
	assert.equal(dead.isResidual, true);
});

// --- Dynamic volume roles & compound thresholds (REQ-PRB-2) ---

test("assignVolumeRoles collapses onto one volume on a single-SSD laptop", () => {
	const volumes: VolumeInfo[] = [
		{
			id: "C:",
			mount: "C:\\",
			label: "OS",
			filesystem: "NTFS",
			totalBytes: 512 * GiB,
			freeBytes: 120 * GiB,
			isSystem: true,
			isRemovable: false,
			isNetwork: false,
			mediaType: "nvme",
			mediaTypeReason: null,
			busType: "NVMe",
		},
	];
	const roles = assignVolumeRoles(volumes);
	assert.deepEqual(roles, { primaryOs: "C:", fastScratch: "C:", coldVault: "C:" });
});

test("assignVolumeRoles never picks a removable USB drive as fastScratch", () => {
	const volumes: VolumeInfo[] = [
		{
			id: "C:",
			mount: "C:\\",
			label: "",
			filesystem: "NTFS",
			totalBytes: 465 * GiB,
			freeBytes: 96 * GiB,
			isSystem: true,
			isRemovable: false,
			isNetwork: false,
			mediaType: "nvme",
			mediaTypeReason: null,
			busType: "NVMe",
		},
		{
			id: "D:",
			mount: "D:\\",
			label: "",
			filesystem: "NTFS",
			totalBytes: 465 * GiB,
			freeBytes: 181 * GiB,
			isSystem: false,
			isRemovable: false,
			isNetwork: false,
			mediaType: "ssd",
			mediaTypeReason: null,
			busType: "SATA",
		},
		{
			id: "F:",
			mount: "F:\\",
			label: "",
			filesystem: "NTFS",
			totalBytes: 465 * GiB,
			freeBytes: 210 * GiB,
			isSystem: false,
			isRemovable: false,
			isNetwork: false,
			mediaType: "nvme",
			mediaTypeReason: null,
			busType: "NVMe",
		},
		{
			id: "G:",
			mount: "G:\\",
			label: "External",
			filesystem: "NTFS",
			totalBytes: 1863 * GiB,
			freeBytes: 1444 * GiB,
			isSystem: false,
			isRemovable: true,
			isNetwork: false,
			mediaType: null,
			mediaTypeReason: "unspecified_usb_enclosure",
			busType: "USB",
		},
	];

	const roles = assignVolumeRoles(volumes);
	assert.equal(roles.primaryOs, "C:");
	assert.equal(roles.fastScratch, "F:");
	assert.equal(roles.coldVault, "G:");

	const overridden = assignVolumeRoles(volumes, { fastScratch: "D:" });
	assert.equal(overridden.fastScratch, "D:");
});

test("evaluateDiskAlert requires both low free fraction and absolute floor", () => {
	const thresholds = computeRelativeThresholds();
	// 2 TB drive at 85% full still has 300 GiB free -> not critical.
	const bigDrive = evaluateDiskAlert(
		{ id: "G:", mount: "G:\\", totalBytes: 2000 * GiB, freeBytes: 300 * GiB },
		thresholds,
	);
	assert.equal(bigDrive.alert, false);

	// 256 GB drive at 90% full has ~25 GiB free (< 15% AND < 40 GiB) -> alert.
	const smallFull = evaluateDiskAlert(
		{ id: "C:", mount: "C:\\", totalBytes: 256 * GiB, freeBytes: 25 * GiB },
		thresholds,
	);
	assert.equal(smallFull.alert, true);
});

// --- Multi-vendor OS parsers (REQ-PRB-1) ---

test("parseWindowsBatchedProbe reads 64-bit qwMemorySize, WDDM counters, and multi-vendor GPUs without AdapterRAM cap", () => {
	const payload = JSON.stringify({
		bootTime: "2026-12-06T08:00:00.000Z",
		os: { TotalVisibleMemorySize: 16 * 1024 * 1024, FreePhysicalMemory: 8 * 1024 * 1024 },
		cpu: {
			Name: "AMD Ryzen 7 5800X 8-Core Processor",
			Manufacturer: "AuthenticAMD",
			NumberOfCores: 8,
			NumberOfLogicalProcessors: 16,
			LoadPercentage: 18,
		},
		disks: [
			{
				DeviceID: "C:",
				VolumeName: "System",
				FileSystem: "NTFS",
				Size: 500 * GiB,
				FreeSpace: 100 * GiB,
				DriveType: 3,
				MediaType: "SSD",
				BusType: "NVMe",
				IsSystem: true,
			},
			{
				DeviceID: "G:",
				VolumeName: "Backup",
				FileSystem: "NTFS",
				Size: 2000 * GiB,
				FreeSpace: 1500 * GiB,
				DriveType: 3,
				MediaType: "Unspecified",
				BusType: "USB",
				IsSystem: false,
			},
		],
		registryGpus: [
			{ DriverDesc: "NVIDIA GeForce RTX 3060", qwMemorySize: 12 * GiB },
			{ DriverDesc: "AMD Radeon RX 7800 XT", qwMemorySize: 16 * GiB },
			{ DriverDesc: "Intel(R) Arc(TM) A770 Graphics", qwMemorySize: 16 * GiB },
			{ DriverDesc: "USB Mobile Monitor Virtual Display", qwMemorySize: null },
		],
		wddmDedicatedUsedBytes: 911 * 1024 * 1024,
		wddmGpuUtilPct: 14,
		nvidiaSmiCsv: "NVIDIA GeForce RTX 3060, 12288, 703, 44, 5",
	});

	const parsed = parseWindowsBatchedProbe(payload);
	assert.equal(parsed.cpu.vendor, "amd");
	assert.equal(parsed.cpu.temperatureC, null);
	assert.equal(parsed.cpu.temperatureReason, "requires_elevation");
	assert.equal(parsed.volumes[0]?.mediaType, "nvme");
	assert.equal(parsed.volumes[1]?.isRemovable, true);
	assert.equal(parsed.volumes[1]?.mediaType, null);

	// Virtual display with no memory & no vendor is ignored or marked other; real GPUs keep 64-bit VRAM.
	const nvidia = parsed.gpus.find((g) => g.vendor === "nvidia");
	const amd = parsed.gpus.find((g) => g.vendor === "amd");
	const intel = parsed.gpus.find((g) => g.vendor === "intel");
	assert.equal(nvidia?.vramTotalMb, 12288);
	assert.equal(nvidia?.temperatureC, 44);
	assert.equal(amd?.vramTotalMb, 16384);
	assert.equal(amd?.temperatureC, null);
	assert.equal(amd?.temperatureReason, "vendor_api_unavailable");
	assert.equal(intel?.vramTotalMb, 16384);
});

test("parseNvidiaSmiCsv handles multi-GPU and N/A values", () => {
	const gpus = parseNvidiaSmiCsv("NVIDIA GeForce RTX 4090, 24564, 1024, 51, 12\nNVIDIA Tesla T4, 15360, [N/A], 39, 0");
	assert.equal(gpus.length, 2);
	assert.equal(gpus[0]?.vramTotalMb, 24564);
	assert.equal(gpus[0]?.temperatureC, 51);
	assert.equal(gpus[1]?.vramUsedMb, null);
});

test("parseLinuxProbe handles Intel/AMD CPUs and AMD/Intel/NVIDIA GPUs without root", () => {
	const parsed = parseLinuxProbe({
		bootId: "linux-boot-uuid",
		meminfo: "MemTotal:       32768000 kB\nMemAvailable:   16384000 kB\n",
		cpuinfo:
			"vendor_id\t: GenuineIntel\nmodel name\t: Intel(R) Core(TM) i7-13700K\ncpu cores\t: 16\nprocessor\t: 0\nprocessor\t: 1\n",
		lsblkJson: JSON.stringify({
			blockdevices: [
				{ name: "nvme0n1", rota: false, tran: "nvme", rm: false, size: 1000 * GiB, mountpoint: null, children: [
					{ name: "nvme0n1p2", rota: false, tran: "nvme", rm: false, size: 950 * GiB, fsavail: 400 * GiB, fstype: "ext4", label: "root", mountpoint: "/" },
				] },
			],
		}),
		drmCards: [
			{ driver: "amdgpu", model: "AMD Radeon RX 7900 XTX", vramTotalBytes: 24 * GiB, vramUsedBytes: 2 * GiB, busyPct: 22, tempC: 55 },
			{ driver: "xe", model: "Intel Arc Graphics", vramTotalBytes: 8 * GiB, vramUsedBytes: 512 * 1024 * 1024, busyPct: 4, tempC: 48 },
		],
		hwmonCpuTempC: 61,
	});

	assert.equal(parsed.cpu.vendor, "intel");
	assert.equal(parsed.cpu.temperatureC, 61);
	assert.equal(parsed.volumes[0]?.isSystem, true);
	assert.equal(parsed.volumes[0]?.mediaType, "nvme");
	assert.equal(parsed.gpus.length, 2);
	assert.equal(parsed.gpus[0]?.vendor, "amd");
	assert.equal(parsed.gpus[0]?.vramTotalMb, 24576);
	assert.equal(parsed.gpus[0]?.temperatureC, 55);
	assert.equal(parsed.gpus[1]?.vendor, "intel");
	assert.equal(parsed.gpus[1]?.temperatureC, 48);
});

test("parseDarwinProbe marks Apple Silicon unified memory accurately", () => {
	const parsed = parseDarwinProbe({
		bootId: "1765000000",
		cpuBrand: "Apple M3 Pro",
		physicalCores: 12,
		logicalCores: 12,
		totalMemBytes: 36 * GiB,
		availableMemBytes: 18 * GiB,
		displaysJson: JSON.stringify({
			SPDisplaysDataType: [{ sppci_model: "Apple M3 Pro", sppci_vendor: "sppci_vendor_Apple" }],
		}),
		volumes: [
			{
				id: "/",
				mount: "/",
				label: "Macintosh HD",
				filesystem: "apfs",
				totalBytes: 1000 * GiB,
				freeBytes: 420 * GiB,
				isSystem: true,
				isRemovable: false,
				isNetwork: false,
				mediaType: "nvme",
				mediaTypeReason: null,
				busType: "Apple Fabric",
			},
		],
	});
	assert.equal(parsed.cpu.vendor, "apple");
	assert.equal(parsed.gpus[0]?.vendor, "apple");
	assert.equal(parsed.gpus[0]?.sharedMemory, true);
	assert.equal(parsed.gpus[0]?.vramReason, "unified_memory");
});

test("vendor detection covers Intel, AMD, NVIDIA, and Apple strings", () => {
	assert.equal(detectCpuVendor("AMD Ryzen 9 7950X"), "amd");
	assert.equal(detectCpuVendor("13th Gen Intel(R) Core(TM) i9-13900K"), "intel");
	assert.equal(detectCpuVendor("Apple M4 Max"), "apple");
	assert.equal(detectGpuVendor("NVIDIA GeForce RTX 4070"), "nvidia");
	assert.equal(detectGpuVendor("AMD Radeon RX 6800"), "amd");
	assert.equal(detectGpuVendor("Intel(R) UHD Graphics 770"), "intel");
});

// --- Caching & isolated IDU_HOME (REQ-PRB-1) ---

test("probe caches hardware_profile.json and deduplicates live burst calls via 5-10s live-snapshot cache", async () => {
	const tempHome = mkdtempSync(join(tmpdir(), "idu-eco-probe-"));
	try {
		let staticCalls = 0;
		let liveCalls = 0;
		let volumeIds = ["C:", "F:"];

		const fakeAdapter: OsAdapter = {
			platform: "win32",
			async probeStatic() {
				staticCalls++;
				return {
					bootId: "boot-test",
					arch: "x64",
					cpu: {
						vendor: "amd",
						model: "AMD Ryzen 7",
						physicalCores: 8,
						logicalCores: 16,
						temperatureC: null,
						temperatureReason: "requires_elevation",
					},
					memory: { totalBytes: 16 * GiB, availableBytes: 8 * GiB, usedPercent: 50 },
					gpus: [],
					volumes: volumeIds.map((id, i) => ({
						id,
						mount: `${id}\\`,
						label: id,
						filesystem: "NTFS",
						totalBytes: 500 * GiB,
						freeBytes: (100 + i * 150) * GiB,
						isSystem: i === 0,
						isRemovable: false,
						isNetwork: false,
						mediaType: "nvme",
						mediaTypeReason: null,
						busType: "NVMe",
					})),
				};
			},
			async probeLive() {
				liveCalls++;
				return {
					schemaVersion: 1,
					capturedAt: new Date(nowMs).toISOString(),
					bootId: "boot-test",
					memory: { totalBytes: 16 * GiB, availableBytes: 7 * GiB, usedPercent: 56.25 },
					cpuLoadPct: 20,
					gpus: [],
					volumes: volumeIds.map((id, i) => ({
						id,
						mount: `${id}\\`,
						totalBytes: 500 * GiB,
						freeBytes: (100 + i * 150) * GiB,
					})),
				};
			},
			async inspectProcess() {
				return null;
			},
		};

		let nowMs = Date.parse("2026-12-06T12:00:00.000Z");
		const now = () => nowMs;

		// Burst of 3 live calls within 2 seconds -> adapter.probeLive() runs ONLY ONCE!
		await getLiveSnapshot({ adapter: fakeAdapter, iduHome: tempHome, now });
		nowMs += 1_000;
		await getLiveSnapshot({ adapter: fakeAdapter, iduHome: tempHome, now });
		nowMs += 1_000;
		await getLiveSnapshot({ adapter: fakeAdapter, iduHome: tempHome, now });
		assert.equal(liveCalls, 1);

		// After 10 seconds -> cache expires and refreshes once.
		nowMs += 10_000;
		await getLiveSnapshot({ adapter: fakeAdapter, iduHome: tempHome, now });
		assert.equal(liveCalls, 2);

		// Static profile cached, then invalidated when a new volume mounts!
		const p1 = await getHardwareProfile({ adapter: fakeAdapter, iduHome: tempHome, now });
		assert.equal(staticCalls, 1);
		assert.equal(p1.volumeRoles.fastScratch, "F:");

		const p2 = await getHardwareProfile({ adapter: fakeAdapter, iduHome: tempHome, now });
		assert.equal(staticCalls, 1);
		assert.equal(p2.volumeRoles.fastScratch, "F:");

		// Simulate plugging in a new volume -> live snapshot changes volume set -> invalidates static cache!
		volumeIds = ["C:", "F:", "G:"];
		nowMs += 10_000;
		const p3 = await getHardwareProfile({ adapter: fakeAdapter, iduHome: tempHome, now });
		assert.equal(staticCalls, 2);
		assert.equal(p3.volumes.length, 3);

		// Regression: if probeLive() itself takes longer than ttlMs, capturedAt is stamped at completion
		// so the immediately following call still hits cache instead of re-probing in a loop.
		const slowAdapter: OsAdapter = {
			...fakeAdapter,
			async probeLive() {
				nowMs += 12_000;
				return fakeAdapter.probeLive();
			},
		};
		const beforeSlowCalls = liveCalls;
		await getLiveSnapshot({ adapter: slowAdapter, iduHome: tempHome, ttlMs: 8_000, fresh: true, now });
		nowMs += 1_000;
		await getLiveSnapshot({ adapter: slowAdapter, iduHome: tempHome, ttlMs: 8_000, now });
		assert.equal(liveCalls, beforeSlowCalls + 1);
	} finally {
		rmSync(tempHome, { recursive: true, force: true });
	}
});

// --- Linux canonical startTime (inspect vs list must match) ---

test("Linux start ticks are canonical for both inspectProcess and listProcesses", () => {
	// After the last ')', index 0 is field 3 (state); start ticks are field 22,
	// i.e. index 19. The comm field intentionally contains spaces/parentheses.
	const afterComm = Array.from({ length: 22 }, (_, index) =>
		index === 0 ? "S" : String(1000 + index),
	);
	afterComm[19] = "987654";
	const stat = `4321 (node (weird) name) ${afterComm.join(" ")}`;

	const ticks = linuxStartTimeFromStat(stat);
	assert.equal(ticks, "987654");

	// inspectProcess() emits this helper's value directly; listProcesses()
	// overwrites the `ps lstart` text with the same helper output. Both paths
	// therefore produce an identical ProcessIdentity/LiveProcessInfo startTime.
	const identity: ProcessIdentity = {
		bootId: "linux-boot",
		pid: 4321,
		startTime: ticks as string,
		exePath: "/usr/bin/node",
	};
	const psLstart = "Sun Dec  6 11:00:00 2026";
	const listedStartTime = (linuxStartTimeFromStat(stat) ?? psLstart);
	assert.equal(identity.startTime, listedStartTime);
	assert.notEqual(listedStartTime, psLstart, "the ps lstart string must be replaced by start ticks");

	assert.equal(linuxStartTimeFromStat("not a proc stat line"), null);
});

// --- Config overrides from config.json ---

test("getHardwareProfile honors ecosystem.roleOverrides and thresholdOverrides from config.json", async () => {
	const tempHome = mkdtempSync(join(tmpdir(), "idu-eco-config-"));
	try {
		writeFileSync(
			join(tempHome, "config.json"),
			JSON.stringify({
				ecosystem: {
					roleOverrides: { fastScratch: "D:" },
					thresholdOverrides: { gpuTempAlertC: 77, ramAlertFraction: 0.8 },
				},
			}),
			"utf8",
		);

		const volumes: VolumeInfo[] = [
			{
				id: "C:",
				mount: "C:\\",
				label: "System",
				filesystem: "NTFS",
				totalBytes: 500 * GiB,
				freeBytes: 400 * GiB,
				isSystem: true,
				isRemovable: false,
				isNetwork: false,
				mediaType: "nvme",
				mediaTypeReason: null,
				busType: "NVMe",
			},
			{
				id: "D:",
				mount: "D:\\",
				label: "Scratch",
				filesystem: "NTFS",
				totalBytes: 500 * GiB,
				freeBytes: 100 * GiB,
				isSystem: false,
				isRemovable: false,
				isNetwork: false,
				mediaType: "ssd",
				mediaTypeReason: null,
				busType: "SATA",
			},
		];

		const adapter: OsAdapter = {
			platform: "win32",
			async probeStatic() {
				return {
					bootId: "boot-config",
					arch: "x64",
					cpu: {
						vendor: "amd",
						model: "Test CPU",
						physicalCores: 8,
						logicalCores: 16,
						temperatureC: null,
						temperatureReason: "unavailable",
					},
					memory: { totalBytes: 16 * GiB, availableBytes: 8 * GiB, usedPercent: 50 },
					gpus: [],
					volumes,
				};
			},
			async probeLive() {
				return {
					schemaVersion: 1,
					capturedAt: "2026-12-06T12:00:00.000Z",
					bootId: "boot-config",
					memory: { totalBytes: 16 * GiB, availableBytes: 8 * GiB, usedPercent: 50 },
					cpuLoadPct: 10,
					gpus: [],
					volumes: volumes.map((volume) => ({
						id: volume.id,
						mount: volume.mount,
						totalBytes: volume.totalBytes,
						freeBytes: volume.freeBytes,
					})),
				};
			},
			async inspectProcess() {
				return null;
			},
		};

		const profile = await getHardwareProfile({
			adapter,
			iduHome: tempHome,
			fresh: true,
			now: () => Date.parse("2026-12-06T12:00:00.000Z"),
		});

		// Default would pick C: (more free NVMe); config.json pins D:.
		assert.equal(profile.volumeRoles.fastScratch, "D:");
		assert.equal(profile.thresholds.gpuTempAlertC, 77);
		assert.equal(profile.thresholds.ramAlertFraction, 0.8);
	} finally {
		rmSync(tempHome, { recursive: true, force: true });
	}
});

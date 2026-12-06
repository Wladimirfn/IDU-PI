import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
	parseDarwinProbe,
	parseDarwinPsAndLsof,
	parseLinuxProbe,
	parseLinuxPsAndSs,
	parseWindowsBatchedProbe,
	parseWindowsProcessesAndPorts,
	type LinuxDrmCardFixture,
} from "../parsers.js";
import type {
	LiveProcessInfo,
	LiveSnapshot,
	ListeningPortInfo,
	OsAdapter,
	ParsedProcessSnapshot,
	ProcessIdentity,
	SupportedPlatform,
	VolumeInfo,
} from "../types.js";

const execFileAsync = promisify(execFile);

async function runExec(
	bin: string,
	args: string[],
	timeoutMs = 10_000,
): Promise<string | null> {
	try {
		const { stdout } = await execFileAsync(bin, args, {
			timeout: timeoutMs,
			windowsHide: true,
			maxBuffer: 4 * 1024 * 1024,
		});
		return stdout;
	} catch {
		return null;
	}
}

async function queryNvidiaSmi(): Promise<string | null> {
	return runExec(
		"nvidia-smi",
		[
			"--query-gpu=name,memory.total,memory.used,temperature.gpu,utilization.gpu",
			"--format=csv,noheader,nounits",
		],
		4_000,
	);
}

// Single batched PowerShell script: collects OS boot time, RAM, CPU, logical+physical disks,
// 64-bit GPU VRAM from Display Class registry (NVIDIA/AMD/Intel), and WDDM GPU counters in ONE spawn.
const WINDOWS_BATCHED_PROBE_SCRIPT = [
	"$ErrorActionPreference='SilentlyContinue';",
	"$os = Get-CimInstance Win32_OperatingSystem;",
	"$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1;",
	"$sysDrive = ($env:SystemDrive).ToUpper();",
	"$parts = Get-Partition | Where-Object { $_.DriveLetter };",
	"$pdisks = Get-PhysicalDisk;",
	"$ldisks = Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -in 2,3,4 };",
	"$disks = @();",
	"foreach ($ld in $ldisks) {",
	"  $letter = $ld.DeviceID.TrimEnd(':');",
	"  $p = $parts | Where-Object { $_.DriveLetter -eq $letter } | Select-Object -First 1;",
	"  $pd = if ($p) { $pdisks | Where-Object { $_.DeviceId -eq \"$($p.DiskNumber)\" } | Select-Object -First 1 } else { $null };",
	"  $disks += [pscustomobject]@{",
	"    DeviceID = $ld.DeviceID; VolumeName = $ld.VolumeName; FileSystem = $ld.FileSystem;",
	"    Size = [double]$ld.Size; FreeSpace = [double]$ld.FreeSpace; DriveType = [int]$ld.DriveType;",
	"    MediaType = if ($pd) { [string]$pd.MediaType } else { $null };",
	"    BusType = if ($pd) { [string]$pd.BusType } else { $null };",
	"    IsSystem = ($ld.DeviceID.ToUpper() -eq $sysDrive);",
	"  };",
	"}",
	"$regGpus = @(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' |",
	"  Where-Object { $_.DriverDesc } | ForEach-Object {",
	"    [pscustomobject]@{ DriverDesc = [string]$_.DriverDesc; qwMemorySize = if ($_.'HardwareInformation.qwMemorySize') { [double]$_.'HardwareInformation.qwMemorySize' } else { $null } }",
	"  });",
	"$wddmUsed = $null; try { $c = (Get-Counter '\\GPU Adapter Memory(*)\\Dedicated Usage' -ErrorAction Stop).CounterSamples | Where-Object { $_.CookedValue -gt 0 } | Measure-Object CookedValue -Sum; $wddmUsed = [double]$c.Sum } catch {}",
	"$wddmUtil = $null; try { $u = (Get-Counter '\\GPU Engine(*)\\Utilization Percentage' -ErrorAction Stop).CounterSamples | Where-Object { $_.CookedValue -gt 0 } | Measure-Object CookedValue -Sum; $wddmUtil = [math]::Min(100, [math]::Round([double]$u.Sum, 1)) } catch {}",
	"[pscustomobject]@{",
	"  bootTime = if ($os.LastBootUpTime) { $os.LastBootUpTime.ToUniversalTime().ToString('o') } else { 'unknown' };",
	"  os = [pscustomobject]@{ TotalVisibleMemorySize = [double]$os.TotalVisibleMemorySize; FreePhysicalMemory = [double]$os.FreePhysicalMemory };",
	"  cpu = [pscustomobject]@{ Name = $cpu.Name; Manufacturer = $cpu.Manufacturer; NumberOfCores = [int]$cpu.NumberOfCores; NumberOfLogicalProcessors = [int]$cpu.NumberOfLogicalProcessors; LoadPercentage = $cpu.LoadPercentage };",
	"  disks = $disks;",
	"  registryGpus = $regGpus;",
	"  wddmDedicatedUsedBytes = $wddmUsed;",
	"  wddmGpuUtilPct = $wddmUtil;",
	"} | ConvertTo-Json -Depth 5 -Compress",
].join(" ");

// Lightweight live script: only volatile RAM, CPU load, and volume free space (no partition/registry walk).
const WINDOWS_LIVE_PROBE_SCRIPT = [
	"$ErrorActionPreference='SilentlyContinue';",
	"$os = Get-CimInstance Win32_OperatingSystem;",
	"$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1;",
	"$sysDrive = ($env:SystemDrive).ToUpper();",
	"$ldisks = Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -in 2,3,4 };",
	"$disks = @($ldisks | ForEach-Object { [pscustomobject]@{ DeviceID = $_.DeviceID; VolumeName = $_.VolumeName; FileSystem = $_.FileSystem; Size = [double]$_.Size; FreeSpace = [double]$_.FreeSpace; DriveType = [int]$_.DriveType; IsSystem = ($_.DeviceID.ToUpper() -eq $sysDrive) } });",
	"[pscustomobject]@{",
	"  bootTime = if ($os.LastBootUpTime) { $os.LastBootUpTime.ToUniversalTime().ToString('o') } else { 'unknown' };",
	"  os = [pscustomobject]@{ TotalVisibleMemorySize = [double]$os.TotalVisibleMemorySize; FreePhysicalMemory = [double]$os.FreePhysicalMemory };",
	"  cpu = [pscustomobject]@{ Name = $cpu.Name; Manufacturer = $cpu.Manufacturer; NumberOfCores = [int]$cpu.NumberOfCores; NumberOfLogicalProcessors = [int]$cpu.NumberOfLogicalProcessors; LoadPercentage = $cpu.LoadPercentage };",
	"  disks = $disks;",
	"} | ConvertTo-Json -Depth 4 -Compress",
].join(" ");

// One batched listing: Win32_Process rows, Get-Process MainWindowHandle and CPU
// seconds, optional UserName, and Get-NetTCPConnection listeners in one spawn.
const WINDOWS_PROCESS_LISTING_SCRIPT = [
	"$ErrorActionPreference='SilentlyContinue';",
	"$os = Get-CimInstance Win32_OperatingSystem;",
	"$procs = @(Get-Process);",
	"$windows = @{};",
	"$cpuSeconds = @{};",
	"foreach ($p in $procs) {",
	"  $id = [int]$p.Id;",
	"  $windows[$id] = [long]$p.MainWindowHandle;",
	"  if ($null -ne $p.CPU) { $cpuSeconds[$id] = [double]$p.CPU };",
	"}",
	"$users = @{};",
	"try { foreach ($p in (Get-Process -IncludeUserName -ErrorAction Stop)) { $users[[int]$p.Id] = [string]$p.UserName } } catch {}",
	"$items = @(Get-CimInstance Win32_Process | ForEach-Object {",
	"  $id = [int]$_.ProcessId;",
	"  [pscustomobject]@{",
	"    pid = $id;",
	"    ppid = [int]$_.ParentProcessId;",
	"    created = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null };",
	"    exePath = [string]$_.ExecutablePath;",
	"    name = [string]$_.Name;",
	"    commandLine = [string]$_.CommandLine;",
	"    rssBytes = [double]$_.WorkingSetSize;",
	"    cpuSeconds = if ($cpuSeconds.ContainsKey($id)) { $cpuSeconds[$id] } else { $null };",
	"    osUser = if ($users.ContainsKey($id)) { $users[$id] } else { $null };",
	"    hasWindow = if ($windows.ContainsKey($id)) { ($windows[$id] -ne 0) } else { $null };",
	"  }",
	"});",
	"$listeners = @(Get-NetTCPConnection -State Listen | ForEach-Object { [pscustomobject]@{ port = [int]$_.LocalPort; pid = [int]$_.OwningProcess; protocol = 'tcp'; address = [string]$_.LocalAddress } });",
	"[pscustomobject]@{ bootTime = if ($os.LastBootUpTime) { $os.LastBootUpTime.ToUniversalTime().ToString('o') } else { 'unknown' }; logicalProcessors = [int]$env:NUMBER_OF_PROCESSORS; processes = $items; listeners = $listeners } | ConvertTo-Json -Depth 5 -Compress",
].join(" ");

function createWindowsAdapter(): OsAdapter {
	// listProcesses and listListeningPorts share one PowerShell spawn when the
	// caller runs them concurrently, which is how the snapshot asks for them.
	let listingPromise: Promise<ParsedProcessSnapshot> | null = null;
	function readProcessListing(): Promise<ParsedProcessSnapshot> {
		if (listingPromise) return listingPromise;
		listingPromise = (async () => {
			const out = await runExec(
				"powershell.exe",
				["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESS_LISTING_SCRIPT],
				15_000,
			);
			if (!out) return { bootId: "unknown", processes: [], ports: [] };
			return parseWindowsProcessesAndPorts(out);
		})().finally(() => {
			listingPromise = null;
		});
		return listingPromise;
	}

	async function runStaticBatched() {
		const [psOut, nvOut] = await Promise.all([
			runExec(
				"powershell.exe",
				["-NoProfile", "-NonInteractive", "-Command", WINDOWS_BATCHED_PROBE_SCRIPT],
				12_000,
			),
			queryNvidiaSmi(),
		]);
		if (!psOut) {
			throw new Error("Windows batched hardware probe returned no output");
		}
		const obj = JSON.parse(psOut) as Record<string, unknown>;
		obj.nvidiaSmiCsv = nvOut;
		return parseWindowsBatchedProbe(JSON.stringify(obj));
	}

	async function runLiveFast() {
		const [psOut, nvOut] = await Promise.all([
			runExec(
				"powershell.exe",
				["-NoProfile", "-NonInteractive", "-Command", WINDOWS_LIVE_PROBE_SCRIPT],
				8_000,
			),
			queryNvidiaSmi(),
		]);
		if (!psOut) {
			throw new Error("Windows live probe returned no output");
		}
		const obj = JSON.parse(psOut) as Record<string, unknown>;
		obj.nvidiaSmiCsv = nvOut;
		return parseWindowsBatchedProbe(JSON.stringify(obj));
	}

	return {
		platform: "win32",
		async probeStatic() {
			const parsed = await runStaticBatched();
			return {
				bootId: parsed.bootId,
				arch: process.arch,
				cpu: parsed.cpu,
				memory: parsed.memory,
				gpus: parsed.gpus,
				volumes: parsed.volumes,
			};
		},
		async probeLive(): Promise<LiveSnapshot> {
			const parsed = await runLiveFast();
			return {
				schemaVersion: 1,
				capturedAt: new Date().toISOString(),
				bootId: parsed.bootId,
				memory: parsed.memory,
				cpuLoadPct: parsed.cpuLoadPct,
				gpus: parsed.gpus,
				volumes: parsed.volumes.map((v) => ({
					id: v.id,
					mount: v.mount,
					totalBytes: v.totalBytes,
					freeBytes: v.freeBytes,
				})),
			};
		},
		async inspectProcess(pid: number): Promise<ProcessIdentity | null> {
			if (!Number.isInteger(pid) || pid <= 0) return null;
			const script =
				`$ErrorActionPreference='SilentlyContinue';` +
				`$os=Get-CimInstance Win32_OperatingSystem;` +
				`$p=Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}";` +
				`if(-not $p){'null'} else {[pscustomobject]@{` +
				`bootId=$os.LastBootUpTime.ToUniversalTime().ToString('o');` +
				`pid=[int]$p.ProcessId;` +
				`startTime=$p.CreationDate.ToUniversalTime().ToString('o');` +
				`exePath=[string]$p.ExecutablePath` +
				`} | ConvertTo-Json -Compress}`;
			const out = await runExec(
				"powershell.exe",
				["-NoProfile", "-NonInteractive", "-Command", script],
				6_000,
			);
			if (!out || out.trim() === "null") return null;
			try {
				const parsed = JSON.parse(out) as ProcessIdentity;
				if (!parsed.exePath || !parsed.startTime) return null;
				return parsed;
			} catch {
				return null;
			}
		},
		async listProcesses(): Promise<LiveProcessInfo[]> {
			return (await readProcessListing()).processes;
		},
		async listListeningPorts(): Promise<ListeningPortInfo[]> {
			return (await readProcessListing()).ports;
		},
	};
}

function readTextSafe(filePath: string): string | null {
	try {
		return readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
}

/**
 * Canonical Linux process start time: field 22 of `/proc/<pid>/stat` (start
 * ticks since boot). Both `inspectProcess()` and `listProcesses()` must use
 * this exact representation; `ps lstart` is a human date string and would make
 * `sameProcess()` fail to match the same process on Linux.
 *
 * The parser splits after the last `)` because the comm field may contain
 * spaces and parentheses. Index 19 of the post-comm fields is field 22.
 */
export function linuxStartTimeFromStat(stat: string): string | null {
	const rparen = stat.lastIndexOf(")");
	if (rparen === -1) return null;
	const fields = stat.slice(rparen + 2).trim().split(/\s+/);
	const startTicks = fields[19];
	if (!startTicks || !/^\d+$/.test(startTicks)) return null;
	return startTicks;
}

function readLinuxHwmonCpuTemp(): number | null {
	const base = "/sys/class/hwmon";
	if (!existsSync(base)) return null;
	try {
		for (const entry of readdirSync(base)) {
			const dir = join(base, entry);
			const name = (readTextSafe(join(dir, "name")) ?? "").trim().toLowerCase();
			if (name === "coretemp" || name === "k10temp" || name === "zenpower") {
				const raw = readTextSafe(join(dir, "temp1_input"));
				if (raw) {
					const milli = Number(raw.trim());
					if (Number.isFinite(milli) && milli > 0) return Math.round(milli / 100) / 10;
				}
			}
		}
	} catch {
		/* ignore */
	}
	return null;
}

function readLinuxDrmCards(): LinuxDrmCardFixture[] {
	const base = "/sys/class/drm";
	if (!existsSync(base)) return [];
	const cards: LinuxDrmCardFixture[] = [];
	try {
		for (const entry of readdirSync(base)) {
			if (!/^card\d+$/.test(entry)) continue;
			const devDir = join(base, entry, "device");
			const uevent = readTextSafe(join(devDir, "uevent")) ?? "";
			const driverMatch = /^DRIVER=(.+)$/m.exec(uevent);
			const driver = driverMatch ? driverMatch[1].trim() : "unknown";
			const vramTotalRaw = readTextSafe(join(devDir, "mem_info_vram_total"));
			const vramUsedRaw = readTextSafe(join(devDir, "mem_info_vram_used"));
			const busyRaw = readTextSafe(join(devDir, "gpu_busy_percent"));

			let tempC: number | null = null;
			const hwmonBase = join(devDir, "hwmon");
			if (existsSync(hwmonBase)) {
				for (const hm of readdirSync(hwmonBase)) {
					const t = readTextSafe(join(hwmonBase, hm, "temp1_input"));
					if (t) {
						const milli = Number(t.trim());
						if (Number.isFinite(milli) && milli > 0) {
							tempC = Math.round(milli / 100) / 10;
							break;
						}
					}
				}
			}

			cards.push({
				driver,
				model: `${driver} (${entry})`,
				vramTotalBytes: vramTotalRaw ? Number(vramTotalRaw.trim()) : null,
				vramUsedBytes: vramUsedRaw ? Number(vramUsedRaw.trim()) : null,
				busyPct: busyRaw ? Number(busyRaw.trim()) : null,
				tempC,
			});
		}
	} catch {
		/* ignore */
	}
	return cards;
}

function createLinuxAdapter(): OsAdapter {
	let listingPromise: Promise<ParsedProcessSnapshot> | null = null;
	function readProcessListing(): Promise<ParsedProcessSnapshot> {
		if (listingPromise) return listingPromise;
		listingPromise = (async () => {
			const bootId = (readTextSafe("/proc/sys/kernel/random/boot_id") ?? "unknown").trim();
			const [psOut, ssOut] = await Promise.all([
				runExec("ps", ["-eo", "pid=,ppid=,lstart=,rss=,pcpu=,user=,comm=,args="], 8_000),
				runExec("ss", ["-ltnpH"], 8_000),
			]);
			return parseLinuxPsAndSs(psOut ?? "", ssOut ?? "", bootId);
		})().finally(() => {
			listingPromise = null;
		});
		return listingPromise;
	}

	async function collect() {
		const bootId = (readTextSafe("/proc/sys/kernel/random/boot_id") ?? "unknown").trim();
		const meminfo = readTextSafe("/proc/meminfo") ?? "";
		const cpuinfo = readTextSafe("/proc/cpuinfo") ?? "";
		const [lsblkOut, nvOut] = await Promise.all([
			runExec("lsblk", ["-J", "-b", "-o", "NAME,ROTA,TRAN,RM,SIZE,FSAVAIL,FSTYPE,LABEL,MOUNTPOINT"]),
			queryNvidiaSmi(),
		]);
		const load1m = os.loadavg()[0] ?? 0;
		const cores = Math.max(1, os.cpus().length);
		const cpuLoadPct = Math.min(100, Math.round((load1m / cores) * 1000) / 10);

		return parseLinuxProbe({
			bootId,
			meminfo,
			cpuinfo,
			lsblkJson: lsblkOut ?? "{}",
			drmCards: readLinuxDrmCards(),
			hwmonCpuTempC: readLinuxHwmonCpuTemp(),
			nvidiaSmiCsv: nvOut,
			cpuLoadPct,
		});
	}

	return {
		platform: "linux",
		async probeStatic() {
			const parsed = await collect();
			return {
				bootId: parsed.bootId,
				arch: process.arch,
				cpu: parsed.cpu,
				memory: parsed.memory,
				gpus: parsed.gpus,
				volumes: parsed.volumes,
			};
		},
		async probeLive(): Promise<LiveSnapshot> {
			const parsed = await collect();
			return {
				schemaVersion: 1,
				capturedAt: new Date().toISOString(),
				bootId: parsed.bootId,
				memory: parsed.memory,
				cpuLoadPct: parsed.cpuLoadPct,
				gpus: parsed.gpus,
				volumes: parsed.volumes.map((v) => ({
					id: v.id,
					mount: v.mount,
					totalBytes: v.totalBytes,
					freeBytes: v.freeBytes,
				})),
			};
		},
		async inspectProcess(pid: number): Promise<ProcessIdentity | null> {
			if (!Number.isInteger(pid) || pid <= 0) return null;
			const stat = readTextSafe(`/proc/${pid}/stat`);
			if (!stat) return null;
			const startTicks = linuxStartTimeFromStat(stat);
			if (!startTicks) return null;
			const exePath = (await runExec("readlink", ["-f", `/proc/${pid}/exe`], 2_000))?.trim();
			if (!exePath) return null;
			const bootId = (readTextSafe("/proc/sys/kernel/random/boot_id") ?? "unknown").trim();
			return { bootId, pid, startTime: startTicks, exePath };
		},
		async listProcesses(): Promise<LiveProcessInfo[]> {
			const listing = await readProcessListing();
			// Replace the `ps lstart` text with the same canonical start ticks
			// `inspectProcess()` returns, so identity comparisons actually match.
			// Fall back to lstart only when /proc/<pid>/stat is unreadable.
			for (const processInfo of listing.processes) {
				const stat = readTextSafe(`/proc/${processInfo.pid}/stat`);
				if (!stat) continue;
				const startTicks = linuxStartTimeFromStat(stat);
				if (startTicks) processInfo.startTime = startTicks;
			}
			return listing.processes;
		},
		async listListeningPorts(): Promise<ListeningPortInfo[]> {
			return (await readProcessListing()).ports;
		},
	};
}

function createDarwinAdapter(): OsAdapter {
	let listingPromise: Promise<ParsedProcessSnapshot> | null = null;
	function readProcessListing(): Promise<ParsedProcessSnapshot> {
		if (listingPromise) return listingPromise;
		listingPromise = (async () => {
			const [psOut, lsofOut, bootOut] = await Promise.all([
				runExec("ps", ["-axo", "pid=,ppid=,lstart=,rss=,pcpu=,user=,comm=,args="], 8_000),
				runExec("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], 8_000),
				runExec("sysctl", ["-n", "kern.boottime"], 4_000),
			]);
			return parseDarwinPsAndLsof(psOut ?? "", lsofOut ?? "", (bootOut ?? "unknown").trim());
		})().finally(() => {
			listingPromise = null;
		});
		return listingPromise;
	}

	async function collect() {
		const [bootOut, brandOut, physOut, displaysOut, dfOut] = await Promise.all([
			runExec("sysctl", ["-n", "kern.boottime"]),
			runExec("sysctl", ["-n", "machdep.cpu.brand_string"]),
			runExec("sysctl", ["-n", "hw.physicalcpu"]),
			runExec("system_profiler", ["SPDisplaysDataType", "-json"]),
			runExec("df", ["-k", "/"]),
		]);

		const volumes: VolumeInfo[] = [];
		if (dfOut) {
			const lines = dfOut.trim().split(/\r?\n/);
			const row = lines[1]?.trim().split(/\s+/);
			if (row && row.length >= 6) {
				const totalBytes = Number(row[1]) * 1024;
				const freeBytes = Number(row[3]) * 1024;
				volumes.push({
					id: "/",
					mount: "/",
					label: "Macintosh HD",
					filesystem: "apfs",
					totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
					freeBytes: Number.isFinite(freeBytes) ? freeBytes : 0,
					isSystem: true,
					isRemovable: false,
					isNetwork: false,
					mediaType: "nvme",
					mediaTypeReason: null,
					busType: "Internal",
				});
			}
		}

		const load1m = os.loadavg()[0] ?? 0;
		const cores = Math.max(1, os.cpus().length);
		return parseDarwinProbe({
			bootId: (bootOut ?? "unknown").trim(),
			cpuBrand: (brandOut ?? os.cpus()[0]?.model ?? "Apple Silicon").trim(),
			physicalCores: physOut ? Number(physOut.trim()) : null,
			logicalCores: cores,
			totalMemBytes: os.totalmem(),
			availableMemBytes: os.freemem(),
			displaysJson: displaysOut ?? "{}",
			volumes,
			cpuLoadPct: Math.min(100, Math.round((load1m / cores) * 1000) / 10),
		});
	}

	return {
		platform: "darwin",
		async probeStatic() {
			const parsed = await collect();
			return {
				bootId: parsed.bootId,
				arch: process.arch,
				cpu: parsed.cpu,
				memory: parsed.memory,
				gpus: parsed.gpus,
				volumes: parsed.volumes,
			};
		},
		async probeLive(): Promise<LiveSnapshot> {
			const parsed = await collect();
			return {
				schemaVersion: 1,
				capturedAt: new Date().toISOString(),
				bootId: parsed.bootId,
				memory: parsed.memory,
				cpuLoadPct: parsed.cpuLoadPct,
				gpus: parsed.gpus,
				volumes: parsed.volumes.map((v) => ({
					id: v.id,
					mount: v.mount,
					totalBytes: v.totalBytes,
					freeBytes: v.freeBytes,
				})),
			};
		},
		async inspectProcess(pid: number): Promise<ProcessIdentity | null> {
			if (!Number.isInteger(pid) || pid <= 0) return null;
			const [bootOut, psOut] = await Promise.all([
				runExec("sysctl", ["-n", "kern.boottime"]),
				runExec("ps", ["-p", String(pid), "-o", "lstart=,comm="]),
			]);
			if (!psOut?.trim()) return null;
			const line = psOut.trim();
			// lstart is fixed 24 chars (e.g. "Sun Dec  6 11:00:00 2026")
			const startTime = line.slice(0, 24).trim();
			const exePath = line.slice(24).trim();
			if (!startTime || !exePath) return null;
			return {
				bootId: (bootOut ?? "unknown").trim(),
				pid,
				startTime,
				exePath,
			};
		},
		async listProcesses(): Promise<LiveProcessInfo[]> {
			return (await readProcessListing()).processes;
		},
		async listListeningPorts(): Promise<ListeningPortInfo[]> {
			return (await readProcessListing()).ports;
		},
	};
}

export function createNativeOsAdapter(
	platform: SupportedPlatform = process.platform as SupportedPlatform,
): OsAdapter {
	if (platform === "win32") return createWindowsAdapter();
	if (platform === "darwin") return createDarwinAdapter();
	return createLinuxAdapter();
}

import type {
	CpuInfo,
	CpuVendor,
	GpuInfo,
	GpuVendor,
	LiveProcessInfo,
	ListeningPortInfo,
	MediaType,
	MemoryInfo,
	ParsedProcessSnapshot,
	VolumeInfo,
} from "./types.js";

const MiB = 1024 * 1024;

export function detectCpuVendor(model: string, manufacturer = ""): CpuVendor {
	const text = `${model} ${manufacturer}`.toLowerCase();
	if (text.includes("apple") || /\bm[1-9]\b/.test(text)) return "apple";
	if (text.includes("amd") || text.includes("ryzen") || text.includes("epyc") || text.includes("authenticamd")) {
		return "amd";
	}
	if (text.includes("intel") || text.includes("genuineintel") || text.includes("xeon")) {
		return "intel";
	}
	return "other";
}

export function detectGpuVendor(model: string, driverOrVendor = ""): GpuVendor {
	const text = `${model} ${driverOrVendor}`.toLowerCase();
	if (text.includes("nvidia") || text.includes("geforce") || text.includes("rtx") || text.includes("quadro") || text.includes("tesla")) {
		return "nvidia";
	}
	if (text.includes("amd") || text.includes("radeon") || text.includes("amdgpu") || text.includes("ati ")) {
		return "amd";
	}
	if (text.includes("intel") || text.includes("arc") || text.includes("iris") || text.includes("uhd graphics") || text.includes("i915") || text === "xe" || text.includes(" xe")) {
		return "intel";
	}
	if (text.includes("apple")) return "apple";
	return "other";
}

function toNumberOrNull(val: unknown): number | null {
	if (typeof val === "number" && Number.isFinite(val)) return val;
	if (typeof val === "string") {
		const trimmed = val.trim();
		if (!trimmed || trimmed.includes("N/A") || trimmed.toLowerCase() === "null") return null;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function buildMemoryInfo(totalBytes: number, availableBytes: number): MemoryInfo {
	const safeTotal = Math.max(0, totalBytes);
	const safeAvail = Math.max(0, Math.min(safeTotal, availableBytes));
	const usedPercent =
		safeTotal > 0 ? Math.round(((safeTotal - safeAvail) / safeTotal) * 10000) / 100 : 0;
	return { totalBytes: safeTotal, availableBytes: safeAvail, usedPercent };
}

/**
 * Parses `nvidia-smi --query-gpu=name,memory.total,memory.used,temperature.gpu,utilization.gpu --format=csv,noheader,nounits`.
 */
export function parseNvidiaSmiCsv(csvText: string): GpuInfo[] {
	const out: GpuInfo[] = [];
	for (const rawLine of csvText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const parts = line.split(",").map((p) => p.trim());
		if (parts.length < 2) continue;
		const model = parts[0];
		const vramTotalMb = toNumberOrNull(parts[1]);
		const vramUsedMb = toNumberOrNull(parts[2]);
		const tempC = toNumberOrNull(parts[3]);
		const utilPct = toNumberOrNull(parts[4]);
		out.push({
			vendor: "nvidia",
			model,
			vramTotalMb,
			vramUsedMb,
			vramReason: vramTotalMb === null ? "nvidia_smi_unavailable" : null,
			sharedMemory: false,
			utilizationPct: utilPct,
			temperatureC: tempC,
			temperatureReason: tempC === null ? "nvidia_smi_unavailable" : null,
		});
	}
	return out;
}

interface RawWindowsProbe {
	bootTime?: string;
	os?: {
		TotalVisibleMemorySize?: number;
		FreePhysicalMemory?: number;
	};
	cpu?: {
		Name?: string;
		Manufacturer?: string;
		NumberOfCores?: number;
		NumberOfLogicalProcessors?: number;
		LoadPercentage?: number | null;
	};
	disks?: Array<{
		DeviceID?: string;
		VolumeName?: string;
		FileSystem?: string | null;
		Size?: number;
		FreeSpace?: number;
		DriveType?: number;
		MediaType?: string | null;
		BusType?: string | null;
		IsSystem?: boolean;
	}>;
	registryGpus?: Array<{
		DriverDesc?: string;
		qwMemorySize?: number | null;
	}>;
	wddmDedicatedUsedBytes?: number | null;
	wddmGpuUtilPct?: number | null;
	nvidiaSmiCsv?: string | null;
}

function parseWindowsMediaType(
	mediaType: string | null | undefined,
	busType: string | null | undefined,
): { mediaType: MediaType; reason: string | null } {
	const bus = (busType ?? "").toLowerCase();
	const media = (mediaType ?? "").toLowerCase();
	if (bus === "usb") {
		return { mediaType: null, reason: "unspecified_usb_enclosure" };
	}
	if (bus === "nvme") return { mediaType: "nvme", reason: null };
	if (media === "ssd" || media === "4") return { mediaType: "ssd", reason: null };
	if (media === "hdd" || media === "3") return { mediaType: "hdd", reason: null };
	return { mediaType: null, reason: media ? `media_${media}` : "media_unspecified" };
}

function isVirtualDisplayAdapter(desc: string): boolean {
	const lower = desc.toLowerCase();
	return (
		lower.includes("virtual display") ||
		lower.includes("mobile monitor") ||
		lower.includes("microsoft basic display") ||
		lower.includes("parsec") ||
		lower.includes("citrix") ||
		lower.includes("iddcx")
	);
}

export function parseWindowsBatchedProbe(jsonText: string): {
	bootId: string;
	cpu: CpuInfo;
	cpuLoadPct: number | null;
	memory: MemoryInfo;
	gpus: GpuInfo[];
	volumes: VolumeInfo[];
} {
	const raw = JSON.parse(jsonText) as RawWindowsProbe;
	const bootId = raw.bootTime?.trim() || "unknown";

	const totalBytes = (raw.os?.TotalVisibleMemorySize ?? 0) * 1024;
	const availBytes = (raw.os?.FreePhysicalMemory ?? 0) * 1024;
	const memory = buildMemoryInfo(totalBytes, availBytes);

	const cpuModel = raw.cpu?.Name?.trim() || "Unknown CPU";
	const cpu: CpuInfo = {
		vendor: detectCpuVendor(cpuModel, raw.cpu?.Manufacturer ?? ""),
		model: cpuModel,
		physicalCores: toNumberOrNull(raw.cpu?.NumberOfCores),
		logicalCores: toNumberOrNull(raw.cpu?.NumberOfLogicalProcessors) ?? 1,
		temperatureC: null,
		temperatureReason: "requires_elevation",
	};

	const cpuLoadPct = toNumberOrNull(raw.cpu?.LoadPercentage);

	const rawDisks = Array.isArray(raw.disks) ? raw.disks : raw.disks ? [raw.disks] : [];
	const volumes: VolumeInfo[] = rawDisks
		.filter((d) => typeof d.DeviceID === "string" && d.DeviceID.length > 0)
		.map((d) => {
			const id = d.DeviceID!.trim().toUpperCase();
			const bus = d.BusType ?? null;
			const isNetwork = d.DriveType === 4;
			const isRemovable =
				d.DriveType === 2 || (bus !== null && bus.toLowerCase() === "usb");
			const media = parseWindowsMediaType(d.MediaType, bus);
			return {
				id,
				mount: id.endsWith("\\") ? id : `${id}\\`,
				label: (d.VolumeName ?? "").trim(),
				filesystem: d.FileSystem ?? null,
				totalBytes: Math.max(0, Number(d.Size ?? 0)),
				freeBytes: Math.max(0, Number(d.FreeSpace ?? 0)),
				isSystem: Boolean(d.IsSystem),
				isRemovable,
				isNetwork,
				mediaType: media.mediaType,
				mediaTypeReason: media.reason,
				busType: bus,
			};
		});

	const nvidiaList = raw.nvidiaSmiCsv ? parseNvidiaSmiCsv(raw.nvidiaSmiCsv) : [];
	const nvidiaByModel = new Map(nvidiaList.map((g) => [g.model.toLowerCase(), g]));

	const rawRegGpus = Array.isArray(raw.registryGpus)
		? raw.registryGpus
		: raw.registryGpus
			? [raw.registryGpus]
			: [];

	const wddmUsedMb =
		raw.wddmDedicatedUsedBytes != null
			? Math.round(raw.wddmDedicatedUsedBytes / MiB)
			: null;
	const wddmUtil = toNumberOrNull(raw.wddmGpuUtilPct);

	const gpus: GpuInfo[] = [];
	const seenModels = new Set<string>();

	for (const entry of rawRegGpus) {
		const model = (entry.DriverDesc ?? "").trim();
		if (!model || isVirtualDisplayAdapter(model)) continue;
		const key = model.toLowerCase();
		if (seenModels.has(key)) continue;
		seenModels.add(key);

		const vendor = detectGpuVendor(model);
		const nv = nvidiaByModel.get(key) ?? (vendor === "nvidia" ? nvidiaList[0] : undefined);
		const qwBytes = toNumberOrNull(entry.qwMemorySize);
		const regVramMb = qwBytes !== null && qwBytes > 0 ? Math.round(qwBytes / MiB) : null;

		const vramTotalMb = nv?.vramTotalMb ?? regVramMb;
		const vramUsedMb = nv?.vramUsedMb ?? (rawRegGpus.length === 1 ? wddmUsedMb : null);
		const utilizationPct = nv?.utilizationPct ?? wddmUtil;
		const temperatureC = nv?.temperatureC ?? null;

		gpus.push({
			vendor,
			model,
			vramTotalMb,
			vramUsedMb,
			vramReason: vramTotalMb === null ? "shared_or_unreported" : null,
			sharedMemory: vramTotalMb === null,
			utilizationPct,
			temperatureC,
			temperatureReason:
				temperatureC !== null
					? null
					: vendor === "nvidia"
						? "nvidia_smi_unavailable"
						: "vendor_api_unavailable",
		});
	}

	// If nvidia-smi reported GPUs missing from the registry pass, include them.
	for (const nv of nvidiaList) {
		if (!seenModels.has(nv.model.toLowerCase())) {
			gpus.push(nv);
		}
	}

	return { bootId, cpu, cpuLoadPct, memory, gpus, volumes };
}

export interface LinuxDrmCardFixture {
	driver: string;
	model: string;
	vramTotalBytes: number | null;
	vramUsedBytes: number | null;
	busyPct: number | null;
	tempC: number | null;
}

export interface ParseLinuxProbeInput {
	bootId: string;
	meminfo: string;
	cpuinfo: string;
	lsblkJson: string;
	drmCards: LinuxDrmCardFixture[];
	hwmonCpuTempC: number | null;
	nvidiaSmiCsv?: string | null;
	cpuLoadPct?: number | null;
}

interface RawLsblkDevice {
	name?: string;
	rota?: boolean | number;
	tran?: string | null;
	rm?: boolean | number;
	size?: number | string;
	fsavail?: number | string | null;
	fstype?: string | null;
	label?: string | null;
	mountpoint?: string | null;
	children?: RawLsblkDevice[];
}

export function parseLinuxProbe(input: ParseLinuxProbeInput): {
	bootId: string;
	cpu: CpuInfo;
	cpuLoadPct: number | null;
	memory: MemoryInfo;
	gpus: GpuInfo[];
	volumes: VolumeInfo[];
} {
	const memTotalMatch = /MemTotal:\s+(\d+)\s+kB/i.exec(input.meminfo);
	const memAvailMatch = /MemAvailable:\s+(\d+)\s+kB/i.exec(input.meminfo);
	const totalBytes = memTotalMatch ? Number(memTotalMatch[1]) * 1024 : 0;
	const availBytes = memAvailMatch ? Number(memAvailMatch[1]) * 1024 : 0;
	const memory = buildMemoryInfo(totalBytes, availBytes);

	const vendorMatch = /vendor_id\s*:\s*(.+)/i.exec(input.cpuinfo);
	const modelMatch = /model name\s*:\s*(.+)/i.exec(input.cpuinfo);
	const coresMatch = /cpu cores\s*:\s*(\d+)/i.exec(input.cpuinfo);
	const processorMatches = input.cpuinfo.match(/^processor\s*:/gm);

	const cpuModel = modelMatch ? modelMatch[1].trim() : "Unknown CPU";
	const cpu: CpuInfo = {
		vendor: detectCpuVendor(cpuModel, vendorMatch ? vendorMatch[1].trim() : ""),
		model: cpuModel,
		physicalCores: coresMatch ? Number(coresMatch[1]) : null,
		logicalCores: processorMatches ? processorMatches.length : 1,
		temperatureC: input.hwmonCpuTempC,
		temperatureReason: input.hwmonCpuTempC === null ? "hwmon_unavailable" : null,
	};

	const volumes: VolumeInfo[] = [];
	try {
		const parsed = JSON.parse(input.lsblkJson) as { blockdevices?: RawLsblkDevice[] };
		const walk = (dev: RawLsblkDevice, parentTran: string | null, parentRota: boolean | null, parentRm: boolean) => {
			const tran = dev.tran ?? parentTran;
			const rota = dev.rota !== undefined ? Boolean(dev.rota) : parentRota;
			const rm = Boolean(dev.rm) || parentRm || (tran?.toLowerCase() === "usb");

			if (dev.mountpoint && !dev.mountpoint.startsWith("[")) {
				const total = Number(dev.size ?? 0);
				const free = Number(dev.fsavail ?? 0);
				let mediaType: MediaType = null;
				let mediaTypeReason: string | null = null;
				if (tran?.toLowerCase() === "usb") {
					mediaType = null;
					mediaTypeReason = "unspecified_usb_enclosure";
				} else if (tran?.toLowerCase() === "nvme") {
					mediaType = "nvme";
				} else if (rota === false) {
					mediaType = "ssd";
				} else if (rota === true) {
					mediaType = "hdd";
				} else {
					mediaTypeReason = "media_unspecified";
				}
				volumes.push({
					id: dev.mountpoint,
					mount: dev.mountpoint,
					label: (dev.label ?? "").trim(),
					filesystem: dev.fstype ?? null,
					totalBytes: Number.isFinite(total) ? total : 0,
					freeBytes: Number.isFinite(free) ? free : 0,
					isSystem: dev.mountpoint === "/",
					isRemovable: rm,
					isNetwork: false,
					mediaType,
					mediaTypeReason,
					busType: tran ?? null,
				});
			}

			for (const child of dev.children ?? []) {
				walk(child, tran, rota, rm);
			}
		};
		for (const root of parsed.blockdevices ?? []) {
			walk(root, null, null, false);
		}
	} catch {
		/* leave volumes empty if lsblk JSON is malformed */
	}

	const gpus: GpuInfo[] = [];
	const nvGpus = input.nvidiaSmiCsv ? parseNvidiaSmiCsv(input.nvidiaSmiCsv) : [];
	gpus.push(...nvGpus);

	for (const card of input.drmCards) {
		const vendor = detectGpuVendor(card.model, card.driver);
		if (vendor === "nvidia" && nvGpus.length > 0) continue;
		const vramTotalMb =
			card.vramTotalBytes !== null ? Math.round(card.vramTotalBytes / MiB) : null;
		const vramUsedMb =
			card.vramUsedBytes !== null ? Math.round(card.vramUsedBytes / MiB) : null;
		gpus.push({
			vendor,
			model: card.model,
			vramTotalMb,
			vramUsedMb,
			vramReason: vramTotalMb === null ? "shared_or_unreported" : null,
			sharedMemory: vramTotalMb === null,
			utilizationPct: card.busyPct,
			temperatureC: card.tempC,
			temperatureReason: card.tempC === null ? "hwmon_unavailable" : null,
		});
	}

	return {
		bootId: input.bootId.trim() || "unknown",
		cpu,
		cpuLoadPct: input.cpuLoadPct ?? null,
		memory,
		gpus,
		volumes,
	};
}

export interface ParseDarwinProbeInput {
	bootId: string;
	cpuBrand: string;
	physicalCores: number | null;
	logicalCores: number;
	totalMemBytes: number;
	availableMemBytes: number;
	displaysJson: string;
	volumes: VolumeInfo[];
	cpuLoadPct?: number | null;
}

export function parseDarwinProbe(input: ParseDarwinProbeInput): {
	bootId: string;
	cpu: CpuInfo;
	cpuLoadPct: number | null;
	memory: MemoryInfo;
	gpus: GpuInfo[];
	volumes: VolumeInfo[];
} {
	const cpu: CpuInfo = {
		vendor: detectCpuVendor(input.cpuBrand),
		model: input.cpuBrand.trim() || "Unknown CPU",
		physicalCores: input.physicalCores,
		logicalCores: input.logicalCores,
		temperatureC: null,
		temperatureReason: "requires_elevation",
	};

	const memory = buildMemoryInfo(input.totalMemBytes, input.availableMemBytes);
	const gpus: GpuInfo[] = [];

	try {
		const parsed = JSON.parse(input.displaysJson) as {
			SPDisplaysDataType?: Array<{
				sppci_model?: string;
				sppci_vendor?: string;
				spdisplays_vram?: string;
				spdisplays_vram_shared?: string;
			}>;
		};
		for (const d of parsed.SPDisplaysDataType ?? []) {
			const model = (d.sppci_model ?? "").trim();
			if (!model) continue;
			const vendor = detectGpuVendor(model, d.sppci_vendor ?? "");
			const isAppleUnified = vendor === "apple";
			let vramTotalMb: number | null = null;
			const vramStr = d.spdisplays_vram ?? d.spdisplays_vram_shared ?? "";
			const gbMatch = /(\d+)\s*GB/i.exec(vramStr);
			const mbMatch = /(\d+)\s*MB/i.exec(vramStr);
			if (gbMatch) vramTotalMb = Number(gbMatch[1]) * 1024;
			else if (mbMatch) vramTotalMb = Number(mbMatch[1]);

			gpus.push({
				vendor,
				model,
				vramTotalMb: isAppleUnified ? null : vramTotalMb,
				vramUsedMb: null,
				vramReason: isAppleUnified
					? "unified_memory"
					: vramTotalMb === null
						? "unreported"
						: null,
				sharedMemory: isAppleUnified || Boolean(d.spdisplays_vram_shared),
				utilizationPct: null,
				temperatureC: null,
				temperatureReason: "requires_elevation",
			});
		}
	} catch {
		/* ignore malformed system_profiler output */
	}

	return {
		bootId: input.bootId.trim() || "unknown",
		cpu,
		cpuLoadPct: input.cpuLoadPct ?? null,
		memory,
		gpus,
		volumes: input.volumes,
	};
}

// --- Live process and listening-port listings --------------------------------

function emptyParsedSnapshot(bootId: string): ParsedProcessSnapshot {
	return { bootId, processes: [], ports: [] };
}

function asRecordArray<T>(value: T | T[] | null | undefined): T[] {
	if (Array.isArray(value)) return value;
	if (value === null || value === undefined) return [];
	return [value];
}

function finiteNumber(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function positiveInt(value: unknown): number | null {
	const parsed = finiteNumber(value);
	if (parsed === null || !Number.isInteger(parsed) || parsed <= 0) return null;
	return parsed;
}

/** Basename that understands both POSIX and Windows separators. */
function executableBasename(raw: string): string {
	const trimmed = raw.trim().replace(/^"+|"+$/g, "");
	if (!trimmed) return "";
	const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	return lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
}

function averageCpuPct(
	createdAt: string | null | undefined,
	cpuSeconds: number | null,
	logicalCores: number,
	nowMs: number,
): number | null {
	if (!createdAt || cpuSeconds === null || cpuSeconds < 0) return null;
	const startedMs = Date.parse(createdAt);
	if (!Number.isFinite(startedMs) || nowMs <= startedMs) return null;
	const elapsedSeconds = (nowMs - startedMs) / 1000;
	if (elapsedSeconds <= 0) return null;
	const cores = Math.max(1, logicalCores);
	const pct = (cpuSeconds / elapsedSeconds / cores) * 100;
	return Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
}

interface RawWindowsProcessRecord {
	pid?: unknown;
	ppid?: unknown;
	created?: unknown;
	exePath?: unknown;
	name?: unknown;
	commandLine?: unknown;
	rssBytes?: unknown;
	cpuPct?: unknown;
	cpuSeconds?: unknown;
	osUser?: unknown;
	hasWindow?: unknown;
}

interface RawWindowsListenerRecord {
	port?: unknown;
	pid?: unknown;
	protocol?: unknown;
	address?: unknown;
}

/**
 * Reads the first present alias. The adapter emits lowerCamel keys, while a
 * raw CIM fixture naturally uses PascalCase; both describe the same process.
 */
function pickField(record: object, ...keys: string[]): unknown {
	const values = record as Record<string, unknown>;
	for (const key of keys) {
		if (values[key] !== undefined && values[key] !== null) return values[key];
	}
	return undefined;
}

/**
 * Windows PowerShell 5.1 `ConvertTo-Json` leaves some control characters
 * (for example U+001A in a command line) unescaped, which makes the payload
 * invalid JSON. Escaping only the non-whitespace control range keeps structural
 * newlines intact while recovering the process listing.
 */
function escapeRawJsonControlCharacters(text: string): string {
	return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, (character) => {
		const code = character.charCodeAt(0).toString(16).padStart(4, "0");
		return `\\u${code}`;
	});
}

interface RawWindowsProcessListing {
	bootTime?: unknown;
	logicalProcessors?: unknown;
	processes?: RawWindowsProcessRecord | RawWindowsProcessRecord[];
	listeners?: RawWindowsListenerRecord | RawWindowsListenerRecord[];
}

/**
 * Parses the single batched Windows payload produced from Win32_Process,
 * Get-Process MainWindowHandle and Get-NetTCPConnection -State Listen.
 */
export function parseWindowsProcessesAndPorts(jsonText: string): ParsedProcessSnapshot {
	let raw: RawWindowsProcessListing;
	try {
		const parsed: unknown = JSON.parse(escapeRawJsonControlCharacters(jsonText));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return emptyParsedSnapshot("unknown");
		}
		raw = parsed as RawWindowsProcessListing;
	} catch {
		return emptyParsedSnapshot("unknown");
	}

	const rawBootTime = pickField(raw, "bootTime", "BootTime");
	const bootId = typeof rawBootTime === "string" && rawBootTime.trim() ? rawBootTime.trim() : "unknown";
	const cores = positiveInt(pickField(raw, "logicalProcessors", "LogicalProcessors")) ?? 1;
	const nowMs = Date.now();
	const processRecords = asRecordArray(
		pickField(raw, "processes", "Processes") as
			| RawWindowsProcessRecord
			| RawWindowsProcessRecord[]
			| undefined,
	);
	const listenerRecords = asRecordArray(
		pickField(raw, "listeners", "Listeners") as
			| RawWindowsListenerRecord
			| RawWindowsListenerRecord[]
			| undefined,
	);

	const processes: LiveProcessInfo[] = [];
	for (const record of processRecords) {
		const pid = positiveInt(pickField(record, "pid", "ProcessId", "ProcessID", "Id"));
		if (pid === null) continue;
		const rawExePath = pickField(record, "exePath", "ExecutablePath", "Path");
		const exePath = typeof rawExePath === "string" ? rawExePath.trim() : "";
		const rawName = pickField(record, "name", "Name");
		const name =
			(typeof rawName === "string" && rawName.trim() ? rawName.trim() : "") ||
			executableBasename(exePath) ||
			`pid-${pid}`;
		const rawCreated = pickField(record, "created", "CreationDate");
		const created = typeof rawCreated === "string" ? rawCreated.trim() : "";
		const explicitCpu = finiteNumber(pickField(record, "cpuPct", "CpuPct"));
		const cpuSeconds = finiteNumber(pickField(record, "cpuSeconds", "CpuSeconds", "CPU"));
		const rawCommandLine = pickField(record, "commandLine", "CommandLine");
		const rawRss = pickField(record, "rssBytes", "WorkingSetSize", "WorkingSet64");
		const rawUser = pickField(record, "osUser", "UserName", "User");
		const rawWindow = pickField(record, "hasWindow", "HasWindow", "MainWindowHandle");
		const hasWindow =
			typeof rawWindow === "boolean"
				? rawWindow
				: typeof rawWindow === "number" && Number.isFinite(rawWindow)
					? rawWindow !== 0
					: null;
		processes.push({
			pid,
			ppid: finiteNumber(pickField(record, "ppid", "ParentProcessId")) ?? 0,
			bootId,
			startTime: created,
			exePath,
			name,
			commandLine: typeof rawCommandLine === "string" ? rawCommandLine : "",
			rssBytes: Math.max(0, finiteNumber(rawRss) ?? 0),
			cpuPct: explicitCpu ?? averageCpuPct(created, cpuSeconds, cores, nowMs),
			osUser: typeof rawUser === "string" && rawUser.trim() ? rawUser.trim() : null,
			hasWindow,
		});
	}

	const ports: ListeningPortInfo[] = [];
	for (const record of listenerRecords) {
		const port = positiveInt(pickField(record, "port", "LocalPort"));
		const pid = finiteNumber(pickField(record, "pid", "OwningProcess", "ProcessId"));
		if (port === null || port > 65535 || pid === null || pid < 0) continue;
		const rawProtocol = pickField(record, "protocol", "Protocol");
		const protocol =
			typeof rawProtocol === "string" && rawProtocol.toLowerCase() === "udp" ? "udp" : "tcp";
		const rawAddress = pickField(record, "address", "LocalAddress");
		ports.push({
			port,
			pid,
			protocol,
			address: typeof rawAddress === "string" && rawAddress.trim() ? rawAddress.trim() : "*",
		});
	}

	return { bootId, processes, ports };
}

const POSIX_PS_ROW_RE = /^\s*(\d+)\s+(\d+)\s+(.{24})\s+(.*)$/;
const POSIX_PS_REST_RE = /^(\d+)\s+([\d.]+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/;

/**
 * Parses `ps -eo pid=,ppid=,lstart=,rss=,pcpu=,user=,comm=,args=` rows.
 * `lstart` is a fixed 24-character field, which keeps the remaining columns
 * unambiguous even when the command line contains spaces.
 */
function parsePosixPsRows(psText: string, bootId: string): LiveProcessInfo[] {
	const processes: LiveProcessInfo[] = [];
	for (const rawLine of psText.split(/\r?\n/)) {
		const line = rawLine.trimEnd();
		if (!line.trim()) continue;
		const head = POSIX_PS_ROW_RE.exec(line);
		if (!head) continue;
		const pid = Number(head[1]);
		const ppid = Number(head[2]);
		const startTime = head[3].trim();
		const rest = POSIX_PS_REST_RE.exec(head[4]);
		if (!Number.isInteger(pid) || pid <= 0 || !rest) continue;

		const rssKiB = Number(rest[1]);
		const cpuPct = Number(rest[2]);
		const osUser = rest[3];
		const comm = rest[4];
		const args = rest[5]?.trim() ?? "";

		let exePath = "";
		if (comm.startsWith("/")) {
			exePath = comm;
		} else {
			const firstArg = args.split(/\s+/)[0] ?? "";
			if (firstArg.startsWith("/")) exePath = firstArg;
		}
		const name = (exePath ? executableBasename(exePath) : executableBasename(comm)) || comm;

		processes.push({
			pid,
			ppid: Number.isInteger(ppid) ? ppid : 0,
			bootId,
			startTime,
			exePath,
			name,
			commandLine: args || comm,
			rssBytes: Number.isFinite(rssKiB) ? Math.max(0, rssKiB) * 1024 : 0,
			cpuPct: Number.isFinite(cpuPct) ? cpuPct : null,
			osUser: osUser || null,
			hasWindow: null,
		});
	}
	return processes;
}

/** Parses `ss -ltnpH` rows; lines without an owner keep pid 0. */
function parseSsListeners(ssText: string): ListeningPortInfo[] {
	const ports: ListeningPortInfo[] = [];
	for (const rawLine of ssText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const head = line.split(/\s+users:/)[0] ?? line;
		const tokens = head.trim().split(/\s+/);
		const local = tokens[3];
		if (!local) continue;
		const separator = local.lastIndexOf(":");
		if (separator <= 0) continue;
		const port = Number(local.slice(separator + 1));
		if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
		const pidMatch = /pid=(\d+)/.exec(line);
		const pid = pidMatch ? Number(pidMatch[1]) : 0;
		ports.push({
			port,
			pid: Number.isInteger(pid) && pid >= 0 ? pid : 0,
			protocol: "tcp",
			address: local.slice(0, separator) || "*",
		});
	}
	return ports;
}

/** Parses `ps` rows plus `ss -ltnpH` output on Linux. */
export function parseLinuxPsAndSs(
	psText: string,
	ssText: string,
	bootId: string,
): ParsedProcessSnapshot {
	const normalizedBootId = bootId.trim() || "unknown";
	return {
		bootId: normalizedBootId,
		processes: parsePosixPsRows(psText, normalizedBootId),
		ports: parseSsListeners(ssText),
	};
}

const LSOF_LISTEN_RE =
	/^(.+?)\s+(\d+)\s+(\S+)\s+(\S+)\s+(IPv[46])\s+(\S+)\s+(\S+)\s+(TCP|UDP)\s+(\S+)(?:\s+\(LISTEN\))?\s*$/;

/** Parses `lsof -nP -iTCP -sTCP:LISTEN` rows. */
function parseLsofListeners(lsofText: string): ListeningPortInfo[] {
	const ports: ListeningPortInfo[] = [];
	for (const rawLine of lsofText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = LSOF_LISTEN_RE.exec(line);
		if (!match) continue;
		const pid = Number(match[2]);
		const protocol = match[8] === "UDP" ? "udp" : "tcp";
		const name = match[9];
		const separator = name.lastIndexOf(":");
		if (!Number.isInteger(pid) || pid <= 0 || separator <= 0) continue;
		const port = Number(name.slice(separator + 1));
		if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
		ports.push({
			port,
			pid,
			protocol,
			address: name.slice(0, separator) || "*",
		});
	}
	return ports;
}

/** Parses `ps` rows plus `lsof -nP -iTCP -sTCP:LISTEN` output on macOS. */
export function parseDarwinPsAndLsof(
	psText: string,
	lsofText: string,
	bootId: string,
): ParsedProcessSnapshot {
	const normalizedBootId = bootId.trim() || "unknown";
	return {
		bootId: normalizedBootId,
		processes: parsePosixPsRows(psText, normalizedBootId),
		ports: parseLsofListeners(lsofText),
	};
}

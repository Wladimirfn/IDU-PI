import type {
	CpuInfo,
	CpuVendor,
	GpuInfo,
	GpuVendor,
	MediaType,
	MemoryInfo,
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

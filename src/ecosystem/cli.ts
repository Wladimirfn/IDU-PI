import { getHardwareProfile } from "./probe.js";
import { evaluateDiskAlert } from "./roles.js";

const GiB = 1024 ** 3;

function formatGiB(bytes: number): string {
	return `${(bytes / GiB).toFixed(1)} GiB`;
}

function printMachineUsage(): void {
	console.log(
		[
			"idu-pi machine — Universal machine-ecosystem layer",
			"",
			"Usage:",
			"  idu-pi machine probe [--json] [--fresh]   Detect CPU, RAM, GPU, volumes & dynamic roles",
			"  idu-pi machine help                       Show this help text",
		].join("\n"),
	);
}

export async function runMachineCli(args: string[]): Promise<void> {
	const sub = args[0] ?? "help";
	const asJson = args.includes("--json");
	const fresh = args.includes("--fresh");

	if (sub === "help" || sub === "--help" || sub === "-h") {
		printMachineUsage();
		return;
	}

	if (sub === "probe") {
		const profile = await getHardwareProfile({ fresh });
		const diskAlerts = profile.volumes.map((v) =>
			evaluateDiskAlert(v, profile.thresholds),
		);

		if (asJson) {
			console.log(JSON.stringify({ profile, diskAlerts }, null, 2));
			return;
		}

		console.log(`Platform: ${profile.platform} (${profile.arch}) · bootId=${profile.bootId}`);
		console.log(
			`CPU: ${profile.cpu.model} [${profile.cpu.vendor}] (${profile.cpu.physicalCores ?? "?"}C/${profile.cpu.logicalCores}T)` +
				(profile.cpu.temperatureC !== null
					? ` · ${profile.cpu.temperatureC}°C`
					: ` · temp: n/a (${profile.cpu.temperatureReason})`),
		);
		console.log(
			`RAM: ${formatGiB(profile.memory.availableBytes)} free / ${formatGiB(profile.memory.totalBytes)} (${profile.memory.usedPercent}% used)`,
		);
		for (const gpu of profile.gpus) {
			const vram =
				gpu.vramTotalMb !== null
					? `${(gpu.vramTotalMb / 1024).toFixed(1)} GiB`
					: `n/a (${gpu.vramReason})`;
			const used = gpu.vramUsedMb !== null ? ` · used ${gpu.vramUsedMb} MiB` : "";
			const temp =
				gpu.temperatureC !== null
					? ` · ${gpu.temperatureC}°C`
					: ` · temp n/a (${gpu.temperatureReason})`;
			console.log(`GPU: ${gpu.model} [${gpu.vendor}] · VRAM ${vram}${used}${temp}`);
		}
		console.log(
			`Roles: primary_os=${profile.volumeRoles.primaryOs ?? "none"} · fast_scratch=${profile.volumeRoles.fastScratch ?? "none"} · cold_vault=${profile.volumeRoles.coldVault ?? "none"}`,
		);
		for (const v of profile.volumes) {
			const alert = diskAlerts.find((a) => a.volumeId === v.id)?.alert ? " [ALERT]" : "";
			const kind = v.mediaType ?? v.mediaTypeReason ?? "unknown";
			const rem = v.isRemovable ? " removable" : "";
			console.log(
				`  ${v.id.padEnd(6)} ${formatGiB(v.freeBytes).padStart(10)} free / ${formatGiB(v.totalBytes).padStart(10)} · ${kind} (${v.busType ?? "?"})${rem}${alert}`,
			);
		}
		return;
	}

	console.error(`Unknown machine subcommand: ${sub}`);
	printMachineUsage();
	process.exit(1);
}

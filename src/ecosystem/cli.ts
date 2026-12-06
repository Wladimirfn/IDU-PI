import { runHousekeeping, type HousekeepingMode } from "./housekeeping.js";
import { getHardwareProfile } from "./probe.js";
import { evaluateDiskAlert } from "./roles.js";

const GiB = 1024 ** 3;

function formatGiB(bytes: number): string {
	return `${(bytes / GiB).toFixed(1)} GiB`;
}

function formatBytes(bytes: number): string {
	const MiB = 1024 ** 2;
	if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)} GiB`;
	if (bytes >= MiB) return `${(bytes / MiB).toFixed(1)} MiB`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${bytes} B`;
}

function printMachineUsage(): void {
	console.log(
		[
			"idu-pi machine — Universal machine-ecosystem layer",
			"",
			"Usage:",
			"  idu-pi machine probe [--json] [--fresh]   Detect CPU, RAM, GPU, volumes & dynamic roles",
			"  idu-pi machine housekeeping [--dry-run] [--apply] [--json]",
			"                                            Retention, stale locks, backups & JSONL compaction",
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

	if (sub === "housekeeping" || sub === "housekeep" || sub === "cleanup") {
		const mode: HousekeepingMode = args.includes("--apply")
			? "apply"
			: args.includes("--dry-run")
				? "dry-run"
				: "auto";
		const report = await runHousekeeping({ mode });

		if (asJson) {
			console.log(JSON.stringify(report, null, 2));
			return;
		}

		console.log(`Housekeeping (${report.mode}) · iduHome=${report.iduHome}`);
		console.log(
			`  ${report.mode === "apply" ? "Reclaimed" : "Reclaimable"}: ${formatBytes(report.reclaimedBytes)}`,
		);
		console.log(
			`  logs pruned: ${report.logsPruned} · summaries preserved: ${report.summariesPreserved} · runtime files pruned: ${report.runtimeFilesPruned}`,
		);
		console.log(
			`  locks reclaimed: ${report.locksReclaimed} · profile backups pruned: ${report.profileBackupsPruned} (named kept: ${report.namedBackupsKept}) · JSONL compacted: ${report.jsonlCompacted}`,
		);
		console.log(`  active runs skipped: ${report.skippedActive}`);
		if (report.mode === "dry-run") {
			console.log("  Dry run: no files were deleted. Re-run with --apply to reclaim.");
		}
		if (report.errors.length > 0) {
			console.error(`  ${report.errors.length} error(s):`);
			for (const error of report.errors) console.error(`    - ${error}`);
		}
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

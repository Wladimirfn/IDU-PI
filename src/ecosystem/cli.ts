import { getIduHome } from "../config-defaults.js";
import { captureProcessIdentity } from "./handshake.js";
import { runHousekeeping, type HousekeepingMode } from "./housekeeping.js";
import { getHardwareProfile } from "./probe.js";
import { findKnownEcosystemServiceByPort } from "./providers.js";
import {
	addClaim,
	heartbeatSession,
	loadRegistryState,
	registerSession,
	releaseAllSessionClaims,
	releaseClaim,
} from "./registry.js";
import { evaluateDiskAlert } from "./roles.js";
import { getScanStates, openDiskIndex, resolveDiskIndexPath } from "./disk/index.js";
import {
	queryColdCandidates,
	queryDuplicatedKnownFolders,
	queryLargestDirectories,
	queryStaleGitRepos,
	queryToolCaches,
} from "./disk/query.js";
import { buildDiskOrganizeReport, buildPlacementProposals } from "./disk/organize.js";
import { loadDiskExclusions, removeDiskExclusion } from "./disk/exclusions.js";
import {
	buildDiskMapPayload,
	DISK_MAP_FOCUSES,
	startDiskMapServer,
	type DiskMapFocus,
} from "./disk/map.js";
import { applyDiskPlan } from "./disk/plan.js";
import {
	getDefaultPrioritySections,
	getDefaultSystemSkipDirs,
	refreshSection,
	scanAllVolumes,
	scanSection,
} from "./disk/scan.js";
import {
	auditStartupEntries,
	collectHostStartupEntries,
	collectRunningProcesses,
	disableStartupEntry,
	restoreStartupEntry,
} from "./startup.js";
import { buildMachineStatusSnapshot, type MachineStatusSnapshot } from "./status.js";
import { applyReap, planReap, REAP_SCOPES, type ReapScope } from "./reap.js";
import type { EcosystemClaimKind, ProcessIdentity } from "./types.js";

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

function readPathFlag(args: string[]): string | undefined {
	const index = args.indexOf("--path");
	if (index === -1) return undefined;
	return args[index + 1];
}

function printMachineUsage(): void {
	console.log(
		[
			"idu-pi machine — Universal machine-ecosystem layer",
			"",
			"Usage:",
			"  idu-pi machine probe [--json] [--fresh]   Detect CPU, RAM, GPU, volumes & dynamic roles",
			"  idu-pi machine status [--json] [--fresh]  Live process/port ecosystem snapshot with 8-tier classification",
			"  idu-pi machine housekeeping [--dry-run] [--apply] [--json]",
			"                                            Retention, stale locks, backups & JSONL compaction",
			"  idu-pi machine claim --session <id> --kind <process|port|artifact> --purpose <text>",
			"                         [--pid <n>] [--port <n>] [--path <p>] [--regenerable]",
			"                         [--stop-hint <cmd>] [--json]",
			"  idu-pi machine reap --plan [--scope <residual|unclaimed|third-party|anomaly>] [--json]",
			"                                            Expiring reap plan for residual processes",
			"  idu-pi machine reap --apply <token> [--include <id1,id2>] [--json]",
			"                                            Revalidate & reclaim an approved plan",
			"  idu-pi machine heartbeat --session <id> [--json]",
			"  idu-pi machine release --session <id> [--claim-id <id> | --all] [--json]",
			"  idu-pi machine disk scan [--path <dir>] [--json]     Index a directory section (metadata only)",
			"  idu-pi machine disk refresh --path <dir> [--json]    Incrementally refresh an indexed section",
			"  idu-pi machine disk status [--json]                  Show indexed sections and totals",
			"  idu-pi machine disk query [--top-heavy] [--duplicates] [--cold-days <n>] [--caches] [--stale-repos] [--json]",
			"                                                       AI-first structured queries over the disk index",
			"  idu-pi machine disk report [--cold-days <n>] [--include-duplicates] [--json]",
			"                                                       Advisory L1/L2/L3 disk report (never deletes files)",
			"  idu-pi machine disk organize [--cold-days <n>] [--json]",
			"                                                       Advisory organize report with placement proposals",
			"  idu-pi machine disk map [--focus ambiguous|all|duplicates|cold|caches] [--cold-days <n>]",
			"                          [--nodes <id1,id2>] [--no-open] [--export-json] [--timeout-ms <n>] [--json]",
			"                                                       Ephemeral RAM-only Floorplan HTML disk map (127.0.0.1)",
			"  idu-pi machine disk apply <planToken> [--json]       Revalidate & apply a 2-phase disk plan (reversible quarantine)",
			"  idu-pi machine disk exclusions [--remove <path>] [--json]",
			"                                                       List or remove Tier-1 disk exclusions (exclusions.json)",
			"  idu-pi machine startup audit [--json]     Read-only third-party background startup audit",
			"  idu-pi machine startup disable <id> [--dry-run] [--apply] [--json]",
			"                                            Reversible user-scope disable (rollback.json; dry-run by default)",
			"  idu-pi machine startup restore <id|all> [--json]",
			"                                            Restore disabled startup entries from rollback.json",
			"  idu-pi machine help                       Show this help text",
			"",
			"claim/heartbeat/release also work from a delegated worker (IDU_WORKER=true).",
		].join("\n"),
	);
}

function flagValue(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index === -1) return undefined;
	const value = args[index + 1];
	if (!value || value.startsWith("--")) return undefined;
	return value;
}

function parseOptionalInt(
	args: string[],
	name: string,
): { ok: true; value?: number } | { ok: false; message: string } {
	const raw = flagValue(args, name);
	if (raw === undefined) return { ok: true };
	const value = Number(raw);
	if (!Number.isInteger(value) || value <= 0) {
		return { ok: false, message: `${name} expects a positive integer, got "${raw}".` };
	}
	return { ok: true, value };
}

function printJson(value: unknown): void {
	console.log(JSON.stringify(value, null, 2));
}

function ensureSession(sessionId: string): void {
	try {
		if (loadRegistryState().sessions.has(sessionId)) return;
		registerSession({
			sessionId,
			harness: process.env.IDU_HARNESS ?? "cli",
			projectPath: process.cwd(),
		});
	} catch {
		/* claim itself reports the real registry failure */
	}
}

async function runClaim(args: string[], asJson: boolean): Promise<void> {
	const sessionId = flagValue(args, "--session");
	if (!sessionId) {
		console.error("machine claim requires --session <id>.");
		process.exitCode = 1;
		return;
	}
	const kindRaw = flagValue(args, "--kind");
	if (kindRaw !== "process" && kindRaw !== "port" && kindRaw !== "artifact") {
		console.error("machine claim requires --kind <process|port|artifact>.");
		process.exitCode = 1;
		return;
	}
	const kind: EcosystemClaimKind = kindRaw;
	const purpose = flagValue(args, "--purpose");
	if (!purpose) {
		console.error("machine claim requires --purpose <text>.");
		process.exitCode = 1;
		return;
	}
	const pid = parseOptionalInt(args, "--pid");
	if (!pid.ok) {
		console.error(pid.message);
		process.exitCode = 1;
		return;
	}
	const port = parseOptionalInt(args, "--port");
	if (!port.ok) {
		console.error(port.message);
		process.exitCode = 1;
		return;
	}

	let identity: ProcessIdentity | undefined;
	if (pid.value !== undefined) {
		const inspected = await captureProcessIdentity(pid.value);
		// Even when inspection fails, keeping the pid gives the audit a cheap
		// liveness fallback through process.kill(pid, 0).
		identity =
			inspected ?? {
				bootId: "unknown",
				pid: pid.value,
				startTime: "",
				exePath: "",
			};
	}

	ensureSession(sessionId);
	try {
		const claim = addClaim({
			sessionId,
			kind,
			purpose,
			identity,
			port: port.value,
			path: flagValue(args, "--path"),
			regenerable: args.includes("--regenerable") ? true : undefined,
			stopHint: flagValue(args, "--stop-hint"),
		});
		if (asJson) {
			printJson({ ok: true, claim });
		} else {
			console.log(`Claimed ${claim.claimId} (${claim.kind}) for session ${claim.sessionId}.`);
		}
	} catch (err) {
		console.error(`Could not record claim: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	}
}

function runHeartbeat(args: string[], asJson: boolean): void {
	const sessionId = flagValue(args, "--session");
	if (!sessionId) {
		console.error("machine heartbeat requires --session <id>.");
		process.exitCode = 1;
		return;
	}
	try {
		const record =
			heartbeatSession(sessionId) ??
			registerSession({
				sessionId,
				harness: process.env.IDU_HARNESS ?? "cli",
				projectPath: process.cwd(),
			});
		if (asJson) {
			printJson({ ok: true, session: record });
		} else {
			console.log(`Heartbeat recorded for session ${sessionId}.`);
		}
	} catch (err) {
		console.error(`Could not record heartbeat: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	}
}

function runRelease(args: string[], asJson: boolean): void {
	const sessionId = flagValue(args, "--session");
	if (!sessionId) {
		console.error("machine release requires --session <id>.");
		process.exitCode = 1;
		return;
	}
	const claimId = flagValue(args, "--claim-id");
	try {
		if (claimId) {
			const result = releaseClaim(claimId, sessionId);
			if (asJson) printJson(result);
			else if (result.ok) console.log(`Released claim ${claimId}.`);
			if (!result.ok) {
				if (!asJson) {
					console.error(
						result.reason === "not_owner"
							? `Session ${sessionId} does not own claim ${claimId}.`
							: result.reason === "already_released"
								? `Claim ${claimId} was already released.`
								: `Claim ${claimId} was not found.`,
					);
				}
				process.exitCode = 1;
			}
			return;
		}

		const released = releaseAllSessionClaims(sessionId);
		if (asJson) printJson({ ok: true, released });
		else console.log(`Released ${released} claim(s) for session ${sessionId}.`);
	} catch (err) {
		console.error(`Could not release claims: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	}
}

function parseIncludeList(args: string[]): string[] {
	const raw = flagValue(args, "--include");
	if (!raw) return [];
	return raw
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
}

async function runReapCli(args: string[], asJson: boolean): Promise<void> {
	const applyIndex = args.indexOf("--apply");
	if (applyIndex !== -1) {
		const token = args[applyIndex + 1];
		if (!token || token.startsWith("--")) {
			console.error("machine reap --apply requires a plan token.");
			process.exitCode = 1;
			return;
		}
		try {
			const report = await applyReap({ planToken: token, include: parseIncludeList(args) });
			if (asJson) {
				printJson(report);
			} else if (!report.ok) {
				console.error(`Reap refused: ${report.reason ?? "unknown reason"}`);
			} else {
				console.log(`Reap applied ${report.planToken}`);
				console.log(
					`  RAM free: ${formatBytes(report.ramFreeBeforeBytes)} -> ${formatBytes(report.ramFreeAfterBytes)} (freed ${formatBytes(report.freedBytes)})`,
				);
				console.log(
					`  terminated: ${report.terminated.length} · skipped: ${report.skipped.length}`,
				);
				for (const outcome of report.terminated) {
					console.log(`    - ${outcome.targetId} pid ${outcome.pid}: ${outcome.reason}`);
				}
				for (const outcome of report.skipped) {
					console.log(
						`    - skipped ${outcome.targetId} pid ${outcome.pid}: ${outcome.reason}`,
					);
				}
				for (const kept of report.keptAliveSummary) {
					if (kept.count > 0) {
						console.log(`  kept alive: ${kept.category} ${kept.count} — ${kept.reason}`);
					}
				}
			}
			if (!report.ok) process.exitCode = 1;
		} catch (err) {
			console.error(`Machine reap failed: ${err instanceof Error ? err.message : String(err)}`);
			process.exitCode = 1;
		}
		return;
	}

	if (!args.includes("--plan")) {
		console.error("machine reap requires --plan or --apply <token>.");
		process.exitCode = 1;
		return;
	}

	const scopeRaw = flagValue(args, "--scope") ?? "residual";
	if (!REAP_SCOPES.includes(scopeRaw as ReapScope)) {
		console.error(
			`--scope expects one of: ${REAP_SCOPES.join(", ")}, got "${scopeRaw}".`,
		);
		process.exitCode = 1;
		return;
	}

	try {
		const plan = await planReap({ scope: scopeRaw as ReapScope });
		if (asJson) {
			printJson(plan);
			return;
		}
		console.log(`Reap plan ${plan.planToken} (${plan.scope}) · expires ${plan.expiresAt}`);
		console.log(
			`  ${plan.targets.length} target(s)${plan.ramFreeBytes !== null ? ` · ${formatBytes(plan.ramFreeBytes)} RAM free` : ""}`,
		);
		for (const target of plan.targets) {
			const hint = target.stopHint ? ` · stop hint: ${target.stopHint}` : "";
			console.log(
				`  ${target.targetId} pid ${target.pid} ${target.category} ${formatBytes(target.rssBytes)} — ${target.reason}${hint}`,
			);
		}
		if (plan.targets.length === 0) {
			console.log("  Nothing reclaimable in this scope.");
		}
		for (const kept of plan.neverTargeted) {
			if (kept.count > 0) console.log(`  kept alive: ${kept.category} ${kept.count}`);
		}
		if (plan.targets.length > 0) {
			const include =
				plan.scope === "residual"
					? ""
					: ` --include ${plan.targets.slice(0, 2).map((target) => target.targetId).join(",")}`;
			console.log("");
			console.log(`Apply with: idu-pi machine reap --apply ${plan.planToken}${include}`);
		}
	} catch (err) {
		console.error(`Machine reap failed: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	}
}

async function runStartupCli(args: string[], asJson: boolean): Promise<void> {
	const sub = args[0] ?? "audit";

	if (sub === "audit") {
		const [entries, running] = await Promise.all([
			collectHostStartupEntries(),
			collectRunningProcesses(),
		]);
		const items = auditStartupEntries(entries, running);

		if (asJson) {
			printJson(items);
			return;
		}

		const candidates = items.filter((item) => item.recommendation === "candidate");
		const savings = candidates.reduce((sum, item) => sum + item.estimatedRamBytes, 0);
		console.log("idu-pi machine startup audit — third-party background startup");
		if (items.length === 0) {
			console.log("  No startup entries detected (or the OS probe was unavailable).");
			return;
		}
		for (const item of items) {
			const ram =
				item.estimatedRamBytes > 0 ? ` · ~${formatBytes(item.estimatedRamBytes)}` : "";
			const pids = item.runningPids.length > 0 ? ` · pid ${item.runningPids.join(",")}` : "";
			console.log(
				`  [${item.recommendation}] ${item.entry.name} (${item.entry.source}, ${item.entry.scope})${ram}${pids}`,
			);
			console.log(`      ${item.reason}`);
		}
		console.log(
			`  candidates: ${candidates.length} · estimated RAM reclaimable: ${formatBytes(savings)}`,
		);
		return;
	}

	if (sub === "disable") {
		const id = args[1];
		if (!id || id.startsWith("--")) {
			console.error("machine startup disable requires <id>.");
			process.exitCode = 1;
			return;
		}
		const entries = await collectHostStartupEntries();
		const target = entries.find((entry) => entry.id === id);
		if (!target) {
			console.error(`No startup entry with id ${id}. Run 'machine startup audit' first.`);
			process.exitCode = 1;
			return;
		}

		// Default to a dry run: the OS is only touched with an explicit --apply.
		const apply = args.includes("--apply");
		const dryRun = !apply || args.includes("--dry-run");
		const result = await disableStartupEntry(target, { dryRun });

		if (asJson) {
			printJson(result);
		} else if (result.ok && result.dryRun) {
			console.log(`Dry run: ${target.name} (${target.source}) would be disabled.`);
			console.log(`  prior state: ${JSON.stringify(result.priorState)}`);
			console.log(`  actions: ${JSON.stringify(result.plannedActions)}`);
			console.log("  Re-run with --apply to apply. rollback.json is written before anything changes.");
		} else if (result.ok) {
			console.log(`Disabled ${target.name} (${target.source}). rollbackId=${result.rollbackId}`);
			console.log("  Restore any time with 'machine startup restore all'.");
		} else {
			console.log(`Did not disable ${target.name}: ${result.reason}`);
		}

		if (!result.ok) process.exitCode = 1;
		return;
	}

	if (sub === "restore") {
		const idOrAll = args[1] && !args[1].startsWith("--") ? args[1] : "all";
		const result = await restoreStartupEntry(idOrAll);

		if (asJson) {
			printJson(result);
		} else if (result.ok) {
			console.log(`Restored ${result.restored} startup entr${result.restored === 1 ? "y" : "ies"}.`);
		} else {
			console.log(`Nothing restored: ${result.reason ?? result.errors.join("; ")}`);
		}

		if (!result.ok) process.exitCode = 1;
		return;
	}

	console.error(`Unknown machine startup subcommand: ${sub}`);
	printMachineUsage();
	process.exitCode = 1;
}

function formatGpuLines(snapshot: MachineStatusSnapshot): string[] {
	const gpus = snapshot.live?.gpus ?? snapshot.hardware?.gpus ?? [];
	const lines: string[] = [];
	for (const gpu of gpus) {
		const vram =
			gpu.vramTotalMb !== null ? `${(gpu.vramTotalMb / 1024).toFixed(1)} GiB VRAM` : "VRAM n/a";
		const used = gpu.vramUsedMb !== null ? ` · ${gpu.vramUsedMb} MiB used` : "";
		const util = gpu.utilizationPct !== null ? ` · ${gpu.utilizationPct}% util` : "";
		const temp = gpu.temperatureC !== null ? ` · ${gpu.temperatureC}°C` : "";
		lines.push(`GPU: ${gpu.model} · ${vram}${used}${util}${temp}`);
	}
	return lines;
}

function printMachineStatus(snapshot: MachineStatusSnapshot): void {
	console.log(`Machine status · ${snapshot.platform} · bootId=${snapshot.bootId || "unknown"}`);

	const hardware = snapshot.hardware;
	if (hardware) {
		console.log(
			`CPU: ${hardware.cpu.model} [${hardware.cpu.vendor}] · ${hardware.cpu.physicalCores ?? "?"}C/${hardware.cpu.logicalCores}T`,
		);
	} else {
		console.log("CPU: hardware probe unavailable");
	}

	const memory = snapshot.live?.memory ?? hardware?.memory ?? null;
	if (memory) {
		console.log(
			`RAM: ${formatGiB(memory.availableBytes)} free / ${formatGiB(memory.totalBytes)} (${memory.usedPercent}% used)`,
		);
	} else {
		console.log("RAM: live metric unavailable");
	}
	for (const line of formatGpuLines(snapshot)) console.log(line);

	const sessionIds = snapshot.activeSessions.map((session) => session.sessionId);
	console.log(
		`Sessions: ${sessionIds.length} active${sessionIds.length > 0 ? ` (${sessionIds.join(", ")})` : ""} · ${snapshot.unreleasedClaimsCount} unreleased claim(s)`,
	);

	const counts = snapshot.counts;
	console.log(
		`Processes: ${snapshot.processes.length} · protected ${counts.protected} · owned-live ${counts["owned-live"]} · owned-residual ${counts["owned-residual"]} · ecosystem-service ${counts["ecosystem-service"]} · unclaimed-agent ${counts["unclaimed-agent"]} · user-active-heavy ${counts["user-active-heavy"]} · suspicious-anomaly ${counts["suspicious-anomaly"]} · third-party ${counts["third-party"]}`,
	);

	if (snapshot.listeningPorts.length > 0) {
		const shown = snapshot.listeningPorts.slice(0, 10).map((port) => {
			const service = findKnownEcosystemServiceByPort(port.port);
			return service ? `${port.port} (${service})` : `${port.port}`;
		});
		const rest = snapshot.listeningPorts.length - shown.length;
		console.log(`Listening ports: ${shown.join(", ")}${rest > 0 ? `, +${rest} more` : ""}`);
	} else {
		console.log("Listening ports: none reported");
	}

	console.log(
		`Residuals: ${snapshot.residuals.length} process(es) · ${snapshot.residualClaims.length} claim(s)`,
	);
	for (const process of snapshot.residuals.slice(0, 8)) {
		const liveness = process.liveness ? ` (${process.liveness})` : "";
		console.log(`  pid ${process.pid} ${process.name}${liveness} — ${process.reason}`);
	}
	for (const claim of snapshot.residualClaims.slice(0, 8)) {
		console.log(
			`  claim ${claim.claimId} (session ${claim.sessionId}, pid ${claim.pid ?? "?"}) — ${claim.liveness}: ${claim.reason}`,
		);
	}

	const heavy = snapshot.flags.userActiveHeavy;
	const suspicious = snapshot.flags.suspiciousAnomalies;
	if (heavy.length > 0 || suspicious.length > 0) {
		const parts: string[] = [];
		if (heavy.length > 0) {
			parts.push(
				`${heavy.length} heavy foreground (${heavy.map((process) => `pid ${process.pid} ${process.name}`).join(", ")})`,
			);
		}
		if (suspicious.length > 0) {
			parts.push(
				`${suspicious.length} suspicious advisory (${suspicious.map((process) => `pid ${process.pid} ${process.name}`).join(", ")})`,
			);
		}
		console.log(`Attention: ${parts.join(" · ")}`);
	} else {
		console.log("Attention: none");
	}

	for (const warning of snapshot.warnings) {
		console.error(`Warning: ${warning}`);
	}
}

export async function runMachineCli(args: string[]): Promise<void> {
	const sub = args[0] ?? "help";
	const asJson = args.includes("--json");
	const fresh = args.includes("--fresh");

	if (sub === "help" || sub === "--help" || sub === "-h") {
		printMachineUsage();
		return;
	}

	if (sub === "status") {
		try {
			const snapshot = await buildMachineStatusSnapshot({ fresh });
			if (asJson) {
				printJson(snapshot);
				return;
			}
			printMachineStatus(snapshot);
		} catch (err) {
			console.error(
				`Machine status failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			process.exitCode = 1;
		}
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

	if (sub === "claim") {
		await runClaim(args.slice(1), asJson);
		return;
	}

	if (sub === "heartbeat") {
		runHeartbeat(args.slice(1), asJson);
		return;
	}

	if (sub === "release") {
		runRelease(args.slice(1), asJson);
		return;
	}

	if (sub === "startup") {
		await runStartupCli(args.slice(1), asJson);
		return;
	}

	if (sub === "reap") {
		await runReapCli(args.slice(1), asJson);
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

	if (sub === "disk") {
		await runMachineDiskCli(args.slice(1), asJson);
		return;
	}

	console.error(`Unknown machine subcommand: ${sub}`);
	printMachineUsage();
	process.exit(1);
}

async function runMachineDiskCli(args: string[], asJson: boolean): Promise<void> {
	const action = args[0] ?? "status";
	const targetPath = readPathFlag(args);

	if (action === "scan") {
		const scanAll = args.includes("--all");
		const volFlag = flagValue(args, "--volume");
		if (scanAll) {
			const hardware = await getHardwareProfile({});
			const includeRemovable = !args.includes("--no-removable");
			const results = await scanAllVolumes({
				volumes: hardware.volumes,
				includeRemovable,
				lowPriority: true,
				onVolumeStart: (v) => {
					if (!asJson) console.log(`Scanning ${v.id} (${v.mount})...`);
				},
			});
			if (asJson) {
				console.log(JSON.stringify({ ok: true, results }, null, 2));
				return;
			}
			for (const r of results) {
				console.log(
					`Scanned ${r.sectionPath} (${r.volId}) — ${r.status} · ${r.dirsScanned} dirs · ${r.filesScanned} files · ${formatBytes(r.totalBytes)}`,
				);
			}
			return;
		}
		if (volFlag) {
			const hardware = await getHardwareProfile({});
			const matched = hardware.volumes.find(
				(v) => !v.isNetwork && v.id.toLowerCase() === volFlag.trim().toLowerCase(),
			);
			if (!matched) {
				console.error(
					`Unknown volume "${volFlag}". Detected: ${hardware.volumes.filter((v) => !v.isNetwork).map((v) => v.id).join(", ") || "none"}`,
				);
				process.exit(1);
			}
			const result = await scanSection({
				rootPath: matched.mount,
				volId: matched.id,
				lowPriority: true,
				skipDirs: getDefaultSystemSkipDirs(matched.mount),
			});
			if (asJson) {
				console.log(JSON.stringify(result, null, 2));
				return;
			}
			console.log(
				`Scanned ${result.sectionPath} (${result.volId}) — ${result.status} · ${result.dirsScanned} dirs · ${result.filesScanned} files · ${formatBytes(result.totalBytes)}`,
			);
			return;
		}
		const rootPath = targetPath ?? process.cwd();
		const result = await scanSection({ rootPath, lowPriority: true });
		if (asJson) {
			console.log(JSON.stringify(result, null, 2));
			return;
		}
		console.log(
			`Scanned ${result.sectionPath} — ${result.status} · ${result.dirsScanned} dirs · ${result.filesScanned} files · ${formatBytes(result.totalBytes)}`,
		);
		return;
	}

	if (action === "refresh") {
		if (!targetPath) {
			console.error("Usage: idu-pi machine disk refresh --path <dir> [--json]");
			process.exit(1);
		}
		const result = await refreshSection({ sectionPath: targetPath });
		if (asJson) {
			console.log(JSON.stringify(result, null, 2));
			return;
		}
		console.log(
			`Refreshed ${result.sectionPath} — ${result.status} · ${result.dirsScanned} dirs · ${result.filesScanned} files · ${formatBytes(result.totalBytes)}`,
		);
		return;
	}

	if (action === "status") {
		const handle = openDiskIndex({});
		let states;
		try {
			states = getScanStates(handle.db);
		} finally {
			handle.close();
		}
		let hardware = null;
		try {
			hardware = await getHardwareProfile({});
		} catch {
			hardware = null;
		}
		const volumes = (hardware?.volumes ?? [])
			.filter((v) => !v.isNetwork)
			.map((v) => {
				const matched = states.filter(
					(s) => s.volId && s.volId.toLowerCase() === v.id.toLowerCase(),
				);
				return {
					id: v.id,
					mount: v.mount,
					label: v.label,
					freeBytes: v.freeBytes,
					totalBytes: v.totalBytes,
					indexedSections: matched.length,
					status: matched.length === 0 ? "unindexed" : "indexed",
				};
			});

		if (asJson) {
			console.log(
				JSON.stringify({ dbPath: resolveDiskIndexPath({}), volumes, sections: states }, null, 2),
			);
			return;
		}

		console.log(`Disk index: ${resolveDiskIndexPath({})}`);
		if (volumes.length > 0) {
			console.log("Volumes:");
			for (const v of volumes) {
				const tag = v.status === "indexed" ? `indexed (${v.indexedSections} section(s))` : "unindexed";
				console.log(
					`  ${v.id.padEnd(5)} ${formatGiB(v.freeBytes).padStart(9)} free / ${formatGiB(v.totalBytes).padStart(9)} · ${tag}${v.label ? ` · ${v.label}` : ""}`,
				);
			}
		}
		if (states.length === 0) {
			console.log(
				`No sections indexed yet. Run 'idu-pi machine disk scan --all' or scan hot sections: ${getDefaultPrioritySections().join(", ") || "none detected"}`,
			);
			return;
		}
		console.log("Indexed sections:");
		for (const state of states) {
			const scannedAt = state.scannedAt ?? "never";
			console.log(
				`  ${state.sectionPath} · ${state.status} · ${scannedAt} · ${state.dirsScanned} dirs · ${state.filesScanned} files · ${formatBytes(state.totalBytes)}`,
			);
		}
		return;
	}

	if (action === "query") {
		const handle = openDiskIndex({});
		try {
			const coldDays = parseOptionalInt(args, "--cold-days");
			if (!coldDays.ok) {
				console.error(coldDays.message);
				process.exit(1);
			}
			const wantTopHeavy = args.includes("--top-heavy");
			const wantDuplicates = args.includes("--duplicates");
			const wantCaches = args.includes("--caches");
			const wantStaleRepos = args.includes("--stale-repos");
			const showAll =
				!wantTopHeavy && !wantDuplicates && !wantCaches && !wantStaleRepos && coldDays.value === undefined;

			const payload: Record<string, unknown> = { dbPath: handle.dbPath };
			if (showAll || wantTopHeavy) {
				payload.largestDirectories = queryLargestDirectories(handle.db, { limit: 20, minBytes: 1 });
			}
			if (showAll || wantDuplicates) {
				payload.duplicatedKnownFolders = queryDuplicatedKnownFolders(handle.db);
			}
			if (showAll || wantCaches) {
				payload.toolCaches = queryToolCaches(handle.db);
			}
			if (showAll || wantStaleRepos) {
				payload.staleGitRepos = await queryStaleGitRepos(handle.db, {});
			}
			if (coldDays.value !== undefined) {
				payload.coldCandidates = queryColdCandidates(handle.db, { olderThanDays: coldDays.value });
			}

			if (asJson) {
				console.log(JSON.stringify(payload, null, 2));
				return;
			}
			printDiskQuerySummary(payload);
			return;
		} finally {
			handle.close();
		}
	}

	if (action === "report" || action === "organize") {
		const coldDays = parseOptionalInt(args, "--cold-days");
		if (!coldDays.ok) {
			console.error(coldDays.message);
			process.exit(1);
		}
		const handle = openDiskIndex({});
		try {
			const report = await buildDiskOrganizeReport({
				db: handle.db,
				coldDays: coldDays.value,
				includeDuplicates: args.includes("--include-duplicates"),
				iduHome: getIduHome(),
			});
			if (action === "organize") {
				const profile = await getHardwareProfile({});
				report.placementProposals = buildPlacementProposals({
					caches: report.toolCaches,
					volumes: profile.volumes,
					volumeRoles: profile.volumeRoles,
					projectVolumeIds: profile.volumeRoles.primaryOs ? [profile.volumeRoles.primaryOs] : [],
					platform: profile.platform,
				}).proposals;
			}

			if (asJson) {
				console.log(JSON.stringify(report, null, 2));
				return;
			}
			printDiskReportSummary(report, action);
			return;
		} finally {
			handle.close();
		}
	}

	if (action === "map") {
		const focusRaw = flagValue(args, "--focus") ?? "ambiguous";
		if (!DISK_MAP_FOCUSES.includes(focusRaw as DiskMapFocus)) {
			console.error(
				`Invalid --focus '${focusRaw}'. Expected one of: ${DISK_MAP_FOCUSES.join(", ")}.`,
			);
			process.exit(1);
		}
		const coldDays = parseOptionalInt(args, "--cold-days");
		if (!coldDays.ok) {
			console.error(coldDays.message);
			process.exit(1);
		}
		const timeoutMs = parseOptionalInt(args, "--timeout-ms");
		if (!timeoutMs.ok) {
			console.error(timeoutMs.message);
			process.exit(1);
		}
		const nodesRaw = flagValue(args, "--nodes");
		const nodeIds = nodesRaw
			? nodesRaw
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;
		const exportOnly = args.includes("--export-json");

		if (exportOnly) {
			const payload = await buildDiskMapPayload({
				focus: focusRaw as DiskMapFocus,
				coldDays: coldDays.value,
				nodeIds,
			});
			console.log(JSON.stringify(payload, null, 2));
			return;
		}

		const running = await startDiskMapServer({
			focus: focusRaw as DiskMapFocus,
			coldDays: coldDays.value,
			nodeIds,
			idleTimeoutMs: timeoutMs.value,
			openBrowser: !args.includes("--no-open"),
			source: "cli",
		});

		if (!asJson) {
			console.log(
				`Floorplan map listening in RAM at ${running.url} (${running.payload.nodes.length} nodes · ${formatBytes(running.payload.totalBytes)})`,
			);
			console.log(
				running.browserOpened
					? "Browser opened. Server auto-closes on Confirm or after idle timeout (Ctrl+C to cancel)."
					: "Open the URL above in your browser. Server auto-closes on Confirm or after idle timeout (Ctrl+C to cancel).",
			);
		}

		const onSig = () => {
			void running.close();
		};
		process.once("SIGINT", onSig);
		process.once("SIGTERM", onSig);
		try {
			const outcome = await running.done;
			if (asJson) {
				console.log(
					JSON.stringify(
						{
							ok: true,
							reason: outcome.reason,
							url: running.url,
							nodeCount: running.payload.nodes.length,
							result: outcome.result ?? null,
						},
						null,
						2,
					),
				);
			} else if (outcome.reason === "decided" && outcome.result) {
				const r = outcome.result;
				console.log(
					`Decisions recorded: keep=${r.exclusionsAdded.length} · cloud=${r.cloudStaged.length} · planned=${r.plan?.items.length ?? 0} · skipped=${r.skipped.length}`,
				);
				if (r.plan) {
					console.log(`  2-phase plan token: ${r.plan.planToken} (expires ${r.plan.expiresAt})`);
					console.log(`  Apply safely with: idu-pi machine disk apply ${r.plan.planToken}`);
				}
			} else {
				console.log(`Floorplan server closed (${outcome.reason}).`);
			}
		} finally {
			process.off("SIGINT", onSig);
			process.off("SIGTERM", onSig);
		}
		return;
	}

	if (action === "apply") {
		const token = args[1];
		if (!token || token.startsWith("--")) {
			console.error("Usage: idu-pi machine disk apply <planToken> [--json]");
			process.exit(1);
		}
		const result = applyDiskPlan({ planToken: token });
		if (asJson) {
			console.log(JSON.stringify(result, null, 2));
		} else if (!result.ok && result.error) {
			console.error(`Disk plan refused: ${result.error}`);
		} else {
			console.log(
				`Disk plan ${result.planToken}: applied=${result.applied.length} · skipped=${result.skipped.length} · failed=${result.failed.length}`,
			);
			if (result.quarantineDir) {
				console.log(`  Reversible quarantine: ${result.quarantineDir}`);
			}
			for (const s of result.skipped) console.log(`  [skip] ${s.sourcePath}: ${s.reason}`);
			for (const f of result.failed) console.error(`  [fail] ${f.sourcePath}: ${f.reason}`);
		}
		if (!result.ok) process.exit(1);
		return;
	}

	if (action === "exclusions") {
		const removePath = flagValue(args, "--remove");
		if (removePath) {
			const res = removeDiskExclusion(removePath);
			if (asJson) console.log(JSON.stringify(res, null, 2));
			else console.log(res.removed ? `Removed exclusion: ${removePath}` : `Not excluded: ${removePath}`);
			return;
		}
		const list = loadDiskExclusions();
		if (asJson) {
			console.log(JSON.stringify({ exclusions: list }, null, 2));
			return;
		}
		console.log(`Disk exclusions (${list.length}):`);
		for (const item of list) {
			console.log(`  [${item.kind}] ${item.path} — ${item.reason}`);
		}
		return;
	}

	console.error(`Unknown machine disk subcommand: ${action}`);
	printMachineUsage();
	process.exit(1);
}

function printDiskQuerySummary(payload: Record<string, unknown>): void {
	console.log(`Disk query · db=${payload.dbPath as string}`);
	const largest = payload.largestDirectories as
		| { scannedAt: string | null; directories: Array<{ path: string; sizeBytes: number }> }
		| undefined;
	if (largest) {
		console.log(`  Largest directories (scanned ${largest.scannedAt ?? "unknown"}):`);
		for (const dir of largest.directories) {
			console.log(`    ${formatBytes(dir.sizeBytes).padStart(10)}  ${dir.path}`);
		}
	}
	const dupes = payload.duplicatedKnownFolders as
		| Array<{ kind: string; copyCount: number }>
		| undefined;
	if (dupes) {
		console.log(`  Duplicated known folders: ${dupes.length}`);
		for (const group of dupes) {
			console.log(`    ${group.kind}: ${group.copyCount} copies`);
		}
	}
	const caches = payload.toolCaches as
		| Array<{ tool: string; cacheKind: string; sizeBytes: number; rootPath: string }>
		| undefined;
	if (caches) {
		console.log(`  Tool caches: ${caches.length}`);
		for (const cache of caches) {
			console.log(
				`    ${formatBytes(cache.sizeBytes).padStart(10)}  ${cache.tool} [${cache.cacheKind}] ${cache.rootPath}`,
			);
		}
	}
	const stale = payload.staleGitRepos as
		| { repos: Array<{ repoPath: string }> }
		| undefined;
	if (stale) {
		console.log(`  Stale git repos: ${stale.repos.length}`);
		for (const repo of stale.repos) console.log(`    ${repo.repoPath}`);
	}
	const cold = payload.coldCandidates as
		| { olderThanDays: number; totalBytes: number; candidates: Array<unknown> }
		| undefined;
	if (cold) {
		console.log(
			`  Cold candidates (≥${cold.olderThanDays}d by mtime): ${cold.candidates.length} · ${formatBytes(cold.totalBytes)}`,
		);
	}
}

function printDiskReportSummary(
	report: Awaited<ReturnType<typeof buildDiskOrganizeReport>>,
	action: string,
): void {
	console.log(`Disk ${action} report (advisory only — no files are deleted)`);
	console.log(
		`  L1: ${report.l1.eligibleCount} auto-clean eligible · ${report.l1.advisoryCount} advisory · ${report.l1.deadSessionClaims.length} dead-session claim(s)`,
	);
	console.log(
		`  L2: ${report.l2.enabled ? `${report.l2.duplicateGroups.length} duplicate group(s) · ${formatBytes(report.l2.wastedBytes)}` : "skipped"}`,
	);
	console.log(
		`  L3: ${report.l3.candidates.length} cold candidate(s) · ${formatBytes(report.l3.totalBytes)} · coldVault=${report.l3.coldVault ?? "none"}`,
	);
	console.log(`  Duplicated known folders: ${report.duplicatedKnownFolders.length}`);
	console.log(`  Stale git repos: ${report.staleGitRepos.length}`);
	console.log(`  Placement proposals: ${report.placementProposals.length}`);
	for (const proposal of report.placementProposals) {
		const target = proposal.toPath ?? "in place";
		const warning = proposal.crossVolumeHardlinkWarning ? " [hardlink warning]" : "";
		console.log(`    ${proposal.tool}: ${target}${warning}`);
	}
}

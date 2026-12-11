import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { getIduHome } from "../../config-defaults.js";
import { recordDecision } from "../../decision-ledger.js";
import { errorCode, errorMessage } from "../../errors.js";
import { readJsonFile, writeJsonAtomic } from "../../json-file.js";
import type { SupportedPlatform } from "../types.js";
import { withHomeLock } from "../../home-lock.js";
import {
	addDiskExclusions,
	normalizeExclusionPath,
	type DiskExclusionEntry,
	type DiskExclusionKind,
} from "./exclusions.js";
import { formatSafeDeleteCommand, toExtendedLengthPath } from "./organize.js";

/**
 * Two-phase disk action plan engine (strictly separate from process `reap.ts`).
 *
 * Actions supported from the Floorplan map UI or CLI:
 * - `keep`: safe metadata-only write to `~/.idu/ecosystem/exclusions.json`.
 * - `mark_cloud`: appends to `~/.idu/ecosystem/cloud-staging.json` (honest
 *   staging manifest; automatic cloud upload remains deferred).
 * - `clean_duplicate` / `move_cold`: creates an expiring SHA-256 `planToken`
 *   under `~/.idu/ecosystem/disk-plans/<token>.json` with exact reversible
 *   commands (`\\?\` on Windows). Applying a plan revalidates every target in
 *   real time (never removes the last surviving duplicate copy!) and quarantines
 *   cleaned files into `<iduHome>/ecosystem/trash/<token>/` instead of
 *   unrecoverable deletion.
 */

export const DISK_PLAN_SCHEMA_VERSION = 1;
export const DISK_PLAN_DEFAULT_TTL_MS = 10 * 60 * 1000;

export type DiskDecisionAction = "keep" | "clean_duplicate" | "move_cold" | "mark_cloud";

export interface DiskMapNodeRef {
	id: string;
	label: string;
	path: string;
	volId: string;
	sizeBytes: number;
	mtimeMs: number;
	category:
		| "duplicated-folder"
		| "duplicate-group"
		| "cold-repo"
		| "cold-dir"
		| "tool-cache"
		| "heavy-dir";
	copyCount: number;
	hardlinkSensitive?: boolean;
	/** For duplicate groups: the surviving copy that must remain untouched. */
	keepPath?: string;
	/** For duplicate groups: duplicate copies eligible for quarantine/cleanup. */
	duplicatePaths?: string[];
	/** Expected SHA-256 hash when known from L2 verification. */
	sha256?: string;
	isDirectory?: boolean;
}

export interface DiskDecisionRequest {
	nodeId: string;
	action: DiskDecisionAction;
	reason?: string;
}

export interface DiskPlanItem {
	itemId: string;
	nodeId: string;
	action: "clean_duplicate" | "move_cold";
	sourcePath: string;
	destinationPath: string | null;
	survivingCopyPath?: string;
	expectedSizeBytes: number;
	expectedMtimeMs?: number;
	expectedSha256?: string;
	isDirectory: boolean;
	hardlinkBlocked: boolean;
	command: string;
	revertCommand: string | null;
	notes: string[];
}

export interface DiskActionPlan {
	schemaVersion: 1;
	planToken: string;
	createdAt: string;
	expiresAt: string;
	platform: SupportedPlatform;
	coldVaultMount: string | null;
	items: DiskPlanItem[];
	warnings: string[];
}

export interface CloudStagingEntry {
	path: string;
	label: string;
	sizeBytes: number;
	markedAt: string;
	reason: string;
}

export interface CloudStagingFile {
	schemaVersion: 1;
	updatedAt: string;
	entries: CloudStagingEntry[];
}

export interface ProcessDiskDecisionsResult {
	ok: true;
	exclusionsAdded: DiskExclusionEntry[];
	cloudStaged: CloudStagingEntry[];
	plan: DiskActionPlan | null;
	skipped: Array<{ nodeId: string; action: DiskDecisionAction; reason: string }>;
	decisionsRecorded: number;
}

export interface ApplyDiskPlanItemResult {
	itemId: string;
	action: DiskPlanItem["action"];
	sourcePath: string;
	status: "applied" | "skipped" | "failed";
	destinationPath?: string;
	reason: string;
}

export interface ApplyDiskPlanResult {
	ok: boolean;
	planToken: string;
	quarantineDir: string | null;
	applied: ApplyDiskPlanItemResult[];
	skipped: ApplyDiskPlanItemResult[];
	failed: ApplyDiskPlanItemResult[];
	error?: string;
}

export function getDiskPlansDir(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "ecosystem", "disk-plans");
}

export function getDiskPlanPath(planToken: string, iduHome?: string): string {
	const safe = planToken.replace(/[^a-zA-Z0-9_-]/g, "");
	return join(getDiskPlansDir(iduHome), `${safe}.json`);
}

export function getCloudStagingPath(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "ecosystem", "cloud-staging.json");
}

function sha256File(filePath: string): string {
	const data = readFileSync(filePath);
	return createHash("sha256").update(data).digest("hex");
}

function computeDiskPlanToken(
	createdAt: string,
	items: readonly DiskPlanItem[],
): string {
	const payload = JSON.stringify({
		v: DISK_PLAN_SCHEMA_VERSION,
		createdAt,
		items: items.map((i) => ({
			itemId: i.itemId,
			action: i.action,
			sourcePath: i.sourcePath,
			destinationPath: i.destinationPath,
			survivingCopyPath: i.survivingCopyPath ?? null,
			expectedSizeBytes: i.expectedSizeBytes,
			expectedSha256: i.expectedSha256 ?? null,
		})),
	});
	return `dplan-${createHash("sha256").update(payload).digest("hex").slice(0, 20)}`;
}

function quoteWin(value: string): string {
	return `"${toExtendedLengthPath(value)}"`;
}

function quotePosix(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function formatMoveCommand(
	fromPath: string,
	toPath: string,
	platform: SupportedPlatform,
): string {
	if (platform === "win32") {
		return `move /y ${quoteWin(fromPath)} ${quoteWin(toPath)}`;
	}
	return `mv -- ${quotePosix(fromPath)} ${quotePosix(toPath)}`;
}

function exclusionKindForNode(category: DiskMapNodeRef["category"]): DiskExclusionKind {
	if (category === "duplicated-folder") return "duplicated-folder";
	if (category === "duplicate-group") return "duplicate-group";
	if (category === "tool-cache") return "tool-cache";
	if (category === "cold-dir" || category === "cold-repo") return "cold-candidate";
	return "path";
}

function appendCloudStaging(
	entries: CloudStagingEntry[],
	options: { iduHome?: string; nowIso: string; platform: SupportedPlatform },
): CloudStagingEntry[] {
	return withHomeLock(() => {
		if (entries.length === 0) return [];
		const filePath = getCloudStagingPath(options.iduHome);
		const existing = readJsonFile<CloudStagingFile>(filePath);
		const current =
			existing && existing.schemaVersion === 1 && Array.isArray(existing.entries)
				? existing.entries
				: [];
		const byNorm = new Map(
			current.map((e) => [normalizeExclusionPath(e.path, options.platform), e]),
		);
		const added: CloudStagingEntry[] = [];
		for (const entry of entries) {
			const norm = normalizeExclusionPath(entry.path, options.platform);
			if (byNorm.has(norm)) continue;
			byNorm.set(norm, entry);
			added.push(entry);
		}
		writeJsonAtomic(filePath, {
			schemaVersion: 1,
			updatedAt: options.nowIso,
			entries: [...byNorm.values()],
		});
		return added;
	}, options.iduHome);
}

/**
 * Processes a batch of user selections from the Floorplan map (or CLI):
 * - `keep` is persisted immediately to `~/.idu/ecosystem/exclusions.json`.
 * - `mark_cloud` is appended to `~/.idu/ecosystem/cloud-staging.json`.
 * - `clean_duplicate` and `move_cold` are compiled into a single expiring
 *   2-phase `DiskActionPlan` persisted under `~/.idu/ecosystem/disk-plans/`.
 * - Every confirmed batch is audited to `~/.idu/decisions.jsonl`.
 */
export function processDiskDecisions(params: {
	decisions: readonly DiskDecisionRequest[];
	nodes: readonly DiskMapNodeRef[];
	coldVaultMount?: string | null;
	iduHome?: string;
	platform?: SupportedPlatform;
	now?: () => number;
	ttlMs?: number;
	source?: "floorplan-ui" | "cli" | "mcp";
}): ProcessDiskDecisionsResult {
	const nowMs = (params.now ?? Date.now)();
	const nowIso = new Date(nowMs).toISOString();
	const platform = params.platform ?? (process.platform as SupportedPlatform);
	const ttlMs = Math.max(60_000, params.ttlMs ?? DISK_PLAN_DEFAULT_TTL_MS);
	const nodeById = new Map(params.nodes.map((n) => [n.id, n]));

	const keepQueue: Array<{
		path: string;
		kind: DiskExclusionKind;
		reason: string;
		source: "floorplan-ui" | "cli" | "mcp";
	}> = [];
	const cloudQueue: CloudStagingEntry[] = [];
	const planItems: DiskPlanItem[] = [];
	const skipped: Array<{ nodeId: string; action: DiskDecisionAction; reason: string }> = [];
	const warnings: string[] = [];

	for (const req of params.decisions) {
		const node = nodeById.get(req.nodeId);
		if (!node) {
			skipped.push({
				nodeId: req.nodeId,
				action: req.action,
				reason: "Node ID not found in served Floorplan payload.",
			});
			continue;
		}

		if (req.action === "keep") {
			keepQueue.push({
				path: node.path,
				kind: exclusionKindForNode(node.category),
				reason: req.reason?.trim() || `Conserved from Floorplan (${node.category})`,
				source: params.source ?? "floorplan-ui",
			});
			continue;
		}

		if (req.action === "mark_cloud") {
			cloudQueue.push({
				path: node.path,
				label: node.label,
				sizeBytes: node.sizeBytes,
				markedAt: nowIso,
				reason: req.reason?.trim() || "Marked for cloud archive staging (manual upload).",
			});
			continue;
		}

		if (req.action === "clean_duplicate") {
			const targets =
				node.duplicatePaths && node.duplicatePaths.length > 0
					? node.duplicatePaths
					: node.copyCount > 1
						? [node.path]
						: [];
			if (targets.length === 0) {
				skipped.push({
					nodeId: node.id,
					action: req.action,
					reason: "Node has no verified duplicate copy to clean.",
				});
				continue;
			}
			const surviving = node.keepPath;
			for (let idx = 0; idx < targets.length; idx++) {
				const targetPath = targets[idx]!;
				if (
					surviving &&
					normalizeExclusionPath(surviving, platform) ===
						normalizeExclusionPath(targetPath, platform)
				) {
					skipped.push({
						nodeId: node.id,
						action: req.action,
						reason: "Refused to schedule the surviving copy for removal.",
					});
					continue;
				}
				const isDir = node.isDirectory ?? node.category === "duplicated-folder";
				planItems.push({
					itemId: `item-${createHash("sha256").update(`${node.id}:clean:${idx}:${targetPath}`).digest("hex").slice(0, 10)}`,
					nodeId: node.id,
					action: "clean_duplicate",
					sourcePath: targetPath,
					destinationPath: null,
					survivingCopyPath: surviving,
					expectedSizeBytes: node.sizeBytes,
					expectedMtimeMs: node.mtimeMs || undefined,
					expectedSha256: node.sha256,
					isDirectory: isDir,
					hardlinkBlocked: false,
					command: formatSafeDeleteCommand(targetPath, platform, isDir),
					revertCommand: null,
					notes: [
						surviving
							? `Verified duplicate; surviving copy retained at ${surviving}.`
							: "Duplicated folder copy; applying moves to reversible quarantine before removal.",
					],
				});
			}
			continue;
		}

		if (req.action === "move_cold") {
			if (node.hardlinkSensitive) {
				warnings.push(
					`Blocked cross-volume move for hardlink-sensitive cache '${node.label}' (${node.path}).`,
				);
				skipped.push({
					nodeId: node.id,
					action: req.action,
					reason: "Hardlink-sensitive store (pnpm/uv) cannot be safely moved across volumes.",
				});
				continue;
			}
			const coldMount = params.coldVaultMount ?? null;
			if (!coldMount) {
				skipped.push({
					nodeId: node.id,
					action: req.action,
					reason: "No cold_vault volume is assigned on this machine.",
				});
				continue;
			}
			const leaf = basename(node.path) || node.id;
			const destPath = join(coldMount, "idu-cold-archive", leaf);
			planItems.push({
				itemId: `item-${createHash("sha256").update(`${node.id}:move:${node.path}`).digest("hex").slice(0, 10)}`,
				nodeId: node.id,
				action: "move_cold",
				sourcePath: node.path,
				destinationPath: destPath,
				expectedSizeBytes: node.sizeBytes,
				expectedMtimeMs: node.mtimeMs || undefined,
				isDirectory: node.isDirectory ?? true,
				hardlinkBlocked: false,
				command: formatMoveCommand(node.path, destPath, platform),
				revertCommand: formatMoveCommand(destPath, node.path, platform),
				notes: [
					`Relocate cold item to cold_vault (${coldMount}) with reversible move command.`,
				],
			});
		}
	}

	const exclusionsResult =
		keepQueue.length > 0
			? addDiskExclusions(keepQueue, { iduHome: params.iduHome, platform, now: () => nowMs })
			: { added: [], total: 0, filePath: "" };

	const cloudStaged = appendCloudStaging(cloudQueue, {
		iduHome: params.iduHome,
		nowIso,
		platform,
	});

	let plan: DiskActionPlan | null = null;
	if (planItems.length > 0) {
		const planToken = computeDiskPlanToken(nowIso, planItems);
		plan = {
			schemaVersion: 1,
			planToken,
			createdAt: nowIso,
			expiresAt: new Date(nowMs + ttlMs).toISOString(),
			platform,
			coldVaultMount: params.coldVaultMount ?? null,
			items: planItems,
			warnings,
		};
		writeJsonAtomic(getDiskPlanPath(planToken, params.iduHome), plan);
	}

	let decisionsRecorded = 0;
	if (exclusionsResult.added.length > 0 || cloudStaged.length > 0 || plan !== null) {
		try {
			recordDecision({
				projectId: "machine-ecosystem",
				decidedBy: params.source ?? "floorplan-ui",
				targetKind: "disk-map",
				targetId: plan?.planToken ?? `floorplan-${nowMs}`,
				decision: `Floorplan decisions: keep=${exclusionsResult.added.length}, cloud=${cloudStaged.length}, planned=${plan?.items.length ?? 0}, skipped=${skipped.length}`,
				rationale: `User-confirmed disk map selections (${params.decisions.length} submitted).`,
			});
			decisionsRecorded = 1;
		} catch {
			// Audit ledger failure must never lose the user's confirmed exclusions or plan.
		}
	}

	return {
		ok: true,
		exclusionsAdded: exclusionsResult.added,
		cloudStaged,
		plan,
		skipped,
		decisionsRecorded,
	};
}

/**
 * Phase 2 executor for a validated `DiskActionPlan`:
 * - Consumes the plan file atomically so a token can never be replayed.
 * - Revalidates every item on disk (existence, surviving duplicate copy + SHA-256).
 * - Quarantines cleaned duplicates into `<iduHome>/ecosystem/trash/<planToken>/`
 *   so every action remains reversible rather than permanently erasing user data.
 */
export function applyDiskPlan(params: {
	planToken: string;
	iduHome?: string;
	now?: () => number;
	platform?: SupportedPlatform;
}): ApplyDiskPlanResult {
	const nowMs = (params.now ?? Date.now)();
	const platform = params.platform ?? (process.platform as SupportedPlatform);
	const planPath = getDiskPlanPath(params.planToken, params.iduHome);
	const plan = readJsonFile<DiskActionPlan>(planPath);

	if (!plan || plan.schemaVersion !== 1 || plan.planToken !== params.planToken) {
		return {
			ok: false,
			planToken: params.planToken,
			quarantineDir: null,
			applied: [],
			skipped: [],
			failed: [],
			error: `Unknown or already consumed disk plan token '${params.planToken}'.`,
		};
	}

	// Consume plan file immediately so replay is impossible.
	try {
		rmSync(planPath, { force: true });
	} catch {
		/* best effort */
	}

	const expiresMs = Date.parse(plan.expiresAt);
	if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
		return {
			ok: false,
			planToken: params.planToken,
			quarantineDir: null,
			applied: [],
			skipped: [],
			failed: [],
			error: `Disk plan '${params.planToken}' expired at ${plan.expiresAt}. Re-generate from disk map.`,
		};
	}

	const quarantineDir = join(
		params.iduHome ?? getIduHome(),
		"ecosystem",
		"trash",
		params.planToken,
	);
	const applied: ApplyDiskPlanItemResult[] = [];
	const skipped: ApplyDiskPlanItemResult[] = [];
	const failed: ApplyDiskPlanItemResult[] = [];

	for (const item of plan.items) {
		if (!existsSync(item.sourcePath)) {
			skipped.push({
				itemId: item.itemId,
				action: item.action,
				sourcePath: item.sourcePath,
				status: "skipped",
				reason: "Source path no longer exists on disk.",
			});
			continue;
		}

		if (item.action === "clean_duplicate") {
			// Guardrail: never touch a file duplicate unless its surviving copy still exists and matches.
			if (item.survivingCopyPath) {
				if (!existsSync(item.survivingCopyPath)) {
					skipped.push({
						itemId: item.itemId,
						action: item.action,
						sourcePath: item.sourcePath,
						status: "skipped",
						reason: "Surviving copy no longer exists — refusing to remove last copy.",
					});
					continue;
				}
				if (
					normalizeExclusionPath(item.survivingCopyPath, platform) ===
					normalizeExclusionPath(item.sourcePath, platform)
				) {
					skipped.push({
						itemId: item.itemId,
						action: item.action,
						sourcePath: item.sourcePath,
						status: "skipped",
						reason: "Source equals surviving copy path.",
					});
					continue;
				}
			}

			if (!item.isDirectory && item.expectedSha256) {
				try {
					const st = statSync(item.sourcePath);
					if (st.size !== item.expectedSizeBytes) {
						skipped.push({
							itemId: item.itemId,
							action: item.action,
							sourcePath: item.sourcePath,
							status: "skipped",
							reason: "File size changed since plan was created.",
						});
						continue;
					}
					const liveHash = sha256File(item.sourcePath);
					if (liveHash !== item.expectedSha256) {
						skipped.push({
							itemId: item.itemId,
							action: item.action,
							sourcePath: item.sourcePath,
							status: "skipped",
							reason: "File SHA-256 changed since plan was created.",
						});
						continue;
					}
					if (item.survivingCopyPath) {
						const survivingHash = sha256File(item.survivingCopyPath);
						if (survivingHash !== item.expectedSha256) {
							skipped.push({
								itemId: item.itemId,
								action: item.action,
								sourcePath: item.sourcePath,
								status: "skipped",
								reason: "Surviving copy content diverged — refusing to remove duplicate.",
							});
							continue;
						}
					}
				} catch (err) {
					failed.push({
						itemId: item.itemId,
						action: item.action,
						sourcePath: item.sourcePath,
						status: "failed",
						reason: `Failed revalidation: ${errorMessage(err)}`,
					});
					continue;
				}
			}

			const dest = join(quarantineDir, `${item.itemId}-${basename(item.sourcePath)}`);
			try {
				mkdirSync(dirname(dest), { recursive: true });
				renameSync(item.sourcePath, dest);
				applied.push({
					itemId: item.itemId,
					action: item.action,
					sourcePath: item.sourcePath,
					destinationPath: dest,
					status: "applied",
					reason: "Moved duplicate to reversible quarantine.",
				});
			} catch (err) {
				const code = errorCode(err);
				failed.push({
					itemId: item.itemId,
					action: item.action,
					sourcePath: item.sourcePath,
					status: "failed",
					reason:
						code === "EXDEV"
							? `Cross-volume quarantine not supported atomically; run manual command: ${item.command}`
							: `Quarantine move failed: ${errorMessage(err)}`,
				});
			}
			continue;
		}

		if (item.action === "move_cold") {
			if (!item.destinationPath || item.hardlinkBlocked) {
				skipped.push({
					itemId: item.itemId,
					action: item.action,
					sourcePath: item.sourcePath,
					status: "skipped",
					reason: "No safe destination path for cold move.",
				});
				continue;
			}
			if (existsSync(item.destinationPath)) {
				skipped.push({
					itemId: item.itemId,
					action: item.action,
					sourcePath: item.sourcePath,
					status: "skipped",
					reason: `Destination already exists: ${item.destinationPath}`,
				});
				continue;
			}
			try {
				mkdirSync(dirname(item.destinationPath), { recursive: true });
				renameSync(item.sourcePath, item.destinationPath);
				applied.push({
					itemId: item.itemId,
					action: item.action,
					sourcePath: item.sourcePath,
					destinationPath: item.destinationPath,
					status: "applied",
					reason: "Moved cold item to cold_vault.",
				});
			} catch (err) {
				const code = errorCode(err);
				failed.push({
					itemId: item.itemId,
					action: item.action,
					sourcePath: item.sourcePath,
					status: "failed",
					reason:
						code === "EXDEV"
							? `Cross-volume move requires copy+verify; run: ${item.command}`
							: `Move failed: ${errorMessage(err)}`,
				});
			}
		}
	}

	try {
		recordDecision({
			projectId: "machine-ecosystem",
			decidedBy: "disk-plan-apply",
			targetKind: "disk-plan",
			targetId: params.planToken,
			decision: `Applied disk plan ${params.planToken}: applied=${applied.length}, skipped=${skipped.length}, failed=${failed.length}`,
			rationale: "Two-phase validated disk plan execution with live revalidation.",
		});
	} catch {
		/* best effort */
	}

	return {
		ok: failed.length === 0,
		planToken: params.planToken,
		quarantineDir: applied.some((a) => a.action === "clean_duplicate") ? quarantineDir : null,
		applied,
		skipped,
		failed,
	};
}

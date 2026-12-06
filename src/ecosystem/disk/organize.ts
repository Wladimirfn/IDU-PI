import type { DatabaseSync } from "node:sqlite";

import type {
	EcosystemClaimRecord,
	SupportedPlatform,
	VolumeInfo,
	VolumeRoles,
} from "../types.js";
import {
	isPathExcluded,
	loadDiskExclusions,
	type DiskExclusionEntry,
} from "./exclusions.js";
import {
	findExactDuplicates,
	queryColdCandidates,
	queryDuplicatedKnownFolders,
	queryStaleGitRepos,
	queryToolCaches,
	type CacheKind,
	type ColdCandidate,
	type DuplicateResult,
	type GitInspector,
	type StaleGitRepo,
	type ToolCache,
} from "./query.js";

/**
 * L1/L2/L3 classification and hardlink-safe placement proposals.
 *
 * This module is strictly advisory: it computes what *could* be cleaned or
 * moved and emits exact, reversible commands, but it NEVER deletes, moves or
 * mutates a user file. The only write it performs is the purely internal
 * `hash_state` cache that `findExactDuplicates` owns.
 */

export interface L1WorktreeContext {
	isClean: boolean;
	untrackedCount: number;
	branchPushedOrMerged: boolean;
}

export interface L1EvaluationContext {
	/** True only when an identity check confirms the owner process is gone. */
	isResidual: boolean;
	pathExists: boolean;
	/** Defaults to true; false when the on-disk path drifted from the claim. */
	matchesClaimedPath?: boolean;
	worktree?: L1WorktreeContext;
}

export interface L1Evaluation {
	eligible: boolean;
	level: "L1" | "advisory";
	autoClean: boolean;
	reasons: string[];
}

/**
 * Strict cumulative gate for Level 1 ecosystem residue. Auto-clean is allowed
 * only when every condition holds; any failure downgrades the item to
 * `advisory` with an explicit reason.
 */
export function evaluateL1AutoCleanEligibility(
	claim: EcosystemClaimRecord,
	ctx: L1EvaluationContext,
): L1Evaluation {
	const reasons: string[] = [];

	if (!ctx.isResidual) {
		reasons.push(
			"Owner session is still alive (identity check is authoritative, not the clock).",
		);
	}
	if (!ctx.pathExists) {
		reasons.push("Claimed artifact path no longer exists.");
	}
	if (ctx.matchesClaimedPath === false) {
		reasons.push("Artifact path does not match the claimed path.");
	}

	const regenerable = claim.regenerable === true;
	let safeWorktree = false;

	if (!regenerable) {
		const worktree = ctx.worktree;
		if (!worktree) {
			reasons.push(
				"Artifact is not regenerable and is not a verified-clean git worktree.",
			);
		} else {
			if (!worktree.isClean) {
				reasons.push("Git worktree has uncommitted changes.");
			}
			if (worktree.untrackedCount > 0) {
				reasons.push("Git worktree has untracked files.");
			}
			if (!worktree.branchPushedOrMerged) {
				reasons.push("Branch is neither pushed nor merged.");
			}
			safeWorktree =
				worktree.isClean &&
				worktree.untrackedCount === 0 &&
				worktree.branchPushedOrMerged;
		}
	}

	const eligible = reasons.length === 0 && (regenerable || safeWorktree);
	return {
		eligible,
		level: eligible ? "L1" : "advisory",
		autoClean: eligible,
		reasons,
	};
}

export interface EnvDirective {
	name: string;
	value: string;
}

export interface PlacementProposal {
	tool: string;
	cacheKind: CacheKind;
	fromPath: string;
	fromVolumeId: string;
	toVolumeId: string | null;
	toPath: string | null;
	safe: boolean;
	env?: EnvDirective;
	revert?: EnvDirective;
	crossVolumeHardlinkWarning: boolean;
	notes: string[];
}

export interface PlacementResult {
	proposals: PlacementProposal[];
}

export interface BuildPlacementProposalsInput {
	caches: ToolCache[];
	volumes: VolumeInfo[];
	volumeRoles: VolumeRoles;
	projectVolumeIds: string[];
	platform: SupportedPlatform;
}

const CACHE_ENV_VAR: Record<string, string> = {
	gradle: "GRADLE_USER_HOME",
	npm: "npm_config_cache",
	pnpm: "PNPM_STORE_DIR",
	yarn: "YARN_CACHE_FOLDER",
	uv: "UV_CACHE_DIR",
	pip: "PIP_CACHE_DIR",
	cargo: "CARGO_HOME",
	docker: "DOCKER_CONFIG",
	maven: "MAVEN_OPTS",
	nuget: "NUGET_PACKAGES",
	playwright: "PLAYWRIGHT_BROWSERS_PATH",
};

function baseName(value: string): string {
	const normalized = value.replace(/\\/g, "/");
	const index = normalized.lastIndexOf("/");
	return index === -1 ? normalized : normalized.slice(index + 1);
}

function joinMount(mount: string, name: string, platform: SupportedPlatform): string {
	if (platform === "win32") {
		const separator = /[\\/]$/.test(mount) ? "" : "\\";
		return `${mount}${separator}${name}`;
	}
	const separator = mount.endsWith("/") ? "" : "/";
	return `${mount}${separator}${name}`;
}

/**
 * Propose where heavy tool caches should live.
 *
 * - `copy-safe` caches (Gradle, npm, pip, Cargo, ...) move to `fastScratch`
 *   with an exact, reversible environment variable.
 * - `hardlink-sensitive` caches (pnpm, uv) are only proposed for `fastScratch`
 *   when every project volume already shares that volume; otherwise a
 *   cross-volume hardlink warning is emitted and no relocation is recommended.
 * - `coldVault` is never used for active build caches.
 */
export function buildPlacementProposals(
	input: BuildPlacementProposalsInput,
): PlacementResult {
	const platform = input.platform;
	const fastScratch = input.volumeRoles.fastScratch;
	const fastScratchVolume = input.volumes.find((volume) => volume.id === fastScratch);
	const sharedScratchVolume =
		fastScratch !== null &&
		input.projectVolumeIds.length > 0 &&
		input.projectVolumeIds.every((id) => id === fastScratch);

	const proposals: PlacementProposal[] = [];

	for (const cache of input.caches) {
		const envName = CACHE_ENV_VAR[cache.tool];
		const destinationPath =
			fastScratchVolume !== undefined
				? joinMount(fastScratchVolume.mount, baseName(cache.rootPath), platform)
				: null;

		if (cache.cacheKind === "hardlink-sensitive" && !sharedScratchVolume) {
			const notes = [
				"Hardlink-sensitive cache: moving it across volumes breaks inode identity and re-downloads packages.",
			];
			if (fastScratch !== null) {
				notes.push(
					"Keep it on the volume shared by every project, or leave it in place.",
				);
			}
			proposals.push({
				tool: cache.tool,
				cacheKind: cache.cacheKind,
				fromPath: cache.rootPath,
				fromVolumeId: cache.volId,
				toVolumeId: null,
				toPath: null,
				safe: false,
				crossVolumeHardlinkWarning: true,
				notes,
			});
			continue;
		}

		if (fastScratch === null || destinationPath === null || !envName) {
			proposals.push({
				tool: cache.tool,
				cacheKind: cache.cacheKind,
				fromPath: cache.rootPath,
				fromVolumeId: cache.volId,
				toVolumeId: null,
				toPath: null,
				safe: false,
				crossVolumeHardlinkWarning: false,
				notes: [
					fastScratch === null
						? "No fastScratch volume is assigned on this machine."
						: "No known environment variable controls this cache.",
				],
			});
			continue;
		}

		const notes = [
			`Relocate to the fastScratch volume (${fastScratch}) and set ${envName}.`,
		];
		if (cache.cacheKind === "hardlink-sensitive") {
			notes.push("Safe: all project volumes already share the fastScratch volume.");
		}
		proposals.push({
			tool: cache.tool,
			cacheKind: cache.cacheKind,
			fromPath: cache.rootPath,
			fromVolumeId: cache.volId,
			toVolumeId: fastScratch,
			toPath: destinationPath,
			safe: true,
			env: { name: envName, value: destinationPath },
			revert: { name: envName, value: cache.rootPath },
			crossVolumeHardlinkWarning: false,
			notes,
		});
	}

	return { proposals };
}

function isDirectoryPath(targetPath: string): boolean {
	if (/[\\/]$/.test(targetPath)) return true;
	return !baseName(targetPath).includes(".");
}

function normalizeWindowsPath(value: string): string {
	return value.replace(/\//g, "\\");
}

/**
 * Windows extended-length (`\\?\`) form so paths longer than 260 characters do
 * not fail. UNC paths become `\\?\UNC\...`.
 */
export function toExtendedLengthPath(winPath: string): string {
	const normalized = normalizeWindowsPath(winPath);
	if (normalized.startsWith("\\\\?\\")) return normalized;
	if (normalized.startsWith("\\\\")) {
		return `\\\\?\\UNC\\${normalized.slice(2)}`;
	}
	return `\\\\?\\${normalized}`;
}

function quotePosix(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Build a safe delete command for one exact path.
 *
 * - Windows: `rd /s /q "\\?\..."` for directories, `del /f /q "\\?\..."` for
 *   files, using the extended-length prefix so deep paths never fail.
 * - POSIX: `rm -rf -- '<path>'` or `rm -f -- '<path>'` with exact quoting; a
 *   `find -delete` sweep is never emitted.
 */
export function formatSafeDeleteCommand(
	targetPath: string,
	platform: SupportedPlatform,
	isDirectory?: boolean,
): string {
	const directory = isDirectory ?? isDirectoryPath(targetPath);

	if (platform === "win32") {
		const target = toExtendedLengthPath(targetPath);
		return directory ? `rd /s /q "${target}"` : `del /f /q "${target}"`;
	}

	const quoted = quotePosix(targetPath);
	return directory ? `rm -rf -- ${quoted}` : `rm -f -- ${quoted}`;
}

export interface DeadSessionClaimInput {
	claim: EcosystemClaimRecord;
	isResidual: boolean;
	pathExists: boolean;
	matchesClaimedPath?: boolean;
	worktree?: L1WorktreeContext;
}

export interface BuildDiskOrganizeReportInput {
	db: DatabaseSync;
	nowMs?: number;
	coldDays?: number;
	coldMinBytes?: number;
	includeDuplicates?: boolean;
	volumes?: VolumeInfo[];
	volumeRoles?: VolumeRoles;
	projectVolumeIds?: string[];
	claims?: DeadSessionClaimInput[];
	gitInspector?: GitInspector;
	staleDays?: number;
	platform?: SupportedPlatform;
	/** Optional Tier-1 exclusions list; when omitted and `iduHome` is given, loaded from `exclusions.json`. */
	exclusions?: DiskExclusionEntry[];
	iduHome?: string;
}

export interface DiskOrganizeL1Summary {
	eligibleCount: number;
	advisoryCount: number;
	items: Array<{ claimId: string; path: string | null; level: "L1" | "advisory"; reasons: string[] }>;
	deadSessionClaims: Array<{ claimId: string; path: string | null; sessionId: string }>;
}

export interface DiskOrganizeL2Summary {
	enabled: boolean;
	wastedBytes: number;
	duplicateGroups: DuplicateResult["duplicateGroups"];
}

export interface DiskOrganizeL3Summary {
	coldVault: string | null;
	olderThanDays: number;
	totalBytes: number;
	candidates: ColdCandidate[];
}

export interface DiskOrganizeReport {
	mode: "advisory";
	generatedAt: string;
	l1: DiskOrganizeL1Summary;
	l2: DiskOrganizeL2Summary;
	l3: DiskOrganizeL3Summary;
	duplicatedKnownFolders: ReturnType<typeof queryDuplicatedKnownFolders>;
	toolCaches: ToolCache[];
	staleGitRepos: StaleGitRepo[];
	placementProposals: PlacementProposal[];
	summary: { advisoryOnly: true; l3CandidateBytes: number; l2WastedBytes: number };
}

/**
 * Combine L1 dead-session residue, optional L2 exact duplicates, L3 cold
 * candidates, duplicated known folders, stale git repos, detected tool caches
 * and placement proposals into one AI-first advisory report.
 */
export async function buildDiskOrganizeReport(
	input: BuildDiskOrganizeReportInput,
): Promise<DiskOrganizeReport> {
	const nowMs = input.nowMs ?? Date.now();
	const coldDays = input.coldDays ?? 180;
	const platform = input.platform ?? (process.platform as SupportedPlatform);
	const db = input.db;
	const exclusions =
		input.exclusions ?? (input.iduHome ? loadDiskExclusions({ iduHome: input.iduHome, platform }) : []);

	const claims = input.claims ?? [];
	const items: DiskOrganizeL1Summary["items"] = [];
	const deadSessionClaims: DiskOrganizeL1Summary["deadSessionClaims"] = [];
	let eligibleCount = 0;
	let advisoryCount = 0;

	for (const entry of claims) {
		const evaluation = evaluateL1AutoCleanEligibility(entry.claim, {
			isResidual: entry.isResidual,
			pathExists: entry.pathExists,
			matchesClaimedPath: entry.matchesClaimedPath,
			worktree: entry.worktree,
		});
		items.push({
			claimId: entry.claim.claimId,
			path: entry.claim.path ?? null,
			level: evaluation.level,
			reasons: evaluation.reasons,
		});
		if (evaluation.eligible) eligibleCount += 1;
		else advisoryCount += 1;
		if (entry.isResidual) {
			deadSessionClaims.push({
				claimId: entry.claim.claimId,
				path: entry.claim.path ?? null,
				sessionId: entry.claim.sessionId,
			});
		}
	}

	let l2: DiskOrganizeL2Summary = {
		enabled: false,
		wastedBytes: 0,
		duplicateGroups: [],
	};
	if (input.includeDuplicates) {
		const duplicates = await findExactDuplicates(db, {
			minBytes: input.coldMinBytes ?? 0,
		});
		l2 = {
			enabled: true,
			wastedBytes: duplicates.wastedBytes,
			duplicateGroups: duplicates.duplicateGroups,
		};
	}

	const cold = queryColdCandidates(db, {
		olderThanDays: coldDays,
		minBytes: input.coldMinBytes ?? 0,
		nowMs,
	});
	const filteredColdCandidates = cold.candidates.filter(
		(c) => !isPathExcluded(c.path, exclusions, platform),
	);
	const l3: DiskOrganizeL3Summary = {
		coldVault: input.volumeRoles?.coldVault ?? null,
		olderThanDays: cold.olderThanDays,
		totalBytes: filteredColdCandidates.reduce((acc, c) => acc + c.sizeBytes, 0),
		candidates: filteredColdCandidates,
	};

	const duplicatedKnownFolders = queryDuplicatedKnownFolders(db)
		.map((group) => {
			const copies = group.copies.filter((c) => !isPathExcluded(c.path, exclusions, platform));
			const volumeIds = [...new Set(copies.map((c) => c.volId))];
			return {
				...group,
				copies,
				copyCount: copies.length,
				volumeIds,
				acrossVolumes: volumeIds.length > 1,
			};
		})
		.filter((group) => group.copies.length > 1);
	const toolCaches = queryToolCaches(db).filter(
		(cache) => !isPathExcluded(cache.rootPath, exclusions, platform),
	);

	const stale = await queryStaleGitRepos(db, {
		staleDays: input.staleDays ?? 90,
		nowMs,
		gitInspector: input.gitInspector,
	});
	const filteredStaleRepos = stale.repos.filter(
		(repo) => !isPathExcluded(repo.repoPath, exclusions, platform),
	);

	let placementProposals: PlacementProposal[] = [];
	if (input.volumes && input.volumeRoles) {
		placementProposals = buildPlacementProposals({
			caches: toolCaches,
			volumes: input.volumes,
			volumeRoles: input.volumeRoles,
			projectVolumeIds: input.projectVolumeIds ?? [],
			platform,
		}).proposals;
	}

	return {
		mode: "advisory",
		generatedAt: new Date(nowMs).toISOString(),
		l1: { eligibleCount, advisoryCount, items, deadSessionClaims },
		l2,
		l3,
		duplicatedKnownFolders,
		toolCaches,
		staleGitRepos: filteredStaleRepos,
		placementProposals,
		summary: {
			advisoryOnly: true,
			l3CandidateBytes: l3.totalBytes,
			l2WastedBytes: l2.wastedBytes,
		},
	};
}

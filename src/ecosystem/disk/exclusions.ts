import { join, normalize } from "node:path";

import { getIduHome } from "../../config-defaults.js";
import { readJsonFile, writeJsonAtomic } from "../../json-file.js";
import { withHomeLock } from "../../home-lock.js";

/**
 * Tier-1 durable disk exclusions store (`<iduHome>/ecosystem/exclusions.json`).
 *
 * When the human marks a folder or file as "Conservar" (keep) from the
 * Floorplan disk map or CLI, the exclusion is persisted here so deterministic
 * queries (`disk organize`, `disk map`) stop flagging it on every machine,
 * without requiring Engram at runtime.
 */

export const DISK_EXCLUSIONS_SCHEMA_VERSION = 1;

export type DiskExclusionKind =
	| "path"
	| "duplicated-folder"
	| "cold-candidate"
	| "tool-cache"
	| "duplicate-group";

export interface DiskExclusionEntry {
	path: string;
	normalizedPath: string;
	kind: DiskExclusionKind;
	reason: string;
	addedAt: string;
	source: "floorplan-ui" | "cli" | "mcp";
}

export interface DiskExclusionsFile {
	schemaVersion: 1;
	updatedAt: string;
	exclusions: DiskExclusionEntry[];
}

export interface DiskExclusionOptions {
	iduHome?: string;
	platform?: NodeJS.Platform;
	now?: () => number;
}

export function getDiskExclusionsPath(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "ecosystem", "exclusions.json");
}

/**
 * Normalizes a filesystem path for reliable cross-platform prefix matching:
 * strips Windows `\\?\` prefix, normalizes separators, removes trailing slash
 * (preserving volume roots), and lowercases on Windows.
 */
export function normalizeExclusionPath(
	rawPath: string,
	platform: NodeJS.Platform = process.platform,
): string {
	let cleaned = rawPath.trim();
	if (cleaned.startsWith("\\\\?\\")) {
		cleaned = cleaned.slice(4);
	}
	cleaned = normalize(cleaned).replace(/\\/g, "/");
	// Strip trailing slash except bare root ("/" or "c:/").
	if (cleaned.length > 1 && cleaned.endsWith("/") && !/^[a-zA-Z]:\/$/.test(cleaned)) {
		cleaned = cleaned.replace(/\/+$/, "");
	}
	return platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

export function loadDiskExclusions(options: DiskExclusionOptions = {}): DiskExclusionEntry[] {
	const filePath = getDiskExclusionsPath(options.iduHome);
	const parsed = readJsonFile<DiskExclusionsFile>(filePath);
	if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.exclusions)) {
		return [];
	}
	const platform = options.platform ?? process.platform;
	return parsed.exclusions
		.filter((e) => e && typeof e.path === "string" && e.path.trim().length > 0)
		.map((e) => ({
			...e,
			normalizedPath: normalizeExclusionPath(e.path, platform),
		}));
}

export function addDiskExclusions(
	items: Array<{
		path: string;
		kind?: DiskExclusionKind;
		reason?: string;
		source?: DiskExclusionEntry["source"];
	}>,
	options: DiskExclusionOptions = {},
): { added: DiskExclusionEntry[]; total: number; filePath: string } {
	return withHomeLock(() => {
		const filePath = getDiskExclusionsPath(options.iduHome);
		const platform = options.platform ?? process.platform;
		const nowIso = new Date((options.now ?? Date.now)()).toISOString();
		const existing = loadDiskExclusions(options);
		const byNorm = new Map(existing.map((e) => [e.normalizedPath, e]));
		const added: DiskExclusionEntry[] = [];

		for (const item of items) {
			const rawPath = item.path.trim();
			if (!rawPath) continue;
			const normalizedPath = normalizeExclusionPath(rawPath, platform);
			if (byNorm.has(normalizedPath)) continue;
			const entry: DiskExclusionEntry = {
				path: rawPath,
				normalizedPath,
				kind: item.kind ?? "path",
				reason: item.reason?.trim() || "Marked as keep by user",
				addedAt: nowIso,
				source: item.source ?? "floorplan-ui",
			};
			byNorm.set(normalizedPath, entry);
			added.push(entry);
		}

		const next: DiskExclusionsFile = {
			schemaVersion: 1,
			updatedAt: nowIso,
			exclusions: [...byNorm.values()],
		};
		writeJsonAtomic(filePath, next);
		return { added, total: next.exclusions.length, filePath };
	}, options.iduHome);
}

export function removeDiskExclusion(
	targetPath: string,
	options: DiskExclusionOptions = {},
): { removed: boolean; total: number; filePath: string } {
	return withHomeLock(() => {
		const filePath = getDiskExclusionsPath(options.iduHome);
		const platform = options.platform ?? process.platform;
		const normTarget = normalizeExclusionPath(targetPath, platform);
		const existing = loadDiskExclusions(options);
		const kept = existing.filter((e) => e.normalizedPath !== normTarget);
		if (kept.length === existing.length) {
			return { removed: false, total: existing.length, filePath };
		}
		const next: DiskExclusionsFile = {
			schemaVersion: 1,
			updatedAt: new Date((options.now ?? Date.now)()).toISOString(),
			exclusions: kept,
		};
		writeJsonAtomic(filePath, next);
		return { removed: true, total: kept.length, filePath };
	}, options.iduHome);
}

/**
 * Returns true if `candidatePath` matches an excluded path exactly or lives
 * inside an excluded directory (strictly on a `/` path separator boundary so
 * `/data` never accidentally excludes `/data-archive`).
 */
export function isPathExcluded(
	candidatePath: string,
	exclusions: readonly DiskExclusionEntry[],
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (exclusions.length === 0) return false;
	const normCandidate = normalizeExclusionPath(candidatePath, platform);
	for (const excl of exclusions) {
		const base = excl.normalizedPath;
		if (normCandidate === base) return true;
		const prefix = base.endsWith("/") ? base : `${base}/`;
		if (normCandidate.startsWith(prefix)) return true;
	}
	return false;
}

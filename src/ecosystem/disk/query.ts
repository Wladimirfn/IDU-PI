import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";

import { ensureDirRollups, withDiskIndexWriter } from "./index.js";

/**
 * AI-first structured queries over the metadata-only `storage_index.db`.
 *
 * Every function returns compact, agent-friendly JSON: no file contents, no
 * chatter, just the fields a planner needs to decide what to move or clean.
 * All functions are pure readers — the one exception is `findExactDuplicates`,
 * which may populate the `hash_state` cache.
 */

export type CacheKind = "copy-safe" | "hardlink-sensitive";

export interface ToolCache {
	tool: string;
	cacheKind: CacheKind;
	rootPath: string;
	volId: string;
	sizeBytes: number;
	fileCount: number;
	matchedPattern: string;
}

export interface LargestDirectory {
	path: string;
	volId: string;
	sizeBytes: number;
	fileCount: number;
	scannedAt: string | null;
}

export interface LargestDirectoriesResult {
	scannedAt: string | null;
	directories: LargestDirectory[];
}

export interface QueryLargestOptions {
	limit?: number;
	minBytes?: number;
	volId?: string;
}

export type KnownFolderKind = "desktop" | "downloads" | "documents";

export interface KnownFolderCopy {
	path: string;
	volId: string;
}

export interface DuplicatedKnownFolder {
	kind: KnownFolderKind;
	folderNames: string[];
	copies: KnownFolderCopy[];
	copyCount: number;
	volumeIds: string[];
	acrossVolumes: boolean;
}

export interface ColdCandidate {
	path: string;
	volId: string;
	sizeBytes: number;
	mtimeMs: number;
	ageDays: number;
	/** Optional hint only: access time is NEVER a selection criterion. */
	atimeMs: number | null;
}

export interface ColdCandidatesResult {
	selectionBasis: "mtime_ms";
	olderThanDays: number;
	minBytes: number;
	cutoffMs: number;
	totalBytes: number;
	candidates: ColdCandidate[];
}

export interface QueryColdOptions {
	olderThanDays?: number;
	minBytes?: number;
	nowMs?: number;
	limit?: number;
	volId?: string;
}

export interface QueryToolCachesOptions {
	limit?: number;
	volId?: string;
}

export interface DuplicateFile {
	path: string;
	volId: string;
	sizeBytes: number;
	ino: string | null;
	nlink: number;
	isHardlinkCopy: boolean;
}

export interface DuplicateGroup {
	hash: string;
	sizeBytes: number;
	files: DuplicateFile[];
	hardlinkClusters: number;
	wastedBytes: number;
}

export interface DuplicateResult {
	minBytes: number;
	duplicateGroups: DuplicateGroup[];
	wastedBytes: number;
	hashedPartial: number;
	hashedFull: number;
	cacheHits: number;
	cacheWrites: number;
}

export interface FindExactDuplicatesOptions {
	minBytes?: number;
	limitGroups?: number;
	signal?: AbortSignal;
	/**
	 * When provided, `hash_state` writes are performed through
	 * `withDiskIndexWriter()` on this database, honoring the single-writer lock.
	 * Existing `findExactDuplicates(db, opts)` callers keep working without it.
	 */
	dbPath?: string;
	/** Resolves the index path under `<iduHome>/ecosystem` for locked writes. */
	iduHome?: string;
}

export interface GitBranchInfo {
	name: string;
	lastCommitMs: number;
	merged?: boolean;
	pushed?: boolean;
	checkedOutWorktree?: string | null;
}

export interface GitRepoInspection {
	currentBranch?: string | null;
	hasUnpushedCommits?: boolean;
	branches?: GitBranchInfo[];
}

export interface GitInspector {
	inspect(
		repoPath: string,
	): GitRepoInspection | null | Promise<GitRepoInspection | null>;
}

export interface StaleBranch {
	name: string;
	lastCommitMs: number;
	ageDays: number;
	pushed: boolean;
	merged: boolean;
}

export interface StaleGitRepo {
	repoPath: string;
	volId: string | null;
	worktreePaths: string[];
	headMtimeMs: number | null;
	headAgeDays: number | null;
	staleHead: boolean;
	staleBranches: StaleBranch[];
}

export interface StaleGitReposResult {
	staleDays: number;
	nowMs: number;
	repos: StaleGitRepo[];
}

export interface QueryStaleGitReposOptions {
	staleDays?: number;
	nowMs?: number;
	gitInspector?: GitInspector;
}

const DAY_MS = 86_400_000;
const DEFAULT_STALE_DAYS = 90;
const PARTIAL_CHUNK_BYTES = 64 * 1024;

interface DirRow {
	path: string;
	vol_id: string;
}

interface RollupFileRow {
	path: string;
	size_bytes: number;
	vol_id: string;
	ino: string | null;
	nlink: number;
}

interface FileRow {
	path: string;
	size_bytes: number;
	vol_id: string;
	mtime_ms: number;
	atime_ms: number;
	ino: string | null;
	nlink: number;
}

function normalizePath(value: string): string {
	return value.replace(/\\/g, "/");
}

function toRow<T>(value: unknown): T {
	return value as T;
}

/**
 * Ancestor directory prefixes of a normalized file path, nearest first.
 * Works with both POSIX (`/data/x`) and Windows (`C:/Users/x`) normalized paths.
 */
function ancestorsOf(normalizedFilePath: string): string[] {
	const parts = normalizedFilePath.split("/");
	const result: string[] = [];
	for (let i = parts.length - 1; i >= 1; i--) {
		const prefix = parts.slice(0, i).join("/");
		if (prefix) result.push(prefix);
	}
	return result;
}

interface DirInfo {
	path: string;
	volId: string;
	normalized: string;
}

interface Rollup {
	dirs: Map<string, DirInfo>;
	agg: Map<string, { sizeBytes: number; fileCount: number }>;
}

/** Directory buckets are volume-qualified so identical paths on two volumes
 * (mount points, drive letters) never collide or leak bytes across volumes. */
function dirBucketKey(volId: string, normalizedPath: string): string {
	return `${volId}\u0000${normalizedPath}`;
}

/**
 * Sum file sizes and counts for every indexed directory, recursively.
 *
 * Hardlinks are deduplicated by `(vol_id, ino)` so a file with `nlink > 1`
 * contributes its bytes once per volume instead of once per directory entry.
 */
function buildRollup(db: DatabaseSync): Rollup {
	const dirRows = toRow<DirRow[]>(
		db.prepare("SELECT path, vol_id FROM entries WHERE entry_type = 'dir'").all(),
	);
	const dirs = new Map<string, DirInfo>();
	for (const row of dirRows) {
		const normalized = normalizePath(row.path);
		dirs.set(dirBucketKey(row.vol_id, normalized), {
			path: row.path,
			volId: row.vol_id,
			normalized,
		});
	}

	const agg = new Map<string, { sizeBytes: number; fileCount: number }>();
	for (const key of dirs.keys()) {
		agg.set(key, { sizeBytes: 0, fileCount: 0 });
	}

	const fileRows = toRow<RollupFileRow[]>(
		db
			.prepare(
				"SELECT path, size_bytes, vol_id, ino, nlink FROM entries WHERE entry_type = 'file'",
			)
			.all(),
	);
	const seenHardlinks = new Set<string>();
	for (const file of fileRows) {
		const volId = file.vol_id;
		const ino = file.ino ?? null;
		const nlink = Number(file.nlink) || 0;
		if (nlink > 1 && ino !== null) {
			const hardlinkKey = `${volId}\u0000${ino}`;
			if (seenHardlinks.has(hardlinkKey)) continue;
			seenHardlinks.add(hardlinkKey);
		}
		const size = Math.max(0, Number(file.size_bytes) || 0);
		for (const ancestor of ancestorsOf(normalizePath(file.path))) {
			const bucket = agg.get(dirBucketKey(volId, ancestor));
			if (bucket) {
				bucket.sizeBytes += size;
				bucket.fileCount += 1;
			}
		}
	}

	return { dirs, agg };
}

interface SectionFreshness {
	normalized: string;
	scannedAt: string;
	scannedMs: number;
}

function loadSections(db: DatabaseSync): SectionFreshness[] {
	const rows = toRow<Array<{ section_path: string; scanned_at: string | null }>>(
		db
			.prepare(
				"SELECT section_path, scanned_at FROM scan_state WHERE scanned_at IS NOT NULL",
			)
			.all(),
	);
	return rows.map((row) => ({
		normalized: normalizePath(row.section_path),
		scannedAt: row.scanned_at as string,
		scannedMs: Date.parse(row.scanned_at as string),
	}));
}

function freshnessFor(normalizedDir: string, sections: SectionFreshness[]): string | null {
	let best: SectionFreshness | null = null;
	for (const section of sections) {
		if (
			normalizedDir === section.normalized ||
			normalizedDir.startsWith(`${section.normalized}/`)
		) {
			if (!best || section.normalized.length > best.normalized.length) {
				best = section;
			}
		}
	}
	return best?.scannedAt ?? null;
}

export function queryLargestDirectories(
	db: DatabaseSync,
	options: QueryLargestOptions = {},
): LargestDirectoriesResult {
	const limit = Math.max(0, options.limit ?? 20);
	const minBytes = Math.max(0, options.minBytes ?? 0);
	const rawVol = options.volId?.trim() || null;
	const volExact = rawVol ? (/^[A-Za-z]:$/.test(rawVol) ? rawVol.toUpperCase() : rawVol) : null;
	ensureDirRollups(db);
	const sections = loadSections(db);

	const rows = volExact
		? (db
				.prepare(
					`SELECT vol_id, path, size_bytes, file_count
					 FROM dir_rollups
					 WHERE vol_id = ? AND size_bytes >= ?
					 ORDER BY size_bytes DESC, path ASC
					 LIMIT ?`,
				)
				.all(volExact, minBytes, limit) as unknown as Array<{
				vol_id: string;
				path: string;
				size_bytes: number;
				file_count: number;
			}>)
		: (db
				.prepare(
					`SELECT vol_id, path, size_bytes, file_count
					 FROM dir_rollups
					 WHERE size_bytes >= ?
					 ORDER BY size_bytes DESC, path ASC
					 LIMIT ?`,
				)
				.all(minBytes, limit) as unknown as Array<{
				vol_id: string;
				path: string;
				size_bytes: number;
				file_count: number;
			}>);

	const directories: LargestDirectory[] = rows.map((row) => ({
		path: row.path,
		volId: row.vol_id,
		sizeBytes: Math.max(0, Number(row.size_bytes) || 0),
		fileCount: Math.max(0, Number(row.file_count) || 0),
		scannedAt: freshnessFor(normalizePath(row.path), sections),
	}));

	let newest: string | null = null;
	let newestMs = -Infinity;
	for (const section of sections) {
		if (Number.isFinite(section.scannedMs) && section.scannedMs > newestMs) {
			newestMs = section.scannedMs;
			newest = section.scannedAt;
		}
	}

	return {
		scannedAt: newest,
		directories,
	};
}

interface KnownFolderSpec {
	kind: KnownFolderKind;
	names: string[];
}

const KNOWN_FOLDERS: KnownFolderSpec[] = [
	{ kind: "desktop", names: ["desktop", "escritorio"] },
	{ kind: "downloads", names: ["downloads", "descargas"] },
	{ kind: "documents", names: ["documents", "documentos"] },
];

/**
 * Pure SQL path-pattern detection of well-known folders duplicated across
 * directories and volumes (e.g. Desktop plus a backup copy, or Documents and
 * Documentos). A single copy is never reported.
 */
export function queryDuplicatedKnownFolders(db: DatabaseSync): DuplicatedKnownFolder[] {
	// Query known folder names via idx_entries_name (O(log N)) instead of scanning all directories.
	const knownVariants = [
		"Desktop", "desktop", "DESKTOP",
		"Escritorio", "escritorio", "ESCRITORIO",
		"Downloads", "downloads", "DOWNLOADS",
		"Descargas", "descargas", "DESCARGAS",
		"Documents", "documents", "DOCUMENTS",
		"Documentos", "documentos", "DOCUMENTOS",
	];
	const placeholders = knownVariants.map(() => "?").join(", ");
	const rows = toRow<Array<{ path: string; vol_id: string; name: string }>>(
		db
			.prepare(
				`SELECT path, vol_id, name
				 FROM entries
				 WHERE name IN (${placeholders}) AND entry_type = 'dir'`,
			)
			.all(...knownVariants),
	);

	const results: DuplicatedKnownFolder[] = [];
	for (const spec of KNOWN_FOLDERS) {
		const names = new Set(spec.names);
		const copies: KnownFolderCopy[] = [];
		for (const row of rows) {
			if (names.has(row.name.toLowerCase())) {
				copies.push({ path: row.path, volId: row.vol_id });
			}
		}
		if (copies.length < 2) continue;
		const volumeIds = [...new Set(copies.map((copy) => copy.volId))].sort();
		results.push({
			kind: spec.kind,
			folderNames: spec.names,
			copies,
			copyCount: copies.length,
			volumeIds,
			acrossVolumes: volumeIds.length > 1,
		});
	}
	return results;
}

interface ToolCachePattern {
	tool: string;
	cacheKind: CacheKind;
	label: string;
	pattern: RegExp;
}

const TOOL_CACHE_PATTERNS: ToolCachePattern[] = [
	{
		tool: "gradle",
		cacheKind: "copy-safe",
		label: "\\.gradle",
		pattern: /(^|\/)\.gradle$/i,
	},
	{
		tool: "npm",
		cacheKind: "copy-safe",
		label: "npm-cache|.npm",
		pattern: /(^|\/)(?:npm-cache|\.npm)$/i,
	},
	{
		tool: "pnpm",
		cacheKind: "hardlink-sensitive",
		label: ".pnpm-store",
		pattern: /(^|\/)\.pnpm-store$|(^|\/)pnpm-store$/i,
	},
	{
		tool: "yarn",
		cacheKind: "copy-safe",
		label: ".yarn|yarn-cache",
		pattern: /(^|\/)(?:\.yarn|yarn-cache)$/i,
	},
	{
		tool: "uv",
		cacheKind: "hardlink-sensitive",
		label: ".cache/uv|uv",
		pattern: /(^|\/)\.cache\/uv$|(^|\/)uv$/i,
	},
	{
		tool: "pip",
		cacheKind: "copy-safe",
		label: "pip-cache|pip",
		pattern: /(^|\/)(?:pip-cache|pip)$/i,
	},
	{
		tool: "cargo",
		cacheKind: "copy-safe",
		label: ".cargo",
		pattern: /(^|\/)\.cargo$/i,
	},
	{
		tool: "docker",
		cacheKind: "copy-safe",
		label: ".docker|docker",
		pattern: /(^|\/)(?:\.docker|docker)$/i,
	},
	{
		tool: "maven",
		cacheKind: "copy-safe",
		label: ".m2",
		pattern: /(^|\/)\.m2$/i,
	},
	{
		tool: "nuget",
		cacheKind: "copy-safe",
		label: ".nuget|nuget",
		pattern: /(^|\/)(?:\.nuget|nuget)$/i,
	},
	{
		tool: "playwright",
		cacheKind: "copy-safe",
		label: "ms-playwright",
		pattern: /(^|\/)ms-playwright$/i,
	},
];

/** Source/header/dependency trees that must never be misclassified as tool caches (e.g. `usr/include/uv` for libuv). */
const NON_CACHE_PATH_RE = /(^|\/)(?:include|site-packages|dist-packages|node_modules)(\/|$)/i;

/** OS folder metadata files that should never clutter L3 cold candidate lists. */
const OS_METADATA_BASENAMES = new Set(["desktop.ini", "thumbs.db", ".ds_store"]);

/** Detect known tool cache roots and roll up their bytes. */
export function queryToolCaches(
	db: DatabaseSync,
	options: QueryToolCachesOptions = {},
): ToolCache[] {
	const limit = Math.max(1, options.limit ?? 200);
	const rawVol = options.volId?.trim() || null;
	const volExact = rawVol ? (/^[A-Za-z]:$/.test(rawVol) ? rawVol.toUpperCase() : rawVol) : null;
	ensureDirRollups(db);

	const stmt = volExact
		? db.prepare(
				"SELECT vol_id, path, size_bytes, file_count FROM dir_rollups WHERE vol_id = ? ORDER BY size_bytes DESC",
			)
		: db.prepare(
				"SELECT vol_id, path, size_bytes, file_count FROM dir_rollups ORDER BY size_bytes DESC",
			);
	const iter = (volExact ? stmt.iterate(volExact) : stmt.iterate()) as Iterable<{
		vol_id: string;
		path: string;
		size_bytes: number;
		file_count: number;
	}>;

	const matched: Array<{ cache: ToolCache; norm: string }> = [];
	for (const row of iter) {
		const norm = normalizePath(row.path);
		if (NON_CACHE_PATH_RE.test(norm)) continue;
		const pattern = TOOL_CACHE_PATTERNS.find((entry) => entry.pattern.test(norm));
		if (!pattern) continue;
		matched.push({
			norm: norm.toLowerCase(),
			cache: {
				tool: pattern.tool,
				cacheKind: pattern.cacheKind,
				rootPath: row.path,
				volId: row.vol_id,
				sizeBytes: Math.max(0, Number(row.size_bytes) || 0),
				fileCount: Math.max(0, Number(row.file_count) || 0),
				matchedPattern: pattern.label,
			},
		});
	}

	// Keep outermost cache roots when one cache sits inside another (e.g. .cache/uv inside .cache).
	matched.sort((a, b) => a.norm.length - b.norm.length || b.cache.sizeBytes - a.cache.sizeBytes);
	const deduped: Array<{ cache: ToolCache; norm: string }> = [];
	for (const entry of matched) {
		const underExisting = deduped.some(
			(kept) =>
				kept.cache.volId.toLowerCase() === entry.cache.volId.toLowerCase() &&
				entry.norm.startsWith(`${kept.norm}/`),
		);
		if (underExisting) continue;
		deduped.push(entry);
	}

	const caches = deduped.map((d) => d.cache);
	caches.sort((a, b) => b.sizeBytes - a.sizeBytes || a.rootPath.localeCompare(b.rootPath));
	return caches.slice(0, limit);
}

/**
 * L3 cold candidates: heavy files whose modification time is older than the
 * threshold. `mtime_ms` is the sole criterion; `atime_ms` is returned as a
 * labeled hint only, never used for selection.
 */
export function queryColdCandidates(
	db: DatabaseSync,
	options: QueryColdOptions = {},
): ColdCandidatesResult {
	const olderThanDays = options.olderThanDays ?? 180;
	const minBytes = options.minBytes ?? 0;
	const nowMs = options.nowMs ?? Date.now();
	const limit = Math.max(1, options.limit ?? 500);
	const volFilter = options.volId ? options.volId.trim().toLowerCase() : null;
	const cutoffMs = nowMs - olderThanDays * DAY_MS;

	const stmt = db.prepare(
		`SELECT path, size_bytes, vol_id, mtime_ms, atime_ms
		 FROM entries
		 WHERE entry_type = 'file' AND size_bytes >= ?
		 ORDER BY size_bytes DESC`,
	);

	const candidates: ColdCandidate[] = [];
	for (const row of stmt.iterate(minBytes) as Iterable<{
		path: string;
		size_bytes: number;
		vol_id: string;
		mtime_ms: number;
		atime_ms: number;
	}>) {
		const mtimeMs = Number(row.mtime_ms) || 0;
		if (mtimeMs > cutoffMs) continue;
		if (volFilter && row.vol_id.trim().toLowerCase() !== volFilter) continue;
		const base = row.path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
		if (OS_METADATA_BASENAMES.has(base)) continue;
		const atimeMs = Number(row.atime_ms) || 0;
		candidates.push({
			path: row.path,
			volId: row.vol_id,
			sizeBytes: Math.max(0, Number(row.size_bytes) || 0),
			mtimeMs,
			ageDays: Math.floor((nowMs - mtimeMs) / DAY_MS),
			atimeMs: atimeMs > 0 ? atimeMs : null,
		});
		if (candidates.length >= limit) break;
	}

	candidates.sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path));
	const totalBytes = candidates.reduce((sum, candidate) => sum + candidate.sizeBytes, 0);
	return {
		selectionBasis: "mtime_ms",
		olderThanDays,
		minBytes,
		cutoffMs,
		totalBytes,
		candidates,
	};
}

interface DuplicateCandidate {
	path: string;
	volId: string;
	sizeBytes: number;
	mtimeMs: number;
	ino: string | null;
	nlink: number;
}

interface HardlinkCluster {
	key: string;
	members: DuplicateCandidate[];
	hasHardlinks: boolean;
}

function clusterByInode(files: DuplicateCandidate[]): HardlinkCluster[] {
	const clusters = new Map<string, HardlinkCluster>();
	for (const file of files) {
		const hardlinked = file.nlink > 1 && file.ino !== null;
		const key = hardlinked ? `inode:${file.volId}|${file.ino}` : `path:${file.path}`;
		const cluster = clusters.get(key);
		if (cluster) {
			cluster.members.push(file);
			cluster.hasHardlinks = cluster.hasHardlinks || hardlinked;
		} else {
			clusters.set(key, {
				key,
				members: [file],
				hasHardlinks: hardlinked,
			});
		}
	}
	for (const cluster of clusters.values()) {
		cluster.members.sort((a, b) => a.path.localeCompare(b.path));
	}
	return [...clusters.values()];
}

async function partialHash(path: string, size: number): Promise<string> {
	const handle = await open(path, "r");
	try {
		const firstLen = Math.min(PARTIAL_CHUNK_BYTES, size);
		const lastLen = Math.min(PARTIAL_CHUNK_BYTES, size);
		const first = Buffer.alloc(firstLen);
		if (firstLen > 0) await handle.read(first, 0, firstLen, 0);
		const last = Buffer.alloc(lastLen);
		if (lastLen > 0) {
			const start = Math.max(0, size - lastLen);
			await handle.read(last, 0, lastLen, start);
		}
		const hash = createHash("sha256");
		hash.update(first);
		hash.update(last);
		return hash.digest("hex");
	} finally {
		await handle.close();
	}
}

function fullHash(path: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		const stream = createReadStream(path);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}

interface HashCacheRow {
	size_bytes: number;
	mtime_ms: number;
	partial_hash: string | null;
	full_hash: string | null;
}

function readHashCache(db: DatabaseSync, path: string): HashCacheRow | undefined {
	return db
		.prepare("SELECT size_bytes, mtime_ms, partial_hash, full_hash FROM hash_state WHERE path = ?")
		.get(path) as HashCacheRow | undefined;
}

/**
 * L2 opt-in exact duplicate pipeline: size grouping, inode clustering for
 * hardlinks, partial-then-full SHA-256, and a `hash_state` cache keyed on
 * `(path, size_bytes, mtime_ms)` so repeat runs skip already-known hashes.
 */
export async function findExactDuplicates(
	db: DatabaseSync,
	options: FindExactDuplicatesOptions = {},
): Promise<DuplicateResult> {
	const minBytes = options.minBytes ?? 0;
	const limitGroups = options.limitGroups ?? 100;
	const signal = options.signal;

	const rows = toRow<FileRow[]>(
		db
			.prepare(
				`SELECT path, size_bytes, vol_id, mtime_ms, atime_ms, ino, nlink
				 FROM entries
				 WHERE entry_type = 'file' AND size_bytes > ?
				 ORDER BY size_bytes DESC, path ASC`,
			)
			.all(minBytes),
	);

	const bySize = new Map<number, DuplicateCandidate[]>();
	for (const row of rows) {
		const size = Math.max(0, Number(row.size_bytes) || 0);
		const list = bySize.get(size) ?? [];
		list.push({
			path: row.path,
			volId: row.vol_id,
			sizeBytes: size,
			mtimeMs: Number(row.mtime_ms) || 0,
			ino: row.ino ?? null,
			nlink: Number(row.nlink) || 0,
		});
		bySize.set(size, list);
	}

	const pendingWrites = new Map<
		string,
		{ sizeBytes: number; mtimeMs: number; partial?: string; full?: string }
	>();
	let hashedPartial = 0;
	let hashedFull = 0;
	let cacheHits = 0;

	const cachedPartial = async (file: DuplicateCandidate): Promise<string> => {
		const cached = readHashCache(db, file.path);
		if (
			cached &&
			Number(cached.size_bytes) === file.sizeBytes &&
			Number(cached.mtime_ms) === file.mtimeMs &&
			typeof cached.partial_hash === "string"
		) {
			cacheHits += 1;
			return cached.partial_hash;
		}
		const hash = await partialHash(file.path, file.sizeBytes);
		hashedPartial += 1;
		const entry = pendingWrites.get(file.path) ?? {
			sizeBytes: file.sizeBytes,
			mtimeMs: file.mtimeMs,
		};
		entry.partial = hash;
		pendingWrites.set(file.path, entry);
		return hash;
	};

	const cachedFull = async (file: DuplicateCandidate): Promise<string> => {
		const cached = readHashCache(db, file.path);
		if (
			cached &&
			Number(cached.size_bytes) === file.sizeBytes &&
			Number(cached.mtime_ms) === file.mtimeMs &&
			typeof cached.full_hash === "string"
		) {
			cacheHits += 1;
			return cached.full_hash;
		}
		const hash = await fullHash(file.path);
		hashedFull += 1;
		const entry = pendingWrites.get(file.path) ?? {
			sizeBytes: file.sizeBytes,
			mtimeMs: file.mtimeMs,
		};
		entry.full = hash;
		pendingWrites.set(file.path, entry);
		return hash;
	};

	const groups: DuplicateGroup[] = [];

	for (const [size, files] of bySize) {
		if (files.length < 2) continue;
		if (signal?.aborted) break;

		const clusters = clusterByInode(files);

		// Stage 1: partial hashes (first + last 64 KiB) on one representative per inode.
		const byPartial = new Map<string, HardlinkCluster[]>();
		for (const cluster of clusters) {
			if (signal?.aborted) break;
			const representative = cluster.members[0];
			const hash = await cachedPartial(representative);
			const bucket = byPartial.get(hash) ?? [];
			bucket.push(cluster);
			byPartial.set(hash, bucket);
		}

		// Stage 2: full hashes only for the clusters that survived Stage 1.
		for (const [partialKey, surviving] of byPartial) {
			if (surviving.length < 2) continue;
			if (signal?.aborted) break;

			const byFull = new Map<string, HardlinkCluster[]>();
			for (const cluster of surviving) {
				if (signal?.aborted) break;
				const representative = cluster.members[0];
				const hash = await cachedFull(representative);
				const bucket = byFull.get(hash) ?? [];
				bucket.push(cluster);
				byFull.set(hash, bucket);
			}

			for (const [hash, matches] of byFull) {
				if (matches.length < 2) continue;
				const allFiles: DuplicateFile[] = [];
				let hardlinkClusters = 0;
				for (const cluster of matches) {
					const hardlinkCopy = cluster.hasHardlinks && cluster.members.length > 1;
					if (hardlinkCopy) hardlinkClusters += 1;
					for (const member of cluster.members) {
						allFiles.push({
							path: member.path,
							volId: member.volId,
							sizeBytes: member.sizeBytes,
							ino: member.ino,
							nlink: member.nlink,
							isHardlinkCopy: hardlinkCopy,
						});
					}
				}
				allFiles.sort((a, b) => a.path.localeCompare(b.path));
				groups.push({
					hash: hash || partialKey,
					sizeBytes: size,
					files: allFiles,
					hardlinkClusters,
					wastedBytes: size * (matches.length - 1),
				});
			}
		}
	}

	const computedAt = new Date().toISOString();
	const writeHashState = (target: DatabaseSync): number => {
		// `full_hash` must never survive a size/mtime change. A partial-only
		// recompute (same size, new mtime) passes `full_hash = NULL`; the old
		// COALESCE would keep the stale hash of the previous bytes, so file
		// content changed without being re-hashed would be silently trusted.
		const upsert = target.prepare(
			`INSERT INTO hash_state (path, size_bytes, mtime_ms, partial_hash, full_hash, algo, computed_at)
			 VALUES (?, ?, ?, ?, ?, 'sha256', ?)
			 ON CONFLICT(path) DO UPDATE SET
				size_bytes = excluded.size_bytes,
				mtime_ms = excluded.mtime_ms,
				partial_hash = COALESCE(excluded.partial_hash, hash_state.partial_hash),
				full_hash = CASE
					WHEN hash_state.size_bytes = excluded.size_bytes
						AND hash_state.mtime_ms = excluded.mtime_ms
					THEN COALESCE(excluded.full_hash, hash_state.full_hash)
					ELSE excluded.full_hash
				END,
				algo = excluded.algo,
				computed_at = excluded.computed_at`,
		);
		let writes = 0;
		target.exec("BEGIN IMMEDIATE");
		try {
			for (const [path, entry] of pendingWrites) {
				upsert.run(
					path,
					entry.sizeBytes,
					entry.mtimeMs,
					entry.partial ?? null,
					entry.full ?? null,
					computedAt,
				);
				writes += 1;
			}
			target.exec("COMMIT");
		} catch (err) {
			try {
				target.exec("ROLLBACK");
			} catch {
				/* transaction may already be closed */
			}
			throw err;
		}
		return writes;
	};

	let cacheWrites = 0;
	if (pendingWrites.size > 0) {
		if (options.dbPath) {
			cacheWrites = await withDiskIndexWriter({ dbPath: options.dbPath }, (writerDb) =>
				writeHashState(writerDb),
			);
		} else if (options.iduHome) {
			cacheWrites = await withDiskIndexWriter({ iduHome: options.iduHome }, (writerDb) =>
				writeHashState(writerDb),
			);
		} else {
			cacheWrites = writeHashState(db);
		}
	}

	groups.sort((a, b) => b.wastedBytes - a.wastedBytes || a.hash.localeCompare(b.hash));
	const limited = groups.slice(0, Math.max(0, limitGroups));
	const wastedBytes = limited.reduce((sum, group) => sum + group.wastedBytes, 0);

	return {
		minBytes,
		duplicateGroups: limited,
		wastedBytes,
		hashedPartial,
		hashedFull,
		cacheHits,
		cacheWrites,
	};
}

interface GitReposRawRow {
	repo_path: string;
	vol_id: string | null;
	is_worktree: number;
	main_repo_path: string | null;
	head_mtime_ms: number | null;
	last_seen_ms: number | null;
}

interface LogicalRepo {
	mainPath: string;
	volId: string | null;
	worktreePaths: string[];
	headMtimeMs: number | null;
}

/**
 * Stale git detection. A repository (or worktree) is reported when its HEAD is
 * older than `staleDays`, or when it has pushed, non-current branches that have
 * not been checked out anywhere and whose tip is older than `staleDays`.
 *
 * Hard exclusions: the current branch, unpushed commits, and branches checked
 * out in any worktree are never flagged.
 */
export async function queryStaleGitRepos(
	db: DatabaseSync,
	options: QueryStaleGitReposOptions = {},
): Promise<StaleGitReposResult> {
	const staleDays = options.staleDays ?? DEFAULT_STALE_DAYS;
	const nowMs = options.nowMs ?? Date.now();
	const cutoffMs = nowMs - staleDays * DAY_MS;
	const inspector = options.gitInspector;

	const rows = toRow<GitReposRawRow[]>(
		db
			.prepare(
				`SELECT repo_path, vol_id, is_worktree, main_repo_path, head_mtime_ms, last_seen_ms
				 FROM git_repos`,
			)
			.all(),
	);

	const logical = new Map<string, LogicalRepo>();
	for (const row of rows) {
		const mainPath = row.main_repo_path ?? row.repo_path;
		const key = normalizePath(mainPath);
		const existing = logical.get(key);
		const headMtime =
			row.head_mtime_ms === null || row.head_mtime_ms === undefined
				? null
				: Number(row.head_mtime_ms);
		if (!existing) {
			logical.set(key, {
				mainPath,
				volId: row.vol_id,
				worktreePaths: row.is_worktree ? [row.repo_path] : [],
				headMtimeMs: headMtime,
			});
		} else {
			if (row.is_worktree) existing.worktreePaths.push(row.repo_path);
			if (
				headMtime !== null &&
				(existing.headMtimeMs === null || headMtime > existing.headMtimeMs)
			) {
				existing.headMtimeMs = headMtime;
			}
		}
	}

	const repos: StaleGitRepo[] = [];
	for (const repo of logical.values()) {
		const inspection = inspector
			? await inspector.inspect(repo.mainPath)
			: null;

		const headAgeDays =
			repo.headMtimeMs === null ? null : Math.floor((nowMs - repo.headMtimeMs) / DAY_MS);
		const staleHead = repo.headMtimeMs !== null && repo.headMtimeMs <= cutoffMs;

		const currentBranch = inspection?.currentBranch ?? null;
		const staleBranches: StaleBranch[] = [];
		for (const branch of inspection?.branches ?? []) {
			if (branch.name === currentBranch) continue;
			if (!branch.pushed) continue;
			if (branch.checkedOutWorktree) continue;
			if (branch.lastCommitMs > cutoffMs) continue;
			staleBranches.push({
				name: branch.name,
				lastCommitMs: branch.lastCommitMs,
				ageDays: Math.floor((nowMs - branch.lastCommitMs) / DAY_MS),
				pushed: true,
				merged: branch.merged === true,
			});
		}

		// Unpushed commits anywhere in the repo disqualify stale reporting.
		if (inspection?.hasUnpushedCommits) continue;
		if (!staleHead && staleBranches.length === 0) continue;

		repos.push({
			repoPath: repo.mainPath,
			volId: repo.volId,
			worktreePaths: [...new Set(repo.worktreePaths)].sort(),
			headMtimeMs: repo.headMtimeMs,
			headAgeDays,
			staleHead,
			staleBranches,
		});
	}

	repos.sort((a, b) => a.repoPath.localeCompare(b.repoPath));
	return { staleDays, nowMs, repos };
}

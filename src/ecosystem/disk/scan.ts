import { constants as osConstants, getPriority, homedir, setPriority } from "node:os";
import { existsSync, statSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { errorCode } from "../../errors.js";
import { readJsonFile } from "../../json-file.js";
import type { VolumeInfo } from "../types.js";
import {
	deleteEntries,
	getIndexedDirectories,
	rebuildDirRollups,
	type EntryRow,
	type EntryType,
	type ScanStatus,
	upsertEntriesBatch,
	upsertGitRepos,
	upsertScanState,
	withDiskIndexWriter,
} from "./index.js";

const BATCH_SIZE = 5000;
const DEFAULT_CONCURRENCY = 3;

export interface ScanSectionOptions {
	rootPath: string;
	volId?: string;
	dbPath?: string;
	iduHome?: string;
	maxConcurrency?: number;
	signal?: AbortSignal;
	lowPriority?: boolean;
	onProgress?: (progress: ScanProgress) => void;
	/** Directory names or absolute paths to record but not descend into. */
	skipDirs?: string[];
	/**
	 * Injectable pause probe. Defaults to reading `scanPaused` from
	 * `<iduHome>/ecosystem/pressure-state.json`, so admission pressure can
	 * pause disk scanning without killing it mid-directory.
	 */
	isPaused?: () => boolean;
}

export interface ScanProgress {
	dirsScanned: number;
	filesScanned: number;
	totalBytes: number;
	currentPath: string;
}

export interface ScanResult {
	sectionPath: string;
	volId: string;
	status: ScanStatus;
	dirsScanned: number;
	filesScanned: number;
	totalBytes: number;
}

export interface RefreshSectionOptions {
	sectionPath: string;
	volId?: string;
	dbPath?: string;
	iduHome?: string;
	signal?: AbortSignal;
}

export interface RefreshResult {
	sectionPath: string;
	volId: string;
	status: ScanStatus;
	dirsScanned: number;
	filesScanned: number;
	totalBytes: number;
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((done) => setImmediate(done));
}

function deriveVolumeId(path: string): string {
	if (process.platform === "win32") {
		const match = /^([A-Za-z]:)/.exec(path);
		return match ? match[1].toUpperCase() : "local";
	}
	return sep;
}

function normalizeSkipKey(entry: string, platform: NodeJS.Platform = process.platform): string {
	const cleaned = entry.replace(/[\\/]+$/, "");
	return platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function normalizeSkipSet(
	skipDirs: string[] | undefined,
	platform: NodeJS.Platform = process.platform,
): Set<string> {
	const set = new Set<string>();
	for (const entry of skipDirs ?? []) {
		set.add(normalizeSkipKey(entry, platform));
		if (isAbsolute(entry)) {
			set.add(normalizeSkipKey(resolve(entry), platform));
		}
	}
	return set;
}

function shouldSkipDir(
	skip: Set<string>,
	childPath: string,
	name: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return (
		skip.has(normalizeSkipKey(name, platform)) ||
		skip.has(normalizeSkipKey(childPath, platform)) ||
		skip.has(normalizeSkipKey(resolve(childPath), platform))
	);
}

/**
 * Returns true when `dirPath` points to a filesystem volume root (`C:\`, `/`).
 */
export function isVolumeRootPath(
	dirPath: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const trimmed = dirPath.trim();
	if (platform === "win32") {
		return /^[A-Za-z]:[\\/]?$/.test(trimmed);
	}
	return trimmed === "/";
}

/**
 * Returns anchored OS/system directories to skip when scanning a volume root so
 * full-drive indexing stays fast, read-only, and free of OS-internal noise
 * without ever skipping identically named user project folders (e.g. `src/windows`).
 */
export function getDefaultSystemSkipDirs(
	rootPath: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	if (!isVolumeRootPath(rootPath, platform)) return [];
	if (platform === "win32") {
		const drive = rootPath.trim().slice(0, 2).toUpperCase();
		const root = `${drive}\\`;
		return [
			`${root}System Volume Information`,
			`${root}$RECYCLE.BIN`,
			`${root}$Recycle.Bin`,
			`${root}Windows`,
			`${root}Recovery`,
			`${root}Config.Msi`,
			`${root}PerfLogs`,
			`${root}MSOCache`,
			`${root}Documents and Settings`,
			`${root}Program Files\\WindowsApps`,
		];
	}
	if (platform === "darwin") {
		return ["/System", "/dev", "/private/var/vm", "/Volumes"];
	}
	return ["/proc", "/sys", "/dev", "/run", "/snap"];
}

function entryTypeOf(stats: {
	isSymbolicLink: () => boolean;
	isDirectory: () => boolean;
	isFile: () => boolean;
}): EntryType {
	if (stats.isSymbolicLink()) return "symlink";
	if (stats.isDirectory()) return "dir";
	if (stats.isFile()) return "file";
	return "other";
}

function buildEntry(
	volId: string,
	childPath: string,
	stats: {
		size: number;
		blocks?: number;
		mtimeMs: number;
		atimeMs: number;
		birthtimeMs: number;
		nlink: number;
		ino: number | bigint;
		isSymbolicLink: () => boolean;
		isDirectory: () => boolean;
		isFile: () => boolean;
	},
	lastSeenMs: number,
): EntryRow {
	const allocBytes =
		typeof stats.blocks === "number" && stats.blocks > 0
			? stats.blocks * 512
			: stats.size;
	return {
		volId,
		path: childPath,
		parentPath: dirname(childPath),
		name: basename(childPath),
		entryType: entryTypeOf(stats),
		sizeBytes: Math.max(0, Math.trunc(stats.size)),
		allocBytes: Math.max(0, Math.trunc(allocBytes)),
		mtimeMs: Math.round(stats.mtimeMs),
		atimeMs: Math.round(stats.atimeMs),
		birthtimeMs: Math.round(stats.birthtimeMs),
		nlink: Number.isFinite(stats.nlink) ? Math.trunc(stats.nlink) : 0,
		ino: String(stats.ino),
		lastSeenMs,
	};
}

/**
 * Parse the `gitdir:` pointer inside a `.git` file. A linked worktree points at
 * `<main>/.git/worktrees/<name>`, so the main repository path is the prefix
 * before that marker. Returns null when the file is not a git pointer.
 */
export function parseGitdirFile(
	repoPath: string,
	content: string,
): { isWorktree: boolean; mainRepoPath: string | null } | null {
	const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(content);
	if (!match) return null;

	let gitdir = match[1].trim();
	if (!isAbsolute(gitdir)) {
		gitdir = resolve(repoPath, gitdir);
	}

	const normalized = gitdir.replace(/\\/g, "/");
	const marker = "/.git/worktrees/";
	const index = normalized.toLowerCase().lastIndexOf(marker);
	if (index === -1) {
		// A `.git` file that does not point into a worktrees directory (e.g. a
		// submodule or a detached git dir) is still a repository, just not a worktree.
		return { isWorktree: false, mainRepoPath: null };
	}

	const mainPrefix = normalized.slice(0, index);
	return { isWorktree: true, mainRepoPath: resolve(mainPrefix) };
}

interface GitRecord {
	repoPath: string;
	volId: string;
	isWorktree: boolean;
	mainRepoPath: string | null;
	headMtimeMs: number | null;
	lastSeenMs: number;
}

async function detectGitRepo(
	dirPath: string,
	dotGitPath: string,
	volId: string,
	lastSeenMs: number,
): Promise<GitRecord | null> {
	let stats;
	try {
		stats = await lstat(dotGitPath);
	} catch {
		return null;
	}

	if (stats.isDirectory()) {
		return {
			repoPath: resolve(dirPath),
			volId,
			isWorktree: false,
			mainRepoPath: null,
			headMtimeMs: Math.round(stats.mtimeMs),
			lastSeenMs,
		};
	}

	if (!stats.isFile()) return null;

	let content: string;
	try {
		content = await readFile(dotGitPath, "utf8");
	} catch {
		return null;
	}

	const parsed = parseGitdirFile(dirPath, content);
	if (!parsed) return null;

	return {
		repoPath: resolve(dirPath),
		volId,
		isWorktree: parsed.isWorktree,
		mainRepoPath: parsed.mainRepoPath,
		headMtimeMs: Math.round(stats.mtimeMs),
		lastSeenMs,
	};
}

/**
 * Lower this process's priority and return a restore callback. The previous
 * priority is captured first so a long scan never leaves the user's shell or
 * MCP server permanently deprioritized. Best-effort: sandboxed environments
 * may forbid either call.
 */
function lowerProcessPriority(): (() => void) | null {
	let previous: number | undefined;
	try {
		previous = getPriority(process.pid);
		setPriority(process.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
	} catch {
		return null;
	}
	return () => {
		if (previous === undefined) return;
		try {
			setPriority(process.pid, previous);
		} catch {
			// best effort
		}
	};
}

const PRESSURE_RECHECK_MS = 500;

/**
 * Pause probe checked between directory chunks. Defaults to the admission
 * pressure state so a busy machine can pause an in-flight scan; the file is
 * re-read at most every 500 ms to keep the scan cheap.
 */
function makePauseChecker(options: ScanSectionOptions): () => boolean {
	if (options.isPaused) return options.isPaused;
	if (!options.iduHome) return () => false;
	const path = join(options.iduHome, "ecosystem", "pressure-state.json");
	let checkedAt = 0;
	let paused = false;
	return () => {
		const now = Date.now();
		if (checkedAt === 0 || now - checkedAt >= PRESSURE_RECHECK_MS) {
			checkedAt = now;
			paused = readJsonFile<{ scanPaused?: boolean }>(path)?.scanPaused === true;
		}
		return paused;
	};
}

/**
 * Drops index rows under `sectionPath` that this completed scan did not touch.
 * Only runs for a `complete` scan; `partial`/`cancelled` scans keep every row
 * so a later resume never loses data.
 */
function pruneStaleSectionRows(
	db: DatabaseSync,
	sectionPath: string,
	volId: string,
	scannedBeforeMs: number,
): void {
	const staleEntries = (
		db
			.prepare("SELECT path FROM entries WHERE vol_id = ? AND last_seen_ms < ?")
			.all(volId, scannedBeforeMs) as unknown as Array<{ path: string }>
	)
		.map((row) => row.path)
		.filter((path) => isUnderSection(path, sectionPath));
	deleteEntries(db, volId, staleEntries);

	const staleRepos = (
		db
			.prepare(
				"SELECT repo_path FROM git_repos WHERE last_seen_ms IS NOT NULL AND last_seen_ms < ?",
			)
			.all(scannedBeforeMs) as unknown as Array<{ repo_path: string }>
	)
		.map((row) => row.repo_path)
		.filter((path) => isUnderSection(path, sectionPath));
	if (staleRepos.length === 0) return;

	const stmt = db.prepare("DELETE FROM git_repos WHERE repo_path = ?");
	db.exec("BEGIN IMMEDIATE");
	try {
		for (const path of staleRepos) stmt.run(path);
		db.exec("COMMIT");
	} catch (err) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// transaction may already be closed
		}
		throw err;
	}
}

/**
 * Index a directory section into the metadata-only disk index.
 *
 * Traversal is bounded (2-4 workers by default), yields to the event loop between
 * directories, ignores symlinks entirely (no cycle following), and commits entry
 * batches as it goes so an aborted scan leaves resumable partial data behind.
 */
export async function scanSection(options: ScanSectionOptions): Promise<ScanResult> {
	const sectionPath = resolve(options.rootPath);
	const volId = options.volId ?? deriveVolumeId(sectionPath);
	const concurrency = Math.min(4, Math.max(2, options.maxConcurrency ?? DEFAULT_CONCURRENCY));
	const effectiveSkipDirs = options.skipDirs ?? getDefaultSystemSkipDirs(sectionPath);
	const skip = normalizeSkipSet(effectiveSkipDirs);
	const signal = options.signal;

	const isPaused = makePauseChecker(options);
	const restorePriority = options.lowPriority ? lowerProcessPriority() : null;

	try {
		return await withDiskIndexWriter(
			{ dbPath: options.dbPath, iduHome: options.iduHome },
			async (db) => {
			const startedAtMs = Date.now();
			let dirsScanned = 0;
			let filesScanned = 0;
			let totalBytes = 0;
			let partial = false;
			let cancelled = false;

			const batch: EntryRow[] = [];
			const gitRepos = new Map<string, GitRecord>();

			const flushBatch = (): void => {
				if (batch.length === 0) return;
				upsertEntriesBatch(db, batch, BATCH_SIZE);
				batch.length = 0;
			};

			upsertScanState(db, {
				sectionPath,
				volId,
				status: "scanning",
				scannedAt: null,
				dirsScanned: 0,
				filesScanned: 0,
				totalBytes: 0,
				errorMessage: null,
			});

			const queue: string[] = [sectionPath];
			let inFlight = 0;

			const processDirectory = async (dirPath: string): Promise<void> => {
				let dirStats;
				try {
					dirStats = await lstat(dirPath);
				} catch (err) {
					if (errorCode(err) !== "ENOENT") partial = true;
					return;
				}
				if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) return;

				batch.push(buildEntry(volId, dirPath, dirStats, Date.now()));

				let names: string[];
				try {
					names = await readdir(dirPath);
				} catch (err) {
					if (errorCode(err) !== "ENOENT") partial = true;
					return;
				}
				dirsScanned++;

				for (const name of names) {
					if (signal?.aborted) {
						cancelled = true;
						return;
					}

					const childPath = join(dirPath, name);
					let stats;
					try {
						stats = await lstat(childPath);
					} catch (err) {
						if (errorCode(err) !== "ENOENT") partial = true;
						continue;
					}

					batch.push(buildEntry(volId, childPath, stats, Date.now()));

					if (stats.isSymbolicLink()) continue;

					if (stats.isDirectory()) {
						if (!shouldSkipDir(skip, childPath, name)) {
							queue.push(childPath);
						}
						continue;
					}

					if (stats.isFile()) {
						filesScanned++;
						totalBytes += Math.max(0, Math.trunc(stats.size));
					}
				}

				const dotGit = join(dirPath, ".git");
				if (existsSync(dotGit)) {
					const record = await detectGitRepo(dirPath, dotGit, volId, Date.now());
					if (record) gitRepos.set(record.repoPath, record);
				}

				if (batch.length >= BATCH_SIZE) flushBatch();
				options.onProgress?.({
					dirsScanned,
					filesScanned,
					totalBytes,
					currentPath: dirPath,
				});
			};

			const worker = async (): Promise<void> => {
				for (;;) {
					if (signal?.aborted) {
						cancelled = true;
						return;
					}
					// Admission pressure can pause the scan between directory
					// chunks. Flush happens after every worker returns, so progress
					// already discovered is preserved and resumable.
					if (isPaused()) {
						cancelled = true;
						return;
					}
					const dir = queue.shift();
					if (dir === undefined) {
						if (inFlight === 0) return;
						await yieldToEventLoop();
						continue;
					}
					inFlight++;
					try {
						await processDirectory(dir);
					} finally {
						inFlight--;
					}
					await yieldToEventLoop();
				}
			};

			await Promise.all(
				Array.from({ length: concurrency }, () => worker()),
			);

			// Always persist what we discovered, even on cancellation, so the
			// section stays queryable and a later scan can resume from it.
			flushBatch();
			upsertGitRepos(db, [...gitRepos.values()]);

			if (signal?.aborted) cancelled = true;
			const status: ScanStatus = cancelled
				? "cancelled"
				: partial
					? "partial"
					: "complete";

			// A complete scan is authoritative for its section: rows not touched
			// this pass describe files/dirs that were removed. Never prune after a
			// partial or cancelled pass, which by definition did not see everything.
			if (status === "complete") {
				pruneStaleSectionRows(db, sectionPath, volId, startedAtMs);
			}

			const scannedAt = new Date().toISOString();
			upsertScanState(db, {
				sectionPath,
				volId,
				status,
				scannedAt,
				dirsScanned,
				filesScanned,
				totalBytes,
				errorMessage: partial ? "Some directories were unreadable" : null,
			});

			rebuildDirRollups(db);

			return {
				sectionPath,
				volId,
				status,
				dirsScanned,
				filesScanned,
				totalBytes,
			};
			},
		);
	} finally {
		restorePriority?.();
	}
}

function isUnderSection(path: string, sectionPath: string): boolean {
	return path === sectionPath || path.startsWith(`${sectionPath}${sep}`);
}

function collectSubtreePaths(
	db: DatabaseSync,
	volId: string,
	rootPath: string,
): string[] {
	const rows = db
		.prepare("SELECT path FROM entries WHERE vol_id = ?")
		.all(volId) as unknown as Array<{ path: string }>;
	return rows
		.map((row) => row.path)
		.filter((path) => isUnderSection(path, rootPath));
}

function sectionTotals(
	db: DatabaseSync,
	volId: string,
	sectionPath: string,
): { dirsScanned: number; filesScanned: number; totalBytes: number } {
	const rows = db
		.prepare("SELECT path, entry_type, size_bytes FROM entries WHERE vol_id = ?")
		.all(volId) as unknown as Array<{
		path: string;
		entry_type: string;
		size_bytes: number;
	}>;

	let dirsScanned = 0;
	let filesScanned = 0;
	let totalBytes = 0;
	for (const row of rows) {
		if (!isUnderSection(row.path, sectionPath)) continue;
		if (row.entry_type === "dir") dirsScanned++;
		else if (row.entry_type === "file") {
			filesScanned++;
			totalBytes += Math.max(0, Number(row.size_bytes) || 0);
		}
	}
	return { dirsScanned, filesScanned, totalBytes };
}

/**
 * Incrementally refresh an already-indexed section.
 *
 * Every known directory is stat'ed; only directories whose `mtime_ms` changed
 * (or that are new) are re-listed. Entries under refreshed directories that no
 * longer exist are pruned, and `scan_state.scanned_at` is updated.
 */
export async function refreshSection(
	options: RefreshSectionOptions,
): Promise<RefreshResult> {
	const sectionPath = resolve(options.sectionPath);
	const volId = options.volId ?? deriveVolumeId(sectionPath);
	const signal = options.signal;

	return withDiskIndexWriter(
		{ dbPath: options.dbPath, iduHome: options.iduHome },
		async (db) => {
			let cancelled = false;
			let partial = false;

			const previous = new Map<string, number>();
			for (const dir of getIndexedDirectories(db, volId)) {
				if (isUnderSection(dir.path, sectionPath)) {
					previous.set(dir.path, dir.mtimeMs);
				}
			}

			const knownChildren = new Map<string, string[]>();
			const childRows = db
				.prepare(
					"SELECT path, parent_path FROM entries WHERE vol_id = ? AND entry_type = 'dir'",
				)
				.all(volId) as unknown as Array<{ path: string; parent_path: string }>;
			for (const row of childRows) {
				const list = knownChildren.get(row.parent_path) ?? [];
				list.push(row.path);
				knownChildren.set(row.parent_path, list);
			}

			const queue: string[] = [sectionPath];
			const now = () => Date.now();

			const pruneSubtree = (rootPath: string): void => {
				const paths = collectSubtreePaths(db, volId, rootPath);
				deleteEntries(db, volId, paths);
			};

			const reconcileDirectory = async (dirPath: string): Promise<void> => {
				let names: string[];
				try {
					names = await readdir(dirPath);
				} catch (err) {
					if (errorCode(err) !== "ENOENT") partial = true;
					return;
				}

				const seen = new Set<string>();
				const rows: EntryRow[] = [];
				const seenMs = now();

				for (const name of names) {
					if (signal?.aborted) {
						cancelled = true;
						break;
					}
					const childPath = join(dirPath, name);
					seen.add(childPath);
					let stats;
					try {
						stats = await lstat(childPath);
					} catch (err) {
						if (errorCode(err) !== "ENOENT") partial = true;
						continue;
					}
					rows.push(buildEntry(volId, childPath, stats, seenMs));
					if (!stats.isSymbolicLink() && stats.isDirectory()) {
						const previousMtime = previous.get(childPath);
						const currentMtime = Math.round(stats.mtimeMs);
						if (previousMtime === undefined || previousMtime !== currentMtime) {
							queue.push(childPath);
						}
					}
				}

				if (rows.length > 0) upsertEntriesBatch(db, rows);

				const existing = db
					.prepare(
						"SELECT path FROM entries WHERE vol_id = ? AND parent_path = ?",
					)
					.all(volId, dirPath) as unknown as Array<{ path: string }>;
				for (const row of existing) {
					if (!seen.has(row.path)) pruneSubtree(row.path);
				}

				let dirStats;
				try {
					dirStats = await lstat(dirPath);
				} catch {
					return;
				}
				upsertEntriesBatch(db, [buildEntry(volId, dirPath, dirStats, seenMs)]);
			};

			while (queue.length > 0) {
				if (signal?.aborted) {
					cancelled = true;
					break;
				}

				const dirPath = queue.shift() as string;
				let dirStats;
				try {
					dirStats = await lstat(dirPath);
				} catch {
					pruneSubtree(dirPath);
					continue;
				}
				if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) continue;

				const currentMtime = Math.round(dirStats.mtimeMs);
				const previousMtime = previous.get(dirPath);
				const isNew = previousMtime === undefined;
				const changed = isNew || previousMtime !== currentMtime;

				if (changed) {
					await reconcileDirectory(dirPath);
				} else {
					for (const child of knownChildren.get(dirPath) ?? []) {
						queue.push(child);
					}
				}

				await yieldToEventLoop();
			}

			const totals = sectionTotals(db, volId, sectionPath);
			const status: ScanStatus = cancelled
				? "cancelled"
				: partial
					? "partial"
					: "complete";

			upsertScanState(db, {
				sectionPath,
				volId,
				status,
				scannedAt: new Date().toISOString(),
				dirsScanned: totals.dirsScanned,
				filesScanned: totals.filesScanned,
				totalBytes: totals.totalBytes,
				errorMessage: partial ? "Some directories were unreadable" : null,
			});

			return {
				sectionPath,
				volId,
				status,
				...totals,
			};
		},
	);
}

/**
 * Hot user sections to scan first: Desktop, Downloads and Documents, when they
 * exist under the given home directory.
 */
export function getDefaultPrioritySections(homeDir: string = homedir()): string[] {
	return ["Desktop", "Downloads", "Documents"]
		.map((name) => join(homeDir, name))
		.filter((path) => {
			try {
				return statSync(path).isDirectory();
			} catch {
				return false;
			}
		});
}

export interface ScanAllVolumesOptions {
	volumes: readonly VolumeInfo[];
	dbPath?: string;
	iduHome?: string;
	includeRemovable?: boolean;
	maxConcurrency?: number;
	signal?: AbortSignal;
	lowPriority?: boolean;
	platform?: NodeJS.Platform;
	onVolumeStart?: (volume: VolumeInfo) => void;
	onVolumeProgress?: (volume: VolumeInfo, progress: ScanProgress) => void;
	onVolumeComplete?: (volume: VolumeInfo, result: ScanResult) => void;
}

/**
 * Sequentially indexes all non-network physical volumes using safe anchored OS
 * skip defaults and low CPU priority. Respects `AbortSignal` between volumes
 * and mid-directory so callers can cancel cleanly without leaving corrupt state.
 */
export async function scanAllVolumes(options: ScanAllVolumesOptions): Promise<ScanResult[]> {
	const platform = options.platform ?? process.platform;
	const includeRemovable = options.includeRemovable ?? true;
	const targets = options.volumes.filter(
		(v) => !v.isNetwork && (includeRemovable || !v.isRemovable),
	);
	const results: ScanResult[] = [];
	for (const vol of targets) {
		if (options.signal?.aborted) break;
		options.onVolumeStart?.(vol);
		const result = await scanSection({
			rootPath: vol.mount,
			volId: vol.id,
			dbPath: options.dbPath,
			iduHome: options.iduHome,
			maxConcurrency: options.maxConcurrency,
			signal: options.signal,
			lowPriority: options.lowPriority ?? true,
			skipDirs: getDefaultSystemSkipDirs(vol.mount, platform),
			onProgress: (progress) => options.onVolumeProgress?.(vol, progress),
		});
		options.onVolumeComplete?.(vol, result);
		results.push(result);
	}
	return results;
}

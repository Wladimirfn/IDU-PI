import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { getIduHome } from "../../config-defaults.js";
import { errorCode } from "../../errors.js";
import { reclaimStaleLock } from "../../session-lock.js";

/**
 * Metadata-only SQLite storage for the machine ecosystem disk index.
 *
 * The index records file names, paths, sizes, timestamps and inodes — never file
 * contents. It is safe for MCP, CLI and TUI processes to open concurrently in
 * WAL mode; only writers are serialized through an atomic lock file.
 */

export type ScanStatus = "pending" | "scanning" | "complete" | "partial" | "cancelled";
export type EntryType = "file" | "dir" | "symlink" | "other";

export interface DiskIndexOptions {
	/** Explicit database path; wins over `iduHome`. */
	dbPath?: string;
	/** Runtime-resolvable IDU home; the database lives under `<iduHome>/ecosystem`. */
	iduHome?: string;
	/** How long to wait for another writer to release the lock (default 5000 ms). */
	lockTimeoutMs?: number;
}

export interface DiskIndexHandle {
	db: DatabaseSync;
	dbPath: string;
	close: () => void;
}

export interface EntryRow {
	volId: string;
	path: string;
	parentPath: string;
	name: string;
	entryType: EntryType;
	sizeBytes: number;
	allocBytes: number;
	mtimeMs: number;
	atimeMs: number;
	birthtimeMs: number;
	nlink: number;
	ino: string | null;
	lastSeenMs: number;
}

export interface ScanStateRow {
	sectionPath: string;
	volId: string | null;
	status: ScanStatus;
	scannedAt: string | null;
	dirsScanned: number;
	filesScanned: number;
	totalBytes: number;
	errorMessage: string | null;
}

export interface GitRepoRow {
	repoPath: string;
	volId: string | null;
	isWorktree: boolean;
	mainRepoPath: string | null;
	headMtimeMs: number | null;
	lastSeenMs: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS volumes (
	vol_id TEXT PRIMARY KEY,
	mount TEXT,
	label TEXT,
	fs_type TEXT,
	media_type TEXT,
	scanned_at TEXT
);

CREATE TABLE IF NOT EXISTS entries (
	vol_id TEXT NOT NULL,
	path TEXT NOT NULL,
	parent_path TEXT NOT NULL,
	name TEXT NOT NULL,
	entry_type TEXT NOT NULL,
	size_bytes INTEGER NOT NULL DEFAULT 0,
	alloc_bytes INTEGER NOT NULL DEFAULT 0,
	mtime_ms INTEGER NOT NULL DEFAULT 0,
	atime_ms INTEGER NOT NULL DEFAULT 0,
	birthtime_ms INTEGER NOT NULL DEFAULT 0,
	nlink INTEGER NOT NULL DEFAULT 0,
	ino TEXT,
	last_seen_ms INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (vol_id, path)
);

CREATE INDEX IF NOT EXISTS idx_entries_parent ON entries (parent_path);
CREATE INDEX IF NOT EXISTS idx_entries_size ON entries (size_bytes);
CREATE INDEX IF NOT EXISTS idx_entries_mtime ON entries (mtime_ms);
CREATE INDEX IF NOT EXISTS idx_entries_name ON entries (name);
CREATE INDEX IF NOT EXISTS idx_entries_type_size ON entries (entry_type, size_bytes DESC);

CREATE TABLE IF NOT EXISTS index_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dir_rollups (
	vol_id TEXT NOT NULL,
	path TEXT NOT NULL,
	size_bytes INTEGER NOT NULL DEFAULT 0,
	file_count INTEGER NOT NULL DEFAULT 0,
	max_mtime_ms INTEGER NOT NULL DEFAULT 0,
	child_count INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (vol_id, path)
);

CREATE INDEX IF NOT EXISTS idx_dir_rollups_size ON dir_rollups (size_bytes DESC);
CREATE INDEX IF NOT EXISTS idx_dir_rollups_vol_size ON dir_rollups (vol_id, size_bytes DESC);

CREATE TABLE IF NOT EXISTS volume_stats (
	vol_id TEXT PRIMARY KEY,
	indexed_bytes INTEGER NOT NULL DEFAULT 0,
	indexed_files INTEGER NOT NULL DEFAULT 0,
	indexed_dirs INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS scan_state (
	section_path TEXT PRIMARY KEY,
	vol_id TEXT,
	status TEXT NOT NULL CHECK (status IN ('pending', 'scanning', 'complete', 'partial', 'cancelled')),
	scanned_at TEXT,
	dirs_scanned INTEGER NOT NULL DEFAULT 0,
	files_scanned INTEGER NOT NULL DEFAULT 0,
	total_bytes INTEGER NOT NULL DEFAULT 0,
	error_message TEXT
);

CREATE TABLE IF NOT EXISTS git_repos (
	repo_path TEXT PRIMARY KEY,
	vol_id TEXT,
	is_worktree INTEGER NOT NULL DEFAULT 0,
	main_repo_path TEXT,
	head_mtime_ms INTEGER,
	last_seen_ms INTEGER
);

CREATE TABLE IF NOT EXISTS hash_state (
	path TEXT PRIMARY KEY,
	size_bytes INTEGER,
	mtime_ms INTEGER,
	partial_hash TEXT,
	full_hash TEXT,
	algo TEXT,
	computed_at TEXT
);
`;

export function resolveDiskIndexPath(options: DiskIndexOptions = {}): string {
	if (options.dbPath) return options.dbPath;
	return join(options.iduHome ?? getIduHome(), "ecosystem", "storage_index.db");
}

function applyPragmas(db: DatabaseSync): void {
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec("PRAGMA synchronous = NORMAL;");
	db.exec("PRAGMA busy_timeout = 5000;");
}

function applyUserOnlyPermissions(dbPath: string): void {
	if (process.platform === "win32") return;
	try {
		chmodSync(dbPath, 0o600);
	} catch {
		// best effort: permission tightening must never block the index
	}
}

function sleepSync(ms: number): void {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		// short bounded spin: lock contention is rare and misconfiguring Atomics.wait
		// on the main thread is not worth the risk
	}
}

interface LockOwner {
	pid?: number;
	time?: string;
	token?: string;
}

function readLockOwner(lockPath: string): LockOwner | null {
	try {
		return JSON.parse(readFileSync(lockPath, "utf8")) as LockOwner;
	} catch {
		return null;
	}
}

function isLockOwnerAlive(owner: LockOwner | null): boolean {
	if (!owner || typeof owner.pid !== "number") return false;
	try {
		process.kill(owner.pid, 0);
		return true;
	} catch (err) {
		// EPERM means the process exists but is owned by another user; treat as alive.
		return errorCode(err) === "EPERM";
	}
}

function releaseWriteLock(lockPath: string, token: string): void {
	const owner = readLockOwner(lockPath);
	if (owner && owner.token !== token) return;
	try {
		unlinkSync(lockPath);
	} catch {
		// best effort: a leftover lock is reclaimed on the next acquisition
	}
}

/**
 * Acquire the single-writer lock with an atomic `wx` create. When the existing
 * lock is corrupt or its owner is dead, reclaim it via the same rename-based
 * stale-lock pattern used by src/session-lock.ts so two reclaimers cannot both
 * win and delete each other's fresh lock.
 */
function acquireWriteLock(lockPath: string, timeoutMs: number): () => void {
	const token = randomUUID();
	const body = JSON.stringify({
		pid: process.pid,
		time: new Date().toISOString(),
		token,
	});
	const deadline = Date.now() + timeoutMs;

	for (;;) {
		try {
			const fd = openSync(lockPath, "wx");
			writeFileSync(fd, body, "utf8");
			closeSync(fd);
			return () => releaseWriteLock(lockPath, token);
		} catch (err) {
			if (errorCode(err) !== "EEXIST") throw err;

			const owner = readLockOwner(lockPath);
			const stale =
				owner === null ||
				typeof owner.pid !== "number" ||
				owner.pid === process.pid ||
				!isLockOwnerAlive(owner);

			if (stale && reclaimStaleLock(lockPath)) continue;

			if (Date.now() >= deadline) {
				throw new Error(
					`Timed out waiting for the disk index write lock at ${lockPath}`,
				);
			}
			sleepSync(25);
		}
	}
}

/**
 * Open the metadata index, applying WAL and busy-timeout pragmas on every open
 * so concurrent readers never fail with SQLITE_BUSY.
 */
export function openDiskIndex(options: DiskIndexOptions = {}): DiskIndexHandle {
	const dbPath = resolveDiskIndexPath(options);
	mkdirSync(dirname(dbPath), { recursive: true });

	const db = new DatabaseSync(dbPath, { timeout: 5000 });
	applyPragmas(db);
	db.exec(SCHEMA);
	applyUserOnlyPermissions(dbPath);

	let closed = false;
	return {
		db,
		dbPath,
		close: () => {
			if (closed) return;
			closed = true;
			db.close();
		},
	};
}

/**
 * Run `fn` as the sole writer. The lock is held for the whole callback so a
 * batch at a time cannot interleave with another process.
 */
export async function withDiskIndexWriter<T>(
	options: DiskIndexOptions,
	fn: (db: DatabaseSync) => T | Promise<T>,
): Promise<T> {
	const dbPath = resolveDiskIndexPath(options);
	mkdirSync(dirname(dbPath), { recursive: true });

	const lockPath = `${dbPath}.write.lock`;
	const release = acquireWriteLock(lockPath, options.lockTimeoutMs ?? 5000);
	const handle = openDiskIndex({ dbPath });
	try {
		return await fn(handle.db);
	} finally {
		handle.close();
		release();
	}
}

const ENTRY_UPSERT_SQL = `
INSERT INTO entries (
	vol_id, path, parent_path, name, entry_type,
	size_bytes, alloc_bytes, mtime_ms, atime_ms, birthtime_ms,
	nlink, ino, last_seen_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(vol_id, path) DO UPDATE SET
	parent_path = excluded.parent_path,
	name = excluded.name,
	entry_type = excluded.entry_type,
	size_bytes = excluded.size_bytes,
	alloc_bytes = excluded.alloc_bytes,
	mtime_ms = excluded.mtime_ms,
	atime_ms = excluded.atime_ms,
	birthtime_ms = excluded.birthtime_ms,
	nlink = excluded.nlink,
	ino = excluded.ino,
	last_seen_ms = excluded.last_seen_ms
`;

/**
 * Upsert rows in a single transaction per batch (~5000 rows). Returns the
 * number of rows committed.
 */
export function upsertEntriesBatch(
	db: DatabaseSync,
	rows: EntryRow[],
	batchSize = 5000,
): number {
	if (rows.length === 0) return 0;

	const stmt = db.prepare(ENTRY_UPSERT_SQL);
	let written = 0;

	for (let start = 0; start < rows.length; start += batchSize) {
		const chunk = rows.slice(start, start + batchSize);
		db.exec("BEGIN IMMEDIATE");
		try {
			for (const row of chunk) {
				stmt.run(
					row.volId,
					row.path,
					row.parentPath,
					row.name,
					row.entryType,
					row.sizeBytes,
					row.allocBytes,
					row.mtimeMs,
					row.atimeMs,
					row.birthtimeMs,
					row.nlink,
					row.ino,
					row.lastSeenMs,
				);
			}
			db.prepare(
				"INSERT INTO index_meta (key, value) VALUES ('rollups_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
			).run();
			db.exec("COMMIT");
		} catch (err) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// transaction may already be closed
			}
			throw err;
		}
		written += chunk.length;
	}

	return written;
}

interface RawScanState {
	section_path: string;
	vol_id: string | null;
	status: string;
	scanned_at: string | null;
	dirs_scanned: number;
	files_scanned: number;
	total_bytes: number;
	error_message: string | null;
}

export function getScanStates(db: DatabaseSync): ScanStateRow[] {
	const rows = db
		.prepare(
			"SELECT section_path, vol_id, status, scanned_at, dirs_scanned, files_scanned, total_bytes, error_message FROM scan_state ORDER BY section_path",
		)
		.all() as unknown as RawScanState[];

	return rows.map((row) => ({
		sectionPath: row.section_path,
		volId: row.vol_id,
		status: row.status as ScanStatus,
		scannedAt: row.scanned_at,
		dirsScanned: Number(row.dirs_scanned ?? 0),
		filesScanned: Number(row.files_scanned ?? 0),
		totalBytes: Number(row.total_bytes ?? 0),
		errorMessage: row.error_message,
	}));
}

export function upsertScanState(db: DatabaseSync, state: ScanStateRow): void {
	db.prepare(
		`INSERT INTO scan_state (
			section_path, vol_id, status, scanned_at,
			dirs_scanned, files_scanned, total_bytes, error_message
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(section_path) DO UPDATE SET
			vol_id = excluded.vol_id,
			status = excluded.status,
			scanned_at = excluded.scanned_at,
			dirs_scanned = excluded.dirs_scanned,
			files_scanned = excluded.files_scanned,
			total_bytes = excluded.total_bytes,
			error_message = excluded.error_message`,
	).run(
		state.sectionPath,
		state.volId,
		state.status,
		state.scannedAt,
		state.dirsScanned,
		state.filesScanned,
		state.totalBytes,
		state.errorMessage,
	);
}

export function upsertGitRepos(db: DatabaseSync, repos: GitRepoRow[]): void {
	if (repos.length === 0) return;

	const stmt = db.prepare(
		`INSERT INTO git_repos (
			repo_path, vol_id, is_worktree, main_repo_path, head_mtime_ms, last_seen_ms
		) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(repo_path) DO UPDATE SET
			vol_id = excluded.vol_id,
			is_worktree = excluded.is_worktree,
			main_repo_path = excluded.main_repo_path,
			head_mtime_ms = excluded.head_mtime_ms,
			last_seen_ms = excluded.last_seen_ms`,
	);

	db.exec("BEGIN IMMEDIATE");
	try {
		for (const repo of repos) {
			stmt.run(
				repo.repoPath,
				repo.volId,
				repo.isWorktree ? 1 : 0,
				repo.mainRepoPath,
				repo.headMtimeMs,
				repo.lastSeenMs,
			);
		}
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

export interface IndexedDirectory {
	path: string;
	mtimeMs: number;
}

export function getIndexedDirectories(
	db: DatabaseSync,
	volId: string,
): IndexedDirectory[] {
	const rows = db
		.prepare(
			"SELECT path, mtime_ms FROM entries WHERE vol_id = ? AND entry_type = 'dir'",
		)
		.all(volId) as unknown as Array<{ path: string; mtime_ms: number }>;

	return rows.map((row) => ({ path: row.path, mtimeMs: Number(row.mtime_ms) }));
}

export function deleteEntries(db: DatabaseSync, volId: string, paths: string[]): number {
	if (paths.length === 0) return 0;

	const stmt = db.prepare("DELETE FROM entries WHERE vol_id = ? AND path = ?");
	db.exec("BEGIN IMMEDIATE");
	try {
		for (const path of paths) stmt.run(volId, path);
		db.prepare(
			"INSERT INTO index_meta (key, value) VALUES ('rollups_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
		).run();
		db.exec("COMMIT");
	} catch (err) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// transaction may already be closed
		}
		throw err;
	}
	return paths.length;
}

/** Best-effort existence check so callers can skip the index entirely. */
export function diskIndexExists(options: DiskIndexOptions = {}): boolean {
	return existsSync(resolveDiskIndexPath(options));
}

export interface DirRollupRow {
	volId: string;
	path: string;
	sizeBytes: number;
	fileCount: number;
	maxMtimeMs: number;
	childCount: number;
}

export interface VolumeStatsRow {
	volId: string;
	indexedBytes: number;
	indexedFiles: number;
	indexedDirs: number;
}

const DIR_ROLLUP_VERSION = "1";

function normalizeRollupPath(p: string): string {
	const cleaned = p.replace(/\\/g, "/");
	if (cleaned.length > 1 && cleaned.endsWith("/") && !/^[A-Za-z]:\/$/.test(cleaned)) {
		return cleaned.replace(/\/+$/, "");
	}
	return cleaned;
}

function rollupAncestorsOf(normalizedFilePath: string): string[] {
	const out: string[] = [];
	let cur = normalizedFilePath;
	for (;;) {
		const slash = cur.lastIndexOf("/");
		if (slash < 0) break;
		if (slash === 0) {
			if (cur !== "/") out.push("/");
			break;
		}
		const parent = cur.slice(0, slash);
		if (/^[A-Za-z]:$/.test(parent)) {
			out.push(`${parent}/`);
			break;
		}
		out.push(parent);
		cur = parent;
	}
	return out;
}

function getMetaValue(db: DatabaseSync, key: string): string | null {
	const row = db
		.prepare("SELECT value FROM index_meta WHERE key = ?")
		.get(key) as { value?: string } | undefined;
	return typeof row?.value === "string" ? row.value : null;
}

/**
 * Recomputes materialized `dir_rollups` and `volume_stats` tables in a single
 * streaming pass (`stmt.iterate()`), keeping memory bounded even on multi-million
 * entry indexes so Floorplan and directory queries run in O(1) milliseconds.
 */
export function rebuildDirRollups(db: DatabaseSync): { dirCount: number; volumeCount: number } {
	interface Bucket {
		volId: string;
		path: string;
		norm: string;
		parentKey: string | null;
		depth: number;
		sizeBytes: number;
		fileCount: number;
		maxMtimeMs: number;
		childCount: number;
	}

	const buckets = new Map<string, Bucket>();
	const volTotals = new Map<string, VolumeStatsRow>();
	const getVol = (volId: string): VolumeStatsRow => {
		let v = volTotals.get(volId);
		if (!v) {
			v = { volId, indexedBytes: 0, indexedFiles: 0, indexedDirs: 0 };
			volTotals.set(volId, v);
		}
		return v;
	};

	// 1. Load directory nodes once (~O(D)) and compute direct directory child counts.
	const dirStmt = db.prepare(
		"SELECT vol_id, path, parent_path, mtime_ms FROM entries WHERE entry_type = 'dir'",
	);
	for (const raw of dirStmt.iterate() as Iterable<{
		vol_id: string;
		path: string;
		parent_path: string;
		mtime_ms: number;
	}>) {
		const volId = raw.vol_id;
		const norm = normalizeRollupPath(raw.path);
		const parentNorm = raw.parent_path ? normalizeRollupPath(raw.parent_path) : "";
		const parentKey = parentNorm && parentNorm !== norm ? `${volId}\u0000${parentNorm}` : null;
		let depth = 0;
		for (let i = 0; i < norm.length; i++) {
			if (norm.charCodeAt(i) === 47) depth++;
		}
		buckets.set(`${volId}\u0000${norm}`, {
			volId,
			path: raw.path,
			norm,
			parentKey,
			depth,
			sizeBytes: 0,
			fileCount: 0,
			maxMtimeMs: Number(raw.mtime_ms) || 0,
			childCount: 0,
		});
		getVol(volId).indexedDirs += 1;
	}

	for (const b of buckets.values()) {
		if (b.parentKey) {
			const pb = buckets.get(b.parentKey);
			if (pb) pb.childCount += 1;
		}
	}

	// 2a. Aggregate non-hardlinked files directly in SQLite C engine by (vol_id, parent_path).
	const directFilesStmt = db.prepare(
		`SELECT vol_id, parent_path,
				COALESCE(SUM(CASE WHEN size_bytes > 0 THEN size_bytes ELSE 0 END), 0) AS total_bytes,
				COUNT(1) AS file_cnt,
				COALESCE(MAX(mtime_ms), 0) AS max_mtime
		 FROM entries
		 WHERE entry_type = 'file' AND (nlink <= 1 OR ino IS NULL)
		 GROUP BY vol_id, parent_path`,
	);
	for (const row of directFilesStmt.iterate() as Iterable<{
		vol_id: string;
		parent_path: string;
		total_bytes: number;
		file_cnt: number;
		max_mtime: number;
	}>) {
		const volId = row.vol_id;
		const bytes = Math.max(0, Number(row.total_bytes) || 0);
		const cnt = Math.max(0, Number(row.file_cnt) || 0);
		const mtime = Number(row.max_mtime) || 0;
		const v = getVol(volId);
		v.indexedFiles += cnt;
		v.indexedBytes += bytes;

		if (row.parent_path) {
			const pb = buckets.get(`${volId}\u0000${normalizeRollupPath(row.parent_path)}`);
			if (pb) {
				pb.sizeBytes += bytes;
				pb.fileCount += cnt;
				pb.childCount += cnt;
				if (mtime > pb.maxMtimeMs) pb.maxMtimeMs = mtime;
			}
		}
	}

	// 2b. Stream only hardlinked files (nlink > 1) to deduplicate bytes per (vol_id, ino).
	const seenHardlinks = new Set<string>();
	const hardlinkStmt = db.prepare(
		`SELECT vol_id, parent_path, size_bytes, mtime_ms, ino
		 FROM entries
		 WHERE entry_type = 'file' AND nlink > 1 AND ino IS NOT NULL`,
	);
	for (const row of hardlinkStmt.iterate() as Iterable<{
		vol_id: string;
		parent_path: string;
		size_bytes: number;
		mtime_ms: number;
		ino: string;
	}>) {
		const volId = row.vol_id;
		const size = Math.max(0, Number(row.size_bytes) || 0);
		const mtime = Number(row.mtime_ms) || 0;
		const pb = row.parent_path
			? buckets.get(`${volId}\u0000${normalizeRollupPath(row.parent_path)}`)
			: undefined;
		if (pb) pb.childCount += 1;

		const v = getVol(volId);
		v.indexedFiles += 1;

		const hk = `${volId}\u0000${row.ino}`;
		if (seenHardlinks.has(hk)) continue;
		seenHardlinks.add(hk);

		v.indexedBytes += size;
		if (pb) {
			pb.sizeBytes += size;
			pb.fileCount += 1;
			if (mtime > pb.maxMtimeMs) pb.maxMtimeMs = mtime;
		}
	}

	// 3. Bottom-up O(D) tree accumulation: deepest directories propagate into their parent once.
	const ordered = [...buckets.values()].sort((a, b) => b.depth - a.depth);
	for (const b of ordered) {
		if (!b.parentKey) continue;
		const pb = buckets.get(b.parentKey);
		if (!pb) continue;
		pb.sizeBytes += b.sizeBytes;
		pb.fileCount += b.fileCount;
		if (b.maxMtimeMs > pb.maxMtimeMs) pb.maxMtimeMs = b.maxMtimeMs;
	}

	const insertDir = db.prepare(
		`INSERT INTO dir_rollups (vol_id, path, size_bytes, file_count, max_mtime_ms, child_count)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	const insertVol = db.prepare(
		`INSERT INTO volume_stats (vol_id, indexed_bytes, indexed_files, indexed_dirs)
		 VALUES (?, ?, ?, ?)`,
	);
	const setMeta = db.prepare(
		`INSERT INTO index_meta (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	);

	db.exec("BEGIN IMMEDIATE");
	try {
		db.exec("DELETE FROM dir_rollups");
		db.exec("DELETE FROM volume_stats");
		for (const b of buckets.values()) {
			insertDir.run(b.volId, b.path, b.sizeBytes, b.fileCount, b.maxMtimeMs, b.childCount);
		}
		for (const v of volTotals.values()) {
			insertVol.run(v.volId, v.indexedBytes, v.indexedFiles, v.indexedDirs);
		}
		setMeta.run("rollups_version", DIR_ROLLUP_VERSION);
		setMeta.run("rollups_dirty", "0");
		setMeta.run("rollups_built_at", new Date().toISOString());
		db.exec("COMMIT");
	} catch (err) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw err;
	}

	return { dirCount: buckets.size, volumeCount: volTotals.size };
}

/**
 * Ensures materialized `dir_rollups` and `volume_stats` are up to date.
 * Returns immediately in < 1 ms when already clean.
 */
export function ensureDirRollups(db: DatabaseSync): boolean {
	const ver = getMetaValue(db, "rollups_version");
	const dirty = getMetaValue(db, "rollups_dirty");
	if (ver === DIR_ROLLUP_VERSION && dirty === "0") {
		return false;
	}
	rebuildDirRollups(db);
	return true;
}

export function lookupDirRollup(db: DatabaseSync, dirPath: string): DirRollupRow | null {
	const trimmed = dirPath.trim();
	const driveMatch = /^([A-Za-z]:)/.exec(trimmed);
	const isWinRoot = /^[A-Za-z]:[\\/]?$/.test(trimmed);
	const clean = isWinRoot
		? `${trimmed.slice(0, 2)}\\`
		: trimmed === "/"
			? "/"
			: trimmed.replace(/[\\/]+$/, "");
	const win = clean.replace(/\//g, "\\");
	const posix = clean.replace(/\\/g, "/");
	const inferredVol = driveMatch ? driveMatch[1].toUpperCase() : null;
	const row = (
		inferredVol
			? db
					.prepare(
						`SELECT vol_id, path, size_bytes, file_count, max_mtime_ms, child_count
						 FROM dir_rollups
						 WHERE vol_id = ? AND (path = ? OR path = ?)
						 LIMIT 1`,
					)
					.get(inferredVol, win, posix)
			: db
					.prepare(
						`SELECT vol_id, path, size_bytes, file_count, max_mtime_ms, child_count
						 FROM dir_rollups
						 WHERE path = ? OR path = ?
						 LIMIT 1`,
					)
					.get(win, posix)
	) as
		| {
				vol_id: string;
				path: string;
				size_bytes: number;
				file_count: number;
				max_mtime_ms: number;
				child_count: number;
		  }
		| undefined;
	if (!row) return null;
	return {
		volId: row.vol_id,
		path: row.path,
		sizeBytes: Math.max(0, Number(row.size_bytes) || 0),
		fileCount: Math.max(0, Number(row.file_count) || 0),
		maxMtimeMs: Number(row.max_mtime_ms) || 0,
		childCount: Math.max(0, Number(row.child_count) || 0),
	};
}

export function getVolumeStats(db: DatabaseSync): VolumeStatsRow[] {
	ensureDirRollups(db);
	const rows = db
		.prepare("SELECT vol_id, indexed_bytes, indexed_files, indexed_dirs FROM volume_stats")
		.all() as unknown as Array<{
		vol_id: string;
		indexed_bytes: number;
		indexed_files: number;
		indexed_dirs: number;
	}>;
	return rows.map((r) => ({
		volId: r.vol_id,
		indexedBytes: Math.max(0, Number(r.indexed_bytes) || 0),
		indexedFiles: Math.max(0, Number(r.indexed_files) || 0),
		indexedDirs: Math.max(0, Number(r.indexed_dirs) || 0),
	}));
}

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

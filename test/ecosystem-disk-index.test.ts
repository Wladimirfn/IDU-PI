import test from "node:test";
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
	getScanStates,
	openDiskIndex,
	upsertEntriesBatch,
	type EntryRow,
} from "../src/ecosystem/disk/index.js";
import { refreshSection, scanSection } from "../src/ecosystem/disk/scan.js";

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function dbPathFor(home: string): string {
	return join(home, "ecosystem", "storage_index.db");
}

function norm(p: string | null): string {
	const value = (p ?? "").replace(/\\/g, "/");
	return process.platform === "win32" ? value.toLowerCase() : value;
}

function delay(ms: number): Promise<void> {
	return new Promise((done) => setTimeout(done, ms));
}

test.after(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

// --- Metadata-only storage contract ---

test("disk index stores metadata only: no content columns and no file bodies", async () => {
	const home = makeTemp("idu-disk-meta-");
	const dbPath = dbPathFor(home);
	const root = join(home, "tree");
	mkdirSync(join(root, "sub"), { recursive: true });

	const secret = "TOP_SECRET_FILE_BODY_9f3c1a";
	writeFileSync(join(root, "a.txt"), secret);
	writeFileSync(join(root, "sub", "b.txt"), `${secret}-2`);

	const handle = openDiskIndex({ dbPath });
	const entryColumns = (
		handle.db.prepare("PRAGMA table_info(entries)").all() as Array<{ name: string }>
	).map((c) => c.name);
	handle.close();

	const expected = [
		"vol_id",
		"path",
		"parent_path",
		"name",
		"entry_type",
		"size_bytes",
		"alloc_bytes",
		"mtime_ms",
		"atime_ms",
		"birthtime_ms",
		"nlink",
		"ino",
		"last_seen_ms",
	];
	assert.deepEqual(entryColumns.sort(), [...expected].sort());

	const reader = openDiskIndex({ dbPath });
	for (const table of ["volumes", "entries", "scan_state", "git_repos", "hash_state"]) {
		const names = (
			reader.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
		).map((c) => c.name);
		assert.equal(
			names.some((name) => /content|body|blob/i.test(name)),
			false,
			`table ${table} must not expose file content columns`,
		);
	}
	reader.close();

	const result = await scanSection({ rootPath: root, volId: "TEST", dbPath });
	assert.equal(result.status, "complete");

	const verify = openDiskIndex({ dbPath });
	const rows = verify.db.prepare("SELECT * FROM entries").all();
	verify.close();
	assert.ok(rows.length > 0);
	assert.equal(JSON.stringify(rows).includes(secret), false);
});

// --- Full scan of a nested tree with git repos and linked worktrees ---

test("scanSection indexes nested tree and records linked git worktrees without double counting", async () => {
	const home = makeTemp("idu-disk-scan-");
	const dbPath = dbPathFor(home);
	const root = join(home, "data");

	const nested = join(root, "docs", "2026");
	mkdirSync(nested, { recursive: true });
	writeFileSync(join(root, "readme.md"), "# hello");
	writeFileSync(join(nested, "note.txt"), "note");

	const mainRepo = join(root, "main-repo");
	mkdirSync(join(mainRepo, ".git"), { recursive: true });
	writeFileSync(join(mainRepo, "index.ts"), "export {};");

	const worktree = join(root, "linked-wt");
	mkdirSync(worktree, { recursive: true });
	const gitDir = join(mainRepo, ".git", "worktrees", "linked-wt");
	mkdirSync(gitDir, { recursive: true });
	writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir.replace(/\\/g, "/")}\n`);
	writeFileSync(join(worktree, "file.ts"), "export const x = 1;");

	const result = await scanSection({ rootPath: root, volId: "TEST", dbPath });
	assert.equal(result.status, "complete");
	assert.ok(result.filesScanned >= 4);

	const handle = openDiskIndex({ dbPath });
	const states = getScanStates(handle.db);
	const state = states.find((s) => s.sectionPath === resolve(root));
	const repos = handle.db
		.prepare("SELECT * FROM git_repos")
		.all() as Array<Record<string, unknown>>;
	const distinct = handle.db
		.prepare(
			"SELECT COUNT(DISTINCT COALESCE(main_repo_path, repo_path)) AS c FROM git_repos",
		)
		.get() as { c: number };
	handle.close();

	assert.ok(state, "scan_state row must exist");
	assert.equal(state?.status, "complete");
	assert.ok(state?.scannedAt);

	const normal = repos.find((r) => r.repo_path === resolve(mainRepo));
	const linked = repos.find((r) => r.repo_path === resolve(worktree));
	assert.ok(normal, "normal git repository must be recorded");
	assert.equal(normal?.is_worktree, 0);
	assert.ok(linked, "linked git worktree must be recorded");
	assert.equal(linked?.is_worktree, 1);
	assert.equal(norm(linked?.main_repo_path as string), norm(mainRepo));

	// A worktree and its main repo collapse to a single logical repository.
	assert.equal(distinct.c, 1);
});

// --- Cancellation leaves resumable partial data ---

test("AbortSignal cancels a scan cleanly and leaves resumable partial data", async () => {
	const home = makeTemp("idu-disk-cancel-");
	const dbPath = dbPathFor(home);
	const root = join(home, "wide");
	for (let i = 0; i < 40; i++) {
		const dir = join(root, `d${i}`);
		mkdirSync(dir, { recursive: true });
		for (let j = 0; j < 5; j++) {
			writeFileSync(join(dir, `f${j}.txt`), "x");
		}
	}

	const controller = new AbortController();
	let progressEvents = 0;

	const result = await scanSection({
		rootPath: root,
		volId: "TEST",
		dbPath,
		maxConcurrency: 4,
		signal: controller.signal,
		onProgress: () => {
			progressEvents++;
			if (progressEvents >= 2) controller.abort();
		},
	});
	assert.equal(result.status, "cancelled");

	const handle = openDiskIndex({ dbPath });
	const state = getScanStates(handle.db).find((s) => s.sectionPath === resolve(root));
	const partialCount = (
		handle.db.prepare("SELECT COUNT(*) AS c FROM entries").get() as { c: number }
	).c;
	handle.close();

	assert.equal(state?.status, "cancelled");
	assert.ok(partialCount > 0, "partial batches must be committed before cancellation");

	const resumed = await scanSection({ rootPath: root, volId: "TEST", dbPath });
	assert.equal(resumed.status, "complete");

	const verify = openDiskIndex({ dbPath });
	const finalState = getScanStates(verify.db).find(
		(s) => s.sectionPath === resolve(root),
	);
	const fullCount = (
		verify.db.prepare("SELECT COUNT(*) AS c FROM entries").get() as { c: number }
	).c;
	verify.close();

	assert.equal(finalState?.status, "complete");
	assert.ok(fullCount >= 40 * 5, "resumed scan must index the full tree");
});

// --- Incremental section refresh ---

test("refreshSection re-lists changed directories, prunes deleted entries, and updates scanned_at", async () => {
	const home = makeTemp("idu-disk-refresh-");
	const dbPath = dbPathFor(home);
	const root = join(home, "section");
	mkdirSync(join(root, "sub"), { recursive: true });

	writeFileSync(join(root, "keep.txt"), "keep");
	const removePath = join(root, "remove.txt");
	writeFileSync(removePath, "remove");
	writeFileSync(join(root, "sub", "nested.txt"), "nested");

	const first = await scanSection({ rootPath: root, volId: "TEST", dbPath });
	assert.equal(first.status, "complete");

	const before = openDiskIndex({ dbPath });
	const beforeState = getScanStates(before.db).find(
		(s) => s.sectionPath === resolve(root),
	);
	before.close();

	await delay(30);
	writeFileSync(join(root, "added.txt"), "added");
	rmSync(removePath);

	const refreshed = await refreshSection({ sectionPath: root, volId: "TEST", dbPath });
	assert.equal(refreshed.status, "complete");

	const handle = openDiskIndex({ dbPath });
	const paths = (
		handle.db.prepare("SELECT path FROM entries").all() as Array<{ path: string }>
	).map((r) => r.path);
	const afterState = getScanStates(handle.db).find(
		(s) => s.sectionPath === resolve(root),
	);
	handle.close();

	assert.ok(paths.includes(resolve(join(root, "added.txt"))), "new file indexed");
	assert.ok(!paths.includes(resolve(removePath)), "deleted file pruned");
	assert.ok(paths.includes(resolve(join(root, "keep.txt"))), "unchanged file retained");
	assert.ok(
		paths.includes(resolve(join(root, "sub", "nested.txt"))),
		"unchanged nested tree retained",
	);
	assert.ok(afterState?.scannedAt, "scanned_at must be set");
	assert.notEqual(afterState?.scannedAt, beforeState?.scannedAt);
});

// --- Concurrent readers and batched writers (WAL + busy_timeout) ---

test("WAL + busy_timeout allow a reader while a writer batches commit without SQLITE_BUSY", () => {
	const home = makeTemp("idu-disk-concurrent-");
	const dbPath = dbPathFor(home);

	const writer = openDiskIndex({ dbPath });
	const reader = openDiskIndex({ dbPath });

	for (const handle of [writer, reader]) {
		const journal = handle.db.prepare("PRAGMA journal_mode").get() as {
			journal_mode: string;
		};
		assert.equal(String(journal.journal_mode).toLowerCase(), "wal");
		const busy = handle.db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
		assert.ok(Number(busy.timeout) >= 5000);
	}

	const makeRow = (i: number): EntryRow => ({
		volId: "TEST",
		path: `C:/data/file${i}`,
		parentPath: "C:/data",
		name: `file${i}`,
		entryType: "file",
		sizeBytes: i,
		allocBytes: i,
		mtimeMs: i,
		atimeMs: i,
		birthtimeMs: i,
		nlink: 1,
		ino: String(i),
		lastSeenMs: 1_700_000_000_000,
	});

	const initial = Array.from({ length: 100 }, (_, i) => makeRow(i));
	assert.equal(upsertEntriesBatch(writer.db, initial), 100);

	const count = (): number =>
		(reader.db.prepare("SELECT COUNT(*) AS c FROM entries").get() as { c: number }).c;
	assert.equal(count(), 100);

	// Hold an uncommitted write transaction while the reader queries.
	writer.db.exec("BEGIN IMMEDIATE");
	const insert = writer.db.prepare(
		"INSERT INTO entries (vol_id, path, parent_path, name, entry_type, size_bytes, alloc_bytes, mtime_ms, atime_ms, birthtime_ms, nlink, ino, last_seen_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	for (let i = 100; i < 150; i++) {
		const row = makeRow(i);
		insert.run(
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
	assert.equal(count(), 100, "reader sees the committed snapshot, never SQLITE_BUSY");
	writer.db.exec("COMMIT");
	assert.equal(count(), 150, "reader sees committed batch after commit");

	writer.close();
	reader.close();
});

// --- Symlink cycle safety ---

test("a circular symlink is recorded but never followed", async (t) => {
	const home = makeTemp("idu-disk-symlink-");
	const dbPath = dbPathFor(home);
	const root = join(home, "linkroot");
	const inner = join(root, "a");
	mkdirSync(inner, { recursive: true });
	writeFileSync(join(inner, "f.txt"), "x");

	let linked = false;
	try {
		symlinkSync(root, join(inner, "loop"), "junction");
		linked = true;
	} catch {
		try {
			symlinkSync(root, join(inner, "loop"));
			linked = true;
		} catch {
			linked = false;
		}
	}
	if (!linked) {
		t.skip("platform does not allow creating symlinks without elevation");
		return;
	}

	const result = await scanSection({ rootPath: root, volId: "TEST", dbPath });
	assert.equal(result.status, "complete");

	const handle = openDiskIndex({ dbPath });
	const link = handle.db
		.prepare("SELECT entry_type FROM entries WHERE name = 'loop'")
		.get() as { entry_type: string } | undefined;
	const dirs = (
		handle.db
			.prepare("SELECT COUNT(*) AS c FROM entries WHERE entry_type = 'dir'")
			.get() as { c: number }
	).c;
	handle.close();

	assert.equal(link?.entry_type, "symlink");
	assert.ok(dirs <= 3, "the cycle must not be traversed repeatedly");
});

// --- Stale-entry pruning on a completed full scan ---

test("a completed scan prunes index rows for files deleted since the previous scan", async () => {
	const home = makeTemp("idu-disk-prune-");
	const dbPath = dbPathFor(home);
	const root = join(home, "prune");
	mkdirSync(root, { recursive: true });

	const keepPath = join(root, "keep.txt");
	const removedPath = join(root, "removed.txt");
	writeFileSync(keepPath, "keep");
	writeFileSync(removedPath, "remove");

	const first = await scanSection({ rootPath: root, volId: "TEST", dbPath });
	assert.equal(first.status, "complete");

	// Ensure the second scan's start timestamp is strictly newer than the rows
	// written by the first scan, so `last_seen_ms < scanStartedAt` is stable.
	await delay(15);
	rmSync(removedPath);

	const second = await scanSection({ rootPath: root, volId: "TEST", dbPath });
	assert.equal(second.status, "complete");

	const handle = openDiskIndex({ dbPath });
	const paths = (
		handle.db.prepare("SELECT path FROM entries").all() as Array<{ path: string }>
	).map((row) => row.path);
	handle.close();

	assert.ok(paths.includes(resolve(keepPath)), "unchanged file stays indexed");
	assert.ok(!paths.includes(resolve(removedPath)), "deleted file is pruned from the index");
});

// --- Admission-driven pause ---

test("scanPaused in pressure-state.json cleanly cancels the scan with cancelled status", async () => {
	const home = makeTemp("idu-disk-paused-");
	const dbPath = dbPathFor(home);
	const root = join(home, "paused");
	mkdirSync(join(root, "sub"), { recursive: true });
	writeFileSync(join(root, "sub", "a.txt"), "a");

	mkdirSync(join(home, "ecosystem"), { recursive: true });
	writeFileSync(
		join(home, "ecosystem", "pressure-state.json"),
		JSON.stringify({
			ramHighSinceMs: null,
			gpuHotSinceMs: null,
			lastEvaluatedAt: Date.now(),
			scanPaused: true,
		}),
		"utf8",
	);

	const result = await scanSection({ rootPath: root, volId: "TEST", dbPath, iduHome: home });
	assert.equal(result.status, "cancelled");

	const handle = openDiskIndex({ dbPath });
	const state = getScanStates(handle.db).find((s) => s.sectionPath === resolve(root));
	handle.close();
	assert.equal(state?.status, "cancelled");
});

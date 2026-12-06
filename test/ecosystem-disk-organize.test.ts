import test from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	linkSync,
	mkdtempSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

import {
	openDiskIndex,
	upsertEntriesBatch,
	upsertGitRepos,
	upsertScanState,
	type EntryRow,
	type EntryType,
	type GitRepoRow,
} from "../src/ecosystem/disk/index.js";
import {
	findExactDuplicates,
	queryColdCandidates,
	queryDuplicatedKnownFolders,
	queryLargestDirectories,
	queryStaleGitRepos,
	queryToolCaches,
	type CacheKind,
	type GitInspector,
	type ToolCache,
} from "../src/ecosystem/disk/query.js";
import {
	buildDiskOrganizeReport,
	buildPlacementProposals,
	evaluateL1AutoCleanEligibility,
	formatSafeDeleteCommand,
	type DeadSessionClaimInput,
} from "../src/ecosystem/disk/organize.js";
import type {
	EcosystemClaimRecord,
	VolumeInfo,
	VolumeRoles,
} from "../src/ecosystem/types.js";

const DAY_MS = 86_400_000;
const tempDirs: string[] = [];
let seq = 0;

function makeTemp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function dbPathFor(home: string): string {
	return join(home, "ecosystem", "storage_index.db");
}

test.after(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function entry(
	overrides: Partial<EntryRow> & {
		volId: string;
		path: string;
		entryType: EntryType;
	},
): EntryRow {
	return {
		volId: overrides.volId,
		path: overrides.path,
		parentPath: overrides.parentPath ?? posix.dirname(overrides.path),
		name: overrides.name ?? posix.basename(overrides.path),
		entryType: overrides.entryType,
		sizeBytes: overrides.sizeBytes ?? 0,
		allocBytes: overrides.allocBytes ?? overrides.sizeBytes ?? 0,
		mtimeMs: overrides.mtimeMs ?? 0,
		atimeMs: overrides.atimeMs ?? 0,
		birthtimeMs: overrides.birthtimeMs ?? 0,
		nlink: overrides.nlink ?? 1,
		ino: overrides.ino ?? String(++seq),
		lastSeenMs: overrides.lastSeenMs ?? 0,
	};
}

function realEntry(volId: string, filePath: string): EntryRow {
	const stats = statSync(filePath);
	return {
		volId,
		path: filePath,
		parentPath: dirname(filePath),
		name: posix.basename(filePath.replace(/\\/g, "/")),
		entryType: "file",
		sizeBytes: stats.size,
		allocBytes: stats.size,
		mtimeMs: Math.round(stats.mtimeMs),
		atimeMs: Math.round(stats.atimeMs),
		birthtimeMs: Math.round(stats.birthtimeMs),
		nlink: stats.nlink,
		ino: String(stats.ino),
		lastSeenMs: 0,
	};
}

function volume(id: string, mount: string, overrides: Partial<VolumeInfo> = {}): VolumeInfo {
	return {
		id,
		mount,
		label: id,
		filesystem: "NTFS",
		totalBytes: 1_000_000_000_000,
		freeBytes: 500_000_000_000,
		isSystem: false,
		isRemovable: false,
		isNetwork: false,
		mediaType: "ssd",
		mediaTypeReason: null,
		busType: "nvme",
		...overrides,
	};
}

function cache(
	tool: string,
	cacheKind: CacheKind,
	rootPath: string,
	volId: string,
	sizeBytes = 1_000_000,
): ToolCache {
	return {
		tool,
		cacheKind,
		rootPath,
		volId,
		sizeBytes,
		fileCount: 10,
		matchedPattern: tool,
	};
}

function claim(overrides: Partial<EcosystemClaimRecord> = {}): EcosystemClaimRecord {
	return {
		claimId: "claim-1",
		sessionId: "session-1",
		kind: "artifact",
		path: "/tmp/artifact",
		purpose: "build cache",
		regenerable: true,
		createdAt: new Date(0).toISOString(),
		ttlMs: 0,
		...overrides,
	};
}

// --- AI-first structured queries: largest directories ---

test("queryLargestDirectories rolls up descendant bytes and reports scan freshness", () => {
	const home = makeTemp("idu-org-largest-");
	const handle = openDiskIndex({ dbPath: dbPathFor(home) });
	const scannedAt = "2026-01-02T03:04:05.000Z";

	upsertScanState(handle.db, {
		sectionPath: "/data",
		volId: "TEST",
		status: "complete",
		scannedAt,
		dirsScanned: 3,
		filesScanned: 4,
		totalBytes: 0,
		errorMessage: null,
	});

	upsertEntriesBatch(handle.db, [
		entry({ volId: "TEST", path: "/data", entryType: "dir" }),
		entry({ volId: "TEST", path: "/data/big", entryType: "dir" }),
		entry({ volId: "TEST", path: "/data/small", entryType: "dir" }),
		entry({ volId: "TEST", path: "/data/big/a.bin", entryType: "file", sizeBytes: 1000 }),
		entry({ volId: "TEST", path: "/data/big/b.bin", entryType: "file", sizeBytes: 1000 }),
		entry({ volId: "TEST", path: "/data/big/c.bin", entryType: "file", sizeBytes: 1000 }),
		entry({ volId: "TEST", path: "/data/small/d.bin", entryType: "file", sizeBytes: 500 }),
		entry({ volId: "TEST", path: "/data/root.bin", entryType: "file", sizeBytes: 100 }),
		entry({ volId: "TEST", path: "/other/loose.bin", entryType: "file", sizeBytes: 50 }),
	]);

	const result = queryLargestDirectories(handle.db, { limit: 3, minBytes: 1 });
	const all = queryLargestDirectories(handle.db, { limit: 10, minBytes: 0 });
	handle.close();

	assert.equal(result.scannedAt, scannedAt);
	assert.equal(result.directories.length, 3);
	assert.equal(result.directories[0].path, "/data");
	assert.equal(result.directories[0].sizeBytes, 3600);
	assert.equal(result.directories[0].fileCount, 5);
	assert.equal(result.directories[0].scannedAt, scannedAt);
	assert.equal(result.directories[1].path, "/data/big");
	assert.equal(result.directories[1].sizeBytes, 3000);
	assert.equal(result.directories[1].fileCount, 3);
	assert.equal(result.directories[2].path, "/data/small");
	assert.ok(all.directories.some((d) => d.path === "/data/big"));
});

test("queryDuplicatedKnownFolders finds Desktop/Downloads/Documents copies and ignores singletons", () => {
	const home = makeTemp("idu-org-dupes-");
	const handle = openDiskIndex({ dbPath: dbPathFor(home) });

	upsertEntriesBatch(handle.db, [
		entry({ volId: "C:", path: "/home/u/Desktop", entryType: "dir" }),
		entry({ volId: "C:", path: "/backup/Desktop", entryType: "dir" }),
		entry({ volId: "D:", path: "/Users/u/Escritorio", entryType: "dir" }),
		entry({ volId: "C:", path: "/home/u/Documents", entryType: "dir" }),
		entry({ volId: "D:", path: "/home/u/Documentos", entryType: "dir" }),
		entry({ volId: "C:", path: "/home/u/Downloads", entryType: "dir" }),
	]);

	const groups = queryDuplicatedKnownFolders(handle.db);
	handle.close();

	const desktop = groups.find((g) => g.kind === "desktop");
	assert.ok(desktop, "desktop copies must be detected across volumes");
	assert.equal(desktop?.copyCount, 3);
	assert.equal(desktop?.acrossVolumes, true);
	assert.deepEqual([...(desktop?.volumeIds ?? [])].sort(), ["C:", "D:"]);

	const documents = groups.find((g) => g.kind === "documents");
	assert.ok(documents, "Documents/Documentos copies must be detected");
	assert.equal(documents?.copyCount, 2);

	assert.equal(
		groups.some((g) => g.kind === "downloads"),
		false,
		"a single Downloads folder is not a duplicate",
	);
});

test("queryToolCaches tags pnpm and uv as hardlink-sensitive and rolls up bytes", () => {
	const home = makeTemp("idu-org-caches-");
	const handle = openDiskIndex({ dbPath: dbPathFor(home) });

	upsertEntriesBatch(handle.db, [
		entry({ volId: "C:", path: "/caches/.gradle", entryType: "dir" }),
		entry({ volId: "C:", path: "/caches/.gradle/caches.bin", entryType: "file", sizeBytes: 4000 }),
		entry({ volId: "C:", path: "/caches/.pnpm-store", entryType: "dir" }),
		entry({ volId: "C:", path: "/caches/.pnpm-store/store.bin", entryType: "file", sizeBytes: 8000 }),
		entry({ volId: "C:", path: "/caches/uv", entryType: "dir" }),
		entry({ volId: "C:", path: "/caches/uv/uv.bin", entryType: "file", sizeBytes: 2000 }),
		entry({ volId: "C:", path: "/caches/npm-cache", entryType: "dir" }),
		entry({ volId: "C:", path: "/caches/npm-cache/npm.bin", entryType: "file", sizeBytes: 1000 }),
	]);

	const caches = queryToolCaches(handle.db);
	handle.close();

	const gradle = caches.find((c) => c.tool === "gradle");
	const pnpm = caches.find((c) => c.tool === "pnpm");
	const uv = caches.find((c) => c.tool === "uv");
	const npm = caches.find((c) => c.tool === "npm");

	assert.ok(gradle && pnpm && uv && npm);
	assert.equal(gradle?.cacheKind, "copy-safe");
	assert.equal(gradle?.sizeBytes, 4000);
	assert.equal(pnpm?.cacheKind, "hardlink-sensitive");
	assert.equal(pnpm?.sizeBytes, 8000);
	assert.equal(uv?.cacheKind, "hardlink-sensitive");
	assert.equal(uv?.sizeBytes, 2000);
	assert.equal(npm?.cacheKind, "copy-safe");
	assert.equal(npm?.sizeBytes, 1000);
});

test("queryColdCandidates selects strictly by mtime_ms and exposes atime only as a hint", () => {
	const home = makeTemp("idu-org-cold-");
	const handle = openDiskIndex({ dbPath: dbPathFor(home) });
	const nowMs = Date.parse("2026-06-01T00:00:00.000Z");

	upsertEntriesBatch(handle.db, [
		entry({
			volId: "C:",
			path: "/data/older.bin",
			entryType: "file",
			sizeBytes: 6000,
			mtimeMs: nowMs - 300 * DAY_MS,
			atimeMs: nowMs - 1 * DAY_MS,
		}),
		entry({
			volId: "C:",
			path: "/data/old.iso",
			entryType: "file",
			sizeBytes: 5000,
			mtimeMs: nowMs - 200 * DAY_MS,
			atimeMs: nowMs,
		}),
		entry({
			volId: "C:",
			path: "/data/recent.iso",
			entryType: "file",
			sizeBytes: 5000,
			mtimeMs: nowMs - 10 * DAY_MS,
			atimeMs: nowMs - 400 * DAY_MS,
		}),
		entry({
			volId: "C:",
			path: "/data/small-old.txt",
			entryType: "file",
			sizeBytes: 10,
			mtimeMs: nowMs - 400 * DAY_MS,
			atimeMs: nowMs - 400 * DAY_MS,
		}),
	]);

	const ninety = queryColdCandidates(handle.db, {
		olderThanDays: 90,
		minBytes: 1000,
		nowMs,
	});
	assert.equal(ninety.selectionBasis, "mtime_ms");
	assert.deepEqual(
		ninety.candidates.map((c) => c.path),
		["/data/older.bin", "/data/old.iso"],
	);
	assert.equal(ninety.totalBytes, 11000);
	// atime is recent for old.iso, yet it is still a candidate: mtime is the only criterion.
	assert.ok(ninety.candidates.some((c) => c.path === "/data/old.iso" && c.atimeMs === nowMs));

	const def = queryColdCandidates(handle.db, { minBytes: 1000, nowMs });
	assert.equal(def.olderThanDays, 180);
	assert.deepEqual(
		def.candidates.map((c) => c.path),
		["/data/older.bin", "/data/old.iso"],
	);

	const twoHundred = queryColdCandidates(handle.db, {
		olderThanDays: 250,
		minBytes: 1000,
		nowMs,
	});
	assert.deepEqual(
		twoHundred.candidates.map((c) => c.path),
		["/data/older.bin"],
	);

	handle.close();
});

// --- L2 exact duplicate pipeline on real temp files ---

test("findExactDuplicates runs size -> partial -> full stages, collapses hardlinks, and caches hashes", async () => {
	const home = makeTemp("idu-org-dup-pipeline-");
	const filesDir = makeTemp("idu-org-dup-files-");
	const dbPath = dbPathFor(home);

	const identicalA = join(filesDir, "identical-a.bin");
	const identicalB = join(filesDir, "identical-b.bin");
	const sameSizeA = join(filesDir, "samesize-a.bin");
	const sameSizeB = join(filesDir, "samesize-b.bin");
	const unique = join(filesDir, "unique.bin");
	const hardA = join(filesDir, "hard-a.bin");
	const hardB = join(filesDir, "hard-b.bin");
	const hardCopy = join(filesDir, "hard-copy.bin");

	const identicalBytes = Buffer.alloc(150_000, 0x41);
	writeFileSync(identicalA, identicalBytes);
	writeFileSync(identicalB, identicalBytes);

	const sameSizeBytesA = Buffer.alloc(150_000, 0x42);
	const sameSizeBytesB = Buffer.from(sameSizeBytesA);
	sameSizeBytesB[10] = 0x43;
	writeFileSync(sameSizeA, sameSizeBytesA);
	writeFileSync(sameSizeB, sameSizeBytesB);

	writeFileSync(unique, Buffer.alloc(2_000, 0x55));

	const hardBytes = Buffer.alloc(70_000, 0x5a);
	writeFileSync(hardA, hardBytes);
	let hardlinkCreated = true;
	try {
		linkSync(hardA, hardB);
	} catch {
		hardlinkCreated = false;
		writeFileSync(hardB, hardBytes);
	}
	writeFileSync(hardCopy, hardBytes);

	const handle = openDiskIndex({ dbPath });
	upsertEntriesBatch(handle.db, [
		realEntry("T", identicalA),
		realEntry("T", identicalB),
		realEntry("T", sameSizeA),
		realEntry("T", sameSizeB),
		realEntry("T", unique),
		realEntry("T", hardA),
		realEntry("T", hardB),
		realEntry("T", hardCopy),
	]);

	const first = await findExactDuplicates(handle.db, { minBytes: 1000 });
	assert.ok(first.cacheWrites > 0, "first run must persist hashes in hash_state");

	const identicalGroup = first.duplicateGroups.find(
		(g) =>
			g.files.some((f) => f.path === identicalA) &&
			g.files.some((f) => f.path === identicalB),
	);
	assert.ok(identicalGroup, "identical files must be reported as duplicates");
	assert.equal(identicalGroup?.sizeBytes, 150_000);
	assert.equal(identicalGroup?.wastedBytes, 150_000);

	const sameSizeGroup = first.duplicateGroups.find(
		(g) =>
			g.files.some((f) => f.path === sameSizeA) ||
			g.files.some((f) => f.path === sameSizeB),
	);
	assert.equal(
		sameSizeGroup,
		undefined,
		"same-size different-content files are rejected at partial hash",
	);

	const hardGroup = first.duplicateGroups.find((g) =>
		g.files.some((f) => f.path === hardA),
	);
	assert.ok(hardGroup, "a hardlink cluster plus a distinct copy is a duplicate group");
	assert.equal(
		hardGroup?.wastedBytes,
		hardlinkCreated ? 70_000 : 140_000,
		"hardlink copies must not be double-counted as wasted bytes",
	);
	assert.equal(hardGroup?.hardlinkClusters, hardlinkCreated ? 1 : 0);
	if (hardlinkCreated) {
		const hardRefs = hardGroup?.files.filter((f) => f.path === hardA || f.path === hardB) ?? [];
		assert.ok(
			hardRefs.length === 2 && hardRefs.every((f) => f.isHardlinkCopy),
			"hardlinked paths are marked as copies",
		);
	}

	const hashRows = (
		handle.db.prepare("SELECT COUNT(*) AS c FROM hash_state").get() as { c: number }
	).c;
	assert.ok(hashRows > 0, "hash_state must be populated on run 1");

	const second = await findExactDuplicates(handle.db, { minBytes: 1000 });
	handle.close();

	assert.equal(second.hashedPartial, 0, "partial hashes are reused from hash_state");
	assert.equal(second.hashedFull, 0, "full hashes are reused from hash_state");
	assert.ok(second.cacheHits > 0, "run 2 must report cache hits");
	assert.equal(second.duplicateGroups.length, first.duplicateGroups.length);
	assert.equal(second.wastedBytes, first.wastedBytes);
});

// --- L1 strict cumulative auto-clean gate ---

test("evaluateL1AutoCleanEligibility downgrades live, dirty, unpushed, and missing artifacts", () => {
	const regenerableClaim = claim({ regenerable: true });
	const nonRegenerable = claim({ regenerable: false });

	const liveOwner = evaluateL1AutoCleanEligibility(regenerableClaim, {
		isResidual: false,
		pathExists: true,
	});
	assert.equal(liveOwner.eligible, false);
	assert.equal(liveOwner.level, "advisory");
	assert.ok(liveOwner.reasons.some((r) => /alive/i.test(r)));

	const missingPath = evaluateL1AutoCleanEligibility(regenerableClaim, {
		isResidual: true,
		pathExists: false,
	});
	assert.equal(missingPath.eligible, false);
	assert.ok(missingPath.reasons.some((r) => /exist/i.test(r)));

	const mismatched = evaluateL1AutoCleanEligibility(regenerableClaim, {
		isResidual: true,
		pathExists: true,
		matchesClaimedPath: false,
	});
	assert.equal(mismatched.eligible, false);
	assert.ok(mismatched.reasons.some((r) => /match/i.test(r)));

	const dirtyWorktree = evaluateL1AutoCleanEligibility(nonRegenerable, {
		isResidual: true,
		pathExists: true,
		worktree: { isClean: false, untrackedCount: 0, branchPushedOrMerged: true },
	});
	assert.equal(dirtyWorktree.eligible, false);
	assert.equal(dirtyWorktree.level, "advisory");
	assert.ok(dirtyWorktree.reasons.some((r) => /uncommitted/i.test(r)));

	const untrackedWorktree = evaluateL1AutoCleanEligibility(nonRegenerable, {
		isResidual: true,
		pathExists: true,
		worktree: { isClean: true, untrackedCount: 2, branchPushedOrMerged: true },
	});
	assert.equal(untrackedWorktree.eligible, false);
	assert.ok(untrackedWorktree.reasons.some((r) => /untracked/i.test(r)));

	const unpushedWorktree = evaluateL1AutoCleanEligibility(nonRegenerable, {
		isResidual: true,
		pathExists: true,
		worktree: { isClean: true, untrackedCount: 0, branchPushedOrMerged: false },
	});
	assert.equal(unpushedWorktree.eligible, false);
	assert.ok(unpushedWorktree.reasons.some((r) => /pushed|merged/i.test(r)));

	const regenerable = evaluateL1AutoCleanEligibility(regenerableClaim, {
		isResidual: true,
		pathExists: true,
	});
	assert.equal(regenerable.eligible, true);
	assert.equal(regenerable.level, "L1");
	assert.equal(regenerable.autoClean, true);

	const cleanWorktree = evaluateL1AutoCleanEligibility(nonRegenerable, {
		isResidual: true,
		pathExists: true,
		worktree: { isClean: true, untrackedCount: 0, branchPushedOrMerged: true },
	});
	assert.equal(cleanWorktree.eligible, true);
	assert.equal(cleanWorktree.level, "L1");
});

// --- Hardlink-safe placement proposals ---

test("buildPlacementProposals moves copy-safe caches to fastScratch with exact env vars", () => {
	const volumes = [
		volume("C:", "C:\\", { isSystem: true, mediaType: "nvme" }),
		volume("F:", "F:\\", { mediaType: "ssd" }),
		volume("D:", "D:\\", { mediaType: "hdd" }),
	];
	const roles: VolumeRoles = { primaryOs: "C:", fastScratch: "F:", coldVault: "D:" };
	const caches = [
		cache("gradle", "copy-safe", "C:\\Users\\u\\.gradle", "C:"),
		cache("npm", "copy-safe", "C:\\Users\\u\\AppData\\npm-cache", "C:"),
		cache("pip", "copy-safe", "C:\\Users\\u\\pip-cache", "C:"),
		cache("cargo", "copy-safe", "C:\\Users\\u\\.cargo", "C:"),
		cache("pnpm", "hardlink-sensitive", "C:\\Users\\u\\.pnpm-store", "C:"),
		cache("uv", "hardlink-sensitive", "C:\\Users\\u\\uv", "C:"),
	];

	const crossVolume = buildPlacementProposals({
		caches,
		volumes,
		volumeRoles: roles,
		projectVolumeIds: ["C:"],
		platform: "win32",
	});

	const gradle = crossVolume.proposals.find((p) => p.tool === "gradle");
	assert.ok(gradle);
	assert.equal(gradle?.safe, true);
	assert.equal(gradle?.toVolumeId, "F:");
	assert.equal(gradle?.env?.name, "GRADLE_USER_HOME");
	assert.ok(gradle?.env?.value.startsWith("F:"));
	assert.equal(gradle?.revert?.name, "GRADLE_USER_HOME");
	assert.equal(gradle?.revert?.value, "C:\\Users\\u\\.gradle");

	assert.equal(crossVolume.proposals.find((p) => p.tool === "npm")?.env?.name, "npm_config_cache");
	assert.equal(crossVolume.proposals.find((p) => p.tool === "pip")?.env?.name, "PIP_CACHE_DIR");
	assert.equal(crossVolume.proposals.find((p) => p.tool === "cargo")?.env?.name, "CARGO_HOME");

	const pnpmCross = crossVolume.proposals.find((p) => p.tool === "pnpm");
	assert.ok(pnpmCross);
	assert.equal(pnpmCross?.crossVolumeHardlinkWarning, true);
	assert.equal(pnpmCross?.safe, false);
	assert.equal(pnpmCross?.toVolumeId, null);
	assert.equal(pnpmCross?.toPath, null);

	const uvCross = crossVolume.proposals.find((p) => p.tool === "uv");
	assert.equal(uvCross?.crossVolumeHardlinkWarning, true);
	assert.equal(uvCross?.safe, false);

	// coldVault must never receive an active build cache.
	assert.equal(crossVolume.proposals.some((p) => p.toVolumeId === "D:"), false);

	const sameVolume = buildPlacementProposals({
		caches,
		volumes,
		volumeRoles: roles,
		projectVolumeIds: ["F:"],
		platform: "win32",
	});

	const pnpmSame = sameVolume.proposals.find((p) => p.tool === "pnpm");
	assert.ok(pnpmSame);
	assert.equal(pnpmSame?.crossVolumeHardlinkWarning, false);
	assert.equal(pnpmSame?.safe, true);
	assert.equal(pnpmSame?.toVolumeId, "F:");
	assert.equal(pnpmSame?.env?.name, "PNPM_STORE_DIR");

	const uvSame = sameVolume.proposals.find((p) => p.tool === "uv");
	assert.equal(uvSame?.safe, true);
	assert.equal(uvSame?.env?.name, "UV_CACHE_DIR");
});

test("formatSafeDeleteCommand uses extended-length Windows paths and never find -delete on POSIX", () => {
	const windowsDir = formatSafeDeleteCommand("C:\\temp\\cache-dir", "win32");
	assert.ok(windowsDir.startsWith("rd /s /q "), windowsDir);
	assert.ok(windowsDir.includes("\\\\?\\C:\\temp\\cache-dir"), windowsDir);

	const windowsFile = formatSafeDeleteCommand("C:\\temp\\file.log", "win32");
	assert.ok(windowsFile.startsWith("del /f /q "), windowsFile);
	assert.ok(windowsFile.includes("\\\\?\\C:\\temp\\file.log"), windowsFile);

	const unc = formatSafeDeleteCommand("\\\\server\\share\\cache", "win32");
	assert.ok(unc.includes("\\\\?\\UNC\\server\\share\\cache"), unc);

	const posixDir = formatSafeDeleteCommand("/tmp/it's cache", "linux");
	assert.ok(posixDir.startsWith("rm -rf -- "), posixDir);
	assert.ok(posixDir.includes("'\\''"), "single quotes must be shell-escaped");
	assert.equal(posixDir.includes("find -delete"), false);

	const posixFile = formatSafeDeleteCommand("/tmp/file.log", "linux");
	assert.ok(posixFile.startsWith("rm -f -- "), posixFile);
});

// --- Stale git repositories ---

test("queryStaleGitRepos never flags the current branch, unpushed commits, or checked-out worktrees", async () => {
	const home = makeTemp("idu-org-git-");
	const handle = openDiskIndex({ dbPath: dbPathFor(home) });
	const nowMs = Date.parse("2026-06-01T00:00:00.000Z");
	const oldMs = nowMs - 200 * DAY_MS;

	const repos: GitRepoRow[] = [
		{
			repoPath: "/r/stale",
			volId: "TEST",
			isWorktree: false,
			mainRepoPath: null,
			headMtimeMs: oldMs,
			lastSeenMs: nowMs,
		},
		{
			repoPath: "/r/fresh",
			volId: "TEST",
			isWorktree: false,
			mainRepoPath: null,
			headMtimeMs: nowMs - DAY_MS,
			lastSeenMs: nowMs,
		},
		{
			repoPath: "/r/unpushed-head",
			volId: "TEST",
			isWorktree: true,
			mainRepoPath: "/r/stale",
			headMtimeMs: oldMs,
			lastSeenMs: nowMs,
		},
	];
	upsertGitRepos(handle.db, repos);

	const inspector: GitInspector = {
		inspect(repoPath: string) {
			if (repoPath === "/r/stale") {
				return {
					currentBranch: "main",
					branches: [
						{ name: "main", lastCommitMs: oldMs, merged: true, pushed: true, checkedOutWorktree: null },
						{ name: "feature-merged", lastCommitMs: oldMs, merged: true, pushed: true, checkedOutWorktree: null },
						{ name: "feature-unpushed", lastCommitMs: oldMs, merged: true, pushed: false, checkedOutWorktree: null },
						{ name: "feature-worktree", lastCommitMs: oldMs, merged: true, pushed: true, checkedOutWorktree: "/r/wt" },
						{ name: "feature-old", lastCommitMs: oldMs, merged: false, pushed: true, checkedOutWorktree: null },
					],
				};
			}
			if (repoPath === "/r/fresh") {
				return {
					currentBranch: "main",
					branches: [
						{ name: "main", lastCommitMs: nowMs - DAY_MS, merged: true, pushed: true, checkedOutWorktree: null },
					],
				};
			}
			return {
				currentBranch: "main",
				hasUnpushedCommits: true,
				branches: [
					{ name: "main", lastCommitMs: oldMs, merged: false, pushed: false, checkedOutWorktree: null },
				],
			};
		},
	};

	const result = await queryStaleGitRepos(handle.db, {
		staleDays: 90,
		nowMs,
		gitInspector: inspector,
	});
	handle.close();

	assert.equal(result.repos.length, 1, "only the genuinely stale repository is reported");
	const stale = result.repos[0];
	assert.equal(stale.repoPath, "/r/stale");
	assert.equal(stale.staleHead, true);
	assert.deepEqual(
		stale.staleBranches.map((b) => b.name),
		["feature-merged", "feature-old"],
	);
	assert.equal(stale.staleBranches.some((b) => b.name === "main"), false);
	assert.equal(stale.staleBranches.some((b) => b.name === "feature-unpushed"), false);
	assert.equal(stale.staleBranches.some((b) => b.name === "feature-worktree"), false);
});

// --- Combined advisory report ---

test("buildDiskOrganizeReport combines L1/L3/duplicates/caches/stale repos without deleting files", async () => {
	const home = makeTemp("idu-org-report-");
	const dataDir = makeTemp("idu-org-report-data-");
	const dbPath = dbPathFor(home);
	const nowMs = Date.parse("2026-06-01T00:00:00.000Z");

	const keep = join(dataDir, "keep.bin");
	writeFileSync(keep, Buffer.alloc(4_000, 0x11));

	const handle = openDiskIndex({ dbPath });
	upsertScanState(handle.db, {
		sectionPath: "/data",
		volId: "C:",
		status: "complete",
		scannedAt: "2026-05-01T00:00:00.000Z",
		dirsScanned: 1,
		filesScanned: 1,
		totalBytes: 0,
		errorMessage: null,
	});
	upsertEntriesBatch(handle.db, [
		entry({ volId: "C:", path: "/data", entryType: "dir" }),
		entry({
			volId: "C:",
			path: "/data/frozen.iso",
			entryType: "file",
			sizeBytes: 9_000,
			mtimeMs: nowMs - 300 * DAY_MS,
		}),
		entry({ volId: "C:", path: "/home/u/Desktop", entryType: "dir" }),
		entry({ volId: "D:", path: "/mnt/u/Desktop", entryType: "dir" }),
		entry({ volId: "C:", path: "/caches/.gradle", entryType: "dir" }),
		entry({
			volId: "C:",
			path: "/caches/.gradle/x.bin",
			entryType: "file",
			sizeBytes: 5_000,
			mtimeMs: nowMs - DAY_MS,
		}),
	]);
	upsertGitRepos(handle.db, [
		{
			repoPath: "/r/stale",
			volId: "C:",
			isWorktree: false,
			mainRepoPath: null,
			headMtimeMs: nowMs - 200 * DAY_MS,
			lastSeenMs: nowMs,
		},
	]);

	const claims: DeadSessionClaimInput[] = [
		{
			claim: claim({ claimId: "dead", path: "/tmp/dead", regenerable: true }),
			isResidual: true,
			pathExists: true,
		},
		{
			claim: claim({ claimId: "alive", path: "/tmp/alive", regenerable: true }),
			isResidual: false,
			pathExists: true,
		},
	];

	const report = await buildDiskOrganizeReport({
		db: handle.db,
		nowMs,
		coldDays: 90,
		includeDuplicates: false,
		volumes: [volume("C:", "C:\\", { isSystem: true }), volume("F:", "F:\\")],
		volumeRoles: { primaryOs: "C:", fastScratch: "F:", coldVault: "D:" },
		projectVolumeIds: ["C:"],
		claims,
		gitInspector: {
			inspect: () => ({ currentBranch: "main", branches: [] }),
		},
	});
	handle.close();

	assert.equal(report.mode, "advisory");
	assert.equal(report.l1.eligibleCount, 1);
	assert.equal(report.l1.advisoryCount, 1);
	assert.equal(report.l1.deadSessionClaims.length, 1);
	assert.equal(report.l3.candidates.length, 1);
	assert.equal(report.l3.coldVault, "D:");
	assert.equal(report.duplicatedKnownFolders.length, 1);
	assert.equal(report.staleGitRepos.length, 1);
	assert.equal(report.placementProposals.some((p) => p.tool === "gradle"), true);
	assert.equal(report.summary.advisoryOnly, true);
	assert.equal(report.l2.enabled, false);
	assert.equal(existsSync(keep), true, "advisory report must never delete user files");
});

test("queryLargestDirectories counts a hardlink group once per volume and keeps volumes separate", () => {
	const home = makeTemp("idu-org-hardlink-rollup-");
	const handle = openDiskIndex({ dbPath: dbPathFor(home) });

	upsertEntriesBatch(handle.db, [
		entry({ volId: "C:", path: "/data", entryType: "dir" }),
		entry({
			volId: "C:",
			path: "/data/a.bin",
			entryType: "file",
			sizeBytes: 5000,
			nlink: 2,
			ino: "shared-inode",
		}),
		entry({
			volId: "C:",
			path: "/data/b.bin",
			entryType: "file",
			sizeBytes: 5000,
			nlink: 2,
			ino: "shared-inode",
		}),
		entry({ volId: "D:", path: "/data", entryType: "dir" }),
		entry({
			volId: "D:",
			path: "/data/c.bin",
			entryType: "file",
			sizeBytes: 700,
			nlink: 1,
			ino: "shared-inode",
		}),
	]);

	const result = queryLargestDirectories(handle.db, { limit: 10, minBytes: 0 });
	handle.close();

	const onC = result.directories.find((d) => d.volId === "C:" && d.path === "/data");
	const onD = result.directories.find((d) => d.volId === "D:" && d.path === "/data");
	assert.ok(onC && onD, "the same path on two volumes yields two distinct buckets");
	assert.equal(onC?.sizeBytes, 5000, "the hardlink group is counted exactly once");
	assert.equal(onC?.fileCount, 1);
	assert.equal(onD?.sizeBytes, 700, "a different volume never inherits the hardlink bytes");
	assert.equal(onD?.fileCount, 1);
});

test("changing a file's content/mtime clears its cached full_hash through the writer lock", async () => {
	const home = makeTemp("idu-org-hash-invalidate-");
	const filesDir = makeTemp("idu-org-hash-files-");
	const dbPath = dbPathFor(home);
	const a = join(filesDir, "a.bin");
	const b = join(filesDir, "b.bin");

	writeFileSync(a, Buffer.alloc(2000, 0x41));
	writeFileSync(b, Buffer.alloc(2000, 0x41));

	const handle = openDiskIndex({ dbPath });
	upsertEntriesBatch(handle.db, [realEntry("T", a), realEntry("T", b)]);

	const first = await findExactDuplicates(handle.db, { minBytes: 1000 });
	assert.ok(first.cacheWrites > 0, "the first run populates the hash cache");

	const before = handle.db
		.prepare("SELECT full_hash, size_bytes, mtime_ms FROM hash_state WHERE path = ?")
		.get(a) as { full_hash: string | null; size_bytes: number; mtime_ms: number };
	assert.equal(typeof before.full_hash, "string");

	// Same size, different bytes, newer mtime. Stage 2 never runs because the
	// partial hash now differs from the only sibling, so this is exactly the
	// partial-only update path where a stale full_hash used to survive.
	writeFileSync(a, Buffer.alloc(2000, 0x42));
	const bumped = new Date(Date.now() + 5000);
	utimesSync(a, bumped, bumped);
	upsertEntriesBatch(handle.db, [realEntry("T", a)]);

	const second = await findExactDuplicates(handle.db, { minBytes: 1000, dbPath });
	assert.ok(second.hashedPartial > 0, "the changed file is re-partial-hashed");

	const after = handle.db
		.prepare("SELECT full_hash, size_bytes, mtime_ms FROM hash_state WHERE path = ?")
		.get(a) as { full_hash: string | null; size_bytes: number; mtime_ms: number };
	handle.close();

	assert.equal(after.size_bytes, 2000);
	assert.notEqual(after.mtime_ms, before.mtime_ms);
	assert.equal(after.full_hash, null, "a stale full_hash must be cleared when size/mtime changed");
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getLiveSnapshot } from "../src/ecosystem/probe.js";
import { resolveEcosystemEnvOverrides } from "../src/ecosystem/env-overrides.js";
import {
	addDiskExclusions,
	isPathExcluded,
	loadDiskExclusions,
	removeDiskExclusion,
} from "../src/ecosystem/disk/exclusions.js";
import {
	ensureDirRollups,
	getVolumeStats,
	lookupDirRollup,
	openDiskIndex,
	upsertEntriesBatch,
	upsertScanState,
} from "../src/ecosystem/disk/index.js";
import { queryColdCandidates, queryToolCaches } from "../src/ecosystem/disk/query.js";
import { buildDiskOrganizeReport } from "../src/ecosystem/disk/organize.js";
import { applyDiskPlan, processDiskDecisions, type DiskMapNodeRef } from "../src/ecosystem/disk/plan.js";
import {
	buildDiskMapPayload,
	classifyContentKind,
	queryDirectoryChildren,
	startDiskMapServer,
} from "../src/ecosystem/disk/map.js";
import { renderFloorplanHtml } from "../src/ecosystem/disk/map-template.js";
import { getDefaultSystemSkipDirs, isVolumeRootPath } from "../src/ecosystem/disk/scan.js";
import type { HardwareProfile, LiveSnapshot, OsAdapter } from "../src/ecosystem/types.js";
import { buildWorkerSpawnEnv } from "../src/runner.js";
import { createTuiState, reduceTuiState, renderAgentTui, type AgentTuiSnapshot } from "../src/tui.js";
import { handleMcpMethod } from "../src/mcp-server.js";

function makeTempHome(prefix = "idu-s9-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function sha256(text: string): string {
	return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

test("probe.ts deduplicates concurrent expired live snapshot probes into a single OS call", async () => {
	const home = makeTempHome("idu-s9-probe-");
	try {
		let probeCalls = 0;
		const adapter: OsAdapter = {
			platform: "win32",
			async probeStatic() {
				throw new Error("not used");
			},
			async probeLive(): Promise<LiveSnapshot> {
				probeCalls += 1;
				await new Promise((r) => setTimeout(r, 40));
				return {
					schemaVersion: 1,
					capturedAt: new Date().toISOString(),
					bootId: "boot-1",
					memory: { totalBytes: 16e9, availableBytes: 8e9, usedPercent: 50 },
					cpuLoadPct: 12,
					gpus: [],
					volumes: [],
				};
			},
			async inspectProcess() {
				return null;
			},
			async listProcesses() {
				return [];
			},
			async listListeningPorts() {
				return [];
			},
		};

		const [a, b, c] = await Promise.all([
			getLiveSnapshot({ adapter, iduHome: home }),
			getLiveSnapshot({ adapter, iduHome: home }),
			getLiveSnapshot({ adapter, iduHome: home }),
		]);
		assert.equal(probeCalls, 1, "concurrent cold callers must share one in-flight probe");
		assert.equal(a.bootId, "boot-1");
		assert.equal(b.bootId, "boot-1");
		assert.equal(c.bootId, "boot-1");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("env-overrides injects copy-safe vars, blocks hardlink/security vars, checks mounted root, and respects explicit env", () => {
	const home = makeTempHome("idu-s9-env-");
	const scratchPath = join(home, "gradle-cache");
	try {
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({
				ecosystem: {
					envOverrides: {
						GRADLE_USER_HOME: scratchPath,
						PIP_CACHE_DIR: join(home, "pip-cache"),
						PNPM_STORE_DIR: join(home, "pnpm-store"),
						NODE_OPTIONS: "--require=/evil.js",
						PATH: "/evil/bin",
						HF_HOME: { value: join(home, "hf-cache"), enabled: false },
						CARGO_HOME: "/unmounted-root-missing/cargo",
					},
				},
			}),
			"utf8",
		);

		const res = resolveEcosystemEnvOverrides({
			iduHome: home,
			existingEnv: { PIP_CACHE_DIR: "/already/set/by/project" },
			isRootMounted: (root) => !root.startsWith("/unmounted-root-missing"),
		});

		assert.equal(res.applied.GRADLE_USER_HOME, scratchPath);
		assert.equal(res.applied.PIP_CACHE_DIR, undefined);
		assert.equal(res.applied.PNPM_STORE_DIR, undefined);
		assert.equal(res.applied.NODE_OPTIONS, undefined);
		assert.equal(res.applied.PATH, undefined);
		assert.equal(res.applied.HF_HOME, undefined);

		const byKey = new Map(res.skipped.map((s) => [s.key, s.reason]));
		assert.equal(byKey.get("PIP_CACHE_DIR"), "already-set");
		assert.equal(byKey.get("PNPM_STORE_DIR"), "hardlink-sensitive-blocked");
		assert.equal(byKey.get("NODE_OPTIONS"), "security-blocked");
		assert.equal(byKey.get("PATH"), "security-blocked");
		assert.equal(byKey.get("HF_HOME"), "disabled");

		// Runner integration: buildWorkerSpawnEnv merges copy-safe override without clobbering spec.env
		const spawned = buildWorkerSpawnEnv(
			{ harness: "pi", args: [], env: { PIP_CACHE_DIR: "/spec-wins" } },
			{},
			home,
			home,
		);
		assert.equal(spawned.GRADLE_USER_HOME, scratchPath);
		assert.equal(spawned.PIP_CACHE_DIR, "/spec-wins");
		assert.equal(spawned.NODE_OPTIONS, undefined);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("disk exclusions store enforces path-separator boundaries and filters organize/map output", async () => {
	const home = makeTempHome("idu-s9-excl-");
	try {
		const res = addDiskExclusions(
			[{ path: "C:\\Users\\demo\\Data", kind: "cold-candidate", reason: "Keep forever" }],
			{ iduHome: home, platform: "win32" },
		);
		assert.equal(res.added.length, 1);

		const loaded = loadDiskExclusions({ iduHome: home, platform: "win32" });
		assert.equal(isPathExcluded("c:\\users\\demo\\data", loaded, "win32"), true);
		assert.equal(isPathExcluded("C:\\Users\\demo\\Data\\nested\\file.bin", loaded, "win32"), true);
		assert.equal(isPathExcluded("C:\\Users\\demo\\DataArchive", loaded, "win32"), false);

		// Verify organize filters out excluded cold candidate
		const handle = openDiskIndex({ iduHome: home });
		const oldMs = Date.now() - 250 * 24 * 60 * 60 * 1000;
		try {
			upsertEntriesBatch(handle.db, [
				{
					volId: "C:",
					path: "C:\\Users\\demo\\Data\\old.zip",
					parentPath: "C:\\Users\\demo\\Data",
					name: "old.zip",
					entryType: "file",
					sizeBytes: 50_000,
					allocBytes: 50_000,
					mtimeMs: oldMs,
					atimeMs: oldMs,
					birthtimeMs: oldMs,
					nlink: 1,
					ino: "1",
					lastSeenMs: Date.now(),
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\DataArchive\\keep-cold.zip",
					parentPath: "C:\\Users\\demo\\DataArchive",
					name: "keep-cold.zip",
					entryType: "file",
					sizeBytes: 60_000,
					allocBytes: 60_000,
					mtimeMs: oldMs,
					atimeMs: oldMs,
					birthtimeMs: oldMs,
					nlink: 1,
					ino: "2",
					lastSeenMs: Date.now(),
				},
			]);
			const report = await buildDiskOrganizeReport({
				db: handle.db,
				coldDays: 180,
				iduHome: home,
				platform: "win32",
			});
			assert.equal(report.l3.candidates.length, 1);
			assert.equal(report.l3.candidates[0]?.path, "C:\\Users\\demo\\DataArchive\\keep-cold.zip");
		} finally {
			handle.close();
		}

		const removed = removeDiskExclusion("C:\\Users\\demo\\Data", {
			iduHome: home,
			platform: "win32",
		});
		assert.equal(removed.removed, true);
		assert.equal(removed.total, 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("2-phase disk plan validates duplicates, protects last copy, quarantines reversibly, and blocks token replay", () => {
	const home = makeTempHome("idu-s9-plan-");
	try {
		const workDir = join(home, "files");
		mkdirSync(workDir, { recursive: true });
		const keepFile = join(workDir, "original.bin");
		const dupeFile = join(workDir, "copy.bin");
		const content = "identical-payload-for-duplicate-test";
		writeFileSync(keepFile, content, "utf8");
		writeFileSync(dupeFile, content, "utf8");

		const nodes: DiskMapNodeRef[] = [
			{
				id: "node-keep",
				label: "Important Folder",
				path: join(workDir, "important"),
				volId: "C:",
				sizeBytes: 1000,
				mtimeMs: Date.now(),
				category: "cold-dir",
				copyCount: 1,
			},
			{
				id: "node-dupe",
				label: "copy.bin (2 copies)",
				path: dupeFile,
				volId: "C:",
				sizeBytes: Buffer.byteLength(content),
				mtimeMs: Date.now(),
				category: "duplicate-group",
				copyCount: 2,
				keepPath: keepFile,
				duplicatePaths: [dupeFile],
				sha256: sha256(content),
				isDirectory: false,
			},
			{
				id: "node-pnpm",
				label: "pnpm cache",
				path: join(workDir, "pnpm-store"),
				volId: "C:",
				sizeBytes: 5000,
				mtimeMs: Date.now(),
				category: "tool-cache",
				copyCount: 1,
				hardlinkSensitive: true,
			},
		];

		const processed = processDiskDecisions({
			decisions: [
				{ nodeId: "node-keep", action: "keep" },
				{ nodeId: "node-dupe", action: "clean_duplicate" },
				{ nodeId: "node-pnpm", action: "move_cold" },
			],
			nodes,
			coldVaultMount: join(home, "cold-vault"),
			iduHome: home,
		});

		assert.equal(processed.exclusionsAdded.length, 1);
		assert.equal(processed.skipped.length, 1, "hardlink-sensitive cross-volume move must be blocked");
		assert.ok(processed.plan, "duplicate cleanup must emit a 2-phase plan");
		assert.equal(processed.plan!.items.length, 1);
		assert.equal(existsSync(dupeFile), true, "phase 1 planning must never touch files");

		// Apply Phase 2: quarantines duplicate reversibly while leaving surviving copy intact
		const applied = applyDiskPlan({ planToken: processed.plan!.planToken, iduHome: home });
		assert.equal(applied.ok, true);
		assert.equal(applied.applied.length, 1);
		assert.equal(existsSync(keepFile), true, "surviving copy must remain untouched");
		assert.equal(existsSync(dupeFile), false, "duplicate moved into quarantine");
		assert.ok(applied.applied[0]?.destinationPath && existsSync(applied.applied[0].destinationPath));

		// Replay must fail (token consumed)
		const replay = applyDiskPlan({ planToken: processed.plan!.planToken, iduHome: home });
		assert.equal(replay.ok, false);
		assert.match(replay.error ?? "", /Unknown or already consumed/);

		// Guardrail: if surviving copy disappears before apply, refuse to remove the remaining copy
		const onlyA = join(workDir, "a.bin");
		const onlyB = join(workDir, "b.bin");
		writeFileSync(onlyA, content, "utf8");
		writeFileSync(onlyB, content, "utf8");
		const plan2 = processDiskDecisions({
			decisions: [{ nodeId: "node-last", action: "clean_duplicate" }],
			nodes: [
				{
					id: "node-last",
					label: "b.bin",
					path: onlyB,
					volId: "C:",
					sizeBytes: Buffer.byteLength(content),
					mtimeMs: Date.now(),
					category: "duplicate-group",
					copyCount: 2,
					keepPath: onlyA,
					duplicatePaths: [onlyB],
					sha256: sha256(content),
					isDirectory: false,
				},
			],
			iduHome: home,
		});
		rmSync(onlyA); // Surviving copy vanished before apply!
		const refused = applyDiskPlan({ planToken: plan2.plan!.planToken, iduHome: home });
		assert.equal(refused.applied.length, 0);
		assert.equal(refused.skipped.length, 1);
		assert.match(refused.skipped[0]?.reason ?? "", /Surviving copy no longer exists/);
		assert.equal(existsSync(onlyB), true, "last copy must never be removed");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("Floorplan RAM server enforces bootToken, CSP, CSRF, single-use POST /decide, zero temp files, and auto-closes", async () => {
	const home = makeTempHome("idu-s9-server-");
	try {
		const payload = await buildDiskMapPayload({
			iduHome: home,
			hardware: null,
			focus: "ambiguous",
		});
		// Inject one synthetic node so we test a real decision end-to-end
		payload.nodes = [
			{
				id: "node-demo-1",
				label: "Old Downloads",
				path: join(home, "OldDownloads"),
				volId: "C:",
				sizeBytes: 25_000_000,
				mtimeMs: Date.now() - 220 * 24 * 60 * 60 * 1000,
				ageDays: 220,
				ageBand: "cold",
				contentKind: "folder",
				category: "cold-dir",
				copyCount: 1,
				onPrimaryOs: true,
				isDirectory: true,
			},
		];
		payload.totalBytes = 25_000_000;

		const running = await startDiskMapServer({
			iduHome: home,
			payload,
			openBrowser: false,
			idleTimeoutMs: 30_000,
		});

		try {
			// 1. Missing/wrong boot token -> 403
			const badGet = await fetch(`http://127.0.0.1:${running.port}/?t=wrong`);
			assert.equal(badGet.status, 403);

			// 2. Valid boot token -> 200 HTML from RAM with strict CSP
			const okGet = await fetch(running.url);
			assert.equal(okGet.status, 200);
			assert.match(okGet.headers.get("content-security-policy") ?? "", /default-src 'none'/);
			const html = await okGet.text();
			assert.match(html, /IDU-PI Disk Floorplan/);
			const tokenMatch = html.match(/const ACTION_TOKEN = "([a-f0-9]+)"/);
			assert.ok(tokenMatch?.[1], "HTML must embed actionToken");
			const actionToken = tokenMatch![1];

			// Verify zero .html files were written to iduHome
			const ecoDir = join(home, "ecosystem");
			if (existsSync(ecoDir)) {
				const htmlFiles = readdirSync(ecoDir).filter((f) => f.endsWith(".html"));
				assert.equal(htmlFiles.length, 0, "Floorplan must never write .html files to disk");
			}

			// 3. Cross-origin POST -> 403
			const crossOrigin = await fetch(`http://127.0.0.1:${running.port}/decide`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: "http://evil.example",
					"X-Idu-Action-Token": actionToken,
				},
				body: JSON.stringify({ decisions: [{ nodeId: "node-demo-1", action: "keep" }] }),
			});
			assert.equal(crossOrigin.status, 403);

			// 4. Missing actionToken -> 403
			const noToken = await fetch(`http://127.0.0.1:${running.port}/decide`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ decisions: [{ nodeId: "node-demo-1", action: "keep" }] }),
			});
			assert.equal(noToken.status, 403);

			// 5. Valid POST /decide -> 200, persists exclusion, auto-closes server
			const okPost = await fetch(`http://127.0.0.1:${running.port}/decide`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: `http://127.0.0.1:${running.port}`,
					"X-Idu-Action-Token": actionToken,
				},
				body: JSON.stringify({ decisions: [{ nodeId: "node-demo-1", action: "keep" }] }),
			});
			assert.equal(okPost.status, 200);
			const body = (await okPost.json()) as { ok: boolean; exclusionsAdded: unknown[] };
			assert.equal(body.ok, true);
			assert.equal(body.exclusionsAdded.length, 1);

			const done = await running.done;
			assert.equal(done.reason, "decided");
			assert.equal(loadDiskExclusions({ iduHome: home }).length, 1);
		} finally {
			await running.close();
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("TUI Machine view supports 'd' hotkey for open-disk-map and renders banner cleanly", () => {
	const snapshot: AgentTuiSnapshot = {
		version: "2.3.0",
		iduHome: "/tmp/.idu",
		activeFleet: "default",
		fleetSource: "default",
		availableFleets: ["default"],
		hasLegacyNames: false,
		profilesPath: "/tmp/.idu/profiles.json",
		replaceDefaults: true,
		installedClis: [],
		roles: [{ role: "Todos", count: 0 }],
		agents: [],
		machine: null,
	};

	const agentsState = createTuiState();
	assert.equal(reduceTuiState(agentsState, snapshot, { name: "d", sequence: "d" }).action, "stay");

	const machineState = reduceTuiState(agentsState, snapshot, { name: "m", sequence: "m" }).state;
	assert.equal(machineState.view, "machine");
	const diskOutcome = reduceTuiState(machineState, snapshot, { name: "d", sequence: "d" });
	assert.equal(diskOutcome.action, "open-disk-map");

	const rendered = renderAgentTui(
		snapshot,
		{ ...machineState, diskMapBanner: "abierto en http://127.0.0.1:4242/?t=abc" },
		{ width: 100, height: 30, useColor: false },
	);
	assert.match(rendered, /Floorplan: abierto en http:\/\/127\.0\.0\.1:4242/);
	assert.match(rendered, /d Mapa disco/);
});

test("MCP tool #18 idu_machine_disk_map exports compact JSON payload in export_only mode", async () => {
	const home = makeTempHome("idu-s9-mcp-");
	const prevHome = process.env.IDU_HOME;
	process.env.IDU_HOME = home;
	try {
		const handle = openDiskIndex({ iduHome: home });
		try {
			const now = Date.now();
			upsertScanState(handle.db, {
				sectionPath: home,
				volId: "C:",
				status: "complete",
				scannedAt: new Date(now).toISOString(),
				dirsScanned: 1,
				filesScanned: 1,
				totalBytes: 4096,
				errorMessage: null,
			});
			upsertEntriesBatch(handle.db, [
				{
					volId: "C:",
					path: join(home, "archive.tar"),
					parentPath: home,
					name: "archive.tar",
					entryType: "file",
					sizeBytes: 4096,
					allocBytes: 4096,
					mtimeMs: now - 250 * 24 * 60 * 60 * 1000,
					atimeMs: now - 250 * 24 * 60 * 60 * 1000,
					birthtimeMs: now - 250 * 24 * 60 * 60 * 1000,
					nlink: 1,
					ino: "42",
					lastSeenMs: now,
				},
			]);
		} finally {
			handle.close();
		}

		const res = (await handleMcpMethod("tools/call", {
			name: "idu_machine_disk_map",
			arguments: { focus: "cold", cold_days: 180, export_only: true },
		})) as { isError?: boolean; content: Array<{ text: string }> };

		assert.notEqual(res.isError, true, res.content[0]?.text);
		const parsed = JSON.parse(res.content[0]!.text) as {
			ok: boolean;
			mode: string;
			payload: { nodes: Array<{ label: string }> };
		};
		assert.equal(parsed.ok, true);
		assert.equal(parsed.mode, "export");
		assert.ok(parsed.payload.nodes.some((n) => n.label === "archive.tar"));

		// Canonical 7-tool path: idu_machine_inspect(action: "disk_map") + disk_query
		const canonicalMap = (await handleMcpMethod("tools/call", {
			name: "idu_machine_inspect",
			arguments: { action: "disk_map", focus: "cold", cold_days: 180, export_only: true },
		})) as { isError?: boolean; content: Array<{ text: string }> };
		assert.notEqual(canonicalMap.isError, true, canonicalMap.content[0]?.text);
		const canonicalParsed = JSON.parse(canonicalMap.content[0]!.text) as {
			ok: boolean;
			payload: { nodes: Array<{ label: string }> };
		};
		assert.equal(canonicalParsed.ok, true);
		assert.ok(canonicalParsed.payload.nodes.some((n) => n.label === "archive.tar"));

		const queryRes = (await handleMcpMethod("tools/call", {
			name: "idu_machine_inspect",
			arguments: { action: "disk_query", focus: "cold", cold_days: 180 },
		})) as { isError?: boolean; content: Array<{ text: string }> };
		assert.notEqual(queryRes.isError, true, queryRes.content[0]?.text);
		const queryParsed = JSON.parse(queryRes.content[0]!.text) as {
			ok: boolean;
			coldCandidates: { candidates: Array<{ path: string }> };
		};
		assert.equal(queryParsed.ok, true);
		assert.equal(queryParsed.coldCandidates.candidates.length, 1);
	} finally {
		if (prevHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prevHome;
		rmSync(home, { recursive: true, force: true });
	}
});

test("Windows popup regression guard: every background child_process helper sets windowsHide: true", () => {
	const guardedFiles = [
		"src/process-utils.ts",
		"src/cmdline.ts",
		"src/mcp-handlers.ts",
		"src/quality.ts",
		"src/ecosystem/reap.ts",
		"src/ecosystem/adapters/index.ts",
		"src/ecosystem/startup.ts",
		"src/sdd-guard.ts",
		"src/security-scan.ts",
		"src/video-binaries.ts",
	];
	for (const rel of guardedFiles) {
		const content = readFileSync(rel, "utf8");
		assert.match(content, /windowsHide:\s*true/, `${rel} must set windowsHide: true to avoid Windows console popups`);
	}
	// Specifically verify sampleProcessRssBytes (called every 15s by runner watchdog) hides tasklist.
	const procUtils = readFileSync("src/process-utils.ts", "utf8");
	const tasklistSlice = procUtils.slice(procUtils.indexOf('"tasklist"'), procUtils.indexOf('"tasklist"') + 260);
	assert.match(tasklistSlice, /windowsHide:\s*true/, "tasklist RSS sampling must set windowsHide: true");
});

test("queryToolCaches ignores SDK include/uv headers, queryColdCandidates skips desktop.ini, and Floorplan deduplicates nested heavy dirs", async () => {
	const home = makeTempHome("idu-s9-polish-");
	try {
		const handle = openDiskIndex({ iduHome: home });
		const now = Date.now();
		const oldMs = now - 250 * 24 * 60 * 60 * 1000;
		try {
			upsertEntriesBatch(handle.db, [
				{
					volId: "C:",
					path: "C:\\sdk\\sysroot\\usr\\include\\uv",
					parentPath: "C:\\sdk\\sysroot\\usr\\include",
					name: "uv",
					entryType: "dir",
					sizeBytes: 0,
					allocBytes: 0,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "100",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\sdk\\sysroot\\usr\\include\\uv\\uv.h",
					parentPath: "C:\\sdk\\sysroot\\usr\\include\\uv",
					name: "uv.h",
					entryType: "file",
					sizeBytes: 20_000,
					allocBytes: 20_000,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "101",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\.cache\\uv",
					parentPath: "C:\\Users\\demo\\.cache",
					name: "uv",
					entryType: "dir",
					sizeBytes: 0,
					allocBytes: 0,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "101a",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\.cache\\uv\\archive.whl",
					parentPath: "C:\\Users\\demo\\.cache\\uv",
					name: "archive.whl",
					entryType: "file",
					sizeBytes: 5_000_000,
					allocBytes: 5_000_000,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "102",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\Downloads\\desktop.ini",
					parentPath: "C:\\Users\\demo\\Downloads",
					name: "desktop.ini",
					entryType: "file",
					sizeBytes: 282,
					allocBytes: 282,
					mtimeMs: oldMs,
					atimeMs: oldMs,
					birthtimeMs: oldMs,
					nlink: 1,
					ino: "103",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\Downloads\\bigpack\\sub\\blob.bin",
					parentPath: "C:\\Users\\demo\\Downloads\\bigpack\\sub",
					name: "blob.bin",
					entryType: "file",
					sizeBytes: 100_000_000,
					allocBytes: 100_000_000,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "104",
					lastSeenMs: now,
				},
			]);

			const caches = queryToolCaches(handle.db);
			assert.equal(caches.length, 1);
			assert.equal(caches[0]?.rootPath, "C:\\Users\\demo\\.cache\\uv");

			const cold = queryColdCandidates(handle.db, { olderThanDays: 90, nowMs: now });
			assert.equal(cold.candidates.length, 0, "desktop.ini must not appear in cold candidates");
		} finally {
			handle.close();
		}

		const mapPayload = await buildDiskMapPayload({
			iduHome: home,
			hardware: null,
			focus: "all",
			now: () => now,
		});
		const heavyNodes = mapPayload.nodes.filter((n) => n.category === "heavy-dir");
		// Nested Downloads -> bigpack -> sub must NOT be double-counted as 300 MB; should stay ~100 MB!
		const heavySum = heavyNodes.reduce((sum, n) => sum + n.sizeBytes, 0);
		assert.ok(heavySum <= 110_000_000, `Expected deduplicated heavy sum <= 110 MB, got ${heavySum}`);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("Floorplan v2: classifyContentKind, single-child chain collapse, /children drill-down, and Squarified+3D prism HTML", async () => {
	assert.equal(classifyContentKind("C:\\Downloads\\huawei\\sdk\\llvm", "heavy-dir", true), "sdk-toolchain");
	assert.equal(classifyContentKind("C:\\Downloads\\devecostudio.zip", "cold-dir", false), "installer-archive");
	assert.equal(classifyContentKind("C:\\Users\\a\\.cache\\uv", "tool-cache", true), "tool-cache");
	assert.equal(classifyContentKind("C:\\Users\\a\\Desktop", "duplicated-folder", true), "duplicate");
	assert.equal(classifyContentKind("C:\\repos\\old-app", "cold-repo", true), "git-repo");

	const html = renderFloorplanHtml({ payloadJson: '{"nodes":[],"focus":"all","totalBytes":0}', actionToken: "abc123", idleTimeoutSec: 180 });
	assert.match(html, /function squarifyTreemap/);
	assert.match(html, /rotateX\(-90deg\)/);
	assert.match(html, /rotateY\(90deg\)/);
	assert.match(html, /Math\.log10/);
	assert.match(html, /id="crumbs"/);
	assert.match(html, /id="tooltip"/);

	const home = makeTempHome("idu-s9-drill-");
	try {
		const handle = openDiskIndex({ iduHome: home });
		const now = Date.now();
		try {
			// Build a single-child chain: C:\root -> onlyA -> onlyB -> { branch1, branch2 }
			upsertEntriesBatch(handle.db, [
				{ volId: "C:", path: "C:\\root", parentPath: "C:\\", name: "root", entryType: "dir", sizeBytes: 0, allocBytes: 0, mtimeMs: now, atimeMs: now, birthtimeMs: now, nlink: 1, ino: "1", lastSeenMs: now },
				{ volId: "C:", path: "C:\\root\\onlyA", parentPath: "C:\\root", name: "onlyA", entryType: "dir", sizeBytes: 0, allocBytes: 0, mtimeMs: now, atimeMs: now, birthtimeMs: now, nlink: 1, ino: "2", lastSeenMs: now },
				{ volId: "C:", path: "C:\\root\\onlyA\\onlyB", parentPath: "C:\\root\\onlyA", name: "onlyB", entryType: "dir", sizeBytes: 0, allocBytes: 0, mtimeMs: now, atimeMs: now, birthtimeMs: now, nlink: 1, ino: "3", lastSeenMs: now },
				{ volId: "C:", path: "C:\\root\\onlyA\\onlyB\\sdk", parentPath: "C:\\root\\onlyA\\onlyB", name: "sdk", entryType: "dir", sizeBytes: 0, allocBytes: 0, mtimeMs: now, atimeMs: now, birthtimeMs: now, nlink: 1, ino: "4", lastSeenMs: now },
				{ volId: "C:", path: "C:\\root\\onlyA\\onlyB\\sdk\\big.bin", parentPath: "C:\\root\\onlyA\\onlyB\\sdk", name: "big.bin", entryType: "file", sizeBytes: 80_000_000, allocBytes: 80_000_000, mtimeMs: now, atimeMs: now, birthtimeMs: now, nlink: 1, ino: "5", lastSeenMs: now },
				{ volId: "C:", path: "C:\\root\\onlyA\\onlyB\\setup.exe", parentPath: "C:\\root\\onlyA\\onlyB", name: "setup.exe", entryType: "file", sizeBytes: 20_000_000, allocBytes: 20_000_000, mtimeMs: now, atimeMs: now, birthtimeMs: now, nlink: 1, ino: "6", lastSeenMs: now },
			]);
		} finally {
			handle.close();
		}

		const drilled = queryDirectoryChildren("C:\\root", { iduHome: home, now: () => now });
		assert.deepEqual(drilled.collapsedSegments, ["onlyA", "onlyB"]);
		assert.equal(drilled.resolvedPath, "C:\\root\\onlyA\\onlyB");
		assert.equal(drilled.nodes.length, 2);
		assert.equal(drilled.nodes[0]?.label, "sdk");
		assert.equal(drilled.nodes[0]?.contentKind, "sdk-toolchain");
		assert.equal(drilled.nodes[1]?.label, "setup.exe");
		assert.equal(drilled.nodes[1]?.contentKind, "installer-archive");

		// Test authenticated /children endpoint + deciding on a drilled-down child
		const running = await startDiskMapServer({
			iduHome: home,
			hardware: null,
			focus: "all",
			openBrowser: false,
			idleTimeoutMs: 30_000,
			now: () => now,
		});
		try {
			const page = await fetch(running.url);
			const pageHtml = await page.text();
			const token = pageHtml.match(/const ACTION_TOKEN = "([a-f0-9]+)"/)![1];

			const unauth = await fetch(`http://127.0.0.1:${running.port}/children?path=${encodeURIComponent("C:\\root")}`);
			assert.equal(unauth.status, 403);

			const okChildren = await fetch(
				`http://127.0.0.1:${running.port}/children?path=${encodeURIComponent("C:\\root")}`,
				{ headers: { "X-Idu-Action-Token": token } },
			);
			assert.equal(okChildren.status, 200);
			const childBody = (await okChildren.json()) as {
				collapsedSegments: string[];
				nodes: Array<{ id: string; label: string }>;
			};
			assert.deepEqual(childBody.collapsedSegments, ["onlyA", "onlyB"]);
			const sdkId = childBody.nodes.find((n) => n.label === "sdk")!.id;

			// Submit keep decision on the drilled-down child node
			const decide = await fetch(`http://127.0.0.1:${running.port}/decide`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: `http://127.0.0.1:${running.port}`,
					"X-Idu-Action-Token": token,
				},
				body: JSON.stringify({ decisions: [{ nodeId: sdkId, action: "keep" }] }),
			});
			assert.equal(decide.status, 200);
			const decideJson = (await decide.json()) as { exclusionsAdded: Array<{ path: string }> };
			assert.equal(decideJson.exclusionsAdded.length, 1);
			assert.equal(decideJson.exclusionsAdded[0]?.path, "C:\\root\\onlyA\\onlyB\\sdk");
		} finally {
			await running.close();
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("getDefaultSystemSkipDirs anchors OS folders to volume roots without affecting user subdirs", () => {
	assert.equal(isVolumeRootPath("C:\\", "win32"), true);
	assert.equal(isVolumeRootPath("d:", "win32"), true);
	assert.equal(isVolumeRootPath("C:\\Users\\demo", "win32"), false);
	assert.equal(isVolumeRootPath("/", "linux"), true);
	assert.equal(isVolumeRootPath("/home/demo", "linux"), false);

	const winSkips = getDefaultSystemSkipDirs("C:\\", "win32");
	assert.ok(winSkips.includes("C:\\Windows"));
	assert.ok(winSkips.includes("C:\\System Volume Information"));
	assert.ok(winSkips.includes("C:\\$RECYCLE.BIN"));
	// Never bare "Windows" so project folders like src/windows are preserved.
	assert.ok(!winSkips.includes("Windows"));
	assert.deepEqual(getDefaultSystemSkipDirs("C:\\Users\\demo", "win32"), []);

	const linuxSkips = getDefaultSystemSkipDirs("/", "linux");
	assert.ok(linuxSkips.includes("/proc"));
	assert.ok(linuxSkips.includes("/sys"));
});

test("Floorplan multi-volume payload, GET /payload filter, and allowlisted POST /scan security", async () => {
	const home = makeTempHome("idu-s9-multivol-");
	const now = Date.now();
	const hardware: HardwareProfile = {
		schemaVersion: 1,
		capturedAt: new Date(now).toISOString(),
		platform: "win32",
		arch: "x64",
		bootId: "test-boot",
		cpu: {
			vendor: "amd",
			model: "Test CPU",
			physicalCores: 6,
			logicalCores: 12,
			temperatureC: null,
			temperatureReason: null,
		},
		memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 8 * 1024 ** 3, usedPercent: 50 },
		gpus: [],
		volumes: [
			{
				id: "C:",
				mount: "C:\\",
				label: "System",
				filesystem: "NTFS",
				totalBytes: 500 * 1024 ** 3,
				freeBytes: 80 * 1024 ** 3,
				isSystem: true,
				isRemovable: false,
				isNetwork: false,
				mediaType: "nvme",
				mediaTypeReason: null,
				busType: "NVMe",
			},
			{
				id: "D:",
				mount: "D:\\",
				label: "Projects",
				filesystem: "NTFS",
				totalBytes: 500 * 1024 ** 3,
				freeBytes: 300 * 1024 ** 3,
				isSystem: false,
				isRemovable: false,
				isNetwork: false,
				mediaType: "ssd",
				mediaTypeReason: null,
				busType: "SATA",
			},
			{
				id: "G:",
				mount: "G:\\",
				label: "ColdVault",
				filesystem: "NTFS",
				totalBytes: 2000 * 1024 ** 3,
				freeBytes: 1500 * 1024 ** 3,
				isSystem: false,
				isRemovable: true,
				isNetwork: false,
				mediaType: null,
				mediaTypeReason: "unspecified_usb_enclosure",
				busType: "USB",
			},
		],
		volumeRoles: { primaryOs: "C:", fastScratch: "D:", coldVault: "G:" },
		thresholds: {
			ramAlertFraction: 0.9,
			ramSustainedMs: 120000,
			diskAlertFreeFraction: 0.15,
			diskAlertMinFreeBytes: 40 * 1024 ** 3,
			gpuTempAlertC: 85,
		},
	};

	try {
		const handle = openDiskIndex({ iduHome: home });
		try {
			// C: is partially indexed (Downloads only), D: is completely indexed (root), G: is unindexed.
			upsertEntriesBatch(handle.db, [
				{
					volId: "C:",
					path: "C:\\Users\\demo\\Downloads",
					parentPath: "C:\\Users\\demo",
					name: "Downloads",
					entryType: "dir",
					sizeBytes: 0,
					allocBytes: 0,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "1",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\Downloads\\setup.exe",
					parentPath: "C:\\Users\\demo\\Downloads",
					name: "setup.exe",
					entryType: "file",
					sizeBytes: 100_000_000,
					allocBytes: 100_000_000,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "2",
					lastSeenMs: now,
				},
				{
					volId: "D:",
					path: "D:\\Work",
					parentPath: "D:\\",
					name: "Work",
					entryType: "dir",
					sizeBytes: 0,
					allocBytes: 0,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "3",
					lastSeenMs: now,
				},
				{
					volId: "D:",
					path: "D:\\Work\\bundle.zip",
					parentPath: "D:\\Work",
					name: "bundle.zip",
					entryType: "file",
					sizeBytes: 250_000_000,
					allocBytes: 250_000_000,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "4",
					lastSeenMs: now,
				},
			]);
			upsertScanState(handle.db, {
				sectionPath: "C:\\Users\\demo\\Downloads",
				volId: "C:",
				status: "complete",
				scannedAt: new Date(now).toISOString(),
				dirsScanned: 1,
				filesScanned: 1,
				totalBytes: 100_000_000,
				errorMessage: null,
			});
			upsertScanState(handle.db, {
				sectionPath: "D:\\",
				volId: "D:",
				status: "complete",
				scannedAt: new Date(now).toISOString(),
				dirsScanned: 1,
				filesScanned: 1,
				totalBytes: 250_000_000,
				errorMessage: null,
			});
		} finally {
			handle.close();
		}

		// Drive-root drill-down works on Windows root "D:\" and collapses single-child "Work"
		const dRootChildren = queryDirectoryChildren("D:\\", {
			iduHome: home,
			primaryOsVolId: "C:",
			platform: "win32",
			now: () => now,
		});
		assert.deepEqual(dRootChildren.collapsedSegments, ["Work"]);
		assert.equal(dRootChildren.nodes.length, 1);
		assert.equal(dRootChildren.nodes[0]?.label, "bundle.zip");

		const allPayload = await buildDiskMapPayload({
			iduHome: home,
			focus: "all",
			hardware,
			platform: "win32",
			now: () => now,
		});
		assert.equal(allPayload.volumes.length, 3);
		assert.equal(allPayload.machineTotals.volumeCount, 3);
		assert.equal(allPayload.machineTotals.indexedVolumeCount, 2);
		const volC = allPayload.volumes.find((v) => v.id === "C:")!;
		const volD = allPayload.volumes.find((v) => v.id === "D:")!;
		const volG = allPayload.volumes.find((v) => v.id === "G:")!;
		assert.equal(volC.role, "primary_os");
		assert.equal(volC.scanStatus, "partial");
		assert.equal(volD.role, "fast_scratch");
		assert.equal(volD.scanStatus, "complete");
		assert.equal(volG.role, "cold_vault");
		assert.equal(volG.scanStatus, "unindexed");

		const scannedVolumes: string[] = [];
		const running = await startDiskMapServer({
			iduHome: home,
			focus: "all",
			hardware,
			platform: "win32",
			openBrowser: false,
			idleTimeoutMs: 15_000,
			now: () => now,
			scanVolumeFn: async (vol, _signal, onProgress) => {
				scannedVolumes.push(vol.id);
				onProgress({ dirsScanned: 2, filesScanned: 5, totalBytes: 1024, currentPath: vol.mount });
				return {
					sectionPath: vol.mount,
					volId: vol.id,
					status: "complete",
					dirsScanned: 2,
					filesScanned: 5,
					totalBytes: 1024,
				};
			},
		});
		try {
			const html = await (await fetch(running.url)).text();
			assert.ok(html.includes('id="volbar"'));
			assert.ok(html.includes('fetch("/payload?"'));
			assert.ok(html.includes('fetch("/scan"'));
			const token = html.match(/const ACTION_TOKEN = "([a-f0-9]+)"/)![1];

			// GET /payload?vol=D: filters strictly to D:
			const unauthPayload = await fetch(`http://127.0.0.1:${running.port}/payload?vol=D:`);
			assert.equal(unauthPayload.status, 403);
			const dPayloadRes = await fetch(`http://127.0.0.1:${running.port}/payload?vol=D:&focus=all`, {
				headers: { "X-Idu-Action-Token": token },
			});
			assert.equal(dPayloadRes.status, 200);
			const dPayload = (await dPayloadRes.json()) as {
				volId: string | null;
				nodes: Array<{ volId: string; label: string }>;
			};
			assert.equal(dPayload.volId, "D:");
			assert.ok(dPayload.nodes.length >= 1);
			assert.ok(dPayload.nodes.every((n) => n.volId === "D:"));

			// POST /scan security checks: cross-origin rejected, unlisted volume rejected
			const badOrigin = await fetch(`http://127.0.0.1:${running.port}/scan`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: "https://evil.example",
					"X-Idu-Action-Token": token,
				},
				body: JSON.stringify({ volId: "G:" }),
			});
			assert.equal(badOrigin.status, 403);

			const badVol = await fetch(`http://127.0.0.1:${running.port}/scan`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: `http://127.0.0.1:${running.port}`,
					"X-Idu-Action-Token": token,
				},
				body: JSON.stringify({ volId: "Z:" }),
			});
			assert.equal(badVol.status, 400);

			// Valid POST /scan for unindexed volume G:
			const okScan = await fetch(`http://127.0.0.1:${running.port}/scan`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: `http://127.0.0.1:${running.port}`,
					"X-Idu-Action-Token": token,
				},
				body: JSON.stringify({ volId: "G:" }),
			});
			assert.equal(okScan.status, 202);

			// Poll /scan-status until done
			for (let i = 0; i < 20; i++) {
				const stRes = await fetch(`http://127.0.0.1:${running.port}/scan-status`, {
					headers: { "X-Idu-Action-Token": token },
				});
				assert.equal(stRes.status, 200);
				const st = (await stRes.json()) as { scanning: boolean; completed: string[] };
				if (!st.scanning) {
					assert.deepEqual(st.completed, ["G:"]);
					break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			assert.deepEqual(scannedVolumes, ["G:"]);
		} finally {
			await running.close();
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("materialized dir_rollups & volume_stats serve O(1) lookups, queryToolCaches matches roots only, and queryColdCandidates honors limit", () => {
	const home = makeTempHome("idu-s9-rollups-");
	const now = Date.now();
	const oldMs = now - 240 * 24 * 60 * 60 * 1000;
	try {
		const handle = openDiskIndex({ iduHome: home });
		try {
			upsertEntriesBatch(handle.db, [
				{
					volId: "C:",
					path: "C:\\Users\\demo\\.npm",
					parentPath: "C:\\Users\\demo",
					name: ".npm",
					entryType: "dir",
					sizeBytes: 0,
					allocBytes: 0,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "10",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\.npm\\_cacache",
					parentPath: "C:\\Users\\demo\\.npm",
					name: "_cacache",
					entryType: "dir",
					sizeBytes: 0,
					allocBytes: 0,
					mtimeMs: now,
					atimeMs: now,
					birthtimeMs: now,
					nlink: 1,
					ino: "11",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\.npm\\_cacache\\blob.bin",
					parentPath: "C:\\Users\\demo\\.npm\\_cacache",
					name: "blob.bin",
					entryType: "file",
					sizeBytes: 8_000_000,
					allocBytes: 8_000_000,
					mtimeMs: oldMs,
					atimeMs: oldMs,
					birthtimeMs: oldMs,
					nlink: 1,
					ino: "12",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\old1.iso",
					parentPath: "C:\\Users\\demo",
					name: "old1.iso",
					entryType: "file",
					sizeBytes: 20_000_000,
					allocBytes: 20_000_000,
					mtimeMs: oldMs,
					atimeMs: oldMs,
					birthtimeMs: oldMs,
					nlink: 1,
					ino: "13",
					lastSeenMs: now,
				},
				{
					volId: "C:",
					path: "C:\\Users\\demo\\old2.iso",
					parentPath: "C:\\Users\\demo",
					name: "old2.iso",
					entryType: "file",
					sizeBytes: 15_000_000,
					allocBytes: 15_000_000,
					mtimeMs: oldMs,
					atimeMs: oldMs,
					birthtimeMs: oldMs,
					nlink: 1,
					ino: "14",
					lastSeenMs: now,
				},
			]);

			assert.equal(ensureDirRollups(handle.db), true);
			assert.equal(ensureDirRollups(handle.db), false);

			const npmRollup = lookupDirRollup(handle.db, "C:\\Users\\demo\\.npm");
			assert.ok(npmRollup);
			assert.equal(npmRollup.sizeBytes, 8_000_000);
			assert.equal(npmRollup.childCount, 1);

			const vols = getVolumeStats(handle.db);
			assert.equal(vols.length, 1);
			assert.equal(vols[0]?.indexedBytes, 43_000_000);
			assert.equal(vols[0]?.indexedFiles, 3);
			assert.equal(vols[0]?.indexedDirs, 2);

			// Only the .npm cache root is returned, never nested _cacache subdirs
			const caches = queryToolCaches(handle.db);
			assert.equal(caches.length, 1);
			assert.equal(caches[0]?.rootPath, "C:\\Users\\demo\\.npm");

			// Cold candidates honor limit cleanly
			const limited = queryColdCandidates(handle.db, { olderThanDays: 180, minBytes: 1, nowMs: now, limit: 2 });
			assert.equal(limited.candidates.length, 2);
			assert.equal(limited.candidates[0]?.sizeBytes, 20_000_000);
		} finally {
			handle.close();
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

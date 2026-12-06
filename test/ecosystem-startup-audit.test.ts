import test from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
	auditStartupEntries,
	collectHostStartupEntries,
	disableStartupEntry,
	getRollbackPath,
	parseDarwinStartupData,
	parseLinuxStartupData,
	parseWindowsStartupJson,
	restoreStartupEntry,
	type RunningProcess,
	type StartupEntry,
	type StartupExecutor,
} from "../src/ecosystem/startup.js";

const MiB = 1024 * 1024;

function makeHome(): string {
	const home = mkdtempSync(join(tmpdir(), "idu-startup-"));
	mkdirSync(join(home, "ecosystem"), { recursive: true });
	return home;
}

interface FakeExecutor {
	executor: StartupExecutor;
	calls: Array<{ kind: string; args: unknown[] }>;
}

function makeFakeExecutor(
	onRun?: (command: string, args: string[]) => Promise<{ code: number }>,
): FakeExecutor {
	const calls: Array<{ kind: string; args: unknown[] }> = [];
	const executor: StartupExecutor = {
		async run(command, args) {
			calls.push({ kind: "run", args: [command, args] });
			return onRun ? await onRun(command, args) : { code: 0 };
		},
		async moveFile(from, to) {
			calls.push({ kind: "move", args: [from, to] });
			mkdirSync(dirname(to), { recursive: true });
			renameSync(from, to);
		},
		async writeFile(path, data) {
			calls.push({ kind: "write", args: [path, data] });
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, data, "utf8");
		},
		async removeFile(path) {
			calls.push({ kind: "remove", args: [path] });
			if (existsSync(path)) rmSync(path, { force: true });
		},
	};
	return { executor, calls };
}

function mkEntry(partial: Partial<StartupEntry> & Pick<StartupEntry, "source" | "scope">): StartupEntry {
	return {
		id: partial.id ?? `se_${partial.source}_${Math.random().toString(16).slice(2, 8)}`,
		name: partial.name ?? "app",
		command: partial.command ?? "",
		exePath: partial.exePath ?? "",
		source: partial.source,
		scope: partial.scope,
		enabled: partial.enabled ?? true,
		publisher: partial.publisher,
		isOsComponent: partial.isOsComponent ?? false,
		isSharedRuntime: partial.isSharedRuntime ?? false,
		reversible: partial.reversible ?? partial.scope === "user",
		rawRef: partial.rawRef ?? "ref",
	};
}

function hkcuBloatEntry(): StartupEntry {
	return mkEntry({
		id: "se_hkcu_bloat",
		source: "win-run-hkcu",
		scope: "user",
		name: "BloatApp",
		command: '"C:\\Users\\x\\AppData\\Local\\Bloat\\bloat.exe" --background',
		exePath: "C:\\Users\\x\\AppData\\Local\\Bloat\\bloat.exe",
		rawRef: "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\BloatApp",
	});
}

// --- Windows parser fixture -------------------------------------------------

test("parseWindowsStartupJson maps Run keys, Startup folder, scheduled tasks and services", () => {
	const json = JSON.stringify({
		hkcuRun: [
			{
				name: "BloatApp",
				command: '"C:\\Users\\x\\AppData\\Local\\Bloat\\bloat.exe" --background',
			},
			{
				name: "WindowsSecurityHealth",
				command: "C:\\Windows\\System32\\SecurityHealthSystray.exe",
			},
			{
				name: "Edge WebView2",
				command:
					'"C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\msedgewebview2.exe" --embedded',
			},
		],
		hklmRun: [
			{ name: "VendorAgent", command: '"C:\\Program Files\\Vendor\\agent.exe" /start' },
		],
		startupFolder: [
			{
				name: "Spotify.lnk",
				path: "C:\\Users\\x\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\Spotify.lnk",
				command: "C:\\Users\\x\\AppData\\Roaming\\Spotify\\Spotify.exe",
			},
		],
		scheduledTasks: [
			{
				taskName: "BloatUpdater",
				taskPath: "\\Custom\\BloatUpdater",
				command: '"C:\\Bloat\\updater.exe" /tick',
				isMicrosoft: false,
			},
			{
				taskName: "UpdateOrchestrator",
				taskPath: "\\Microsoft\\Windows\\UpdateOrchestrator\\Schedule Scan",
				isMicrosoft: true,
			},
		],
		services: [
			{
				name: "VendorSvc",
				displayName: "Vendor Service",
				command: '"C:\\Program Files\\Vendor\\svc.exe"',
				publisher: "Vendor Inc",
			},
			{
				name: "WinDefend",
				displayName: "Microsoft Defender Antivirus Service",
				command: "C:\\Windows\\System32\\svchost.exe",
				publisher: "Microsoft Corporation",
			},
		],
	});

	const entries = parseWindowsStartupJson(json);
	const byName = (name: string) => entries.find((entry) => entry.name === name);

	const bloat = byName("BloatApp");
	assert.ok(bloat);
	assert.equal(bloat.source, "win-run-hkcu");
	assert.equal(bloat.scope, "user");
	assert.equal(bloat.exePath, "C:\\Users\\x\\AppData\\Local\\Bloat\\bloat.exe");
	assert.equal(bloat.isOsComponent, false);

	const securityHealth = byName("WindowsSecurityHealth");
	assert.ok(securityHealth);
	assert.equal(securityHealth.isOsComponent, true);

	const webview = byName("Edge WebView2");
	assert.ok(webview);
	assert.equal(webview.isSharedRuntime, true);

	const vendorRun = byName("VendorAgent");
	assert.ok(vendorRun);
	assert.equal(vendorRun.source, "win-run-hklm");
	assert.equal(vendorRun.scope, "machine");

	const spotify = byName("Spotify");
	assert.ok(spotify);
	assert.equal(spotify.source, "win-startup-folder");
	assert.equal(spotify.scope, "user");
	assert.equal(spotify.rawRef.endsWith("Spotify.lnk"), true);

	const task = byName("BloatUpdater");
	assert.ok(task);
	assert.equal(task.source, "win-scheduled-task");
	assert.equal(task.scope, "user");

	// Microsoft scheduled tasks and Microsoft services are OS core, not third-party.
	assert.equal(byName("UpdateOrchestrator"), undefined);
	assert.equal(byName("WinDefend"), undefined);

	const service = byName("Vendor Service");
	assert.ok(service);
	assert.equal(service.source, "win-service");
	assert.equal(service.scope, "machine");
});

// --- macOS parser fixture ---------------------------------------------------

test("parseDarwinStartupData maps LaunchAgents and login items", () => {
	const entries = parseDarwinStartupData({
		launchAgents: [
			{
				label: "com.bloat.agent",
				program: "/Applications/Bloat.app/Contents/MacOS/bloat",
				programArguments: ["/Applications/Bloat.app/Contents/MacOS/bloat", "--background"],
				disabled: false,
			},
			{
				label: "com.bloat.disabled",
				program: "/Applications/Bloat.app/Contents/MacOS/bloat2",
				disabled: true,
			},
		],
		loginItems: [{ name: "Bloat Login", path: "/Applications/Bloat.app", hidden: false }],
	});

	const agent = entries.find((entry) => entry.name === "com.bloat.agent");
	assert.ok(agent);
	assert.equal(agent.source, "macos-launch-agent");
	assert.equal(agent.scope, "user");
	assert.equal(agent.enabled, true);
	assert.equal(agent.exePath, "/Applications/Bloat.app/Contents/MacOS/bloat");

	const disabled = entries.find((entry) => entry.name === "com.bloat.disabled");
	assert.ok(disabled);
	assert.equal(disabled.enabled, false);

	const login = entries.find((entry) => entry.name === "Bloat Login");
	assert.ok(login);
	assert.equal(login.source, "macos-login-item");
	assert.equal(login.scope, "user");
});

// --- Linux parser fixture ---------------------------------------------------

test("parseLinuxStartupData maps systemd user units and XDG autostart files", () => {
	const entries = parseLinuxStartupData({
		systemdUserUnits: [
			{
				unit: "bloat-agent.service",
				execStart: "/usr/local/bin/bloat-agent --background",
				enabled: true,
			},
		],
		xdgDesktopFiles: [
			{
				name: "Bloat",
				path: "/home/x/.config/autostart/bloat.desktop",
				exec: "/usr/bin/bloat --hidden",
				hidden: false,
			},
			{
				name: "Bloat Hidden",
				path: "/home/x/.config/autostart/bloat-hidden.desktop",
				exec: "/usr/bin/bloat2 --hidden",
				hidden: true,
			},
		],
	});

	const unit = entries.find((entry) => entry.name === "bloat-agent.service");
	assert.ok(unit);
	assert.equal(unit.source, "linux-systemd-user");
	assert.equal(unit.scope, "user");
	assert.equal(unit.enabled, true);
	assert.equal(unit.exePath, "/usr/local/bin/bloat-agent");

	const desktop = entries.find((entry) => entry.name === "Bloat");
	assert.ok(desktop);
	assert.equal(desktop.source, "linux-xdg-autostart");
	assert.equal(desktop.enabled, true);

	const hidden = entries.find((entry) => entry.name === "Bloat Hidden");
	assert.ok(hidden);
	assert.equal(hidden.enabled, false);
});

// --- Behavior-based audit ---------------------------------------------------

test("audit excludes OS/shared runtime, marks machine scope, and flags background RAM savers", () => {
	const entries: StartupEntry[] = [
		mkEntry({
			id: "se_os",
			source: "win-run-hkcu",
			scope: "user",
			name: "WindowsSecurityHealth",
			exePath: "C:\\Windows\\System32\\SecurityHealthSystray.exe",
			isOsComponent: true,
		}),
		mkEntry({
			id: "se_webview",
			source: "win-run-hkcu",
			scope: "user",
			name: "Edge WebView2",
			exePath: "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\msedgewebview2.exe",
			isSharedRuntime: true,
		}),
		mkEntry({
			id: "se_machine",
			source: "win-run-hklm",
			scope: "machine",
			name: "VendorAgent",
			exePath: "C:\\Program Files\\Vendor\\agent.exe",
		}),
		mkEntry({
			id: "se_bloat",
			source: "win-run-hkcu",
			scope: "user",
			name: "BloatApp",
			exePath: "C:\\Users\\x\\AppData\\Local\\Bloat\\bloat.exe",
		}),
		mkEntry({
			id: "se_spotify",
			source: "win-run-hkcu",
			scope: "user",
			name: "Spotify",
			exePath: "C:\\Users\\x\\AppData\\Roaming\\Spotify\\Spotify.exe",
		}),
		mkEntry({
			id: "se_disabled",
			source: "win-run-hkcu",
			scope: "user",
			name: "DisabledApp",
			exePath: "C:\\x\\disabled.exe",
			enabled: false,
		}),
	];

	const running: RunningProcess[] = [
		{
			pid: 100,
			exePath: "C:\\Users\\x\\AppData\\Local\\Bloat\\bloat.exe",
			hasVisibleWindow: false,
			workingSetBytes: 150 * MiB,
		},
		{
			pid: 200,
			exePath: "C:\\Users\\x\\AppData\\Roaming\\Spotify\\Spotify.exe",
			hasVisibleWindow: true,
			workingSetBytes: 300 * MiB,
		},
	];

	const items = auditStartupEntries(entries, running);
	const item = (id: string) => items.find((candidate) => candidate.entry.id === id);

	assert.equal(item("se_os")?.recommendation, "keep-os");
	assert.equal(item("se_webview")?.recommendation, "keep-shared-runtime");
	assert.equal(item("se_machine")?.recommendation, "proposal-only-machine-scope");
	assert.equal(item("se_disabled")?.recommendation, "inactive");

	const bloat = item("se_bloat");
	assert.ok(bloat);
	assert.equal(bloat.recommendation, "candidate");
	assert.deepEqual(bloat.runningPids, [100]);
	assert.equal(bloat.hasVisibleWindow, false);
	assert.equal(bloat.estimatedRamBytes, 150 * MiB);
	assert.match(bloat.reason, /reclaim/i);

	const spotify = item("se_spotify");
	assert.ok(spotify);
	assert.equal(spotify.recommendation, "inactive");
	assert.equal(spotify.hasVisibleWindow, true);
});

// --- Disable refusals -------------------------------------------------------

test("disable refuses OS, shared-runtime, and machine-scope entries", async () => {
	const home = makeHome();
	const cases: Array<{ entry: StartupEntry; reasonPart: string }> = [
		{
			entry: mkEntry({
				source: "win-run-hkcu",
				scope: "user",
				name: "WindowsCore",
				isOsComponent: true,
			}),
			reasonPart: "os",
		},
		{
			entry: mkEntry({
				source: "win-run-hkcu",
				scope: "user",
				name: "Edge WebView2",
				isSharedRuntime: true,
			}),
			reasonPart: "shared",
		},
		{
			entry: mkEntry({ source: "win-run-hklm", scope: "machine", name: "VendorAgent" }),
			reasonPart: "machine",
		},
	];

	for (const { entry, reasonPart } of cases) {
		const { executor, calls } = makeFakeExecutor();
		const result = await disableStartupEntry(entry, {
			iduHome: home,
			executor,
			recordLedger: false,
		});
		assert.equal(result.ok, false);
		assert.match(result.reason ?? "", new RegExp(reasonPart, "i"));
		assert.equal(calls.length, 0);
		assert.equal(existsSync(getRollbackPath(home)), false);
	}
});

// --- Rollback ordering + byte-for-byte restore ------------------------------

test("disable writes rollback.json BEFORE the executor runs", async () => {
	const home = makeHome();
	const entry = hkcuBloatEntry();
	const rollbackPath = getRollbackPath(home);

	let rollbackExistedDuringRun = false;
	let recordExistedDuringRun = false;
	const { executor } = makeFakeExecutor(async () => {
		// The OS side effect must only happen after the prior state is durable.
		rollbackExistedDuringRun = existsSync(rollbackPath);
		if (rollbackExistedDuringRun) {
			const data = JSON.parse(readFileSync(rollbackPath, "utf8")) as {
				records: Array<{ entryId: string }>;
			};
			recordExistedDuringRun = data.records.some((rec) => rec.entryId === entry.id);
		}
		return { code: 0 };
	});

	const result = await disableStartupEntry(entry, {
		iduHome: home,
		executor,
		recordLedger: false,
	});

	assert.equal(result.ok, true);
	assert.equal(rollbackExistedDuringRun, true);
	assert.equal(recordExistedDuringRun, true);

	const file = JSON.parse(readFileSync(rollbackPath, "utf8")) as {
		records: Array<{
			entryId: string;
			source: string;
			scope: string;
			platform: string;
			recordedAt: string;
			priorState: Record<string, unknown>;
			restoredAt?: string;
		}>;
	};
	const record = file.records.find((rec) => rec.entryId === entry.id);
	assert.ok(record);
	assert.equal(record.scope, "user");
	assert.equal(record.platform, "win32");
	assert.equal(record.priorState.command, entry.command);
	assert.equal(typeof record.recordedAt, "string");
	assert.equal(record.restoredAt, undefined);
});

test("restore('all') restores the exact payload byte-for-byte and marks restoredAt", async () => {
	const home = makeHome();
	const entry = hkcuBloatEntry();

	const disable = makeFakeExecutor();
	const disableResult = await disableStartupEntry(entry, {
		iduHome: home,
		executor: disable.executor,
		recordLedger: false,
	});
	assert.equal(disableResult.ok, true);
	assert.equal(disable.calls.some((call) => call.kind === "run"), true);

	let restoredPayload: string | null = null;
	const restore = makeFakeExecutor(async (_command, args) => {
		const joined = args.join(" ");
		const match = joined.match(/-Value\s+'((?:[^']|'')*)'/);
		if (match) restoredPayload = match[1].replace(/''/g, "'");
		return { code: 0 };
	});

	const result = await restoreStartupEntry("all", {
		iduHome: home,
		executor: restore.executor,
		recordLedger: false,
	});

	assert.equal(result.ok, true);
	assert.equal(result.restored, 1);
	// Byte-for-byte: the restored registry payload equals the original command.
	assert.equal(restoredPayload, entry.command);

	const file = JSON.parse(readFileSync(getRollbackPath(home), "utf8")) as {
		records: Array<{ entryId: string; restoredAt?: string }>;
	};
	const record = file.records.find((rec) => rec.entryId === entry.id);
	assert.ok(record);
	assert.equal(typeof record.restoredAt, "string");
});

test("startup-folder disable moves the shortcut and restore returns identical bytes", async () => {
	const home = makeHome();
	const startupDir = join(home, "startup");
	mkdirSync(startupDir, { recursive: true });
	const shortcutPath = join(startupDir, "Bloat.lnk");
	const bytes = "SHORTCUT-BYTES-\u0001\u0002";
	writeFileSync(shortcutPath, bytes, "utf8");

	const entry = mkEntry({
		id: "se_folder_bloat",
		source: "win-startup-folder",
		scope: "user",
		name: "Bloat",
		command: "C:\\Bloat\\bloat.exe",
		exePath: "C:\\Bloat\\bloat.exe",
		rawRef: shortcutPath,
	});

	const { executor } = makeFakeExecutor();
	const disableResult = await disableStartupEntry(entry, {
		iduHome: home,
		executor,
		recordLedger: false,
	});
	assert.equal(disableResult.ok, true);
	assert.equal(existsSync(shortcutPath), false);

	const disabledDir = join(home, "ecosystem", "disabled-startup");
	assert.equal(readdirSync(disabledDir).length, 1);

	const restoreResult = await restoreStartupEntry("all", {
		iduHome: home,
		executor,
		recordLedger: false,
	});
	assert.equal(restoreResult.ok, true);
	assert.equal(restoreResult.restored, 1);
	assert.equal(readFileSync(shortcutPath, "utf8"), bytes);
});

test("concurrent disables preserve both rollback records under one lock", async () => {
	const home = makeHome();
	const first = hkcuBloatEntry();
	const second = mkEntry({
		id: "se_hkcu_bloat_2",
		source: "win-run-hkcu",
		scope: "user",
		name: "BloatApp2",
		command: '"C:\\Users\\x\\AppData\\Local\\Bloat\\bloat2.exe" --background',
		exePath: "C:\\Users\\x\\AppData\\Local\\Bloat\\bloat2.exe",
		rawRef: "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\BloatApp2",
	});

	const [firstResult, secondResult] = await Promise.all([
		disableStartupEntry(first, {
			iduHome: home,
			executor: makeFakeExecutor().executor,
			recordLedger: false,
		}),
		disableStartupEntry(second, {
			iduHome: home,
			executor: makeFakeExecutor().executor,
			recordLedger: false,
		}),
	]);

	assert.equal(firstResult.ok, true);
	assert.equal(secondResult.ok, true);
	const file = JSON.parse(readFileSync(getRollbackPath(home), "utf8")) as {
		records: Array<{ entryId: string }>;
	};
	assert.equal(file.records.length, 2);
	const entryIds = new Set(file.records.map((record) => record.entryId));
	assert.ok(entryIds.has(first.id));
	assert.ok(entryIds.has(second.id));
	assert.equal(
		existsSync(`${getRollbackPath(home)}.lock`),
		false,
		"the rollback lock must be released",
	);
});

test("a failing concurrent disable never erases another session's rollback record", async () => {
	const home = makeHome();
	const keeper = hkcuBloatEntry();
	const failing = mkEntry({
		id: "se_hkcu_bloat_failing",
		source: "win-run-hkcu",
		scope: "user",
		name: "FailApp",
		command: '"C:\\Users\\x\\AppData\\Local\\Bloat\\fail.exe"',
		exePath: "C:\\Users\\x\\AppData\\Local\\Bloat\\fail.exe",
		rawRef: "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\FailApp",
	});
	const failingExecutor = makeFakeExecutor(async () => {
		throw new Error("executor exploded");
	}).executor;

	const [keptResult, failedResult] = await Promise.all([
		disableStartupEntry(keeper, {
			iduHome: home,
			executor: makeFakeExecutor().executor,
			recordLedger: false,
		}),
		disableStartupEntry(failing, {
			iduHome: home,
			executor: failingExecutor,
			recordLedger: false,
		}),
	]);

	assert.equal(keptResult.ok, true);
	assert.equal(failedResult.ok, false);
	assert.match(failedResult.reason ?? "", /executor-failed/);

	const file = JSON.parse(readFileSync(getRollbackPath(home), "utf8")) as {
		records: Array<{ entryId: string }>;
	};
	assert.equal(file.records.length, 1);
	assert.equal(file.records[0]?.entryId, keeper.id);
	assert.ok(!file.records.some((record) => record.entryId === failing.id));
});

test("scheduled-task wildcards are refused before PowerShell can expand them", async () => {
	const home = makeHome();
	const cases = ["Bloat*", "Bloat?", "\\Custom\\Bloat*Updater"];

	for (const [index, rawRef] of cases.entries()) {
		const entry = mkEntry({
			id: `se_task_wildcard_${index}`,
			source: "win-scheduled-task",
			scope: "user",
			name: "BloatTask",
			rawRef,
		});
		const { executor, calls } = makeFakeExecutor();
		const result = await disableStartupEntry(entry, {
			iduHome: home,
			executor,
			recordLedger: false,
		});
		assert.equal(result.ok, false);
		assert.match(result.reason ?? "", /wildcard/i);
		assert.equal(calls.length, 0);
		assert.equal(existsSync(getRollbackPath(home)), false);
	}

	const rollback = {
		schemaVersion: 1,
		records: [
			{
				rollbackId: "rollback-wildcard",
				entryId: "se_task_wildcard",
				source: "win-scheduled-task",
				scope: "user",
				platform: "win32",
				recordedAt: new Date().toISOString(),
				priorState: { taskName: "Bloat*", command: "C:\\Bloat\\updater.exe" },
			},
		],
	};
	writeFileSync(getRollbackPath(home), JSON.stringify(rollback, null, 2), "utf8");
	const { executor, calls } = makeFakeExecutor();
	const restored = await restoreStartupEntry("all", {
		iduHome: home,
		executor,
		recordLedger: false,
	});
	assert.equal(restored.ok, false);
	assert.equal(restored.restored, 0);
	assert.ok(restored.errors.some((error) => /wildcard/i.test(error)));
	assert.equal(calls.length, 0);
});

// --- Dry run ----------------------------------------------------------------

test("disable in dry-run mode plans the action without writing or executing", async () => {
	const home = makeHome();
	const { executor, calls } = makeFakeExecutor();

	const result = await disableStartupEntry(hkcuBloatEntry(), {
		iduHome: home,
		executor,
		dryRun: true,
		recordLedger: false,
	});

	assert.equal(result.ok, true);
	assert.equal(result.dryRun, true);
	assert.ok((result.plannedActions ?? []).length > 0);
	assert.equal(existsSync(getRollbackPath(home)), false);
	assert.equal(calls.length, 0);
});

// --- Ledger ----------------------------------------------------------------

test("disable and restore record decisions in decisions.jsonl", async () => {
	const home = makeHome();
	const previous = process.env.IDU_HOME;
	process.env.IDU_HOME = home;
	try {
		const entry = hkcuBloatEntry();
		const disable = makeFakeExecutor();
		await disableStartupEntry(entry, {
			iduHome: home,
			executor: disable.executor,
			recordLedger: true,
		});

		const restore = makeFakeExecutor();
		await restoreStartupEntry("all", {
			iduHome: home,
			executor: restore.executor,
			recordLedger: true,
		});

		const ledgerPath = join(home, "decisions.jsonl");
		assert.equal(existsSync(ledgerPath), true);
		const decisions = readFileSync(ledgerPath, "utf8")
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map((line) => JSON.parse(line) as { decision: string; targetId: string });

		assert.ok(decisions.some((d) => d.decision === "disabled_startup_entry"));
		assert.ok(decisions.some((d) => d.decision === "restored_startup_entry"));
		assert.ok(decisions.every((d) => d.targetId === entry.id));
	} finally {
		if (previous === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous;
	}
});

// --- Collector fallback -----------------------------------------------------

test("collectHostStartupEntries falls back to [] when the OS probe fails", async () => {
	const entries = await collectHostStartupEntries({
		platform: "win32",
		execFileImpl: async () => {
			throw new Error("probe unavailable");
		},
	});
	assert.deepEqual(entries, []);
});

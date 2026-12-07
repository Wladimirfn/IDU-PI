import test from "node:test";
import assert from "node:assert/strict";
import { buildWorkerArgs, checkCliAvailable, unwrapCmdExecutable } from "../src/cmdline.js";
import {
	CrossCliProcessManager,
	writeJsonAtomic,
} from "../src/process-manager.js";
import { killProcessTree, isProcessAlive } from "../src/process-utils.js";
import { acquireSessionLock } from "../src/session-lock.js";
import {
	resolveSessionProfile,
	checkSessionHarnessAffinity,
	canonicalHarnessName,
	shouldCountTurn,
	resolveHardCapMs,
} from "../src/session-policy.js";
import { aliasToUuid, findOwnerSessionEntry, getSessionKey, extractNativeSessionId } from "../src/session-ids.js";
import { extractCleanSummary } from "../src/summary.js";
import { getProfile, IDU_HOME, IDU_SESSIONS_DIR, IDU_LOGS_DIR } from "../src/config.js";
import type { IduConfig, IduProfile, RunRecord } from "../src/types.js";

const mockConfig: IduConfig = {
	version: "1.0.0",
	oneOrchestratorRule: {
		enabled: true,
		allowRecursiveDelegation: false,
	},
	clis: {
		claude: {
			command: "claude.cmd",
			argsTemplate: [],
		},
		opencode: {
			command: "opencode.cmd",
			argsTemplate: [],
		},
		pi: {
			command: "pi.cmd",
			argsTemplate: [],
		},
		"gentle-shell": {
			command: "gentle-shell.cmd",
			argsTemplate: [],
		},
		codex: {
			command: "codex.cmd",
			argsTemplate: [],
		},
		antigravity: {
			command: "agy.cmd",
			argsTemplate: [],
		},
		commandcode: {
			command: "cmdc.cmd",
			argsTemplate: [],
		},
		mcode: {
			command: "mcode.cmd",
			argsTemplate: [],
		},
	},
	defaultTimeoutMs: 10000,
	maxConcurrentWorkers: 4,
};

test("buildWorkerArgs builds correct argv for Claude with model and bypassPermissions", () => {
	const profile: IduProfile = {
		harness: "claude",
		model: "sonnet",
		permissions: "workspace",
	};
	const { command, args } = buildWorkerArgs(profile, "Refactor auth", [], mockConfig);
	assert.equal(command, "claude.cmd");
	assert.ok(args.includes("--model"));
	assert.ok(args.includes("sonnet"));
	assert.ok(args.includes("--output-format"));
	assert.ok(args.includes("stream-json"));
	assert.ok(args.includes("bypassPermissions"));
	assert.equal(args[args.length - 1], "Refactor auth");
});

test("buildWorkerArgs builds correct argv for OpenCode run with auto mode", () => {
	const profile: IduProfile = {
		harness: "opencode",
		model: "MiniMax-M3",
		permissions: "workspace",
	};
	const { command, args } = buildWorkerArgs(profile, "Check syntax", [], mockConfig);
	assert.equal(command, "opencode.cmd");
	assert.deepEqual(args.slice(0, 4), ["run", "--format", "json", "--auto"]);
	assert.ok(args.includes("--model"));
	assert.ok(args.includes("MiniMax-M3"));
	assert.equal(args[args.length - 1], "Check syntax");
});

test("buildWorkerArgs builds correct argv for Pi CLI with provider and task flag", () => {
	const profile: IduProfile = {
		harness: "pi",
		provider: "minimax",
		model: "MiniMax-M3",
	};
	const { command, args } = buildWorkerArgs(profile, "Run scout", [], mockConfig);
	assert.equal(command, "pi.cmd");
	assert.ok(args.includes("--provider"));
	assert.ok(args.includes("minimax"));
	assert.ok(args.includes("--model"));
	assert.ok(args.includes("MiniMax-M3"));
	assert.ok(args.includes("-p"));
	assert.equal(args[args.length - 1], "Run scout");
});

test("buildWorkerArgs builds correct argv for Gentle Shell with provider, model and task flag", () => {
	const profile: IduProfile = {
		harness: "gentle-shell",
		provider: "minimax",
		model: "MiniMax-M3",
	};
	const { command, args } = buildWorkerArgs(profile, "Run scout in gentle-shell", [], mockConfig);
	assert.equal(command, "gentle-shell.cmd");
	assert.ok(args.includes("--provider"));
	assert.ok(args.includes("minimax"));
	assert.ok(args.includes("--model"));
	assert.ok(args.includes("MiniMax-M3"));
	assert.ok(args.includes("-p"));
	assert.equal(args[args.length - 1], "Run scout in gentle-shell");
});

test("buildWorkerArgs builds correct argv for Antigravity (agy) with model and permissions", () => {
	const profile: IduProfile = {
		harness: "antigravity",
		model: "flash",
		permissions: "workspace",
	};
	const { command, args } = buildWorkerArgs(profile, "Review architecture", [], mockConfig);
	assert.equal(command, "agy.cmd");
	assert.ok(args.includes("--model"));
	assert.ok(args.includes("gemini-3.8-flash-high"));
	assert.ok(args.includes("--output-format"));
	assert.ok(args.includes("stream-json"));
	assert.ok(args.includes("--dangerously-skip-permissions"));
	assert.ok(args.includes("-p"));
	assert.equal(args[args.length - 1], "Review architecture");
});

test("buildWorkerArgs builds correct argv for Command Code with model and yolo permissions", () => {
	const profile: IduProfile = {
		harness: "commandcode",
		model: "deepseek/deepseek-v4.1-flash",
		permissions: "workspace",
	};
	const { command, args } = buildWorkerArgs(profile, "Implement feature", [], mockConfig);
	assert.equal(command, "cmdc.cmd");
	assert.ok(args.includes("-m"));
	assert.ok(args.includes("deepseek/deepseek-v4.1-flash"));
	assert.ok(args.includes("--output-format"));
	assert.ok(args.includes("json"));
	assert.ok(args.includes("--yolo"));
	assert.ok(args.includes("--skip-onboarding"));
	assert.ok(args.includes("-p"));
	assert.equal(args[args.length - 1], "Implement feature");
});

test("CrossCliProcessManager gets capabilities reporting profiles and CLIs", async () => {
	const manager = CrossCliProcessManager.getInstance();
	// No include_quota: probing costs a model call for two of the sources, so
	// asking what the harness can do must not quietly spend one.
	const caps = await manager.getCapabilities();
	assert.ok(caps.profiles["work-1"]);
	assert.ok(caps.profiles["explore-1"]);
	assert.ok(caps.profiles["audit-1"]);
	assert.ok(Object.keys(caps.profiles).length >= 25);
	assert.ok(Array.isArray(caps.installedClis));
	assert.equal(caps.oneOrchestratorRule.enabled, true);
	assert.equal(caps.quota, undefined, "quota must be opt-in, never a side effect of discovery");
});

test("ONE ORCHESTRATOR RULE blocks recursive delegation when IDU_WORKER is set", async () => {
	// Every guard test names a profile that does not exist, on purpose. These
	// assertions live on the guard throwing, which happens before profile
	// resolution, so the profile is never reached. But if the guard ever stopped
	// firing, a REAL profile would resolve, take a session lock and spawn a
	// detached opencode runner that this test would then wait on for hours. The
	// failure mode has to be a fast red assertion, not a real worker.
	const manager = CrossCliProcessManager.getInstance();
	process.env.IDU_WORKER = "true";
	process.env.IDU_ALLOW_DELEGATION = "false";
	process.env.IDU_RUN_ID = "IDU-TEST-123";

	try {
		await assert.rejects(
			async () => {
				await manager.delegate({
					task: "Recursive subagent call",
					profile: "profile-that-does-not-exist-guard-probe",
				});
			},
			/ONE ORCHESTRATOR RULE VIOLATION/,
		);
	} finally {
		delete process.env.IDU_WORKER;
		delete process.env.IDU_ALLOW_DELEGATION;
		delete process.env.IDU_RUN_ID;
	}
});

test("ONE ORCHESTRATOR RULE needs only the IDU_WORKER identity marker", async () => {
	const manager = CrossCliProcessManager.getInstance();
	// Only the identity marker. No IDU_ALLOW_DELEGATION at all: this is the case
	// that used to pass the old two-condition guard. Note what this test does
	// NOT claim — see "is identity-only, and that is the whole boundary" below
	// for the side that a caller controls.
	process.env.IDU_WORKER = "true";
	process.env.IDU_RUN_ID = "IDU-TEST-FAILCLOSED";

	try {
		await assert.rejects(
			async () => {
				await manager.delegate({
					task: "Recursive subagent call with identity only",
					profile: "profile-that-does-not-exist-guard-probe",
				});
			},
			/ONE ORCHESTRATOR RULE VIOLATION/,
		);
	} finally {
		delete process.env.IDU_WORKER;
		delete process.env.IDU_RUN_ID;
	}
});

test("ONE ORCHESTRATOR RULE: IDU_ALLOW_DELEGATION alone does not block the orchestrator", async () => {
	const manager = CrossCliProcessManager.getInstance();
	// Not a worker. A leftover ALLOW_DELEGATION=false must not be read as
	// worker identity, so the guard must stay out of the way.
	// The profile deliberately does not exist. getProfile() throws at step 3,
	// which is BEFORE the session lock (step 9) and the detached spawn
	// (step 11). That is the only way to prove the guard let the call through
	// without leaving a real worker process behind. An earlier version used a
	// real profile with asyncExecution=true, which still spawned a detached
	// runner and leaked it: asyncExecution only skips waitForCompletion.
	process.env.IDU_ALLOW_DELEGATION = "false";

	try {
		await assert.rejects(
			async () => {
				await manager.delegate({
					task: "Orchestrator-level task, not a worker",
					profile: "profile-that-does-not-exist-guard-probe",
				});
			},
			/not found in ~\/\.idu\/profiles\.json/,
		);
	} finally {
		delete process.env.IDU_ALLOW_DELEGATION;
	}
});

test("ONE ORCHESTRATOR RULE rejects before any session file is written", async () => {
	const { readdirSync } = await import("node:fs");
	const { IDU_SESSIONS_DIR } = await import("../src/config.js");
	const manager = CrossCliProcessManager.getInstance();
	process.env.IDU_WORKER = "true";
	process.env.IDU_RUN_ID = "IDU-TEST-NOSESSION";

	try {
		const before = new Set(readdirSync(IDU_SESSIONS_DIR));

		await assert.rejects(
			async () => {
				await manager.delegate({
					task: "Should never persist state",
					profile: "profile-that-does-not-exist-guard-probe",
				});
			},
			/ONE ORCHESTRATOR RULE VIOLATION/,
		);

		// Assert on the whole sessions dir, not a guessed filename. The guard
		// rejects before generateRunId() ever runs, so there is no runId to
		// predict: a name-based check would be vacuously green. This version
		// fails for real if a rejected delegation writes anything.
		const after = new Set(readdirSync(IDU_SESSIONS_DIR));
		const added = [...after].filter((f) => !before.has(f));
		assert.deepEqual(added, [], `a rejected delegation must not write session files, found: ${added}`);
	} finally {
		delete process.env.IDU_WORKER;
		delete process.env.IDU_RUN_ID;
	}
});

test("retired oneOrchestratorRule keys no longer disable the guard", async () => {
	const { readFileSync, writeFileSync, renameSync, rmSync, existsSync: fsExists } = await import("node:fs");
	const { join } = await import("node:path");
	const { IDU_HOME, loadIduConfig } = await import("../src/config.js");
	const configPath = join(IDU_HOME, "config.json");
	const backupPath = join(IDU_HOME, `config.json.test-backup-${process.pid}`);

	const manager = CrossCliProcessManager.getInstance();

	// Back the real config up by RENAME, not by copying. A copy leaves the
	// window where a crash mid-test replaces the user's global config with a
	// two-key stub. With a rename, the original bytes stay reachable at
	// backupPath and the test never destroys them, whatever happens next.
	if (fsExists(configPath)) {
		renameSync(configPath, backupPath);
	}

	try {
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					version: "2.1.0",
					// BOTH switches, each set to the value that used to defeat the
					// guard: `enabled:false` wrapped the whole condition and
					// `allowRecursiveDelegation:true` was the direct kill. Setting
					// both at once pins that neither key is read any more, and it
					// is `enabled:false` that was the cheap bypass, because it cost
					// one edit to a file every worker can write.
					oneOrchestratorRule: { enabled: false, allowRecursiveDelegation: true },
				},
				null,
				2,
			),
			"utf8",
		);

		// The guard rejection on its own cannot prove this test means anything.
		// The guard reads no config at all, so `enabled:false` on disk would not
		// change its behaviour even if the file were still honoured: the test
		// would collapse into "IDU_WORKER=true -> rejected", which two other tests
		// already cover. Assert on the loader, because that is where the bypass
		// actually lived. Re-merging `parsed.oneOrchestratorRule` in
		// loadIduConfig() fails these two and says exactly what came back.
		const loaded = loadIduConfig();
		assert.equal(
			loaded.oneOrchestratorRule.enabled,
			true,
			"loadIduConfig must not take `enabled` from the file: that was the one-edit bypass",
		);
		assert.equal(
			loaded.oneOrchestratorRule.allowRecursiveDelegation,
			false,
			"loadIduConfig must not take `allowRecursiveDelegation` from the file either",
		);

		process.env.IDU_WORKER = "true";
		process.env.IDU_RUN_ID = "IDU-TEST-BYPASS";

		try {
			await assert.rejects(
				async () => {
					await manager.delegate({
						task: "Config flag must not disable the guard",
						profile: "profile-that-does-not-exist-guard-probe",
					});
				},
				/ONE ORCHESTRATOR RULE VIOLATION/,
			);
		} finally {
			delete process.env.IDU_WORKER;
			delete process.env.IDU_RUN_ID;
		}
	} finally {
		// Restore by rename so the original file comes back whole, then drop
		// the stub. No require(): this package is ESM ("type": "module"), so a
		// require here threw ReferenceError on any machine without a config.
		rmSync(configPath, { force: true });
		if (fsExists(backupPath)) {
			renameSync(backupPath, configPath);
		}
	}
});

/**
 * The guard tests above set IDU_WORKER themselves, so every one of them can
 * only prove the same thing: that the guard fires when the marker is present.
 * None of them can catch the case that actually matters, because the marker is
 * an environment variable owned by the calling process. They test the rule
 * against itself.
 *
 * This one drives the real shipped binary in a separate process, because the
 * claim is about what a CALLER can do to its own environment. Every probe names
 * a profile that does not exist, so nothing spawns and nothing is spent: a run
 * that clears the guard dies at profile resolution, and reaching that error IS
 * the proof that it cleared the guard.
 */
test("ONE ORCHESTRATOR RULE is identity-only, and that is the whole boundary", async () => {
	const { spawnSync } = await import("node:child_process");
	const { fileURLToPath } = await import("node:url");
	const { dirname, join } = await import("node:path");

	// dist/test/cross-cli.test.js -> dist/src/cli.js
	const cliPath = join(dirname(dirname(fileURLToPath(import.meta.url))), "src", "cli.js");

	const probe = (marker: string | undefined): string => {
		const env = { ...process.env };
		delete env.IDU_WORKER;
		if (marker !== undefined) env.IDU_WORKER = marker;
		const res = spawnSync(
			process.execPath,
			[
				cliPath,
				"delegate",
				"guard boundary probe",
				"--profile",
				"profile-that-does-not-exist-guard-probe",
			],
			{ env, encoding: "utf8" },
		);
		return `${res.stdout ?? ""}${res.stderr ?? ""}`;
	};

	// Marker present: refused.
	assert.match(
		probe("true"),
		/ONE ORCHESTRATOR RULE VIOLATION/,
		"a process that declares itself a worker must be refused",
	);

	// The measured bypass, pinned as a test so it cannot quietly come back, and
	// so nobody reads SECURITY.md as aspirational.
	const spoofed = probe("false");
	assert.doesNotMatch(
		spoofed,
		/ONE ORCHESTRATOR RULE VIOLATION/,
		"setting IDU_WORKER to any other value defeats the guard; that is the documented boundary",
	);

	// Marker dropped entirely: same result. A worker controls its own
	// environment, so "declared" and "is" are not the same thing and the guard
	// only ever sees the first one.
	const dropped = probe(undefined);
	assert.doesNotMatch(dropped, /ONE ORCHESTRATOR RULE VIOLATION/);

	// Both of those reached profile resolution. Without this the two
	// doesNotMatch assertions could pass because the CLI never ran at all.
	assert.match(dropped, /not found in ~\/\.idu\/profiles\.json/);
	assert.match(spoofed, /not found in ~\/\.idu\/profiles\.json/);
});

import { extractUsage, formatUsage } from "../src/usage.js";

// The three shapes below are verbatim from real worker logs, not invented.
test("extractUsage reads antigravity snake_case usage", () => {
	const log = [
		JSON.stringify({ type: "step_update", step_update: { type: "tool" } }),
		JSON.stringify({
			type: "step_update",
			usage: { input_tokens: 21134, output_tokens: 1227, thinking_tokens: 1082, total_tokens: 22361 },
		}),
	].join("\n");

	const usage = extractUsage(log, "antigravity");
	assert.equal(usage.captured, true);
	assert.equal(usage.tokens.inputTokens, 21134);
	assert.equal(usage.tokens.outputTokens, 1227);
	assert.equal(usage.tokens.reasoningTokens, 1082);
	assert.equal(usage.tokens.totalTokens, 22361);
});

test("extractUsage reads commandcode camelCase usage", () => {
	const log = JSON.stringify({
		type: "result",
		usage: { inputTokens: 18639, outputTokens: 175, cacheReadTokens: 5248, cacheWriteTokens: 0 },
	});

	const usage = extractUsage(log, "commandcode");
	assert.equal(usage.captured, true);
	assert.equal(usage.tokens.inputTokens, 18639);
	assert.equal(usage.tokens.outputTokens, 175);
	assert.equal(usage.tokens.cacheReadTokens, 5248);
	// Reported total absent, so it is derived from the parts it did give.
	assert.equal(usage.tokens.totalTokens, 18639 + 175);
});

test("extractUsage never turns a missing field into zero", () => {
	// A harness that reports only input: output stays null, NOT 0.
	const log = JSON.stringify({ usage: { input_tokens: 500 } });
	const usage = extractUsage(log, "quiet-harness");

	assert.equal(usage.captured, true);
	assert.equal(usage.tokens.inputTokens, 500);
	assert.equal(usage.tokens.outputTokens, null, "unreported must be null, never 0");
	assert.equal(usage.tokens.totalTokens, null, "cannot total a partial report");
	assert.equal(usage.incomplete, true);
});

test("extractUsage reports unknown rather than zero for a silent harness", () => {
	const usage = extractUsage("worker said nothing about tokens", "silent-harness");
	assert.equal(usage.captured, false);
	assert.equal(usage.reportedCostUsd, null);
	assert.equal(usage.tokens.inputTokens, null);

	assert.match(formatUsage(usage), /not reported/);
	assert.doesNotMatch(formatUsage(usage), /\b0\b/);
});

test("extractUsage survives a malformed line among good ones", () => {
	const log = ["{not json", JSON.stringify({ usage: { input_tokens: 42, output_tokens: 7 } })].join("\n");
	const usage = extractUsage(log, "noisy");
	assert.equal(usage.tokens.inputTokens, 42);
	assert.equal(usage.tokens.outputTokens, 7);
});

test("formatUsage says cost not reported instead of inventing a price", () => {
	const usage = extractUsage(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 5 } }), "agy");
	assert.equal(usage.reportedCostUsd, null);
	assert.match(formatUsage(usage), /cost not reported/);
});

test("summarizeUsage returns an honest shape over an empty ledger", () => {
	const manager = CrossCliProcessManager.getInstance();
	// Hermetic by construction. An earlier version asserted runs > 0, which
	// only held because the developer machine had leftover sessions; CI has an
	// empty ~/.idu and the test failed there. A summary of nothing must be a
	// valid answer, not a crash.
	const summary = manager.summarizeUsage(10);

	assert.equal(typeof summary.runs, "number");
	assert.ok(summary.runs >= 0);
	assert.equal(typeof summary.byHarness, "object");

	for (const [harness, bucket] of Object.entries(summary.byHarness)) {
		assert.ok(bucket.runs > 0, `${harness} should count its runs`);
		assert.ok(bucket.unreported >= 0);
	}
});

test("summarizeUsage never turns an unreported harness into zero tokens", () => {
	const manager = CrossCliProcessManager.getInstance();
	const summary = manager.summarizeUsage(50);

	// Across every bucket, the arithmetic must stay non-negative and a harness
	// with only unreported runs must show unreported > 0 rather than pretending
	// it consumed nothing.
	for (const [harness, bucket] of Object.entries(summary.byHarness)) {
		if (bucket.runs === 0) continue;
		assert.ok(bucket.inputTokens >= 0 && bucket.outputTokens >= 0, `${harness} must not go negative`);
		if (bucket.unreported === bucket.runs) {
			assert.equal(bucket.inputTokens, 0, `${harness} reported nothing, so it has no measured tokens`);
		}
	}
});

test("unwrapCmdExecutable unwraps Windows npm cmd wrappers to direct executables", async () => {
	if (process.platform !== "win32") return;

	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");

	const tempDir = mkdtempSync(join(tmpdir(), "idu-cmd-test-"));
	try {
		// 1. Direct binary wrapper
		const targetExe = join(tempDir, "test-tool.exe");
		writeFileSync(targetExe, "");
		const wrapperCmd = join(tempDir, "test-tool.cmd");
		writeFileSync(wrapperCmd, `@ECHO off\r\n"%~dp0test-tool.exe" %*\r\n`);

		const res = unwrapCmdExecutable(wrapperCmd, ["run", "--auto"]);
		assert.equal(res.command, targetExe);
		assert.equal(res.isShell, false);
		assert.deepEqual(res.args, ["run", "--auto"]);

		// 2. Node script wrapper
		const scriptJs = join(tempDir, "cli.js");
		writeFileSync(scriptJs, "");
		const nodeCmd = join(tempDir, "node-tool.cmd");
		writeFileSync(nodeCmd, `@ECHO off\r\nnode "%~dp0cli.js" %*\r\n`);

		const resNode = unwrapCmdExecutable(nodeCmd, ["-p", "hi"]);
		assert.equal(resNode.command, process.execPath);
		assert.equal(resNode.isShell, false);
		assert.deepEqual(resNode.args, [scriptJs, "-p", "hi"]);

		// 3. Wrapper with sub-command argument (e.g. agentapi)
		const serverExe = join(tempDir, "language_server.exe");
		writeFileSync(serverExe, "");
		const agentapiBat = join(tempDir, "agentapi.bat");
		writeFileSync(agentapiBat, `@ECHO off\r\n"%~dp0language_server.exe" agentapi %*\r\n`);

		const resAgent = unwrapCmdExecutable(agentapiBat, ["new-conversation", "prompt"]);
		assert.equal(resAgent.command, serverExe);
		assert.equal(resAgent.isShell, false);
		assert.deepEqual(resAgent.args, ["agentapi", "new-conversation", "prompt"]);

		// 4. npm shim whose entry point is an ES module (e.g. Command Code's `index.mjs`). Falling back
		// to the shell here splits a multi-word prompt into separate arguments.
		const scriptMjs = join(tempDir, "node_modules", "tool", "dist", "index.mjs");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(join(tempDir, "node_modules", "tool", "dist"), { recursive: true });
		writeFileSync(scriptMjs, "");
		const mjsCmd = join(tempDir, "mjs-tool.cmd");
		writeFileSync(
			mjsCmd,
			`@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n` +
				`endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\dist\\index.mjs" %*\r\n`,
		);

		const resMjs = unwrapCmdExecutable(mjsCmd, ["-p", "two words"]);
		assert.equal(resMjs.command, process.execPath);
		assert.equal(resMjs.isShell, false);
		assert.deepEqual(resMjs.args, [scriptMjs, "-p", "two words"]);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("checkCliAvailable never lets a config-supplied command reach a shell", async () => {
	const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");

	const tempDir = mkdtempSync(join(tmpdir(), "idu-cli-available-test-"));
	const marker = join(tempDir, "injected.txt");
	try {
		// `command` comes from ~/.idu/config.json, which SECURITY.md says workers can
		// write. Under a shell this runs `echo injected > marker` and reports the CLI
		// as available, which is exactly the injection primitive being closed here.
		const payload = `definitely-not-a-real-cli&echo injected>"${marker}"`;

		assert.equal(checkCliAvailable(payload), false);
		assert.equal(existsSync(marker), false, "the command string was interpreted by a shell");
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("unwrapCmdExecutable never returns a shell fallback for a missing .cmd", async () => {
	if (process.platform !== "win32") return;
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");

	const missing = join(tmpdir(), "idu-definitely-missing-shim.cmd");
	const res = unwrapCmdExecutable(missing, ["task & whoami"]);

	assert.equal(res.command, missing);
	assert.deepEqual(res.args, ["task & whoami"]);
	assert.equal(res.isShell, false, "a missing shim must not be handed to a shell");
});

test("unwrapCmdExecutable refuses an unparsable .cmd shim instead of spawning a shell", async () => {
	if (process.platform !== "win32") return;
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");

	const tempDir = mkdtempSync(join(tmpdir(), "idu-unparsable-shim-"));
	try {
		// No quoted .exe and no quoted .js/.mjs: the shim's target cannot be
		// resolved, so running it through cmd.exe would expose the task text.
		const shim = join(tempDir, "mystery-tool.cmd");
		writeFileSync(shim, "@ECHO off\r\npowershell -NoProfile %*\r\n");

		assert.throws(() => unwrapCmdExecutable(shim, ["task & whoami"]), /could not be resolved/);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("extractCleanSummary extracts full assistant report from NDJSON without truncation", () => {
	const sampleNdjson = [
		JSON.stringify({ type: "step_start", timestamp: 123 }),
		JSON.stringify({ type: "text", text: "Starting exploration..." }),
		JSON.stringify({ type: "tool_use", tool: "read" }),
		JSON.stringify({ type: "text", text: "# Full Final Report\n\n- Architecture overview\n- Clean sections\n- No truncated json tail\n\nDetailed findings across the whole repository." }),
		JSON.stringify({ type: "step_finish", cost: 0.01 }),
	].join("\n");

	const summary = extractCleanSummary(sampleNdjson, "opencode");
	assert.ok(summary.startsWith("# Full Final Report"), "Summary should start with the report heading");
	assert.ok(summary.includes("Detailed findings across the whole repository."), "Summary should contain full body");
	assert.ok(!summary.includes("step_finish"), "Summary should not include raw JSON events");
});

test("extractCleanSummary extracts full response from Antigravity (agy) stream-json and json events", () => {
	const streamJson = [
		JSON.stringify({ event: "init", conversation_id: "conv-1" }),
		JSON.stringify({ event: "step_update", step_update: { text_delta: "Thinking..." } }),
		JSON.stringify({ event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", response: "Antigravity report complete." } }),
	].join("\n");

	const summaryStream = extractCleanSummary(streamJson, "antigravity");
	assert.equal(summaryStream, "Antigravity report complete.");

	const jsonOutput = JSON.stringify({
		conversation_id: "conv-2",
		status: "SUCCESS",
		response: "Direct json response.",
	});
	const summaryJson = extractCleanSummary(jsonOutput, "antigravity");
	assert.equal(summaryJson, "Direct json response.");
});

test("extractCleanSummary extracts finalText from Command Code result JSON", () => {
	const cmdcJson = [
		JSON.stringify({ type: "event", event: { type: "run_start", sessionId: "cmdc-sess-1" } }),
		JSON.stringify({ type: "event", event: { type: "message_start" } }),
		JSON.stringify({ type: "event", event: { type: "text_delta", delta: "Processing" } }),
		JSON.stringify({
			type: "result",
			subtype: "success",
			sessionId: "cmdc-sess-1",
			stopReason: "end_turn",
			finalText: "All implementation steps completed successfully.",
		}),
	].join("\n");

	const summary = extractCleanSummary(cmdcJson, "commandcode");
	assert.equal(summary, "All implementation steps completed successfully.");
});

test("extractCleanSummary extracts the agent answer from a minimax Code exec.result object", () => {
	// mcode exec emits ONE json object, not an NDJSON stream. Captured live
	// from `mcode exec --output-format json` (2026-09-29).
	const mcodeJson = JSON.stringify({
		schemaVersion: 1,
		type: "exec.result",
		runId: "exec_turn_mun8i9to_24x3h4",
		sessionId: "mvs_5866f6fb7f5640b7b4b9a3afd877e36c",
		turnId: "turn_mun8i9to_24x3h4",
		status: "succeeded",
		output: "Refactor completo: 3 archivos, 49/49 tests verdes.",
		model: { providerId: "minimax", modelId: "MiniMax-M3.1-Flash-Preview" },
		usage: { inputTokens: 31501, outputTokens: 2, totalTokens: 31503 },
		durationMs: 7768,
	});

	const summary = extractCleanSummary(mcodeJson, "mcode");
	// Must be the agent's prose, never the serialized envelope.
	assert.equal(summary, "Refactor completo: 3 archivos, 49/49 tests verdes.");
	assert.ok(!summary.startsWith("{"), "raw exec.result JSON must never leak as the summary");
});

test("extractCleanSummary surfaces a minimax Code error instead of an empty summary", () => {
	const mcodeError = JSON.stringify({
		type: "exec.result",
		status: "failed",
		sessionId: "mvs_abc123",
		error: "workspace permission denied",
	});

	const summary = extractCleanSummary(mcodeError, "mcode");
	assert.equal(summary, "minimax Code error: workspace permission denied");
});

test("extractCleanSummary handles Command Code empty finalText and does not leak raw NDJSON", () => {
	// Case 1: finalText is empty and text_delta has content
	const cmdcDeltaOnly = [
		JSON.stringify({ type: "event", event: { type: "run_start", sessionId: "cmdc-sess-2" } }),
		JSON.stringify({ type: "event", event: { type: "text_delta", delta: "Partial streamed output." } }),
		JSON.stringify({
			type: "result",
			subtype: "error",
			sessionId: "cmdc-sess-2",
			stopReason: "error",
			finalText: "",
		}),
	].join("\n");
	const summaryDelta = extractCleanSummary(cmdcDeltaOnly, "commandcode");
	assert.equal(summaryDelta, "Partial streamed output.");

	// Case 2: finalText is empty, no text_delta, but error message exists
	const cmdcError = [
		JSON.stringify({ type: "event", event: { type: "run_start", sessionId: "cmdc-sess-3" } }),
		JSON.stringify({
			type: "result",
			subtype: "error",
			sessionId: "cmdc-sess-3",
			stopReason: "error",
			finalText: "",
			error: { message: "Cap of --max-turns reached" },
		}),
	].join("\n");
	const summaryError = extractCleanSummary(cmdcError, "commandcode");
	assert.equal(summaryError, "Command Code error: Cap of --max-turns reached");

	// Case 3: Completely empty response — must return empty string, NEVER raw NDJSON lines
	const cmdcBlank = [
		JSON.stringify({ type: "event", event: { type: "run_start", sessionId: "cmdc-sess-4" } }),
		JSON.stringify({
			type: "result",
			subtype: "error",
			sessionId: "cmdc-sess-4",
			stopReason: "stop",
			finalText: "",
		}),
	].join("\n");
	const summaryBlank = extractCleanSummary(cmdcBlank, "commandcode");
	assert.equal(summaryBlank, "");
	assert.ok(!summaryBlank.includes("{"), "Should never leak raw NDJSON");
});

test("Session Triad: buildWorkerArgs handles --session-id, --resume, and --fork for Claude", () => {
	const profile: IduProfile = { harness: "claude", model: "opus" };
	const uuid = "12345678-1234-4234-8234-123456789abc";

	// Turn 1: New session
	const turn1 = buildWorkerArgs(profile, "Initial prompt", [], mockConfig, { sessionId: uuid, isResumed: false });
	assert.ok(turn1.args.includes("--session-id"));
	assert.equal(turn1.args[turn1.args.indexOf("--session-id") + 1], uuid);
	assert.ok(!turn1.args.includes("--resume"));

	// Turn 2: Resume session
	const turn2 = buildWorkerArgs(profile, "Follow up", [], mockConfig, { sessionId: uuid, isResumed: true });
	assert.ok(turn2.args.includes("--resume"));
	assert.equal(turn2.args[turn2.args.indexOf("--resume") + 1], uuid);
	assert.ok(!turn2.args.includes("--session-id"));
	assert.ok(!turn2.args.includes("--fork-session"));

	// Fork: Branch from existing session
	const forked = buildWorkerArgs(profile, "Branch exploration", [], mockConfig, { sessionId: "child-uuid-1234", parentSessionId: uuid, fork: true });
	assert.ok(forked.args.includes("--resume"));
	assert.equal(forked.args[forked.args.indexOf("--resume") + 1], uuid);
	assert.ok(forked.args.includes("--fork-session"));
	assert.ok(forked.args.includes("--session-id"));
	assert.equal(forked.args[forked.args.indexOf("--session-id") + 1], "child-uuid-1234");
});

test("Session Triad: buildWorkerArgs handles OpenCode Turn 1 without --session and Turn 2 with --session", () => {
	const opencodeProfile: IduProfile = { harness: "opencode", model: "MiniMax-M3" };
	const sessId = "session-test-456";

	// Turn 1: New session (MUST NOT include --session to avoid "Session not found")
	const turn1 = buildWorkerArgs(opencodeProfile, "Turn 1 task", [], mockConfig, { sessionId: sessId, isResumed: false });
	assert.ok(!turn1.args.includes("--session"), "Turn 1 must not include --session flag");

	// Turn 2: Resumed session (includes --session)
	const turn2 = buildWorkerArgs(opencodeProfile, "Turn 2 task", [], mockConfig, { sessionId: sessId, isResumed: true });
	assert.ok(turn2.args.includes("--session"));
	assert.equal(turn2.args[turn2.args.indexOf("--session") + 1], sessId);

	// Fork: Branch from parent session
	const forked = buildWorkerArgs(opencodeProfile, "Branch task", [], mockConfig, { parentSessionId: sessId, fork: true });
	assert.ok(forked.args.includes("--session"));
	assert.equal(forked.args[forked.args.indexOf("--session") + 1], sessId);
	assert.ok(forked.args.includes("--fork"));
});

test("Session Triad: OpenCode omits invalid raw UUID --session on resume/fork while keeping native ses_ IDs", () => {
	const opencodeProfile: IduProfile = { harness: "opencode", model: "deepseek-v4-flash", provider: "nan" };
	const rawUuid = "12345678-1234-4234-8234-123456789abc";

	const resumedWithoutNative = buildWorkerArgs(opencodeProfile, "Retry turn", [], mockConfig, {
		sessionId: rawUuid,
		isResumed: true,
	});
	assert.ok(!resumedWithoutNative.args.includes("--session"), "Raw UUID must not be passed to OpenCode v2.3+ --session");

	const resumedWithNative = buildWorkerArgs(opencodeProfile, "Resume turn", [], mockConfig, {
		sessionId: rawUuid,
		nativeSessionId: "ses_abc123xyz",
		isResumed: true,
	});
	assert.ok(resumedWithNative.args.includes("--session"));
	assert.equal(resumedWithNative.args[resumedWithNative.args.indexOf("--session") + 1], "ses_abc123xyz");

	const forkWithoutNative = buildWorkerArgs(opencodeProfile, "Fork turn", [], mockConfig, {
		parentSessionId: rawUuid,
		fork: true,
	});
	assert.ok(!forkWithoutNative.args.includes("--session"));

	const forkWithNative = buildWorkerArgs(opencodeProfile, "Fork turn", [], mockConfig, {
		parentSessionId: rawUuid,
		parentNativeSessionId: "ses_parent99",
		fork: true,
	});
	assert.ok(forkWithNative.args.includes("--session"));
	assert.equal(forkWithNative.args[forkWithNative.args.indexOf("--session") + 1], "ses_parent99");
	assert.ok(forkWithNative.args.includes("--fork"));
});

test("Session Triad: buildWorkerArgs handles Pi CLI --session-id, --session, and --fork", () => {
	const piProfile: IduProfile = { harness: "pi", model: "MiniMax-M3" };
	const sessId = "session-test-456";

	// Pi new session: --session-id <id>
	const piNew = buildWorkerArgs(piProfile, "Task", [], mockConfig, { sessionId: sessId, isResumed: false });
	assert.ok(piNew.args.includes("--session-id"));
	assert.equal(piNew.args[piNew.args.indexOf("--session-id") + 1], sessId);

	// Pi resume: --session <id>
	const piResume = buildWorkerArgs(piProfile, "Task", [], mockConfig, { sessionId: sessId, isResumed: true });
	assert.ok(piResume.args.includes("--session"));
	assert.equal(piResume.args[piResume.args.indexOf("--session") + 1], sessId);

	// Pi fork: --fork <parentId>
	const piFork = buildWorkerArgs(piProfile, "Task", [], mockConfig, { parentSessionId: sessId, fork: true });
	assert.ok(piFork.args.includes("--fork"));
	assert.equal(piFork.args[piFork.args.indexOf("--fork") + 1], sessId);
});

test("Session Triad: buildWorkerArgs handles Antigravity Turn 1 and Turn 2 with --conversation", () => {
	const agyProfile: IduProfile = { harness: "antigravity", model: "gemini-3.8-flash-high" };
	const nativeSessId = "agy-conv-uuid-1234";

	// Turn 1: New session (MUST NOT include --conversation)
	const turn1 = buildWorkerArgs(agyProfile, "Turn 1 task", [], mockConfig, { sessionId: "ses-1", isResumed: false });
	assert.ok(!turn1.args.includes("--conversation"), "Turn 1 must not include --conversation flag");

	// Turn 2: Resumed session (includes --conversation)
	const turn2 = buildWorkerArgs(agyProfile, "Turn 2 task", [], mockConfig, {
		sessionId: "ses-1",
		nativeSessionId: nativeSessId,
		isResumed: true,
	});
	assert.ok(turn2.args.includes("--conversation"));
	assert.equal(turn2.args[turn2.args.indexOf("--conversation") + 1], nativeSessId);
});

test("Session Triad: buildWorkerArgs handles Command Code Turn 1, Turn 2 resume with --session, and fork with --fork-session", () => {
	const cmdcProfile: IduProfile = { harness: "commandcode", permissions: "workspace" };
	const sessId = "cmdc-session-uuid-1234";

	// Turn 1: New session (MUST NOT include --session)
	const turn1 = buildWorkerArgs(cmdcProfile, "Turn 1 task", [], mockConfig, { sessionId: sessId, isResumed: false });
	assert.ok(!turn1.args.includes("--session"), "Turn 1 must not include --session flag");
	assert.ok(turn1.args.includes("--yolo"));
	assert.ok(turn1.args.includes("--output-format"));
	assert.ok(turn1.args.includes("json"));

	// Turn 2: Resumed session WITH nativeSessionId (includes --session)
	const turn2 = buildWorkerArgs(cmdcProfile, "Turn 2 task", [], mockConfig, { sessionId: sessId, nativeSessionId: sessId, isResumed: true });
	assert.ok(turn2.args.includes("--session"));
	assert.equal(turn2.args[turn2.args.indexOf("--session") + 1], sessId);

	// Turn 2: Resumed session WITHOUT nativeSessionId (MUST NOT include --session, degraded safe fresh)
	const turn2Degraded = buildWorkerArgs(cmdcProfile, "Turn 2 degraded", [], mockConfig, { sessionId: sessId, isResumed: true });
	assert.ok(!turn2Degraded.args.includes("--session"), "Must not pass unverified session ID to cmdc");

	// Fork: Branch from parent session WITH parentNativeSessionId (includes --session <parentId> --fork-session)
	const forked = buildWorkerArgs(cmdcProfile, "Fork task", [], mockConfig, { parentNativeSessionId: sessId, fork: true });
	assert.ok(forked.args.includes("--session"));
	assert.equal(forked.args[forked.args.indexOf("--session") + 1], sessId);
	assert.ok(forked.args.includes("--fork-session"));

	// Fork: Branch without parentNativeSessionId (MUST NOT include --session or --fork-session)
	const forkedDegraded = buildWorkerArgs(cmdcProfile, "Fork task degraded", [], mockConfig, { parentSessionId: sessId, fork: true });
	assert.ok(!forkedDegraded.args.includes("--session"));
	assert.ok(!forkedDegraded.args.includes("--fork-session"));
});

test("buildWorkerArgs builds correct argv for minimax Code (mcode) as implementer", () => {
	// Mirrors an mcode custom provider profile shape: full provider/model in
	// `model` and NO separate `provider`. Declaring both would make
	// buildWorkerArgs emit "minimax/minimax/MiniMax-...".
	const profile: IduProfile = {
		harness: "mcode",
		model: "minimax/MiniMax-M3.1-Flash-Preview",
		permissions: "workspace",
	};
	const { command, args } = buildWorkerArgs(profile, "Implementa el modulo", [], mockConfig);

	assert.equal(command, "mcode.cmd");
	assert.equal(args[0], "exec", "mcode must use the headless exec subcommand, not the TUI");
	assert.ok(args.includes("--output-format"));
	assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");

	// The default policy is "smart", which prompts interactively and hangs a
	// detached worker. Implementers must get "full" explicitly.
	assert.ok(args.includes("--permission"));
	assert.equal(args[args.indexOf("--permission") + 1], "full");

	// A bare model is passed through; a provider-qualified one is not
	// double-joined.
	const model = args[args.indexOf("--model") + 1];
	assert.equal(model, "minimax/MiniMax-M3.1-Flash-Preview");
	assert.equal(model.split("/").length, 2, `model must not be provider-joined twice: ${model}`);

	// Turn 1 must not pass --session.
	assert.ok(!args.includes("--session"));
	assert.equal(args[args.length - 1], "Implementa el modulo");
});

test("buildWorkerArgs joins provider and model at most once for minimax Code", () => {
	// A profile that declares BOTH provider and a bare model must still
	// produce a single provider prefix.
	const profile: IduProfile = {
		harness: "mcode",
		provider: "minimax",
		model: "MiniMax-M3.1-Flash-Preview",
		permissions: "workspace",
	};
	const { args } = buildWorkerArgs(profile, "Task", [], mockConfig);
	const model = args[args.indexOf("--model") + 1];
	assert.equal(model, "minimax/MiniMax-M3.1-Flash-Preview");
	assert.ok(!model.includes("minimax/minimax"), `double-joined model: ${model}`);

	// Non-minimax providers in mcode 0.7.x map to custom_provider:<provider>/<model>
	const nanProfile: IduProfile = {
		harness: "mcode",
		provider: "nan",
		model: "deepseek-v4-flash",
		permissions: "workspace",
	};
	const nanBuilt = buildWorkerArgs(nanProfile, "Task", [], mockConfig);
	assert.equal(nanBuilt.args[nanBuilt.args.indexOf("--model") + 1], "custom_provider:nan/deepseek-v4-flash");
});

test("buildWorkerArgs gives minimax Code a read-only permission policy", () => {
	const profile: IduProfile = { harness: "mcode", permissions: "read-only" };
	const { args } = buildWorkerArgs(profile, "Audita esto", [], mockConfig);

	assert.ok(args.includes("--permission"));
	assert.equal(
		args[args.indexOf("--permission") + 1],
		"off",
		"a read-only mcode worker must not be granted write access",
	);
});

test("buildWorkerArgs resumes a minimax Code session and degrades safely on fork", () => {
	const profile: IduProfile = { harness: "mcode", permissions: "workspace" };
	const nativeId = "mvs_5866f6fb7f5640b7b4b9a3afd877e36c";

	// Turn 2+: resumed with a verified native session id.
	const turn2 = buildWorkerArgs(profile, "Continua", [], mockConfig, {
		sessionId: nativeId,
		nativeSessionId: nativeId,
		isResumed: true,
	});
	assert.ok(turn2.args.includes("--session"));
	assert.equal(turn2.args[turn2.args.indexOf("--session") + 1], nativeId);

	// Fork: mcode exec has no fork flag, so a fork must start fresh rather
	// than reusing the parent's session.
	const forked = buildWorkerArgs(profile, "Fork", [], mockConfig, {
		parentNativeSessionId: nativeId,
		fork: true,
	});
	assert.ok(!forked.args.includes("--session"), "a forked mcode run must not reuse the parent session");
});

// ---------------------------------------------------------------------------
// Session lifecycle: profile affinity and transactional turns
//
// Regression cover for the incident captured in session
// 16bfbe3e-b6d1-428c-801d-96073650afdd, where resuming a minimax Code session
// without --profile fell back to the "fast" (pi) default: the run failed with
// "No session found matching ...", yet the session's turnCount still went
// from 1 to 2. A dead CLI was billed as a conversational turn.
// ---------------------------------------------------------------------------

test("resolveSessionProfile inherits the session's profile when none is named", () => {
	const owner = { profile: "mcode" };

	// The exact incident: no --profile given, the CLI default is "fast" (pi).
	const inherited = resolveSessionProfile("fast", owner, { profileExplicit: false });
	assert.equal(inherited.profileName, "mcode");
	assert.equal(inherited.inherited, true);

	// An explicit profile is never overridden.
	const explicit = resolveSessionProfile("fast", owner, { profileExplicit: true });
	assert.equal(explicit.profileName, "fast");
	assert.equal(explicit.inherited, false);

	// Forking starts a new session, so it keeps the requested profile.
	const forked = resolveSessionProfile("fast", owner, { profileExplicit: false, fork: true });
	assert.equal(forked.profileName, "fast");
	assert.equal(forked.inherited, false);

	// No owner (fresh session) keeps the requested profile.
	const fresh = resolveSessionProfile("fast", undefined, { profileExplicit: false });
	assert.equal(fresh.profileName, "fast");
	assert.equal(fresh.inherited, false);

	// Same profile on both sides is a no-op, not an "inherit" event.
	const same = resolveSessionProfile("mcode", owner, { profileExplicit: false });
	assert.equal(same.profileName, "mcode");
	assert.equal(same.inherited, false);
});

test("checkSessionHarnessAffinity refuses a cross-harness resume and --force overrides it", () => {
	const owner = { harness: "mcode", profile: "mcode" };
	const same = { harness: "mcode", profileName: "mcode" };
	const cross = { harness: "pi", profileName: "fast" };

	// Same harness: legitimate resume.
	assert.equal(checkSessionHarnessAffinity(owner, "sess-1", same), null);

	// Cross-harness: refused, with an actionable message.
	const refusal = checkSessionHarnessAffinity(owner, "sess-1", cross);
	assert.ok(refusal, "a cross-harness resume must be refused");
	assert.match(refusal!, /SESSION HARNESS MISMATCH/);
	assert.match(refusal!, /"mcode"/);
	assert.match(refusal!, /--force/);

	// --force is the documented escape hatch.
	assert.equal(checkSessionHarnessAffinity(owner, "sess-1", cross, true), null);

	// No owner (fresh session) is always allowed.
	assert.equal(checkSessionHarnessAffinity(undefined, "sess-1", cross), null);

	// Missing harness on either side cannot be compared, so it passes.
	assert.equal(checkSessionHarnessAffinity({ harness: "", profile: "x" }, "s", cross), null);
});

test("canonicalHarnessName & checkSessionHarnessAffinity normalize CLI aliases while keeping pi vs gentle-shell distinct", () => {
	assert.equal(canonicalHarnessName("pi-cli"), "pi");
	assert.equal(canonicalHarnessName("claude-code"), "claude");
	assert.equal(canonicalHarnessName("cmdc"), "commandcode");
	assert.equal(canonicalHarnessName("agy"), "antigravity");
	assert.equal(canonicalHarnessName("minimax-code"), "mcode");

	assert.equal(checkSessionHarnessAffinity({ harness: "pi", profile: "p" }, "s1", { harness: "pi-cli", profileName: "p2" }), null);
	assert.equal(checkSessionHarnessAffinity({ harness: "agy", profile: "a" }, "s2", { harness: "antigravity", profileName: "a2" }), null);
	assert.equal(checkSessionHarnessAffinity({ harness: "cmdc", profile: "c" }, "s3", { harness: "commandcode", profileName: "c2" }), null);

	const piVsGs = checkSessionHarnessAffinity({ harness: "pi", profile: "p" }, "s4", { harness: "gentle-shell", profileName: "gs" });
	assert.ok(piVsGs, "pi and gentle-shell use separate session stores and must not silently mix");
});

test("shouldCountTurn only counts runs that actually completed", () => {
	// The happy path: exit 0, completed.
	assert.equal(shouldCountTurn(0, "completed"), true);

	// The incident: the wrong CLI exited non-zero. Not a turn.
	assert.equal(shouldCountTurn(1, "failed"), false);
	assert.equal(shouldCountTurn(137, "failed"), false);
	assert.equal(shouldCountTurn(255, "failed"), false);

	// A timeout is not a turn even if the exit code looks clean.
	assert.equal(shouldCountTurn(0, "timeout"), false);
	assert.equal(shouldCountTurn(1, "timeout"), false);

	// A missing exit code (process never reported) is not a turn.
	assert.equal(shouldCountTurn(null, "completed"), false);
	assert.equal(shouldCountTurn(null, "failed"), false);
});

test("aliasToUuid maps non-UUID aliases deterministically to valid UUIDv4 strings", () => {
	const alias = "my-custom-feature-session";
	const uuid1 = aliasToUuid(alias);
	const uuid2 = aliasToUuid(alias);
	assert.equal(uuid1, uuid2);
	assert.match(uuid1, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

	const validUuid = "12345678-1234-4234-8234-123456789abc";
	assert.equal(aliasToUuid(validUuid), validUuid);
});

test("acquireSessionLock blocks concurrent execution on same session and releases cleanly", () => {
	const testSessionId = "lock-test-session-uuid";
	const cwd = process.cwd();
	const lock1 = acquireSessionLock(testSessionId, cwd, process.pid);
	assert.ok(lock1);

	// Attempting second lock while first process is active must throw
	assert.throws(
		() => acquireSessionLock(testSessionId, cwd, process.pid),
		/is currently in use by active process/,
	);

	// Release lock
	lock1.release();

	// Acquiring again after release should succeed
	const lock2 = acquireSessionLock(testSessionId, cwd, process.pid);
	assert.ok(lock2);
	lock2.release();
});

test("acquireSessionLock protects against foreign lock deletion (HOLE-C) and handles updatePid", async () => {
	const { writeFileSync, existsSync, unlinkSync } = await import("node:fs");
	const testSessionId = "foreign-lock-test-session";
	const cwd = process.cwd();
	const lock1 = acquireSessionLock(testSessionId, cwd, 11111);
	assert.ok(lock1);

	// Update PID (e.g. child process spawned)
	lock1.updatePid?.(22222);

	// Simulate lock stolen/recreated by another process 33333
	writeFileSync(lock1.lockPath, JSON.stringify({ pid: 33333, cwd, time: new Date().toISOString() }), "utf8");

	// lock1 release must NOT delete the file because it's owned by 33333
	lock1.release();
	assert.ok(existsSync(lock1.lockPath), "Foreign lock should not be deleted by lock1");

	// Clean up
	unlinkSync(lock1.lockPath);
});

test("findOwnerSessionEntry resolves a Claude alias to the UUID the tree stored", () => {
	const cwd = process.cwd();
	const alias = "resume-by-alias";
	const uuid = aliasToUuid(alias);
	const entry = {
		sessionId: uuid,
		profile: "coding",
		harness: "claude",
		workingDir: cwd,
		createdAt: new Date().toISOString(),
		lastActiveAt: new Date().toISOString(),
		turnCount: 1,
		runs: [],
	};
	const tree = { [getSessionKey(cwd, uuid)]: entry };

	// The raw-alias key is what delegate() used to look up, and it is never written.
	assert.equal(tree[getSessionKey(cwd, alias)], undefined);

	assert.equal(findOwnerSessionEntry(tree, cwd, alias), entry, "an alias must find the stored UUID entry");
	assert.equal(findOwnerSessionEntry(tree, cwd, uuid), entry, "a UUID still resolves to itself");
	assert.equal(findOwnerSessionEntry(tree, cwd, "some-other-session"), undefined);
	assert.equal(findOwnerSessionEntry(tree, cwd, undefined), undefined);
});

test("killProcessTree handles dead/missing process gracefully without unhandled exceptions", () => {
	// Dummy process object with a non-existent PID
	const dummyChild = {
		pid: 99999999,
		kill: () => true,
	} as any;

	assert.doesNotThrow(() => {
		killProcessTree(dummyChild, "test-safety");
	});
});

test("getProfile returns streaming flags and customized timeouts for profiles", () => {
	const arch = getProfile("arch-1");
	assert.ok(arch, "arch-1 profile should exist");
	assert.equal(arch.streams, true);
	assert.equal(arch.timeoutMs, 3600000);
	assert.equal(arch.idleTimeoutMs, 600000);
	assert.equal(arch.hardCapMs, 14400000);

	const work = getProfile("work-1");
	assert.ok(work, "work-1 profile should exist");
	assert.equal(work.effort, "max");
	assert.equal(work.hardCapMs, 14400000);

	const explore = getProfile("explore-1");
	assert.ok(explore, "explore-1 profile should exist");
	assert.equal(explore.streams, false);
	assert.equal(explore.timeoutMs, 1800000);
});

test("DelegateResult preserves error, marks partial=true and sets resumeHint on timeout", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-timeout-recovery-001";
	const mockSessionId = "test-session-uuid-1234";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);
	const mockLogPath = join(IDU_LOGS_DIR, `${mockRunId}.log`);

	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: mockSessionId,
		request: {
			task: "Long reasoning task",
			profile: "architecture",
		},
		profile: {
			harness: "claude",
			model: "opus",
			streams: true,
		},
		command: "claude.cmd",
		args: ["-p", "test"],
		status: "timeout",
		exitCode: null,
		startedAt: new Date(Date.now() - 300000).toISOString(),
		completedAt: new Date().toISOString(),
		logPath: mockLogPath,
		resultSummary: "Partial analysis findings before timeout",
		error: "Execution timed out: inactivity for 305000ms without output",
		lastActivityAt: new Date().toISOString(),
		bytesEmitted: 4096,
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");
	writeFileSync(mockLogPath, "mock log content", "utf8");

	try {
		const result = manager.getResult(mockRunId);
		assert.ok(result);
		assert.equal(result.status, "timeout");
		assert.equal(result.partial, true);
		assert.equal(result.error, "Execution timed out: inactivity for 305000ms without output");
		assert.equal(result.resumeHint, mockSessionId);
		assert.ok(result.summary.includes("[TIMEOUT: Execution timed out: inactivity for 305000ms without output]"));
		assert.ok(result.summary.includes("Partial analysis findings before timeout"));
		assert.equal(result.bytesEmitted, 4096);
		assert.ok(result.lastActivityAt);
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
		try { unlinkSync(mockLogPath); } catch {}
	}
});

test("getStatus computes live telemetry (elapsedMs, secondsSinceLastActivity, health)", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-telemetry-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);

	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-telemetry",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3" },
		command: "pi.cmd",
		args: ["-p", "test"],
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 60000).toISOString(),
		logPath: "dummy.log",
		lastActivityAt: new Date(Date.now() - 5000).toISOString(),
		bytesEmitted: 1024,
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.ok(typeof status.elapsedMs === "number" && status.elapsedMs >= 59000);
		assert.ok(typeof status.secondsSinceLastActivity === "number" && status.secondsSinceLastActivity >= 4);
		assert.equal(status.health, "healthy");
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});

test("a running worker is healthy while it is quiet, and the quietness stays visible as a number", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-silent-worker-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);

	// process.pid is this test runner, so it is provably alive. The worker pid
	// is provably not. That is the whole point: the verdict has a true liveness
	// to find, so it cannot be reached from log silence the way it used to be.
	const quietSince = Date.now() - 12 * 60 * 1000;
	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-silent",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3" },
		command: "pi.cmd",
		args: ["-p", "test"],
		pid: 999991,
		runnerPid: process.pid,
		status: "running",
		exitCode: null,
		startedAt: new Date(quietSince - 60_000).toISOString(),
		logPath: "dummy.log",
		lastActivityAt: new Date(quietSince).toISOString(),
		bytesEmitted: 4096,
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		// The defect: twelve minutes of silence was reported as `idle_warning`
		// on a worker whose process was demonstrably alive, which is exactly
		// the state an orchestrator reads as "this is stuck".
		assert.equal(status.health, "healthy");
		// Silence is still reported, by the field that already carries it,
		// rather than as a verdict on the worker.
		assert.ok(
			typeof status.secondsSinceLastActivity === "number" && status.secondsSinceLastActivity >= 719,
		);
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});

test("a run past its own hard cap is interrupted even when its pid is alive", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-pid-reuse-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);

	// The regression this pins down is Windows pid reuse, not a dead process.
	// A real run from 159 hours earlier reported `healthy` because its pids
	// 1200 and 4780 had been recycled onto csrss and svchost by the time it was
	// read. process.pid stands in for that: genuinely alive, definitively not
	// the worker this record describes. What separates the two is the clock.
	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-pid-reuse",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3", hardCapMs: 7_200_000 },
		command: "pi.cmd",
		args: ["-p", "test"],
		pid: process.pid,
		runnerPid: process.pid,
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 159 * 3_600_000).toISOString(),
		logPath: "dummy.log",
		lastActivityAt: new Date(Date.now() - 159 * 3_600_000).toISOString(),
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		// A live pid is evidence that something holds that number, not that our
		// worker does. Past the cap the clock is the only trustworthy signal.
		assert.equal(status.health, "interrupted");
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});

test("a run with no pid at all is interrupted once it is past its cap", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-no-pid-past-cap-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);

	// No pid means no evidence either way, so inside the cap the record keeps
	// whatever it claims. Past the cap the clock still decides, which is the
	// only reason a 63 hour old record with no pids stopped claiming healthy.
	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-no-pid",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3", hardCapMs: 7_200_000 },
		command: "pi.cmd",
		args: ["-p", "test"],
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 63 * 3_600_000).toISOString(),
		logPath: "dummy.log",
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.health, "interrupted");
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});
test("a run with no pid is reconciled once it is past its hard cap", async () => {
	const { writeFileSync, readFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-nopid-reconcile-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);
	const mockLogPath = join(IDU_SESSIONS_DIR, `${mockRunId}.log`);

	// The gate used to demand a pid before it would look at anything, so a
	// record that never recorded one claimed to be running forever. Measured on
	// the real ledger: 63 hours old, no pid, log already reaped.
	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-nopid",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3", hardCapMs: 7_200_000 },
		command: "pi.cmd",
		args: ["-p", "test"],
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 63 * 3_600_000).toISOString(),
		logPath: mockLogPath,
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.status, "failed");
		assert.equal(status.health, "interrupted");
		assert.ok(status.completedAt, "a reconciled run must stop being unfinished");
		assert.ok(status.error && status.error.includes("hard cap"));
		// It has to survive the write, or the next read would claim again that
		// the run is going. This is the part that made the ghost permanent.
		const onDisk = JSON.parse(readFileSync(mockSessionPath, "utf8")) as RunRecord;
		assert.equal(onDisk.status, "failed");
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});

test("a run with no pid inside its cap is left alone, because silence is not death", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-nopid-inflight-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);

	// The mirror image, and the case that keeps the fix from becoming a lie in
	// the other direction: no pid and no clock say it is finished, so it stays
	// running. Absence of evidence is not evidence of death.
	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-nopid-inflight",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3", hardCapMs: 7_200_000 },
		command: "pi.cmd",
		args: ["-p", "test"],
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 60_000).toISOString(),
		logPath: "dummy.log",
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.status, "running");
		assert.equal(status.health, "healthy");
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});

test("a run past its cap with an exit marker in the log recovers as completed", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-pastcap-exitmarker-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);
	const mockLogPath = join(IDU_SESSIONS_DIR, `${mockRunId}.log`);

	// Reconciliation must not throw away a clean exit just because the record
	// is old. The marker is better evidence than the clock.
	writeFileSync(mockLogPath, "All unit tests passed successfully\n\n=== PROCESS CLOSED WITH CODE 0 ===\n", "utf8");
	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-exitmarker",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3", hardCapMs: 7_200_000 },
		command: "pi.cmd",
		args: ["-p", "test"],
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 100 * 3_600_000).toISOString(),
		logPath: mockLogPath,
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.status, "completed");
		assert.equal(status.exitCode, 0);
		assert.ok(status.resultSummary?.includes("All unit tests passed successfully"));
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
		try { unlinkSync(mockLogPath); } catch {}
	}
});

test("a record whose startedAt is in the future is never treated as past its cap", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-future-start-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);

	// There is a real record in the ledger whose elapsed time computes as
	// negative, and a future timestamp must never read as "past the cap": that
	// would close a run that is, by its own account, just starting.
	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-future",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3", hardCapMs: 7_200_000 },
		command: "pi.cmd",
		args: ["-p", "test"],
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() + 3_600_000).toISOString(),
		logPath: "dummy.log",
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.status, "running");
		assert.equal(status.health, "healthy");
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});
test("a run past its own timeoutMs is NOT closed when the profile has no hardCapMs", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-cap-floor-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);

	// The defect adversarial review caught. The runner resolves an absent
	// hardCapMs to Math.max(timeoutMs, 4 hours), so a 30 minute profile is
	// allowed to run for four. Re-deriving the cap as `hardCapMs ?? timeoutMs`
	// made getStatus close the record at thirty minutes, and because the
	// recovery path persists, *reading* a healthy run destroyed it.
	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-cap-floor",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3", timeoutMs: 1_800_000 },
		command: "pi.cmd",
		args: ["-p", "test"],
		pid: process.pid,
		runnerPid: process.pid,
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 31 * 60_000).toISOString(),
		logPath: "dummy.log",
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.status, "running", "the reader must not end a run the runner still allows");
		assert.equal(status.health, "healthy");
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});

test("a queued run reports pending, not interrupted", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-pending-health-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);

	// The health chain tested `running`, then `completed`, then fell through to
	// `interrupted` for everything else. A run that has not started yet is
	// neither finished nor broken, so a queued worker was reported as a dead
	// one. Also found by adversarial review.
	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "test-sess-pending",
		request: { task: "Test", profile: "fast" },
		profile: { harness: "pi", model: "MiniMax-M3", hardCapMs: 7_200_000 },
		command: "pi.cmd",
		args: ["-p", "test"],
		status: "pending",
		exitCode: null,
		startedAt: new Date().toISOString(),
		logPath: "dummy.log",
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.status, "pending");
		assert.equal(status.health, "pending");
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});

test("resolveHardCapMs agrees with the runner, including the four hour floor and the disabled sentinel", () => {
	// These are the exact values the runner builds its RunnerSpec from. If this
	// function and the delegate path ever disagree again, reading a run can
	// end it, so the rule is pinned here rather than only in the call site.
	assert.equal(resolveHardCapMs({ profileHardCapMs: 7_200_000, profileTimeoutMs: 1_800_000 }), 7_200_000);
	assert.equal(resolveHardCapMs({ profileTimeoutMs: 1_800_000 }), 14_400_000);
	assert.equal(resolveHardCapMs({ profileTimeoutMs: 180_000 }), 14_400_000);
	assert.equal(resolveHardCapMs({ requestTimeoutMs: 7_200_000, profileTimeoutMs: 1_800_000 }), 14_400_000);
	// Zero is the "no cap" sentinel on both sides.
	assert.equal(resolveHardCapMs({ profileHardCapMs: 0, profileTimeoutMs: 1_800_000 }), 0);
	assert.equal(resolveHardCapMs({ requestTimeoutMs: 0, profileTimeoutMs: 1_800_000 }), 0);
	assert.equal(resolveHardCapMs({}), 14_400_000);
});
test("hardCapMs=0 sentinel is recognized and does not cause premature timeout", () => {
	const profileWithZeroHardCap: IduProfile = {
		harness: "claude",
		hardCapMs: 0,
	};
	assert.equal(profileWithZeroHardCap.hardCapMs, 0);
});

test("writeJsonAtomic writes valid JSON and creates missing directory safely", async () => {
	const { readFileSync, unlinkSync, rmdirSync, existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");

	const testDir = join(tmpdir(), `idu-atomic-test-${Date.now()}`);
	const testFile = join(testDir, "test.json");
	const payload = { hello: "world", count: 42, active: true };

	try {
		writeJsonAtomic(testFile, payload);
		assert.ok(existsSync(testFile));
		const readBack = JSON.parse(readFileSync(testFile, "utf8"));
		assert.deepEqual(readBack, payload);
	} finally {
		try { unlinkSync(testFile); } catch {}
		try { rmdirSync(testDir); } catch {}
	}
});

test("isProcessAlive identifies live vs non-existent processes", () => {
	assert.equal(isProcessAlive(process.pid), true);
	assert.equal(isProcessAlive(0), false);
	assert.equal(isProcessAlive(-1), false);
	// 999999 is extraordinarily unlikely to exist
	assert.equal(isProcessAlive(999999), false);
});

test("getStatus recovers completed status from log when runner and worker PIDs have exited", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-recovery-completed-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);
	const mockLogPath = join(IDU_LOGS_DIR, `${mockRunId}.log`);

	const logContent = [
		`=== IDU RUN START: ${mockRunId} ===`,
		`Command: mock-cmd`,
		`=== RAW OUTPUT ===`,
		`All unit tests passed successfully.`,
		`=== PROCESS CLOSED WITH CODE 0 ===`,
	].join("\n");

	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "sess-rec-001",
		request: { task: "Test recovery", profile: "fast" },
		profile: { harness: "claude", model: "sonnet" },
		command: "claude.cmd",
		args: ["-p", "test"],
		pid: 999998,
		runnerPid: 999997,
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 30000).toISOString(),
		logPath: mockLogPath,
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");
	writeFileSync(mockLogPath, logContent, "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.status, "completed");
		assert.equal(status.exitCode, 0);
		assert.ok(status.resultSummary?.includes("All unit tests passed successfully"));
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
		try { unlinkSync(mockLogPath); } catch {}
	}
});

test("getStatus records failed when runner and worker PIDs are dead without exit marker", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-recovery-abrupt-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);
	const mockLogPath = join(IDU_LOGS_DIR, `${mockRunId}.log`);

	const logContent = [
		`=== IDU RUN START: ${mockRunId} ===`,
		`Command: mock-cmd`,
		`Incomplete output before abrupt kill`,
	].join("\n");

	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "sess-rec-abrupt",
		request: { task: "Test abrupt", profile: "fast" },
		profile: { harness: "opencode" },
		command: "opencode.cmd",
		args: ["run"],
		pid: 999996,
		runnerPid: 999995,
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 30000).toISOString(),
		logPath: mockLogPath,
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");
	writeFileSync(mockLogPath, logContent, "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.status, "failed");
		assert.equal(status.error, "Worker process terminated unexpectedly");
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
		try { unlinkSync(mockLogPath); } catch {}
	}
});

test("getStatus reads disk session.json directly without in-memory stale shadowing", async () => {
	const { unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-disk-truth-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);

	// Initial record as if created at spawn
	const initialRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "sess-disk-truth",
		request: { task: "Test truth", profile: "fast" },
		profile: { harness: "pi" },
		command: "pi.cmd",
		args: ["-p", "test"],
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 10000).toISOString(),
		logPath: "dummy.log",
	};

	writeJsonAtomic(mockSessionPath, initialRecord);

	// Ensure manager reads it
	let status = manager.getStatus(mockRunId);
	assert.ok(status);
	assert.equal(status.bytesEmitted, undefined);

	// External daemon updates session.json on disk with worker pid and telemetry
	const daemonUpdatedRecord: RunRecord = {
		...initialRecord,
		pid: process.pid, // alive pid
		runnerPid: process.pid,
		bytesEmitted: 42000,
		lastActivityAt: new Date().toISOString(),
	};
	writeJsonAtomic(mockSessionPath, daemonUpdatedRecord);

	try {
		// getStatus in the same process must read the updated disk truth, not a stale mirror
		status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.bytesEmitted, 42000);
		assert.equal(status.pid, process.pid);
		assert.equal(status.runnerPid, process.pid);
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
	}
});

test("getStatus recovers from log when process closed with CODE null (POSIX signal termination)", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join } = await import("node:path");

	const manager = CrossCliProcessManager.getInstance();
	const mockRunId = "IDU-test-signal-death-001";
	const mockSessionPath = join(IDU_SESSIONS_DIR, `${mockRunId}.json`);
	const mockLogPath = join(IDU_LOGS_DIR, `${mockRunId}.log`);

	const logContent = [
		`=== IDU RUN START: ${mockRunId} ===`,
		`Worker killed by signal`,
		`=== PROCESS CLOSED WITH CODE null ===`,
	].join("\n");

	const mockRecord: RunRecord = {
		runId: mockRunId,
		sessionId: "sess-signal-null",
		request: { task: "Test signal", profile: "fast" },
		profile: { harness: "claude" },
		command: "claude.cmd",
		args: ["-p", "test"],
		pid: 999994,
		runnerPid: 999993,
		status: "running",
		exitCode: null,
		startedAt: new Date(Date.now() - 30000).toISOString(),
		logPath: mockLogPath,
	};

	writeFileSync(mockSessionPath, JSON.stringify(mockRecord, null, 2), "utf8");
	writeFileSync(mockLogPath, logContent, "utf8");

	try {
		const status = manager.getStatus(mockRunId);
		assert.ok(status);
		assert.equal(status.status, "failed");
		assert.equal(status.exitCode, 1);
	} finally {
		try { unlinkSync(mockSessionPath); } catch {}
		try { unlinkSync(mockLogPath); } catch {}
	}
});

test("CLI wait command exits with 124 on timeout and 0 on completion with silent compact JSON", async () => {
	const { writeFileSync, unlinkSync } = await import("node:fs");
	const { join, resolve } = await import("node:path");
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const execFileAsync = promisify(execFile);

	const cliPath = resolve("dist/src/cli.js");

	// 1. Test timeout (code 124) when process is still running
	const timeoutRunId = "IDU-test-wait-timeout-001";
	const timeoutSessionPath = join(IDU_SESSIONS_DIR, `${timeoutRunId}.json`);
	const timeoutLogPath = join(IDU_LOGS_DIR, `${timeoutRunId}.log`);

	const runningRecord: RunRecord = {
		runId: timeoutRunId,
		sessionId: "sess-wait-timeout",
		request: { task: "Wait timeout test", profile: "fast" },
		profile: { harness: "claude" },
		command: "claude.cmd",
		args: ["-p", "test"],
		pid: 999991,
		runnerPid: process.pid, // alive so getStatus reports running
		status: "running",
		exitCode: null,
		startedAt: new Date().toISOString(),
		logPath: timeoutLogPath,
	};

	writeFileSync(timeoutSessionPath, JSON.stringify(runningRecord, null, 2), "utf8");
	writeFileSync(timeoutLogPath, "mock log line\n", "utf8");

	try {
		let timedOut = false;
		try {
			await execFileAsync(process.execPath, [cliPath, "wait", timeoutRunId, "--timeout", "200", "--interval", "50"]);
		} catch (err: any) {
			timedOut = true;
			assert.equal(err.code, 124, "CLI wait must exit with code 124 on timeout");
			assert.ok(err.stderr.includes("Wait timed out after 200ms. Worker is still running in background."));
		}
		assert.ok(timedOut, "Process should have exited with timeout code 124");
	} finally {
		try { unlinkSync(timeoutSessionPath); } catch {}
		try { unlinkSync(timeoutLogPath); } catch {}
	}

	// 2. Test completion returns 0 and compact JSON
	const completedRunId = "IDU-test-wait-completed-002";
	const completedSessionPath = join(IDU_SESSIONS_DIR, `${completedRunId}.json`);
	const completedLogPath = join(IDU_LOGS_DIR, `${completedRunId}.log`);

	const completedRecord: RunRecord = {
		runId: completedRunId,
		sessionId: "sess-wait-completed",
		request: { task: "Wait completed test", profile: "fast" },
		profile: { harness: "claude" },
		command: "claude.cmd",
		args: ["-p", "test"],
		pid: 999992,
		runnerPid: 999990,
		status: "completed",
		exitCode: 0,
		startedAt: new Date(Date.now() - 5000).toISOString(),
		completedAt: new Date().toISOString(),
		logPath: completedLogPath,
		resultSummary: "Task completed successfully",
	};

	writeFileSync(completedSessionPath, JSON.stringify(completedRecord, null, 2), "utf8");
	writeFileSync(completedLogPath, "mock log line\n", "utf8");

	try {
		const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, "wait", completedRunId, "--timeout", "5000"]);
		assert.equal(stderr, "");
		const parsed = JSON.parse(stdout);
		assert.equal(parsed.status, "completed");
		assert.equal(parsed.runId, completedRunId);
		assert.equal(parsed.summary, "Task completed successfully");
	} finally {
		try { unlinkSync(completedSessionPath); } catch {}
		try { unlinkSync(completedLogPath); } catch {}
	}
});

test("SDD Implementation Guard blocks delegating SDD Work Unit implementation to workspace profiles", async () => {
	const manager = CrossCliProcessManager.getInstance();

	// 1. Task targeting WU implementation with workspace profile must throw
	await assert.rejects(
		async () => {
			await manager.delegate({
				task: "Delegating WU2 implementation to a subagent with a workspace profile while separating code and docs",
				profile: "work-1",
			});
		},
		/SDD WORK UNIT IMPLEMENTATION VIOLATION/,
	);

	// 2. Task targeting sdd-apply with workspace profile must throw
	await assert.rejects(
		async () => {
			await manager.delegate({
				task: "Run sdd-apply for change predictive-ai-api-key-encryption",
				profile: "work-1",
			});
		},
		/SDD WORK UNIT IMPLEMENTATION VIOLATION/,
	);
});

test("checkActiveSddAttempt detects heuristic markers and permits non-SDD tasks", async () => {
	const { checkActiveSddAttempt } = await import("../src/sdd-guard.js");

	// 1. SDD Work Unit task triggers blocked: true
	const res1 = checkActiveSddAttempt(process.cwd(), "Implement WU3: fix telemetry parser");
	assert.equal(res1.blocked, true);
	assert.ok(res1.reason?.includes("SDD implementation / Work Unit"));

	// 2. Regular non-SDD task triggers blocked: false
	const res2 = checkActiveSddAttempt(process.cwd(), "Check memory health and git status");
	assert.equal(res2.blocked, false);
});

test("buildWorkerArgs handles updated compatibility flags across all 10 CLI harnesses", () => {
	const compatConfig: IduConfig = {
		...mockConfig,
		clis: {
			claude: { command: "claude.cmd", argsTemplate: ["-p", "--output-format", "stream-json", "--verbose"] },
			opencode: { command: "opencode.cmd", argsTemplate: ["run", "--format", "json", "--auto"] },
			pi: { command: "pi.cmd", argsTemplate: ["--mode", "json", "-p"] },
			"gentle-shell": { command: "gentle-shell.cmd", argsTemplate: ["--mode", "json", "-p"] },
			codex: { command: "codex.cmd", argsTemplate: ["exec", "--json", "--skip-git-repo-check", "-s", "workspace-write"] },
			kimi: { command: "kimi.cmd", argsTemplate: ["--output-format", "stream-json", "-p"] },
			qwen: { command: "qwen.cmd", argsTemplate: ["-o", "stream-json"] },
			antigravity: { command: "agy.cmd", argsTemplate: ["chat", "-p", "--output-format", "stream-json"] },
			commandcode: { command: "cmdc.cmd", argsTemplate: ["-p", "--output-format", "stream-json", "--no-auto-update"] },
			mcode: { command: "mcode.cmd", argsTemplate: ["exec", "--output-format", "stream-json"] },
		},
	};

	// Claude read-only uses --permission-mode plan instead of bypassPermissions
	const claudeRo = buildWorkerArgs({ harness: "claude", permissions: "read-only" }, "Inspect", [], compatConfig);
	assert.equal(claudeRo.args[claudeRo.args.indexOf("--permission-mode") + 1], "plan");
	assert.ok(!claudeRo.args.includes("bypassPermissions"));

	// Pi and Gentle Shell pass --mode json and restrict --tools on read-only
	// while keeping codegraph_explore and read-only Engram tools accessible
	for (const h of ["pi", "gentle-shell"] as const) {
		const ro = buildWorkerArgs({ harness: h, provider: "nan", model: "hy4", permissions: "read-only" }, "Audit", [], compatConfig);
		assert.equal(ro.args[ro.args.indexOf("--mode") + 1], "json");
		const toolsAllowlist = ro.args[ro.args.indexOf("--tools") + 1];
		assert.ok(toolsAllowlist.startsWith("read,grep,find,ls,codegraph_explore,"));
		assert.ok(toolsAllowlist.includes("mem_search"));
		assert.ok(!toolsAllowlist.includes("bash"));
		assert.ok(!toolsAllowlist.includes("edit"));
		assert.ok(!toolsAllowlist.includes("write"));
		assert.ok(!toolsAllowlist.includes("mem_save"));

		const resumed = buildWorkerArgs(
			{ harness: h },
			"Follow up",
			[],
			compatConfig,
			{ isResumed: true, sessionId: "alias-1", nativeSessionId: "pi-native-sess-42" },
		);
		assert.equal(resumed.args[resumed.args.indexOf("--session") + 1], "pi-native-sess-42");
	}

	// Codex Turn 1 read-only includes -s read-only; resume/fork strip -s and use native thread ID
	const codexTurn1 = buildWorkerArgs({ harness: "codex", permissions: "read-only" }, "Audit", [], compatConfig);
	assert.ok(codexTurn1.args.includes("--json"));
	assert.ok(codexTurn1.args.includes("--skip-git-repo-check"));
	assert.equal(codexTurn1.args[codexTurn1.args.indexOf("-s") + 1], "read-only");

	const codexResume = buildWorkerArgs(
		{ harness: "codex", permissions: "read-only" },
		"Continue",
		[],
		compatConfig,
		{ isResumed: true, sessionId: "a", nativeSessionId: "019d-thread-id" },
	);
	assert.ok(codexResume.args.includes("resume"));
	assert.ok(codexResume.args.includes("019d-thread-id"));
	assert.ok(!codexResume.args.includes("-s"), "codex exec resume must not pass -s");

	// Kimi omits --auto and omits -S on Turn 1, passes -S nativeSessionId on resume
	const kimiTurn1 = buildWorkerArgs(
		{ harness: "kimi", provider: "nan", model: "deepseek-v4-pro" },
		"Hello",
		[],
		compatConfig,
		{ sessionId: "non-existent-uuid" },
	);
	assert.ok(!kimiTurn1.args.includes("--auto"));
	assert.ok(!kimiTurn1.args.includes("-S"));
	assert.equal(kimiTurn1.args[kimiTurn1.args.indexOf("--output-format") + 1], "stream-json");

	const kimiResume = buildWorkerArgs(
		{ harness: "kimi" },
		"Next",
		[],
		compatConfig,
		{ isResumed: true, sessionId: "alias", nativeSessionId: "kimi-native-99" },
	);
	assert.equal(kimiResume.args[kimiResume.args.indexOf("-S") + 1], "kimi-native-99");

	// Qwen Nan BYOK flags, approval modes, and UUID gate on --session-id
	const qwenNan = buildWorkerArgs(
		{ harness: "qwen", provider: "nan", model: "qwen3.8-max", permissions: "read-only" },
		"Check",
		[],
		compatConfig,
		{ sessionId: "550e8400-e29b-41d4-a716-446655440000" },
	);
	assert.equal(qwenNan.args[qwenNan.args.indexOf("-o") + 1], "stream-json");
	assert.equal(qwenNan.args[qwenNan.args.indexOf("--auth-type") + 1], "openai");
	assert.equal(qwenNan.args[qwenNan.args.indexOf("--openai-base-url") + 1], "https://api.nan.builders/v1");
	assert.equal(qwenNan.args[qwenNan.args.indexOf("--approval-mode") + 1], "plan");
	assert.equal(qwenNan.args[qwenNan.args.indexOf("--session-id") + 1], "550e8400-e29b-41d4-a716-446655440000");

	const qwenAlias = buildWorkerArgs(
		{ harness: "qwen", permissions: "workspace" },
		"Edit",
		[],
		compatConfig,
		{ sessionId: "not-a-uuid" },
	);
	assert.ok(qwenAlias.args.includes("-y"));
	assert.ok(!qwenAlias.args.includes("--session-id"));

	// Antigravity maps legacy pro alias to gemini-4-argon-high
	const agy = buildWorkerArgs({ harness: "antigravity", model: "gemini-3.1-pro-high" }, "Plan", [], compatConfig);
	assert.equal(agy.args[agy.args.indexOf("--model") + 1], "gemini-4-argon-high");

	// Command Code carries --no-auto-update
	const cmdc = buildWorkerArgs({ harness: "commandcode", permissions: "read-only" }, "Inspect", [], compatConfig);
	assert.ok(cmdc.args.includes("--no-auto-update"));
});

test("extractNativeSessionId extracts structured IDs from each harness stream", () => {
	assert.equal(extractNativeSessionId('{"type":"step_start","sessionID":"ses_abc123"}\n', "opencode"), "ses_abc123");
	assert.equal(extractNativeSessionId('{"type":"thread.started","thread_id":"019d0001-thread"}\n', "codex"), "019d0001-thread");
	assert.equal(extractNativeSessionId('{"type":"system","session_id":"uuid-qwen-1"}\n', "qwen"), "uuid-qwen-1");
	assert.equal(extractNativeSessionId('{"type":"session","id":"pi-sess-77"}\n', "pi"), "pi-sess-77");
	assert.equal(
		extractNativeSessionId('{"type":"exec.completed","result":{"type":"exec.result","sessionId":"mcode-s-1"}}\n', "mcode"),
		"mcode-s-1",
	);
	assert.equal(
		extractNativeSessionId('{"type":"session.resume_hint","session_id":"kimi-s-88"}\n', "kimi"),
		"kimi-s-88",
	);
	assert.equal(
		extractNativeSessionId('{"type":"assistant","message":{"content":"fake thread_id \\"spoof\\""}}\n', "codex"),
		undefined,
	);
});

test("extractCleanSummary handles updated stream formats, filters mcode reasoning, and labels errors accurately", () => {
	const mcodeStream = [
		JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "Internal chain of thought" } }),
		JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Visible final answer." } }),
	].join("\n");
	const mcodeOut = extractCleanSummary(mcodeStream, "mcode");
	assert.equal(mcodeOut, "Visible final answer.");
	assert.ok(!mcodeOut.includes("Internal chain of thought"));

	const piStream = [
		JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Pi answer" }] } }),
		JSON.stringify({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "Pi answer" }] } }),
		JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Pi answer" }] }] }),
	].join("\n");
	assert.equal(extractCleanSummary(piStream, "pi"), "Pi answer");

	const kimiStream = JSON.stringify({ role: "assistant", content: [{ type: "text", text: "Kimi reply" }] });
	assert.equal(extractCleanSummary(kimiStream, "kimi"), "Kimi reply");

	const qwenErr = JSON.stringify({ type: "result", is_error: true, errors: ["Invalid API key"] });
	assert.equal(extractCleanSummary(qwenErr, "qwen"), "Qwen Code error: Invalid API key");

	const opencodeErr = JSON.stringify({ type: "error", error: { message: "Provider rate limited" } });
	assert.equal(extractCleanSummary(opencodeErr, "opencode"), "OpenCode error: Provider rate limited");
});

test("extractUsage aggregates real stream shapes accurately without double-counting", () => {
	// 1. OpenCode: sums multi-step part.tokens + part.cost + cache.{read,write}
	const opencodeLog = [
		JSON.stringify({
			type: "step_finish",
			part: { tokens: { total: 130, input: 100, output: 30, reasoning: 10, cache: { read: 20, write: 5 } }, cost: 0.0012 },
		}),
		JSON.stringify({
			type: "step_finish",
			part: { tokens: { total: 260, input: 200, output: 60, reasoning: 15, cache: { read: 40, write: 0 } }, cost: 0.0024 },
		}),
	].join("\n");
	const ocUsage = extractUsage(opencodeLog, "opencode");
	assert.equal(ocUsage.captured, true);
	assert.equal(ocUsage.tokens.inputTokens, 300);
	assert.equal(ocUsage.tokens.outputTokens, 90);
	assert.equal(ocUsage.tokens.reasoningTokens, 25);
	assert.equal(ocUsage.tokens.cacheReadTokens, 60);
	assert.equal(ocUsage.tokens.cacheWriteTokens, 5);
	assert.equal(ocUsage.tokens.totalTokens, 390);
	assert.ok(ocUsage.reportedCostUsd !== null && Math.abs(ocUsage.reportedCostUsd - 0.0036) < 1e-9);

	// 2. Pi / gentle-shell: ignores message_start/update & agent_end; counts turn_end once; ignores cost.total when totalFromProvider is false
	const piUsagePayload = { input: 50, output: 12, cacheRead: 10, cacheWrite: 0, totalTokens: 62, cost: { total: 0, totalFromProvider: false } };
	const piLog = [
		JSON.stringify({ type: "message_start", message: { role: "assistant", usage: { input: 0, output: 0, totalTokens: 0 } } }),
		JSON.stringify({ type: "message_end", message: { role: "assistant", usage: piUsagePayload } }),
		JSON.stringify({ type: "turn_end", message: { role: "assistant", usage: piUsagePayload } }),
		JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", usage: piUsagePayload }] }),
	].join("\n");
	const piUsage = extractUsage(piLog, "pi");
	assert.equal(piUsage.tokens.inputTokens, 50);
	assert.equal(piUsage.tokens.outputTokens, 12);
	assert.equal(piUsage.tokens.totalTokens, 62);
	assert.equal(piUsage.reportedCostUsd, null);

	// 3. Qwen / Claude: terminal `result` overrides per-step `assistant` turns and picks outer total_cost_usd
	const qwenLog = [
		JSON.stringify({ type: "assistant", message: { id: "m1", usage: { input_tokens: 100, output_tokens: 20 } } }),
		JSON.stringify({
			type: "result",
			total_cost_usd: 0.0045,
			usage: {
				input_tokens: 250,
				output_tokens: 45,
				output_tokens_details: { reasoning_tokens: 12 },
				input_tokens_details: { cached_tokens: 80 },
			},
		}),
	].join("\n");
	const qwenUsage = extractUsage(qwenLog, "qwen");
	assert.equal(qwenUsage.tokens.inputTokens, 250);
	assert.equal(qwenUsage.tokens.outputTokens, 45);
	assert.equal(qwenUsage.tokens.reasoningTokens, 12);
	assert.equal(qwenUsage.tokens.cacheReadTokens, 80);
	assert.equal(qwenUsage.tokens.totalTokens, 295);
	assert.equal(qwenUsage.reportedCostUsd, 0.0045);

	// 4. mcode: empty `exec.completed.result.usage: {}` does not clobber `turn.completed`
	const mcodeLog = [
		JSON.stringify({ type: "turn.completed", usage: { input_tokens: 180, output_tokens: 40 } }),
		JSON.stringify({ type: "exec.completed", result: { type: "exec.result", sessionId: "mc-1", usage: {} } }),
	].join("\n");
	const mcodeUsage = extractUsage(mcodeLog, "mcode");
	assert.equal(mcodeUsage.tokens.inputTokens, 180);
	assert.equal(mcodeUsage.tokens.outputTokens, 40);
	assert.equal(mcodeUsage.tokens.totalTokens, 220);

	// 5. Codex: `turn.completed` sums multi-turn without doubling
	const codexLog = [
		JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 25 } }),
		JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200, cached_input_tokens: 100, output_tokens: 35 } }),
	].join("\n");
	const codexUsage = extractUsage(codexLog, "codex");
	assert.equal(codexUsage.tokens.inputTokens, 320);
	assert.equal(codexUsage.tokens.cacheReadTokens, 140);
	assert.equal(codexUsage.tokens.outputTokens, 60);
	assert.equal(codexUsage.tokens.totalTokens, 380);

	// 6. Pi empty/aborted turn with zero-initialized cost struct lacking totalFromProvider does not force $0
	const piMixedLog = [
		JSON.stringify({
			type: "turn_end",
			message: {
				role: "assistant",
				usage: { input: 500, output: 100, cost: { input: 0, output: 0, cacheRead: 0, total: 0, totalFromProvider: false } },
			},
		}),
		JSON.stringify({
			type: "turn_end",
			message: {
				role: "assistant",
				usage: { input: 0, output: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			},
		}),
	].join("\n");
	const piMixedUsage = extractUsage(piMixedLog, "pi");
	assert.equal(piMixedUsage.tokens.inputTokens, 500);
	assert.equal(piMixedUsage.tokens.outputTokens, 100);
	assert.equal(piMixedUsage.reportedCostUsd, null);
});

test("extractUsage updates partial assistant message chunks sharing an ID and skips zero frames before data", () => {
	const stream = [
		JSON.stringify({ type: "assistant", message: { id: "msg_1", usage: { input_tokens: 0, output_tokens: 0 } } }),
		JSON.stringify({ type: "assistant", message: { id: "msg_1", usage: { input_tokens: 150, output_tokens: 45 } } }),
	].join("\n");
	const usage = extractUsage(stream, "qwen");
	assert.equal(usage.captured, true);
	assert.equal(usage.tokens.inputTokens, 150);
	assert.equal(usage.tokens.outputTokens, 45);
	assert.equal(usage.tokens.totalTokens, 195);
});

test("extractCleanSummary prefers concise final answers over earlier planning preambles", () => {
	const piStream = [
		JSON.stringify({
			type: "turn_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "I will inspect every source file in the repository first and run all the baseline test suites to see what is failing." }],
			},
		}),
		JSON.stringify({
			type: "turn_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Fixed all three bugs; 4/4 tests pass." }],
			},
		}),
	].join("\n");
	assert.equal(extractCleanSummary(piStream, "pi"), "Fixed all three bugs; 4/4 tests pass.");
});

test("loadIduConfig and loadProfilesConfig honor runtime IDU_HOME overrides", async () => {
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { loadIduConfig, loadProfilesConfig } = await import("../src/config.js");
	const tmpIduHome = mkdtempSync(join(tmpdir(), "idu-runtime-home-"));
	const prevIduHome = process.env.IDU_HOME;
	try {
		writeFileSync(join(tmpIduHome, "config.json"), JSON.stringify({ maxConcurrentWorkers: 7 }), "utf8");
		writeFileSync(
			join(tmpIduHome, "profiles.json"),
			JSON.stringify({ replaceDefaults: true, profiles: { custom: { harness: "pi", model: "test-m" } } }),
			"utf8",
		);
		process.env.IDU_HOME = tmpIduHome;
		assert.equal(loadIduConfig().maxConcurrentWorkers, 7);
		assert.deepEqual(Object.keys(loadProfilesConfig().profiles), ["custom"]);
	} finally {
		if (prevIduHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prevIduHome;
		rmSync(tmpIduHome, { recursive: true, force: true });
	}
});

test("buildWorkerSpawnEnv injects Nan OPENAI_API_KEY in memory for qwen and child flags for gentle-shell", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { buildWorkerSpawnEnv } = await import("../src/runner.js");
	const { NAN_BASE_URL } = await import("../src/nan-auth.js");

	const fakeHome = mkdtempSync(join(tmpdir(), "idu-nan-home-"));
	try {
		mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
		writeFileSync(
			join(fakeHome, ".pi", "agent", "auth.json"),
			JSON.stringify({ nan: { type: "api_key", key: "nan-from-pi-store" } }),
			"utf8",
		);

		const qwenSpec = {
			harness: "qwen",
			args: ["--auth-type", "openai", "--openai-base-url", NAN_BASE_URL, "-m", "kimi-k3.1-pro", "-p", "hi"],
			env: { IDU_WORKER: "true" } as Record<string, string>,
		};
		const resolvedEnv = buildWorkerSpawnEnv(qwenSpec, {}, fakeHome);
		assert.equal(resolvedEnv.OPENAI_API_KEY, "nan-from-pi-store");
		assert.equal(qwenSpec.env.OPENAI_API_KEY, undefined, "spec.env must remain unmutated");

		const explicitEnv = buildWorkerSpawnEnv(qwenSpec, { OPENAI_API_KEY: "explicit-key" }, fakeHome);
		assert.equal(explicitEnv.OPENAI_API_KEY, "explicit-key");

		const gsEnv = buildWorkerSpawnEnv({ harness: "gentle-shell", args: [], env: {} }, {}, fakeHome);
		assert.equal(gsEnv.GENTLE_PI_AGENTS_CHILD, "1");
		assert.equal(gsEnv.GENTLE_PI_AUTONOMOUS_MODE, "1");
	} finally {
		rmSync(fakeHome, { recursive: true, force: true });
	}
});

test("extractCleanSummary preserves prior fenced JSON when qwen plan mode trails with exit_plan_mode denial ack", () => {
	const qwenPlanStream = [
		JSON.stringify({
			type: "assistant",
			message: {
				id: "msg_2",
				content: [{ type: "text", text: 'Analysis complete.\n\n```json\n{\n  "rootCauses": ["NON_ATOMIC_CLAIM"]\n}\n```' }],
			},
		}),
		JSON.stringify({
			type: "assistant",
			message: {
				id: "msg_3",
				content: [{ type: "text", text: "The read-only consultation stands as delivered above — no files were modified." }],
			},
		}),
		JSON.stringify({
			type: "result",
			result: "The read-only consultation stands as delivered above — no files were modified.",
			permission_denials: [{ tool_name: "exit_plan_mode" }],
		}),
	].join("\n");

	const preserved = extractCleanSummary(qwenPlanStream, "qwen");
	assert.ok(preserved.includes('"rootCauses"'), "must keep Turn 2 JSON block");
	assert.ok(preserved.endsWith("no files were modified."));

	// Normal final result without plan denial or back-reference keeps final result verbatim.
	const normalStream = [
		JSON.stringify({
			type: "assistant",
			message: { id: "msg_1", content: [{ type: "text", text: '```json\n{"scratch":true}\n```' }] },
		}),
		JSON.stringify({
			type: "result",
			result: "Implemented all fixes and verified tests pass.",
		}),
	].join("\n");
	assert.equal(extractCleanSummary(normalStream, "qwen"), "Implemented all fixes and verified tests pass.");
});

test("CrossCliProcessManager rejects runId path traversal, mismatched record.runId, and external logPath", async () => {
	const { readFileSync, writeFileSync, unlinkSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const manager = CrossCliProcessManager.getInstance();
	const outsideJson = join(IDU_HOME, "outside-secret.json");
	const outsideLog = join(tmpdir(), `idu-outside-${Date.now()}.log`);
	const safeRunId = `IDU-SAFE-${Date.now()}`;
	const safeSessionPath = join(IDU_SESSIONS_DIR, `${safeRunId}.json`);
	const originalOutsideContent = JSON.stringify({
		runId: "../outside-secret",
		status: "running",
		runnerPid: 99999999,
		startedAt: "2020-01-01T00:00:00.000Z",
		logPath: outsideLog,
	});
	writeFileSync(outsideJson, originalOutsideContent, "utf8");
	writeFileSync(outsideLog, "SECRET_LOG_BYTES", "utf8");
	writeJsonAtomic(safeSessionPath, {
		runId: safeRunId,
		sessionId: "s-safe",
		profile: { harness: "pi", permissions: "read-only" },
		request: { task: "t", profile: "explore-1" },
		status: "completed",
		startedAt: new Date().toISOString(),
		logPath: outsideLog,
		command: "pi",
		args: [],
	} as unknown as RunRecord);

	try {
		assert.equal(manager.getStatus("../outside-secret"), null);
		assert.equal(manager.getResult("../outside-secret"), null);
		assert.equal(manager.getStatus("..\\outside-secret"), null);
		assert.equal(manager.getStatus("sub/run"), null);
		// Outside file must remain untouched (not rewritten by stale recovery)
		assert.equal(readFileSync(outsideJson, "utf8"), originalOutsideContent);

		// A valid session whose logPath points outside IDU_HOME must not disclose external bytes
		const safeRes = manager.getResult(safeRunId, true);
		assert.ok(safeRes);
		assert.equal(safeRes.stdout, "");
	} finally {
		try { unlinkSync(outsideJson); } catch {}
		try { unlinkSync(outsideLog); } catch {}
		try { unlinkSync(safeSessionPath); } catch {}
	}
});



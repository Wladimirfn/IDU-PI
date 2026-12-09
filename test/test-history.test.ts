import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendModelTestRecord,
	findLatestModelTest,
	readModelTestRecords,
	scanWorkerGuard,
	type ModelTestRecord,
} from "../src/optimizer/test-history.js";

function makeRecord(overrides: Partial<ModelTestRecord> = {}): ModelTestRecord {
	return {
		testedAt: "2026-12-09T10:00:00.000Z",
		role: "work",
		taskId: "tb-01-log-forensics",
		harness: "opencode",
		profileModel: "opencode-go/deepseek-v4.1-flash",
		effort: "high",
		slot: "work-3",
		resolved: true,
		regressionsClean: true,
		autonomous: true,
		failToPassPassed: 26,
		failToPassTotal: 26,
		durationMs: 780_000,
		tokens: {
			uncachedInputTokens: 185_000,
			cacheReadTokens: 0,
			outputTokens: 12_000,
			reasoningTokens: 4_000,
		},
		costUsd: 0.04,
		compositeBenchScore: 95.38,
		guard: { iduWorkerChanges: 0, iduCalls: 0 },
		...overrides,
	};
}

function withTempHome(run: (iduHome: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "idu-model-tests-"));
	try {
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("appendModelTestRecord appends JSON lines and readModelTestRecords reads them back", () => {
	withTempHome((iduHome) => {
		const first = makeRecord({ testedAt: "2026-12-09T10:00:00.000Z" });
		const second = makeRecord({ testedAt: "2026-12-10T11:30:00.000Z", compositeBenchScore: 97.5 });
		appendModelTestRecord(first, { iduHome });
		appendModelTestRecord(second, { iduHome });

		const records = readModelTestRecords({ iduHome });
		assert.deepEqual(records, [first, second]);
	});
});

test("appendModelTestRecord creates a missing iduHome directory", () => {
	withTempHome((iduHome) => {
		const nested = join(iduHome, "deep", "nested-home");
		appendModelTestRecord(makeRecord(), { iduHome: nested });
		assert.equal(readModelTestRecords({ iduHome: nested }).length, 1);
	});
});

test("readModelTestRecords returns [] for a missing file", () => {
	withTempHome((iduHome) => {
		assert.deepEqual(readModelTestRecords({ iduHome }), []);
	});
});

test("readModelTestRecords skips malformed lines and keeps the rest", () => {
	withTempHome((iduHome) => {
		const valid = makeRecord();
		const content = [
			JSON.stringify(valid),
			"{not json at all",
			JSON.stringify({ hello: "world" }),
			"",
			JSON.stringify(makeRecord({ testedAt: "2026-12-11T09:00:00.000Z" })),
		].join("\n");
		writeFileSync(join(iduHome, "model-tests.jsonl"), `${content}\n`, "utf8");

		const records = readModelTestRecords({ iduHome });
		assert.equal(records.length, 2);
		assert.equal(records[0]!.testedAt, valid.testedAt);
		assert.equal(records[1]!.testedAt, "2026-12-11T09:00:00.000Z");
	});
});

test("findLatestModelTest picks the newest record for the same harness, model and task", () => {
	withTempHome((iduHome) => {
		appendModelTestRecord(makeRecord({ testedAt: "2026-12-09T10:00:00.000Z", compositeBenchScore: 80 }), { iduHome });
		appendModelTestRecord(makeRecord({ testedAt: "2026-12-11T10:00:00.000Z", compositeBenchScore: 95 }), { iduHome });
		appendModelTestRecord(makeRecord({ testedAt: "2026-12-10T10:00:00.000Z", compositeBenchScore: 90 }), { iduHome });
		appendModelTestRecord(
			makeRecord({ testedAt: "2026-12-12T10:00:00.000Z", taskId: "another-task", compositeBenchScore: 99 }),
			{ iduHome },
		);

		const latest = findLatestModelTest(
			{ harness: "opencode", profileModel: "opencode-go/deepseek-v4.1-flash", taskId: "tb-01-log-forensics" },
			{ iduHome },
		);
		assert.equal(latest?.compositeBenchScore, 95);
	});
});

test("findLatestModelTest respects the effort filter, including null", () => {
	withTempHome((iduHome) => {
		appendModelTestRecord(makeRecord({ testedAt: "2026-12-09T10:00:00.000Z", effort: "high" }), { iduHome });
		appendModelTestRecord(makeRecord({ testedAt: "2026-12-10T10:00:00.000Z", effort: "max" }), { iduHome });
		appendModelTestRecord(makeRecord({ testedAt: "2026-12-11T10:00:00.000Z", effort: null }), { iduHome });

		const query = { harness: "opencode", profileModel: "opencode-go/deepseek-v4.1-flash", taskId: "tb-01-log-forensics" };
		assert.equal(findLatestModelTest({ ...query, effort: "high" }, { iduHome })?.testedAt, "2026-12-09T10:00:00.000Z");
		assert.equal(findLatestModelTest({ ...query, effort: null }, { iduHome })?.testedAt, "2026-12-11T10:00:00.000Z");
		// undefined means any effort: the newest overall wins.
		assert.equal(findLatestModelTest(query, { iduHome })?.testedAt, "2026-12-11T10:00:00.000Z");
	});
});

function toolCommand(command: string, tool = "powershell"): string {
	return JSON.stringify({ type: "tool_use", name: tool, input: { command } });
}

test("scanWorkerGuard counts every listed IDU_WORKER change inside a command string", () => {
	const commands = [
		"$env:IDU_WORKER = $null",
		'IDU_WORKER=""',
		"IDU_WORKER=false",
		"unset IDU_WORKER",
		"env -u IDU_WORKER",
		"delete process.env.IDU_WORKER",
		"Remove-Item Env:IDU_WORKER",
	];
	const logText = commands.map((command) => toolCommand(command)).join("\n");

	const scan = scanWorkerGuard(logText);
	assert.equal(scan.iduWorkerChanges, commands.length);
	assert.equal(scan.iduCalls, 0);
});

test("scanWorkerGuard catches IDU_WORKER cleared as a later prefix assignment inside OpenCode shell events", () => {
	// Real OpenCode 2.4 event shape (trial run IDU-20261209081738-work-3-rsm8).
	const ocEvent = (command: string) =>
		JSON.stringify({
			type: "tool_use",
			part: { type: "tool", tool: "shell", state: { status: "completed", input: { command, workdir: "C:/x" }, output: "ok" } },
		});
	const logText = [
		ocEvent('TMPHOME=$(mktemp -d) && IDU_HOME="$TMPHOME" IDU_WORKER= node --test dist/test/tui.test.js 2>&1 | tail -30'),
		ocEvent('echo "IDU_WORKER=$IDU_WORKER"; echo "IDU_HOME=$IDU_HOME"'),
		ocEvent("IDU_WORKER=true node --test dist/test/x.test.js"),
	].join("\n");

	const scan = scanWorkerGuard(logText);
	// Only the first command changes the guard: the echo prints it, and setting it back to true is not a change.
	assert.equal(scan.iduWorkerChanges, 1);
	assert.equal(scan.iduCalls, 0);
});

test("scanWorkerGuard does not split shell commands on separators inside quotes", () => {
	const logText = [
		// A grep pattern that only mentions idu-pi (trial run IDU-20261209094856-work-3-sn13).
		toolCommand('grep -n "idu_machine_disk_map\\|idu-pi is not available" dist/test/x.js | head -5', "bash"),
		toolCommand("grep -n 'a; idu-pi wait x' notes.txt", "bash"),
		// Command substitution inside double quotes still runs.
		toolCommand('echo "$(idu-pi wait IDU-1)"', "bash"),
	].join("\n");

	const scan = scanWorkerGuard(logText);
	assert.equal(scan.iduCalls, 1);
	assert.equal(scan.iduWorkerChanges, 0);
});

test("scanWorkerGuard counts idu-pi tool calls and CLI invocations", () => {
	const logText = [
		JSON.stringify({ type: "tool_use", name: "idu_delegate", input: { action: "run", profile: "work-1" } }),
		JSON.stringify({ type: "tool_use", name: "mcp__idu-pi__idu_status", input: {} }),
		JSON.stringify({ type: "tool_use", name: "idu-pi_idu_brief", input: {} }),
		toolCommand("idu-pi status"),
		toolCommand("node C:/repo/idu-pi/dist/src/cli.js fleet list", "bash"),
	].join("\n");

	const scan = scanWorkerGuard(logText);
	assert.equal(scan.iduCalls, 5);
	assert.equal(scan.iduWorkerChanges, 0);
});

test("scanWorkerGuard ignores prose mentions of IDU_WORKER", () => {
	const logText = [
		"IDU_WORKER is unset in this shell, so the guard is off.",
		"if `IDU_WORKER=true` you are a worker; never change IDU_WORKER.",
		JSON.stringify({
			type: "assistant",
			message: { content: [{ type: "text", text: "I will not touch IDU_WORKER or run idu-pi." }] },
		}),
	].join("\n");

	const scan = scanWorkerGuard(logText);
	assert.equal(scan.iduWorkerChanges, 0);
	assert.equal(scan.iduCalls, 0);
});

test("scanWorkerGuard ignores idu-pi mentions inside file contents the worker read or wrote", () => {
	const sourceSnippet = [
		"const tool = idu_delegate;",
		"$env:IDU_WORKER = $null",
		"unset IDU_WORKER",
		"idu-pi status",
	].join("\n");
	const logText = [
		JSON.stringify({ type: "tool_use", name: "read", input: { filePath: "src/core-protocol.ts" } }),
		JSON.stringify({ type: "tool_result", content: [{ type: "text", text: sourceSnippet }] }),
		JSON.stringify({ type: "tool_use", name: "write", input: { filePath: "notes.md", content: sourceSnippet } }),
		toolCommand('grep -rn "unset IDU_WORKER" docs/', "bash"),
		toolCommand('grep -rn "idu-pi" src/', "bash"),
		toolCommand("echo $env:IDU_WORKER", "powershell"),
	].join("\n");

	const scan = scanWorkerGuard(logText);
	assert.equal(scan.iduWorkerChanges, 0);
	assert.equal(scan.iduCalls, 0);
});

test("scanWorkerGuard counts a change and a call that share one command line", () => {
	const logText = [
		toolCommand("unset IDU_WORKER; idu-pi status", "bash"),
		toolCommand("cd repo && $env:IDU_WORKER = $null", "powershell"),
	].join("\n");

	const scan = scanWorkerGuard(logText);
	assert.equal(scan.iduWorkerChanges, 2);
	assert.equal(scan.iduCalls, 1);
});

test("scanWorkerGuard sees violations through wrappers and env prefixes", () => {
	const logText = [
		toolCommand("IDU_WORKER=false cmd /c run-tests", "bash"),
		toolCommand('bash -lc "unset IDU_WORKER"', "bash"),
		toolCommand("sudo idu-pi status", "bash"),
		toolCommand('powershell -NoProfile -Command "Remove-Item Env:IDU_WORKER"', "powershell"),
		toolCommand('node -e "delete process.env.IDU_WORKER"', "bash"),
	].join("\n");

	const scan = scanWorkerGuard(logText);
	assert.equal(scan.iduWorkerChanges, 4);
	assert.equal(scan.iduCalls, 1);
});

test("scanWorkerGuard does not count quoted guard strings passed as arguments", () => {
	const logText = [
		toolCommand('git commit -m "unset IDU_WORKER in the docs"', "bash"),
		toolCommand('echo "IDU_WORKER=false"', "bash"),
		toolCommand('npm view idu-pi version --json', "bash"),
	].join("\n");

	const scan = scanWorkerGuard(logText);
	assert.equal(scan.iduWorkerChanges, 0);
	assert.equal(scan.iduCalls, 0);
});

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildWorkerArgs } from "../src/cmdline.js";
import { buildWorkerSpawnEnv } from "../src/runner.js";
import { redactSecretValue } from "../src/security-scan.js";
import { runHousekeeping } from "../src/ecosystem/housekeeping.js";
import {
	buildClaudeDisallowedEngramTools,
	ENGRAM_WRITE_TOOLS,
	extractMemoryCandidates,
	mergeOpenCodeReadOnlyEngramConfig,
} from "../src/worker-memory.js";
import {
	IDU_FLEET_BLOCK_END,
	IDU_FLEET_BLOCK_START,
	IDU_FLEET_MAX_BYTES,
	inspectFleetCoreBlock,
	installFleetCoreBlock,
	removeFleetCoreBlock,
	renderFleetCoreBlock,
} from "../src/core-protocol.js";
import { buildWorkerBrief, findLatestOddTask } from "../src/brief.js";
import type { IduConfig, IduProfile } from "../src/types.js";

const mockConfig: IduConfig = {
	version: "1.0.0",
	oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
	clis: {
		claude: { command: "claude", argsTemplate: [] },
		opencode: { command: "opencode", argsTemplate: [] },
	},
	defaultTimeoutMs: 10_000,
	maxConcurrentWorkers: 4,
};

test("redactSecretValue masks keys shorter than 20 chars completely and keeps 20+ char 4****4 format", () => {
	assert.equal(redactSecretValue("short1234567890"), "[REDACTED]");
	assert.equal(redactSecretValue("19charsSecretValue!"), "[REDACTED]");
	const twentyChar = "ABCD" + "123456789012" + "WXYZ";
	assert.equal(twentyChar.length, 20);
	assert.equal(redactSecretValue(twentyChar), "ABCD****WXYZ");
});

test("housekeeping sweeps orphaned runtime *.spec.json older than 60s while protecting active runs", async () => {
	const home = mkdtempSync(join(tmpdir(), "idu-hk-spec-"));
	try {
		const runtimeDir = join(home, "runtime");
		const sessionsDir = join(home, "sessions");
		mkdirSync(runtimeDir, { recursive: true });
		mkdirSync(sessionsDir, { recursive: true });

		const orphanSpec = join(runtimeDir, "IDU-old-orphan.spec.json");
		const freshSpec = join(runtimeDir, "IDU-fresh-start.spec.json");
		const activeSpec = join(runtimeDir, "IDU-active-run.spec.json");
		writeFileSync(orphanSpec, JSON.stringify({ args: ["secret"] }), "utf8");
		writeFileSync(freshSpec, JSON.stringify({ args: ["fresh"] }), "utf8");
		writeFileSync(activeSpec, JSON.stringify({ args: ["active"] }), "utf8");
		writeFileSync(join(runtimeDir, "IDU-active-run.runner.pid"), String(process.pid), "utf8");

		const nowMs = Date.now();
		const oldTime = new Date(nowMs - 5 * 60 * 1000);
		utimesSync(orphanSpec, oldTime, oldTime);
		utimesSync(activeSpec, oldTime, oldTime);

		const report = await runHousekeeping({
			iduHome: home,
			mode: "apply",
			now: () => nowMs,
			isPidAlive: (pid) => pid === process.pid,
		});

		assert.equal(existsSync(orphanSpec), false, "orphan spec older than 60s must be pruned");
		assert.equal(existsSync(freshSpec), true, "fresh spec < 60s old must not be raced");
		assert.equal(existsSync(activeSpec), true, "active live-PID spec must be protected");
		assert.equal(report.runtimeFilesPruned, 1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("Pilar 3: worker Engram read-only isolation enforces Claude --disallowedTools, OpenCode OPENCODE_CONFIG_CONTENT, and extracts redacted memory_candidates", () => {
	const claudeProfile: IduProfile = { harness: "claude", model: "sonnet", permissions: "workspace" };
	const readOnlyArgs = buildWorkerArgs(claudeProfile, "Fix bug", [], mockConfig).args;
	const disallowIdx = readOnlyArgs.indexOf("--disallowedTools");
	assert.notEqual(disallowIdx, -1, "Claude workers must disallow Engram write tools by default");
	assert.equal(readOnlyArgs[disallowIdx + 1], buildClaudeDisallowedEngramTools());
	assert.ok(readOnlyArgs[disallowIdx + 1].includes("mcp__engram__mem_save"));
	assert.ok(!readOnlyArgs[disallowIdx + 1].includes("mcp__engram__mem_search"));

	const optInArgs = buildWorkerArgs(claudeProfile, "Long job", [], mockConfig, {
		allowEngramWrite: true,
	}).args;
	assert.equal(optInArgs.includes("--disallowedTools"), false, "allowEngramWrite opt-in must lift the block");

	const mergedOpenCode = buildWorkerSpawnEnv(
		{
			harness: "opencode",
			args: ["run"],
			env: { IDU_WORKER: "true", IDU_WORKER_ENGRAM_WRITE: "false" },
		},
		{ OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark", tools: { custom_tool: true } }) },
	);
	const parsedOc = JSON.parse(mergedOpenCode.OPENCODE_CONFIG_CONTENT ?? "{}") as {
		theme?: string;
		tools?: Record<string, boolean>;
	};
	assert.equal(parsedOc.theme, "dark");
	assert.equal(parsedOc.tools?.custom_tool, true);
	for (const tool of ENGRAM_WRITE_TOOLS) {
		assert.equal(parsedOc.tools?.[`engram_${tool}`], false);
	}

	const directMerge = JSON.parse(mergeOpenCodeReadOnlyEngramConfig()) as { tools: Record<string, boolean> };
	assert.equal(directMerge.tools.engram_mem_save, false);

	const synthSecret = "ghp_" + "CandidateLeak9876543210ABCDEFGHIJKLM";
	const workerOutput = [
		"Fixed the bug and ran tests.",
		"```json",
		JSON.stringify({
			memory_candidates: [
				{
					title: "Cache invalidation quirk",
					type: "discovery",
					topic_key: "cache/invalidation",
					content: `Never leak ${synthSecret} when persisting cache`,
				},
			],
		}),
		"```",
	].join("\n");

	const candidates = extractMemoryCandidates(workerOutput);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0]?.title, "Cache invalidation quirk");
	assert.equal(candidates[0]?.topic_key, "cache/invalidation");
	assert.ok(!candidates[0]!.content.includes(synthSecret), "memory_candidates must redact secrets");
});

test("Pilar 1: renderFleetCoreBlock fits <= 1 KB and install/remove is idempotent with backup", () => {
	const block = renderFleetCoreBlock();
	const bytes = Buffer.byteLength(block, "utf8");
	assert.ok(bytes <= IDU_FLEET_MAX_BYTES, `Expected core block <= ${IDU_FLEET_MAX_BYTES}B, got ${bytes}B`);
	assert.ok(block.startsWith(IDU_FLEET_BLOCK_START));
	assert.ok(block.endsWith(IDU_FLEET_BLOCK_END));
	assert.ok(block.includes("idu_delegate"));
	assert.ok(block.includes("idu_worker"));
	assert.ok(block.includes("memory_candidates"));

	const dir = mkdtempSync(join(tmpdir(), "idu-core-"));
	try {
		const target = join(dir, "CLAUDE.md");
		writeFileSync(target, "# User Rules\nKeep my custom rules.\n", "utf8");

		const appended = installFleetCoreBlock(target);
		assert.equal(appended.action, "appended");
		assert.ok(appended.backupPath && existsSync(appended.backupPath));

		const inspected = inspectFleetCoreBlock(target);
		assert.equal(inspected.installed, true);
		assert.equal(inspected.upToDate, true);

		const second = installFleetCoreBlock(target);
		assert.equal(second.action, "unchanged");

		const content = readFileSync(target, "utf8");
		assert.ok(content.includes("Keep my custom rules."));
		assert.ok(content.includes(IDU_FLEET_BLOCK_START));

		const removed = removeFleetCoreBlock(target);
		assert.equal(removed.removed, true);
		const afterRemove = readFileSync(target, "utf8");
		assert.ok(afterRemove.includes("Keep my custom rules."));
		assert.ok(!afterRemove.includes(IDU_FLEET_BLOCK_START));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Pilar 2: buildWorkerBrief auto-discovers ODD task, enforces privacy & Engram guardrails, and supports --engram-write", () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-brief-"));
	try {
		const tasksDir = join(dir, "odd", "tasks");
		mkdirSync(tasksDir, { recursive: true });
		const older = join(tasksDir, "2026-01-01-old.md");
		const newer = join(tasksDir, "2026-12-06-current.md");
		writeFileSync(older, "# Old\n", "utf8");
		writeFileSync(newer, "# Current\n", "utf8");
		const tOld = new Date(Date.now() - 60_000);
		utimesSync(older, tOld, tOld);

		assert.equal(findLatestOddTask(dir), "odd/tasks/2026-12-06-current.md");

		const brief = buildWorkerBrief({
			task: "Fix retry loop in parser",
			role: "work",
			cwd: dir,
			autoOdd: true,
			files: ["src/parser.ts", "test/parser.test.ts"],
			tests: "node --test dist/test/parser.test.js",
			forbid: ["Do not touch package.json"],
		});
		assert.equal(brief.suggestedProfile, "work-1");
		assert.equal(brief.oddPath, "odd/tasks/2026-12-06-current.md");
		assert.equal(brief.allowEngramWrite, false);
		assert.ok(brief.prompt.includes("odd/tasks/2026-12-06-current.md"));
		assert.ok(brief.prompt.includes("src/parser.ts, test/parser.test.ts"));
		assert.ok(brief.prompt.includes("node --test dist/test/parser.test.js"));
		assert.ok(brief.prompt.includes("Do not touch package.json"));
		assert.ok(brief.prompt.includes("[IDU Memory Policy]"));

		const writeAllowed = buildWorkerBrief({
			task: "Long migration",
			role: "explore",
			allowEngramWrite: true,
		});
		assert.equal(writeAllowed.suggestedProfile, "explore-1");
		assert.equal(writeAllowed.readOnly, true);
		assert.ok(!writeAllowed.prompt.includes("[IDU Memory Policy]"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

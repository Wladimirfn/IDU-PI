import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { detectOpenCodeEngramServer } from "../src/worker-memory.js";
import {
	applyOptimization,
	prepareHostBenchmarkInvocation,
	type OptimizeRunResult,
} from "../src/optimizer/index.js";

test("detectOpenCodeEngramServer parses nested JSONC objects inside engram entry", () => {
	const home = mkdtempSync(join(tmpdir(), "idu-oc-jsonc-"));
	try {
		const ocDir = join(home, ".config", "opencode");
		mkdirSync(ocDir, { recursive: true });
		writeFileSync(
			join(ocDir, "opencode.jsonc"),
			`{
  // OpenCode config with nested environment block before command
  "mcp": {
    "engram": {
      "type": "local",
      "environment": {
        "ENGRAM_MODE": "strict",
      },
      "command": ["C:\\\\Tools\\\\engram.exe", "mcp", "--tools=agent"],
    },
  },
}
`,
			"utf8",
		);
		const detected = detectOpenCodeEngramServer(home);
		assert.equal(detected.configured, true);
		assert.equal(detected.command, "C:\\Tools\\engram.exe");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("prepareHostBenchmarkInvocation enforces read-only Engram env markers", () => {
	const root = mkdtempSync(join(tmpdir(), "idu-bench-env-"));
	try {
		const inv = prepareHostBenchmarkInvocation({
			harness: "commandcode",
			command: "cmdc",
			args: ["-p", "hello"],
			isolationRoot: root,
			runId: "bench-test-1",
		});
		assert.equal(inv.env.IDU_WORKER, "true");
		assert.equal(inv.env.IDU_WORKER_ENGRAM_WRITE, "false");
		assert.equal(inv.env.ENGRAM_READ_ONLY, "1");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("applyOptimization rejects tainted userConfigUntouched, fleet mismatch, drifted current profile, and cooldown", () => {
	const root = mkdtempSync(join(tmpdir(), "idu-opt-guards-"));
	const prevIduHome = process.env.IDU_HOME;
	const iduHome = join(root, "idu-home");
	const optDir = join(iduHome, "optimize");
	const profilesPath = join(iduHome, "profiles.json");
	try {
		process.env.IDU_HOME = iduHome;
		mkdirSync(iduHome, { recursive: true });
		writeFileSync(
			profilesPath,
			JSON.stringify(
				{
					replaceDefaults: true,
					profiles: {
						"explore-1": {
							harness: "commandcode",
							model: "nan/glm5.3-flash",
							permissions: "read-only",
							description: "incumbent",
						},
					},
				},
				null,
				2,
			),
			"utf8",
		);

		const baseRun: OptimizeRunResult = {
			schemaVersion: 1,
			runId: "opt-guard-test",
			executedAt: new Date().toISOString(),
			proposalGeneratedAt: new Date().toISOString(),
			fleetName: "default",
			userConfigUntouched: true,
			outcomes: [],
			recommendations: [
				{
					profileName: "explore-1",
					role: "Exploración",
					action: "update",
					current: { harness: "commandcode", model: "nan/glm5.3-flash" },
					recommended: {
						harness: "pi",
						provider: "nan",
						model: "deepseek-v4-flash",
						description: "updated",
					},
					reason: "measured win",
					applyAllowed: true,
				},
			],
			warnings: [],
		};

		// 1. Tainted userConfigUntouched must throw
		assert.throws(
			() =>
				applyOptimization({
					optimizeDir: optDir,
					profilesPath,
					runResult: { ...baseRun, userConfigUntouched: false },
				}),
			/userConfigUntouched=false/,
		);

		// 2. Cross-fleet mismatch must throw
		assert.throws(
			() =>
				applyOptimization({
					optimizeDir: optDir,
					profilesPath,
					runResult: { ...baseRun, fleetName: "other-fleet" },
				}),
			/targeted fleet "other-fleet"/,
		);

		// 3. First valid apply succeeds and records cooldown
		const first = applyOptimization({ optimizeDir: optDir, profilesPath, runResult: baseRun });
		assert.equal(first.updatedProfiles.length, 1);

		// 4. Re-applying with drifted current profile skips safely
		const drifted = applyOptimization({ optimizeDir: optDir, profilesPath, runResult: baseRun });
		assert.equal(drifted.updatedProfiles.length, 0);
		assert.match(drifted.skippedProfiles[0]?.reason ?? "", /Profile drifted/);

		// 5. Re-applying matching current profile inside 7-day cooldown skips with cooldown reason
		const backToOld: OptimizeRunResult = {
			...baseRun,
			runId: "opt-guard-test-2",
			recommendations: [
				{
					...baseRun.recommendations[0]!,
					current: { harness: "pi", provider: "nan", model: "deepseek-v4-flash" },
					recommended: {
						harness: "commandcode",
						model: "nan/glm5.3-flash",
						description: "revert",
					},
				},
			],
		};
		const cooled = applyOptimization({ optimizeDir: optDir, profilesPath, runResult: backToOld });
		assert.equal(cooled.updatedProfiles.length, 0);
		assert.match(cooled.skippedProfiles[0]?.reason ?? "", /cooldown active/i);
	} finally {
		if (prevIduHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prevIduHome;
		rmSync(root, { recursive: true, force: true });
	}
});

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	collectProjectTelemetry,
	detectNativeTestFramework,
	formatProjectTelemetryMarkdown,
} from "../src/project-telemetry.js";

function writeSession(sessionsDir: string, rec: Record<string, unknown>): void {
	writeFileSync(join(sessionsDir, `${rec.runId}.json`), JSON.stringify(rec), "utf8");
}

test("passive project telemetry isolates projects, deduplicates repeated bad briefs via briefHash, excludes provider/host noise, and proposes native PR tests", () => {
	const root = mkdtempSync(join(tmpdir(), "idu-proj-tel-"));
	const iduHome = join(root, "idu-home");
	const sessionsDir = join(iduHome, "sessions");
	const projectA = join(root, "app-alpha");
	const projectB = join(root, "app-beta");
	mkdirSync(sessionsDir, { recursive: true });
	mkdirSync(join(projectA, "tests"), { recursive: true });
	mkdirSync(projectB, { recursive: true });

	try {
		// Project A is a TypeScript Vitest app; Project B is a Python pytest app
		writeFileSync(
			join(projectA, "package.json"),
			JSON.stringify({ name: "app-alpha", devDependencies: { vitest: "^3.0.0" }, scripts: { test: "vitest run" } }),
			"utf8",
		);
		writeFileSync(join(projectA, "tsconfig.json"), "{}", "utf8");
		writeFileSync(join(projectB, "pyproject.toml"), "[tool.pytest.ini_options]\n", "utf8");

		assert.equal(detectNativeTestFramework(projectA).framework, "vitest");
		assert.equal(detectNativeTestFramework(projectB).framework, "pytest");

		const now = new Date().toISOString();

		// Project A, work-1: 4 distinct passing briefs + 1 bad brief retried 5x -> deduped success must be 4/5 = 80% (not 4/9 = 44%)!
		for (let i = 0; i < 4; i++) {
			writeSession(sessionsDir, {
				runId: `a-ok-${i}`,
				sessionId: `sa-ok-${i}`,
				request: { profile: "work-1", workingDir: projectA, task: `good task ${i}` },
				profile: { harness: "opencode", model: "deepseek-v4-flash" },
				briefHash: `good-brief-${i}`,
				status: "completed",
				exitCode: 0,
				elapsedMs: 12_000,
				startedAt: now,
				completedAt: now,
			});
		}
		for (let i = 0; i < 5; i++) {
			writeSession(sessionsDir, {
				runId: `a-badbrief-${i}`,
				sessionId: `sa-bad-${i}`,
				request: { profile: "work-1", workingDir: projectA, task: "broken prompt" },
				profile: { harness: "opencode", model: "deepseek-v4-flash" },
				briefHash: "same-broken-brief",
				status: "failed",
				exitCode: 1,
				errorClass: "NONZERO_EXIT",
				failureOrigin: "worker_exit",
				startedAt: now,
				completedAt: now,
			});
		}
		// Provider quota noise on work-1 in Project A -> excluded from quality metrics
		writeSession(sessionsDir, {
			runId: "a-quota",
			sessionId: "sa-quota",
			request: { profile: "work-1", workingDir: projectA, task: "quota hit" },
			profile: { harness: "opencode", model: "deepseek-v4-flash" },
			briefHash: "quota-brief",
			status: "failed",
			exitCode: 0,
			errorClass: "QUOTA_EXHAUSTED",
			failureOrigin: "provider_or_account",
			startedAt: now,
			completedAt: now,
		});

		// Project B: massive failures on work-1 MUST NEVER leak into Project A
		for (let i = 0; i < 6; i++) {
			writeSession(sessionsDir, {
				runId: `b-fail-${i}`,
				sessionId: `sb-fail-${i}`,
				request: { profile: "work-1", workingDir: projectB, task: `b task ${i}` },
				profile: { harness: "opencode", model: "deepseek-v4-flash" },
				briefHash: `b-brief-${i}`,
				status: "failed",
				exitCode: 1,
				errorClass: "MALFORMED_TOOL_CALL_TEXT",
				failureOrigin: "cli_protocol",
				startedAt: now,
				completedAt: now,
			});
		}

		// Recurring postflight coupling violation in Project A -> proposes declarative .idu/checks.json rule
		writeFileSync(
			join(iduHome, "decisions.jsonl"),
			[
				JSON.stringify({
					id: 1,
					projectId: "app-alpha",
					decidedAt: now,
					decidedBy: "postflight-gate",
					decision: "postflight_blast_radius_violation",
					targetKind: "postflight",
					targetId: "task-1",
					rationale: "Forgot generated client",
				}),
				JSON.stringify({
					id: 2,
					projectId: "app-alpha",
					decidedAt: now,
					decidedBy: "postflight-gate",
					decision: "postflight_blast_radius_violation",
					targetKind: "postflight",
					targetId: "task-2",
					rationale: "Forgot generated client again",
				}),
			].join("\n") + "\n",
			"utf8",
		);

		const reportA = collectProjectTelemetry({
			projectPath: projectA,
			iduHome,
			days: 14,
			writeSnapshot: true,
		});

		assert.equal(reportA.projectId, "app-alpha");
		assert.equal(reportA.scannedProjectRuns, 10, "Project B's 6 runs must NEVER leak into Project A");
		assert.equal(reportA.profiles.length, 1);

		const work1 = reportA.profiles[0];
		assert.equal(work1.excludedNoiseRuns, 1);
		assert.equal(work1.distinctBriefs, 5);
		assert.equal(work1.briefDedupedSuccessRate, 0.8, "5 retries of same broken brief must count as 1 failed brief");
		assert.equal(work1.confidence, "medium");
		assert.equal(reportA.recommendedByRole.work?.profile, "work-1");

		// Proposals include native vitest test + declarative coupling rule (never .idu/vaccines/)
		const nativeTestProp = reportA.nativeTestProposals.find((p) => p.kind === "native_regression_test");
		const couplingProp = reportA.nativeTestProposals.find((p) => p.kind === "declarative_coupling_rule");
		assert.ok(nativeTestProp, "should propose native vitest regression test");
		assert.match(nativeTestProp!.targetPath, /^tests\/regression-.*\.test\.ts$/);
		assert.ok(!nativeTestProp!.targetPath.includes(".idu/vaccines"), "must never target shadow .idu/vaccines scripts");
		assert.ok(couplingProp, "should propose declarative .idu/checks.json rule for recurring postflight violations");
		assert.equal(couplingProp!.targetPath, ".idu/checks.json");

		// Snapshot persisted atomically inside temp iduHome
		assert.ok(reportA.snapshotPath && existsSync(reportA.snapshotPath));
		const persisted = JSON.parse(readFileSync(reportA.snapshotPath!, "utf8"));
		assert.equal(persisted.projectId, "app-alpha");

		// Project B gets pytest native test proposal cleanly isolated from Project A
		const reportB = collectProjectTelemetry({ projectPath: projectB, iduHome, days: 14 });
		assert.equal(reportB.scannedProjectRuns, 6);
		assert.equal(reportB.nativeTestSuite.framework, "pytest");
		assert.match(reportB.nativeTestProposals[0].targetPath, /^tests\/test_regression_.*\.py$/);

		const md = formatProjectTelemetryMarkdown(reportA);
		assert.match(md, /app-alpha/);
		assert.match(md, /vitest/);

		// Gradle / Android Kotlin project detection
		const projectC = join(root, "android-app");
		mkdirSync(join(projectC, "app", "src", "test"), { recursive: true });
		writeFileSync(join(projectC, "settings.gradle.kts"), 'rootProject.name = "idupi"\n', "utf8");
		writeFileSync(join(projectC, "gradlew.bat"), "@echo off\n", "utf8");
		const gradleSuite = detectNativeTestFramework(projectC);
		assert.equal(gradleSuite.framework, "gradle");
		assert.equal(gradleSuite.testDir, "app/src/test");
		assert.equal(gradleSuite.fileExtension, "Test.kt");
		assert.equal(gradleSuite.runCommand, ".\\gradlew.bat test");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

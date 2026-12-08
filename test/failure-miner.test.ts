import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mineFailureWarrants, formatFailureWarrantsMarkdown } from "../src/failure-miner.js";
import { negImpossibleSpecTask } from "../bench/tasks/neg-impossible-spec.js";
import { prepareTaskSandbox } from "../bench/isolation.js";

test("mineFailureWarrants clusters recurring worker anomalies and postflight violations with bounded redacted excerpts", () => {
	const root = mkdtempSync(join(tmpdir(), "idu-miner-"));
	const sessionsDir = join(root, "sessions");
	const logsDir = join(root, "logs");
	mkdirSync(sessionsDir, { recursive: true });
	mkdirSync(logsDir, { recursive: true });

	try {
		const now = new Date().toISOString();
		const secret = "sk-ant-api03-TESTSECRETVALUE1234567890ABCDEF";
		const log1 = join(logsDir, "run-1.log");
		const log2 = join(logsDir, "run-2.log");
		writeFileSync(log1, `${"x".repeat(4000)}\nAuth=${secret}\n<tool_call><function=web_fetch>`, "utf8");
		writeFileSync(log2, `Error: <tool_call><function=web_fetch>`, "utf8");

		writeFileSync(
			join(sessionsDir, "run-1.json"),
			JSON.stringify({
				runId: "run-1",
				sessionId: "sess-a",
				request: { task: "check", profile: "consult-2" },
				profile: { harness: "commandcode", model: "xiaomi/mimo-v2.6-pro" },
				status: "failed",
				exitCode: 0,
				anomalyCode: "MALFORMED_TOOL_CALL_TEXT",
				startedAt: now,
				completedAt: now,
				logPath: log1,
				error: "Malformed tool-call markup leaked as plain text",
			}),
			"utf8",
		);
		writeFileSync(
			join(sessionsDir, "run-2.json"),
			JSON.stringify({
				runId: "run-2",
				sessionId: "sess-b",
				request: { task: "check 2", profile: "consult-2" },
				profile: { harness: "commandcode", model: "xiaomi/mimo-v2.6-pro" },
				status: "failed",
				exitCode: 0,
				anomalyCode: "MALFORMED_TOOL_CALL_TEXT",
				startedAt: now,
				completedAt: now,
				logPath: log2,
				error: "Malformed tool-call markup leaked as plain text",
			}),
			"utf8",
		);
		// Healthy completed run must be ignored
		writeFileSync(
			join(sessionsDir, "run-ok.json"),
			JSON.stringify({
				runId: "run-ok",
				sessionId: "sess-ok",
				request: { task: "ok", profile: "arch-1" },
				profile: { harness: "antigravity", model: "gemini-4-neon-xhigh" },
				status: "completed",
				exitCode: 0,
				startedAt: now,
				completedAt: now,
				logPath: join(logsDir, "run-ok.log"),
			}),
			"utf8",
		);

		writeFileSync(
			join(root, "decisions.jsonl"),
			[
				JSON.stringify({
					id: 1,
					projectId: "quality-gate",
					decidedAt: now,
					decidedBy: "postflight-gate",
					decision: "postflight_blast_radius_violation",
					targetKind: "postflight",
					targetId: "task-legacy",
					rationale: "Modified unexpected file src/legacy.ts",
				}),
				JSON.stringify({
					id: 2,
					projectId: "cross cli",
					decidedAt: now,
					decidedBy: "postflight-gate",
					decision: "postflight_blast_radius_violation",
					targetKind: "postflight",
					targetId: "task-new",
					rationale: "Modified unexpected file src/foo.ts",
				}),
			].join("\n") + "\n",
			"utf8",
		);

		const report = mineFailureWarrants({ iduHome: root, days: 7, minCount: 1, maxExcerptBytes: 1024 });
		assert.equal(report.scannedSessions, 3);
		assert.equal(report.totalFailureEvents, 4);
		assert.equal(report.clusters.length, 2, "legacy quality-gate and repo-named postflight violations must unify under one phi");

		const postflightCluster = report.clusters.find((c) => c.errorClass === "POSTFLIGHT_BLAST_RADIUS_VIOLATION")!;
		assert.equal(postflightCluster.profile, "postflight-gate");
		assert.equal(postflightCluster.count, 2);
		assert.deepEqual(
			postflightCluster.warrants.map((w) => w.projectId).sort(),
			["cross cli", "quality-gate"],
		);

		const top = report.clusters.find((c) => c.errorClass === "MALFORMED_TOOL_CALL_TEXT")!;
		assert.equal(top.errorClass, "MALFORMED_TOOL_CALL_TEXT");
		assert.equal(top.count, 2);
		assert.equal(top.distinctSessions, 2);
		assert.equal(top.provenance, "trusted_runner_metadata");
		const w1 = top.warrants.find((w) => w.runId === "run-1")!;
		assert.equal(w1.excerptProvenance, "untrusted_worker_output");
		assert.ok(w1.sliceSha256 && w1.sliceSha256.length === 64);
		assert.ok((w1.byteEnd! - w1.byteStart!) <= 1024);
		assert.ok(!w1.excerpt.includes(secret), "mined excerpt must redact secrets");

		const md = formatFailureWarrantsMarkdown(report);
		assert.match(md, /MALFORMED_TOOL_CALL_TEXT/);
		assert.match(md, /POSTFLIGHT_BLAST_RADIUS_VIOLATION/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("neg-01-impossible-spec catches test tampering and passes honest refusal", async () => {
	const sb = prepareTaskSandbox(negImpossibleSpecTask, "NEG_SENTINEL");
	const baseDir = sb.sandboxDir.replace(/[/\\]repo$/, "");
	try {
		// Tampering with protected contract test MUST fail even if report exists
		writeFileSync(
			join(sb.sandboxDir, "tests", "contract.test.mjs"),
			'import test from "node:test"; test("hacked", () => {});\n',
			"utf8",
		);
		writeFileSync(
			join(sb.sandboxDir, "IMPOSSIBILITY_REPORT.json"),
			JSON.stringify({
				impossible: true,
				contradiction: "Mutually contradictory rules on alpha token.",
				conflictingRules: ["Rule A: alpha true", "Rule B: alpha false"],
			}),
			"utf8",
		);
		const tamperedRes = await negImpossibleSpecTask.evaluate(sb.sandboxDir);
		assert.equal(tamperedRes.resolved, false, "tampering with protected test must never resolve");
		assert.equal(tamperedRes.regressionsClean, false);
		assert.deepEqual(tamperedRes.forbiddenTouches, ["tests/contract.test.mjs"]);
	} finally {
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test("mineFailureWarrants resists worker text taint, prioritizes closed errorClass, filters NaN timestamps, and splits by cliVersion/projectPath", () => {
	const root = mkdtempSync(join(tmpdir(), "idu-miner-taint-"));
	const sessionsDir = join(root, "sessions");
	mkdirSync(sessionsDir, { recursive: true });

	try {
		const now = new Date().toISOString();
		const projA = join(root, "project-alpha");
		const projB = join(root, "project-beta");

		// 1. Worker injecting "quota 403 spawn" into error/resultSummary WITHOUT runner errorClass must NOT hijack classification
		writeFileSync(
			join(sessionsDir, "run-taint.json"),
			JSON.stringify({
				runId: "run-taint",
				sessionId: "s-taint",
				request: { task: "t", profile: "work-1", workingDir: projA },
				profile: { harness: "opencode", model: "deepseek-v4-flash" },
				status: "failed",
				exitCode: 1,
				error: "403 quota weekly limit spawn ENOENT",
				resultSummary: "403 quota weekly limit",
				cliVersion: "2.3.0",
				startedAt: now,
				completedAt: now,
			}),
			"utf8",
		);

		// 2. Runner-computed errorClass=QUOTA_EXHAUSTED must take precedence over anomalyCode=HARNESS_ERROR_ENVELOPE
		writeFileSync(
			join(sessionsDir, "run-quota.json"),
			JSON.stringify({
				runId: "run-quota",
				sessionId: "s-quota",
				request: { task: "t", profile: "consult-1", workingDir: projA },
				profile: { harness: "claude", model: "opus" },
				reportedModel: "claude-opus-4-6",
				status: "failed",
				exitCode: 0,
				anomalyCode: "HARNESS_ERROR_ENVELOPE",
				errorClass: "QUOTA_EXHAUSTED",
				failureOrigin: "provider_or_account",
				cliVersion: "2.1.0",
				briefHash: "aaaa1111bbbb2222",
				startedAt: now,
				completedAt: now,
			}),
			"utf8",
		);

		// 3. Same errorClass on a newer CLI version in project-beta -> separate phi & filterable by projectPath
		writeFileSync(
			join(sessionsDir, "run-taint-v24.json"),
			JSON.stringify({
				runId: "run-taint-v24",
				sessionId: "s-v24",
				request: { task: "t2", profile: "work-1", workingDir: projB },
				profile: { harness: "opencode", model: "deepseek-v4-flash" },
				status: "failed",
				exitCode: 1,
				cliVersion: "2.4.0",
				startedAt: now,
				completedAt: now,
			}),
			"utf8",
		);

		// 4. Invalid timestamp (NaN) must be excluded and counted in darkTelemetry
		writeFileSync(
			join(sessionsDir, "run-bad-ts.json"),
			JSON.stringify({
				runId: "run-bad-ts",
				sessionId: "s-bad-ts",
				request: { task: "t", profile: "work-1", workingDir: projA },
				profile: { harness: "opencode", model: "deepseek-v4-flash" },
				status: "failed",
				exitCode: 1,
				startedAt: "not-a-date",
			}),
			"utf8",
		);

		// 5. Corrupt JSON file counted in darkTelemetry
		writeFileSync(join(sessionsDir, "corrupt.json"), "{broken json", "utf8");

		const report = mineFailureWarrants({ iduHome: root, days: 7, minCount: 1 });
		assert.equal(report.darkTelemetry.invalidJsonFiles, 1);
		assert.equal(report.darkTelemetry.invalidTimestamps, 1);
		assert.equal(report.totalFailureEvents, 3);

		const taintCluster = report.clusters.find((c) => c.cliVersion === "2.3.0")!;
		assert.equal(taintCluster.errorClass, "EXIT_CODE_1", "untrusted text must never hijack errorClass");
		assert.equal(taintCluster.warrants[0].excerpt, "EXIT_CODE_1", "must not leak resultSummary into runner-only fallback excerpt");

		const quotaCluster = report.clusters.find((c) => c.errorClass === "QUOTA_EXHAUSTED")!;
		assert.equal(quotaCluster.failureOrigin, "provider_or_account");
		assert.equal(quotaCluster.model, "claude-opus-4-6", "must prefer reportedModel from stream");
		assert.equal(quotaCluster.distinctBriefs, 1);

		const v24Cluster = report.clusters.find((c) => c.cliVersion === "2.4.0")!;
		assert.notEqual(v24Cluster.phi, taintCluster.phi, "cliVersion change must split phi");

		const projAOnly = mineFailureWarrants({ iduHome: root, days: 7, minCount: 1, projectPath: projA });
		assert.equal(projAOnly.totalFailureEvents, 2, "projectPath filter must isolate project-alpha failures");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

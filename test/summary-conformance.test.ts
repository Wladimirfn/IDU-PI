import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
	captureRunToConformanceFixture,
	compareConformanceOutcome,
	loadConformanceFixtures,
} from "../src/corpus.js";
import { extractSummaryOutcome } from "../src/summary.js";

const ACTIVE_HARNESSES = [
	"claude",
	"opencode",
	"pi",
	"gentle-shell",
	"codex",
	"commandcode",
	"antigravity",
	"mcode",
	"kimi",
	"qwen",
];

test("summary conformance corpus covers all 10 active CLIs plus >=2 sealed negative controls at $0", () => {
	const fixturesDir = resolve("test", "fixtures", "summary-conformance");
	const fixtures = loadConformanceFixtures(fixturesDir);
	assert.ok(fixtures.length >= 12, `expected at least 12 fixtures, found ${fixtures.length}`);

	const coveredHarnesses = new Set(fixtures.map((f) => f.harness));
	for (const harness of ACTIVE_HARNESSES) {
		assert.ok(coveredHarnesses.has(harness), `missing conformance fixture for active CLI "${harness}"`);
	}

	const negativeControls = fixtures.filter((f) => f.expected.negativeControl === true);
	assert.ok(negativeControls.length >= 2, `expected >= 2 sealed negative controls, found ${negativeControls.length}`);

	for (const fixture of fixtures) {
		const outcome = extractSummaryOutcome(fixture.rawLog, fixture.expected.harness, {
			task: fixture.expected.task,
		});
		const cmp = compareConformanceOutcome(outcome, fixture.expected);
		assert.equal(cmp.ok, true, `Conformance mismatch on ${fixture.id}: ${cmp.mismatches.join("; ")}`);
	}
});

test("captureRunToConformanceFixture redacts synthetic secrets before writing fixture files", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-corpus-home-"));
	const outFixtures = mkdtempSync(join(tmpdir(), "idu-corpus-out-"));
	try {
		const sessionsDir = join(iduHome, "sessions");
		const logsDir = join(iduHome, "logs");
		mkdirSync(sessionsDir, { recursive: true });
		mkdirSync(logsDir, { recursive: true });

		const fakeSecret = "sk-ant-api03-SYNTHETICSECRETTOKEN9876543210ABCDEF";
		const logPath = join(logsDir, "run-secret-test.log");
		writeFileSync(
			logPath,
			JSON.stringify({
				type: "result",
				is_error: false,
				model: "claude-opus-4-6",
				result: `Checked config with Authorization: Bearer ${fakeSecret} and confirmed health.`,
			}) + "\n",
			"utf8",
		);
		writeFileSync(
			join(sessionsDir, "run-secret-test.json"),
			JSON.stringify({
				runId: "run-secret-test",
				sessionId: "sess-1",
				request: { task: "Check config", profile: "consult-1" },
				profile: { harness: "claude", model: "opus" },
				status: "completed",
				exitCode: 0,
				startedAt: new Date().toISOString(),
				logPath,
			}),
			"utf8",
		);

		const res = captureRunToConformanceFixture({
			runId: "run-secret-test",
			caseName: "redaction-check",
			iduHome,
			fixturesDir: outFixtures,
		});

		assert.equal(res.redactedChanged, true, "capture must detect and redact synthetic token");
		const writtenRaw = readFileSync(res.rawLogPath, "utf8");
		assert.ok(!writtenRaw.includes(fakeSecret), "captured fixture MUST NEVER contain raw secret token");
		assert.equal(res.expected.status, "completed");
		assert.equal(res.expected.reportedModel, "claude-opus-4-6");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
		rmSync(outFixtures, { recursive: true, force: true });
	}
});

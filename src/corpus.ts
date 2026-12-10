import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { getIduHome } from "./config.js";
import { redactSecretsInText } from "./security-scan.js";
import { extractSummaryOutcome, type SummaryOutcome } from "./summary.js";
import type { ProtocolAnomalyCode, RunRecord, StructuredErrorClass } from "./types.js";

export interface ConformanceExpected {
	harness: string;
	status: "completed" | "failed";
	errorClass: StructuredErrorClass | null;
	anomalyCode: ProtocolAnomalyCode | null;
	reportedModel: string | null;
	hasSummary: boolean;
	task?: string;
	description?: string;
	negativeControl?: boolean;
}

export interface ConformanceFixture {
	id: string;
	harness: string;
	caseName: string;
	rawLogPath: string;
	expectedPath: string;
	rawLog: string;
	expected: ConformanceExpected;
}

export interface CaptureFixtureOptions {
	runId: string;
	caseName?: string;
	iduHome?: string;
	fixturesDir?: string;
	description?: string;
}

export interface CaptureFixtureResult {
	harness: string;
	caseName: string;
	rawLogPath: string;
	expectedPath: string;
	expected: ConformanceExpected;
	redactedChanged: boolean;
}

const DEFAULT_FIXTURES_DIR = resolve("test", "fixtures", "summary-conformance");

function sanitizeCaseName(name: string): string {
	const cleaned = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned || "captured-case";
}

export function deriveConformanceExpected(
	outcome: SummaryOutcome,
	harness: string,
	extra?: { task?: string; description?: string; negativeControl?: boolean },
): ConformanceExpected {
	const failed = Boolean(outcome.protocolError || outcome.anomalyCode || outcome.emptyOutput);
	return {
		harness,
		status: failed ? "failed" : "completed",
		errorClass: outcome.errorClass ?? null,
		anomalyCode: outcome.anomalyCode ?? null,
		reportedModel: outcome.reportedModel ?? null,
		hasSummary: Boolean(outcome.summary && outcome.summary.trim().length > 0),
		...(extra?.task ? { task: extra.task } : {}),
		...(extra?.description ? { description: extra.description } : {}),
		...(extra?.negativeControl ? { negativeControl: true } : {}),
	};
}

export function compareConformanceOutcome(
	outcome: SummaryOutcome,
	expected: ConformanceExpected,
): { ok: boolean; mismatches: string[] } {
	const actual = deriveConformanceExpected(outcome, expected.harness);
	const mismatches: string[] = [];
	if (actual.status !== expected.status) {
		mismatches.push(`status: expected ${expected.status}, got ${actual.status}`);
	}
	if (actual.errorClass !== expected.errorClass) {
		mismatches.push(`errorClass: expected ${String(expected.errorClass)}, got ${String(actual.errorClass)}`);
	}
	if (actual.anomalyCode !== expected.anomalyCode) {
		mismatches.push(`anomalyCode: expected ${String(expected.anomalyCode)}, got ${String(actual.anomalyCode)}`);
	}
	if (actual.reportedModel !== expected.reportedModel) {
		mismatches.push(
			`reportedModel: expected ${String(expected.reportedModel)}, got ${String(actual.reportedModel)}`,
		);
	}
	if (actual.hasSummary !== expected.hasSummary) {
		mismatches.push(`hasSummary: expected ${String(expected.hasSummary)}, got ${String(actual.hasSummary)}`);
	}
	return { ok: mismatches.length === 0, mismatches };
}

/**
 * Captures a real run log from `${IDU_HOME}/sessions/<runId>.json` into a
 * conformance fixture pair (`<case>.raw.log` + `<case>.expected.json`).
 * ALWAYS runs `redactSecretsInText()` before writing to disk so OAuth tokens
 * and API keys can never enter Git.
 */
export function captureRunToConformanceFixture(opts: CaptureFixtureOptions): CaptureFixtureResult {
	const iduHome = opts.iduHome ?? getIduHome();
	const fixturesDir = opts.fixturesDir ?? DEFAULT_FIXTURES_DIR;
	if (!/^\w[\w.-]*$/.test(opts.runId)) throw new Error(`Run ID inválido: "${opts.runId}"`);
	const sessionPath = join(iduHome, "sessions", `${opts.runId}.json`);
	if (!existsSync(sessionPath)) {
		throw new Error(`Session record not found for runId "${opts.runId}" at ${sessionPath}`);
	}

	const record = JSON.parse(readFileSync(sessionPath, "utf8")) as RunRecord;
	const harness = sanitizeCaseName(record.profile?.harness || "unknown");
	if (!record.logPath) {
		throw new Error(`RunRecord "${opts.runId}" has no logPath`);
	}

	const logsDir = resolve(join(iduHome, "logs"));
	const resolvedLog = resolve(record.logPath);
	const normLog = process.platform === "win32" ? resolvedLog.toLowerCase() : resolvedLog;
	const normLogsDir = process.platform === "win32" ? logsDir.toLowerCase() : logsDir;
	const dirPrefix = normLogsDir.endsWith(sep) ? normLogsDir : `${normLogsDir}${sep}`;
	if (!normLog.startsWith(dirPrefix)) {
		throw new Error(`Refusing to read log outside ${logsDir}: ${resolvedLog}`);
	}
	if (!existsSync(resolvedLog)) {
		throw new Error(`Log file not found at ${resolvedLog}`);
	}

	const rawLog = readFileSync(resolvedLog, "utf8");
	const redactedLog = redactSecretsInText(rawLog);
	const redactedTask = record.request?.task ? redactSecretsInText(record.request.task) : undefined;
	const outcome = extractSummaryOutcome(redactedLog, harness, { task: redactedTask });
	const expected = deriveConformanceExpected(outcome, harness, {
		description: opts.description ?? `Captured from run ${opts.runId}`,
	});

	const caseName = sanitizeCaseName(opts.caseName || basename(opts.runId));
	const targetDir = join(fixturesDir, harness);
	mkdirSync(targetDir, { recursive: true });

	const rawLogPath = join(targetDir, `${caseName}.raw.log`);
	const expectedPath = join(targetDir, `${caseName}.expected.json`);
	writeFileSync(rawLogPath, redactedLog, "utf8");
	writeFileSync(expectedPath, JSON.stringify(expected, null, 2) + "\n", "utf8");

	return {
		harness,
		caseName,
		rawLogPath,
		expectedPath,
		expected,
		redactedChanged: redactedLog !== rawLog,
	};
}

export function loadConformanceFixtures(fixturesDir = DEFAULT_FIXTURES_DIR): ConformanceFixture[] {
	if (!existsSync(fixturesDir)) return [];
	const harnessDirs = readdirSync(fixturesDir, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => d.name)
		.sort();

	const fixtures: ConformanceFixture[] = [];
	for (const harness of harnessDirs) {
		const dirPath = join(fixturesDir, harness);
		const files = readdirSync(dirPath)
			.filter((f) => f.endsWith(".expected.json"))
			.sort();
		for (const expectedFile of files) {
			const caseName = expectedFile.slice(0, -".expected.json".length);
			const expectedPath = join(dirPath, expectedFile);
			const rawLogPath = join(dirPath, `${caseName}.raw.log`);
			if (!existsSync(rawLogPath)) {
				throw new Error(`Missing raw log fixture for ${expectedPath}: expected ${rawLogPath}`);
			}
			const rawLog = readFileSync(rawLogPath, "utf8");
			const expected = JSON.parse(readFileSync(expectedPath, "utf8")) as ConformanceExpected;
			fixtures.push({
				id: `${harness}/${caseName}`,
				harness,
				caseName,
				rawLogPath,
				expectedPath,
				rawLog,
				expected,
			});
		}
	}
	return fixtures;
}

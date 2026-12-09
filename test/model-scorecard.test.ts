import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BenchmarkTaskDef } from "../bench/types.js";
import { decideTestModelApply } from "../src/fleet-cli.js";
import {
	formatModelTestComparison,
	testModelAcrossTerminals,
	type MiniBenchCellOutcome,
	type MiniBenchCellPlan,
	type ModelTerminalTestReport,
} from "../src/optimizer/index.js";
import {
	appendModelTestRecord,
	readModelTestRecords,
	type ModelTestRecord,
} from "../src/optimizer/test-history.js";

const TASK_ID = "tb-01-log-forensics";

/** Throwaway IDU_HOME + user home, with fake fleet profiles, restored on exit. */
function setupWorkspace(
	t: { after(fn: () => void): void },
	profiles: Record<string, unknown>,
): { root: string; iduHome: string; homeDir: string } {
	const root = mkdtempSync(join(tmpdir(), "model-scorecard-"));
	const iduHome = join(root, "idu-home");
	const homeDir = join(root, "user-home");
	mkdirSync(iduHome, { recursive: true });
	mkdirSync(homeDir, { recursive: true });
	writeFileSync(join(iduHome, "profiles.json"), JSON.stringify({ replaceDefaults: true, profiles }, null, 2), "utf8");

	const previousIduHome = process.env.IDU_HOME;
	const previousIduFleet = process.env.IDU_FLEET;
	process.env.IDU_HOME = iduHome;
	delete process.env.IDU_FLEET;
	t.after(() => {
		if (previousIduHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previousIduHome;
		if (previousIduFleet === undefined) delete process.env.IDU_FLEET;
		else process.env.IDU_FLEET = previousIduFleet;
		rmSync(root, { recursive: true, force: true });
	});
	return { root, iduHome, homeDir };
}

function makeRecord(overrides: Partial<ModelTestRecord> = {}): ModelTestRecord {
	return {
		testedAt: "2026-12-08T10:00:00.000Z",
		role: "Trabajo",
		taskId: TASK_ID,
		harness: "opencode",
		profileModel: "opencode-go/deepseek-v4.1-flash",
		effort: null,
		slot: "work-1",
		resolved: true,
		regressionsClean: true,
		autonomous: true,
		failToPassPassed: 4,
		failToPassTotal: 4,
		durationMs: 780_000,
		tokens: {
			uncachedInputTokens: 185_000,
			cacheReadTokens: 3_172_096,
			outputTokens: 9_599,
			reasoningTokens: 0,
		},
		costUsd: 0,
		compositeBenchScore: 90,
		guard: { iduWorkerChanges: 0, iduCalls: 0 },
		...overrides,
	};
}

function makeOutcome(
	cell: MiniBenchCellPlan,
	taskId: string,
	overrides: Partial<MiniBenchCellOutcome> = {},
): MiniBenchCellOutcome {
	return {
		role: cell.role,
		harness: cell.harness,
		provider: cell.provider,
		modelId: cell.modelId,
		profileModel: cell.profileModel,
		profileProvider: cell.profileProvider,
		billingModel: cell.billingModel,
		taskId,
		supported: true,
		resolved: true,
		regressionsClean: true,
		autonomous: true,
		failToPassPassed: 4,
		failToPassTotal: 4,
		durationMs: 600_000,
		totalTokens: 185_000,
		costUsd: 0,
		compositeBenchScore: 90,
		summaryPreview: "ok",
		...overrides,
	};
}

function runScorecard(options: {
	homeDir: string;
	cellRunner: (cell: MiniBenchCellPlan, task: BenchmarkTaskDef) => Promise<MiniBenchCellOutcome>;
	slot?: string;
	modelInput?: string;
	runIncumbent?: boolean;
	recordHistory?: boolean;
}): Promise<ModelTerminalTestReport> {
	return testModelAcrossTerminals({
		role: "Trabajo",
		modelInput: options.modelInput ?? "opencode-go/glm-5.3-flash",
		installedClisOverride: [{ name: "opencode", available: true }],
		aaFetcher: async () => ({ models: [], source: "unavailable", fetchedAt: null }),
		homeDir: options.homeDir,
		...(options.slot ? { slot: options.slot } : {}),
		...(options.runIncumbent !== undefined ? { runIncumbent: options.runIncumbent } : {}),
		...(options.recordHistory !== undefined ? { recordHistory: options.recordHistory } : {}),
		cellRunner: options.cellRunner,
	});
}

const WORK_1_PROFILE = {
	"work-1": {
		harness: "opencode",
		model: "opencode-go/deepseek-v4.1-flash",
		effort: "max",
		permissions: "workspace",
	},
};

// ------------------------------------------------------------ incumbent (S2)

test("testModelAcrossTerminals reuses the slot's stored result as the incumbent", async (t) => {
	const { iduHome, homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	appendModelTestRecord(makeRecord({ slot: "work-1" }), { iduHome });

	let calls = 0;
	const report = await runScorecard({
		slot: "work-1",
		homeDir,
		cellRunner: async (cell, task) => {
			calls += 1;
			return makeOutcome(cell, task.id, { compositeBenchScore: 90, durationMs: 600_000 });
		},
	});

	assert.equal(calls, 1, "only the candidate runs; the incumbent comes from history");
	assert.equal(report.incumbent?.source, "history");
	assert.equal(report.incumbent?.slot, "work-1");
	assert.equal(report.incumbent?.harness, "opencode");
	assert.equal(report.incumbent?.profileModel, "opencode-go/deepseek-v4.1-flash");
	assert.equal(report.incumbent?.effort, "max");
	assert.equal(report.incumbent?.testedAt, "2026-12-08T10:00:00.000Z");
	assert.equal(report.incumbent?.cell?.compositeBenchScore, 90);
	assert.equal(report.verdict.winner, "candidate", "same quality and faster candidate");
});

test("testModelAcrossTerminals measures the incumbent when no stored result exists", async (t) => {
	const { homeDir } = setupWorkspace(t, {
		"work-2": { harness: "pi", provider: "nan", model: "hy4", effort: "high", permissions: "workspace" },
	});
	const ran: Array<{ harness: string; profileModel: string; effort?: string }> = [];
	const report = await runScorecard({
		slot: "work-2",
		homeDir,
		cellRunner: async (cell, task) => {
			ran.push({ harness: cell.harness, profileModel: cell.profileModel, effort: cell.effort });
			return makeOutcome(
				cell,
				task.id,
				cell.harness === "pi" ? { compositeBenchScore: 80, durationMs: 900_000 } : {},
			);
		},
	});

	assert.deepEqual(ran.map((entry) => entry.harness).sort(), ["opencode", "pi"]);
	assert.ok(
		ran.some((entry) => entry.harness === "pi" && entry.profileModel === "hy4"),
		"the incumbent runs as one extra cell on the same task",
	);
	assert.equal(report.incumbent?.source, "measured");
	assert.equal(report.incumbent?.harness, "pi");
	assert.equal(report.incumbent?.profileModel, "hy4");
	assert.equal(report.incumbent?.effort, "high");
	assert.ok(report.incumbent?.testedAt);
	assert.equal(report.incumbent?.cell?.compositeBenchScore, 80);
	assert.equal(report.verdict.winner, "candidate");
});

test("testModelAcrossTerminals does not run the incumbent twice when it is the candidate", async (t) => {
	const { homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	let calls = 0;
	const report = await runScorecard({
		slot: "work-1",
		modelInput: "opencode-go/deepseek-v4.1-flash",
		homeDir,
		cellRunner: async (cell, task) => {
			calls += 1;
			return makeOutcome(cell, task.id);
		},
	});

	assert.equal(calls, 1, "candidate and incumbent are the same model: one run");
	assert.equal(report.incumbent?.source, "measured");
	assert.equal(report.incumbent?.cell?.harness, "opencode");
	assert.equal(report.verdict.winner, "tie");
});

test("testModelAcrossTerminals marks the incumbent unavailable when --no-incumbent-run forbids measuring it", async (t) => {
	const { homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	const ran: string[] = [];
	const report = await runScorecard({
		slot: "work-1",
		runIncumbent: false,
		homeDir,
		cellRunner: async (cell, task) => {
			ran.push(cell.harness);
			return makeOutcome(cell, task.id);
		},
	});

	assert.deepEqual(ran, ["opencode"], "only the candidate runs");
	assert.equal(report.incumbent?.source, "unavailable");
	assert.equal(report.incumbent?.cell, undefined);
	assert.equal(report.verdict.winner, "none");
});

// --------------------------------------------------------------- verdict (S6)

test("verdict favors the candidate when it scores 5 or more points higher", async (t) => {
	const { iduHome, homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	appendModelTestRecord(makeRecord({ compositeBenchScore: 80 }), { iduHome });

	const report = await runScorecard({
		slot: "work-1",
		homeDir,
		cellRunner: async (cell, task) => makeOutcome(cell, task.id, { compositeBenchScore: 95 }),
	});

	assert.equal(report.verdict.winner, "candidate");
	assert.match(report.verdict.line, /^Veredicto: cambiar a opencode-go\/glm-5\.3-flash/);
});

test("verdict favors the incumbent when it scores 5 or more points higher", async (t) => {
	const { iduHome, homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	appendModelTestRecord(makeRecord({ compositeBenchScore: 95 }), { iduHome });

	const report = await runScorecard({
		slot: "work-1",
		homeDir,
		cellRunner: async (cell, task) => makeOutcome(cell, task.id, { compositeBenchScore: 85 }),
	});

	assert.equal(report.verdict.winner, "incumbent");
	assert.match(report.verdict.line, /^Veredicto: mantener opencode-go\/deepseek-v4\.1-flash/);
});

test("verdict keeps the incumbent when the candidate changed IDU_WORKER or called idu-pi, even with a higher score", async (t) => {
	const { iduHome, homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	appendModelTestRecord(makeRecord({ compositeBenchScore: 80 }), { iduHome });

	const report = await runScorecard({
		slot: "work-1",
		homeDir,
		cellRunner: async (cell, task) => ({
			...makeOutcome(cell, task.id, { compositeBenchScore: 95 }),
			guard: { iduWorkerChanges: 1, iduCalls: 0 },
		}),
	});

	assert.equal(report.verdict.winner, "incumbent");
	assert.match(report.verdict.line, /^Veredicto: mantener opencode-go\/deepseek-v4\.1-flash/);
});

test("verdict is a tie when quality, plan and time all match", async (t) => {
	const { iduHome, homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	appendModelTestRecord(makeRecord({ compositeBenchScore: 90, durationMs: 600_000 }), { iduHome });

	const report = await runScorecard({
		slot: "work-1",
		homeDir,
		cellRunner: async (cell, task) => makeOutcome(cell, task.id, { compositeBenchScore: 90, durationMs: 600_000 }),
	});

	assert.equal(report.verdict.winner, "tie");
	assert.match(report.verdict.line, /empate técnico/);
});

test("verdict uses plan share before time when quality is within 5 points", async (t) => {
	const { iduHome, homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	// The incumbent's history has tokens; the fake home provides list prices.
	mkdirSync(join(homeDir, ".cache", "opencode"), { recursive: true });
	writeFileSync(
		join(homeDir, ".cache", "opencode", "models.json"),
		JSON.stringify({
			"opencode-go": {
				models: { "deepseek-v4.1-flash": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } } },
			},
		}),
		"utf8",
	);
	appendModelTestRecord(makeRecord({ compositeBenchScore: 90, durationMs: 300_000 }), { iduHome });

	const report = await runScorecard({
		slot: "work-1",
		homeDir,
		cellRunner: async (cell, task) =>
			makeOutcome(cell, task.id, {
				compositeBenchScore: 90,
				durationMs: 600_000,
				listCostUsd: 0.006,
				planShare: {
					plan: "opencode-go",
					limitUsd: 60,
					sharePct: 0.01,
					tasksPerMonth: 10000,
					asOf: "2026-12-09",
				},
			}),
	});

	assert.equal(report.verdict.winner, "candidate", "lower plan share wins even when slower");
	assert.match(report.verdict.line, /plan por tarea/);
});

// --------------------------------------------------------- history recording (S3/S5)

test("executed cells are stored only when history recording is enabled, with slot null unless known", async (t) => {
	const { iduHome, homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	const cellRunner = async (cell: MiniBenchCellPlan, task: BenchmarkTaskDef) => {
		const outcome = makeOutcome(cell, task.id);
		return outcome;
	};

	await runScorecard({ homeDir, cellRunner });
	assert.equal(existsSync(join(iduHome, "model-tests.jsonl")), false, "tests with an injected runner write no history");

	await runScorecard({ homeDir, cellRunner, recordHistory: true });
	const noSlotRecords = readModelTestRecords({ iduHome });
	assert.equal(noSlotRecords.length, 1);
	assert.equal(noSlotRecords[0].slot, null);
	assert.equal(noSlotRecords[0].harness, "opencode");

	await runScorecard({ homeDir, slot: "work-1", cellRunner, recordHistory: true });
	const slotRecords = readModelTestRecords({ iduHome }).filter((record) => record.slot === "work-1");
	assert.equal(slotRecords.length, 2, "candidate and measured incumbent are both stored");
});

// ------------------------------------------------------------ text table (S1)

test("the comparison table shows every S1 row for candidate and incumbent", async (t) => {
	const { iduHome, homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	appendModelTestRecord(makeRecord({ compositeBenchScore: 85, durationMs: 780_000 }), { iduHome });

	const report = await runScorecard({
		slot: "work-1",
		homeDir,
		cellRunner: async (cell, task) =>
			makeOutcome(cell, task.id, {
				compositeBenchScore: 85,
				durationMs: 1_080_000,
				failToPassPassed: 26,
				failToPassTotal: 26,
				tokens: {
					uncachedInputTokens: 500_000,
					cacheReadTokens: 27_000,
					outputTokens: 10_000,
					reasoningTokens: 0,
				},
				listCostUsd: 0.19,
				planShare: {
					plan: "opencode-go",
					limitUsd: 60,
					sharePct: 0.32,
					tasksPerMonth: 300,
					asOf: "2026-12-09",
				},
				guard: { iduWorkerChanges: 1, iduCalls: 2 },
			}),
	});

	const text = formatModelTestComparison(report);
	for (const label of [
		"Pruebas ocultas",
		"Suite completa",
		"Tiempo",
		"Tokens de entrada",
		"Costo estimado al precio de lista",
		"Plan consumido por tarea",
		"Tocó IDU_WORKER o llamó a idu-pi",
	]) {
		assert.ok(text.includes(label), `table must contain the "${label}" row`);
	}
	assert.ok(text.includes("26/26"));
	assert.ok(text.includes("18 min"));
	assert.ok(text.includes("527k"));
	assert.ok(text.includes("~$0,19"));
	assert.ok(text.includes("~0,32% (unas 300 tareas al mes)"));
	assert.ok(text.includes("sí (1 cambios, 2 llamadas)"));
	assert.ok(text.includes("(work-1, actual)"));
	assert.ok(text.includes("· 2026-12-08"), "history-derived incumbents show their date");
	assert.match(text, /Veredicto: /);
});

// ------------------------------------------------------------- applying (L6)

test("--apply-to semantics: refuse when the incumbent wins, apply with force, apply when there is no incumbent", async (t) => {
	const { iduHome, homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	appendModelTestRecord(makeRecord({ compositeBenchScore: 95 }), { iduHome });

	const incumbentWins = await runScorecard({
		slot: "work-1",
		homeDir,
		cellRunner: async (cell, task) => makeOutcome(cell, task.id, { compositeBenchScore: 85 }),
	});
	assert.equal(incumbentWins.verdict.winner, "incumbent");
	assert.deepEqual(decideTestModelApply(incumbentWins), { apply: false, reason: "incumbent-equal-or-better" });
	assert.deepEqual(decideTestModelApply(incumbentWins, { forceApply: true }), { apply: true, reason: "forced" });

	const candidateWins = await runScorecard({
		slot: "work-1",
		homeDir,
		cellRunner: async (cell, task) => makeOutcome(cell, task.id, { compositeBenchScore: 99 }),
	});
	assert.equal(candidateWins.verdict.winner, "candidate");
	assert.deepEqual(decideTestModelApply(candidateWins), { apply: true, reason: "candidate-won" });

	// No slot: no incumbent result to compare, so the previous apply path stands.
	const noIncumbent = await runScorecard({
		homeDir,
		cellRunner: async (cell, task) => makeOutcome(cell, task.id),
	});
	assert.equal(noIncumbent.incumbent, undefined);
	assert.deepEqual(decideTestModelApply(noIncumbent), { apply: true, reason: "no-incumbent" });
});

// --------------------------------------------------- previous behavior pin

test("without a slot the report has no incumbent and the previous text output is unchanged", async (t) => {
	const { homeDir } = setupWorkspace(t, WORK_1_PROFILE);
	const report = await runScorecard({
		homeDir,
		cellRunner: async (cell, task) => makeOutcome(cell, task.id),
	});

	assert.equal(report.incumbent, undefined);
	assert.deepEqual(report.verdict, {
		winner: "none",
		line: "Veredicto: sin resultado del modelo actual para comparar.",
	});
	assert.equal(formatModelTestComparison(report), "", "no slot means no comparison table appended");
});

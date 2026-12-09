import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildQueue,
	buildScorecardRows,
	formatQueue,
	formatScorecard,
	runQueuedModels,
	type ScorecardDeps,
} from "../src/optimizer/scorecard.js";
import type { DiscoveryResult } from "../src/optimizer/discovery.js";
import type { PlanLimits } from "../src/optimizer/plan-limits-data.js";
import type { ModelTestRecord } from "../src/optimizer/test-history.js";
import type {
	AaModelMetrics,
	DiscoveredModelCandidate,
	ModelTerminalTestReport,
} from "../src/optimizer/types.js";

const TASK_ID = "tb-01-log-forensics";

/** Throwaway homes so no lookup ever touches the developer's caches, restored on exit. */
function tempHome(t: { after(fn: () => void): void }): { root: string; iduHome: string; homeDir: string } {
	const root = mkdtempSync(join(tmpdir(), "scorecard-queue-"));
	const iduHome = join(root, "idu-home");
	const homeDir = join(root, "user-home");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, iduHome, homeDir };
}

function makeRecord(overrides: Partial<ModelTestRecord> = {}): ModelTestRecord {
	return {
		testedAt: "2026-12-08T10:00:00.000Z",
		role: "Trabajo",
		taskId: TASK_ID,
		harness: "opencode",
		profileModel: "opencode-go/alpha",
		effort: null,
		slot: null,
		resolved: true,
		regressionsClean: true,
		autonomous: true,
		failToPassPassed: 4,
		failToPassTotal: 4,
		durationMs: 600_000,
		tokens: { uncachedInputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 },
		costUsd: 0,
		compositeBenchScore: 70,
		guard: { iduWorkerChanges: 0, iduCalls: 0 },
		...overrides,
	};
}

function aaModel(id: string, intelligenceIndex: number | null): AaModelMetrics {
	return {
		id,
		name: id,
		intelligenceIndex,
		codingScore: null,
		visual3dScore: null,
		outputSpeedTokPerSec: null,
		ttftSeconds: null,
		timePerTaskSeconds: null,
		price1mInputUsd: null,
		price1mOutputUsd: null,
		price1mBlendedUsd: null,
		contextWindowTokens: null,
		source: "cached",
	};
}

/** models.dev shape consumed by lookupModelPrice: provider -> models -> cost. */
const MODELS_DEV = {
	"opencode-go": {
		models: {
			alpha: { id: "alpha", cost: { input: 1, output: 0 } },
			beta: { id: "beta", cost: { input: 2, output: 0 } },
		},
	},
	openrouter: {
		models: {
			"free-model": { id: "free-model", cost: { input: 0, output: 0 } },
		},
	},
};

const PLAN_LIMITS: PlanLimits = {
	asOf: "2026-12-09",
	plans: {
		"opencode-go": {
			source: "test",
			monthlyFeeUsd: 10,
			limitsUsd: { alpha: 100, beta: 100 },
		},
	},
};

function candidate(
	harness: string,
	profileModel: string,
	overrides: Partial<DiscoveredModelCandidate> = {},
): DiscoveredModelCandidate {
	const slash = profileModel.indexOf("/");
	const provider = slash > 0 ? profileModel.slice(0, slash) : "nan";
	const modelId = slash > 0 ? profileModel.slice(slash + 1) : profileModel;
	return {
		harness,
		provider,
		modelId,
		profileModel,
		displayName: modelId || profileModel,
		billingModel: "api",
		source: "cli-list",
		contextWindow: 128_000,
		...overrides,
	};
}

function discovery(candidates: DiscoveredModelCandidate[], installed: string[] = ["pi"]): DiscoveryResult {
	return {
		clis: installed.map((name) => ({
			harness: name,
			command: name,
			available: true,
			billingModel: "api" as const,
			planLabel: null,
			remainingPercent: null,
			authProviders: [],
			discoveredModelCount: candidates.length,
		})),
		providers: [],
		quotas: [],
		candidates,
		historicalMetrics: [],
		warnings: [],
	};
}

/* ------------------------------------------------------------------ */
/* S1: scorecard table                                                 */
/* ------------------------------------------------------------------ */

test("scorecard orders rows clean pass first, then score, plan share and time, and shows the AA rank", () => {
	const { iduHome, homeDir } = tempHome(test);
	const records = [
		makeRecord({ profileModel: "opencode-go/alpha", compositeBenchScore: 70 }),
		makeRecord({ profileModel: "opencode-go/beta", compositeBenchScore: 70 }),
		makeRecord({ profileModel: "opencode-go/gamma", compositeBenchScore: 99, resolved: false }),
		makeRecord({ profileModel: "opencode-go/delta", compositeBenchScore: 90 }),
		makeRecord({ profileModel: "opencode-go/epsilon", compositeBenchScore: 60, durationMs: 1_000 }),
		makeRecord({ profileModel: "opencode-go/zeta", compositeBenchScore: 60, durationMs: 3_000 }),
	];

	const rows = buildScorecardRows({
		records,
		taskId: TASK_ID,
		aaModels: [aaModel("delta", 90), aaModel("alpha", 80)],
		planLimits: PLAN_LIMITS,
		modelsDevJson: MODELS_DEV,
		iduHome,
		homeDir,
	});

	assert.deepEqual(
		rows.map((row) => row.profileModel),
		[
			"opencode-go/delta",
			"opencode-go/alpha",
			"opencode-go/beta",
			"opencode-go/epsilon",
			"opencode-go/zeta",
			"opencode-go/gamma",
		],
	);
	// alpha costs $1 of a $100 limit per task = 1%; beta $2 = 2%; ties on score break by share.
	assert.equal(rows[1].planSharePct, 1);
	assert.equal(rows[2].planSharePct, 2);
	assert.equal(rows[0].aaRank, 1);
	assert.equal(rows[5].cleanPass, false);

	const text = formatScorecard(rows, { role: "Trabajo", taskId: TASK_ID });
	assert.ok(text.includes("# Scorecard de modelos · Trabajo"));
	assert.ok(text.indexOf("`opencode-go/delta`") < text.indexOf("`opencode-go/alpha`"));
	assert.ok(text.indexOf("`opencode-go/zeta`") < text.indexOf("`opencode-go/gamma`"));
	assert.ok(text.includes("#1"));
	assert.ok(text.includes("| no |"));
});

test("scorecard only compares the role's task and keeps the latest result per model and terminal", () => {
	const { iduHome, homeDir } = tempHome(test);
	const records = [
		makeRecord({
			profileModel: "opencode-go/alpha",
			compositeBenchScore: 10,
			testedAt: "2026-12-01T10:00:00.000Z",
		}),
		makeRecord({
			profileModel: "opencode-go/alpha",
			compositeBenchScore: 70,
			testedAt: "2026-12-08T10:00:00.000Z",
		}),
		makeRecord({
			profileModel: "nan/alpha",
			harness: "pi",
			compositeBenchScore: 80,
			testedAt: "2026-12-07T10:00:00.000Z",
		}),
		makeRecord({ profileModel: "opencode-go/ghost", compositeBenchScore: 99, taskId: "otra-tarea" }),
	];

	const rows = buildScorecardRows({ records, taskId: TASK_ID, modelsDevJson: {}, iduHome, homeDir });

	assert.equal(rows.length, 1);
	assert.equal(rows[0].profileModel, "nan/alpha");
	assert.equal(rows[0].harness, "pi");
	assert.equal(rows[0].score, 80);
});

/* ------------------------------------------------------------------ */
/* S2-S3: candidates and queue                                         */
/* ------------------------------------------------------------------ */

function rankedCatalog(count = 32): AaModelMetrics[] {
	return Array.from({ length: count }, (_, index) => aaModel(`aa-${index + 1}`, 100 - index));
}

test("queue lists free models first, then AA top 30, excluding tested and unrunnable models", () => {
	const { iduHome, homeDir } = tempHome(test);
	const records = [makeRecord({ profileModel: "nan/aa-2" })];
	const discovered = discovery(
		[
			candidate("pi", "nan/aa-3"),
			candidate("pi", "nan/aa-5"),
			candidate("pi", "nan/aa-31"),
			candidate("pi", "nan/aa-2"),
			candidate("pi", "openrouter/free-model:free"),
			candidate("claude", "nan/aa-7"),
		],
		["pi", "claude"],
	);

	const entries = buildQueue({
		role: "Trabajo",
		records,
		discovery: discovered,
		aaModels: rankedCatalog(),
		modelsDevJson: MODELS_DEV,
		iduHome,
		homeDir,
	});

	assert.deepEqual(
		entries.map((entry) => entry.modelKey),
		["free-model", "aa-3", "aa-5"],
	);
	assert.deepEqual(
		entries.map((entry) => entry.reason),
		["gratis", "top 30 AA #3", "top 30 AA #5"],
	);
	assert.equal(entries[0].harness, "pi");

	const text = formatQueue(entries, { role: "Trabajo", taskId: TASK_ID });
	assert.ok(text.indexOf("free-model") < text.indexOf("aa-3"));
	assert.ok(text.indexOf("aa-3") < text.indexOf("aa-5"));
	assert.ok(text.includes("gratis"));
	assert.ok(text.includes("top 30 AA #3"));
});

test("queue --top narrows the AA cut, while a free model always queues even outside the top", () => {
	const { iduHome, homeDir } = tempHome(test);
	const catalog = rankedCatalog();
	const discovered = discovery(
		[candidate("pi", "nan/aa-3"), candidate("pi", "nan/aa-5"), candidate("pi", "openrouter/free-model:free")],
		["pi"],
	);

	const entries = buildQueue({
		role: "Trabajo",
		records: [],
		discovery: discovered,
		aaModels: catalog,
		aaTop: 4,
		modelsDevJson: MODELS_DEV,
		iduHome,
		homeDir,
	});
	assert.deepEqual(
		entries.map((entry) => entry.modelKey),
		["free-model", "aa-3"],
	);

	const freeOutsideTop = discovery([candidate("pi", "openrouter/aa-31:free")], ["pi"]);
	const freeEntries = buildQueue({
		role: "Trabajo",
		records: [],
		discovery: freeOutsideTop,
		aaModels: catalog,
		modelsDevJson: MODELS_DEV,
		iduHome,
		homeDir,
	});
	assert.equal(freeEntries.length, 1);
	assert.equal(freeEntries[0].free, true);
	assert.equal(freeEntries[0].aaRank, null);
	assert.equal(freeEntries[0].reason, "gratis");
});

test("queue prefers a ping-verified terminal over a rules-compatible one", () => {
	const { iduHome, homeDir } = tempHome(test);
	const discovered = discovery(
		[candidate("pi", "nan/model-x"), candidate("opencode", "nan/model-x")],
		["pi", "opencode"],
	);

	const entries = buildQueue({
		role: "Trabajo",
		records: [],
		discovery: discovered,
		aaModels: [aaModel("model-x", 99)],
		modelsDevJson: {},
		iduHome,
		homeDir,
		checkCompatibility: (harness) => ({
			compatible: true,
			available: true,
			evidence: harness === "opencode" ? "ping" : "rules",
		}),
	});

	assert.equal(entries.length, 1);
	assert.equal(entries[0].harness, "opencode");
	assert.equal(entries[0].evidence, "ping");
});

/* ------------------------------------------------------------------ */
/* S4: manual run                                                      */
/* ------------------------------------------------------------------ */

function runDeps(
	options: {
		iduHome: string;
		homeDir: string;
		records: ModelTestRecord[];
		discovered: DiscoveryResult;
		aaModels: AaModelMetrics[];
		onTest?: () => void;
	},
): ScorecardDeps {
	return {
		iduHome: options.iduHome,
		homeDir: options.homeDir,
		modelsDevJson: {},
		readRecords: () => options.records,
		fetchAaCatalog: async () => ({ models: options.aaModels, source: "cached", fetchedAt: null }),
		discover: async () => options.discovered,
		testModel: async (testOptions) => {
			options.onTest?.();
			// The real runner appends its own history record; the fake does the same.
			options.records.push(
				makeRecord({ profileModel: testOptions.modelInput, compositeBenchScore: 88 }),
			);
			return {
				modelInput: testOptions.modelInput,
				taskId: TASK_ID,
				recommendedHarness: "pi",
			} as unknown as ModelTerminalTestReport;
		},
	};
}

test("run tests exactly --limit queued models and returns their updated scorecard rows", async () => {
	const { iduHome, homeDir } = tempHome(test);
	const aaModels = [aaModel("aa-1", 100), aaModel("aa-2", 99), aaModel("aa-3", 98)];
	const discovered = discovery(
		[candidate("pi", "nan/aa-1"), candidate("pi", "nan/aa-2"), candidate("pi", "nan/aa-3")],
		["pi"],
	);
	const records: ModelTestRecord[] = [];
	let calls = 0;
	const deps = runDeps({
		iduHome,
		homeDir,
		records,
		discovered,
		aaModels,
		onTest: () => {
			calls += 1;
		},
	});

	const result = await runQueuedModels({ role: "Trabajo", limit: 2 }, deps);

	assert.equal(calls, 2);
	assert.equal(result.planned.length, 2);
	assert.deepEqual(
		result.rows.map((row) => row.profileModel).sort(),
		["nan/aa-1", "nan/aa-2"],
	);

	const text = formatScorecard(result.rows, { role: result.role, taskId: result.taskId });
	assert.ok(text.includes("`nan/aa-1`"));
	assert.ok(text.includes("`nan/aa-2`"));
	assert.ok(!text.includes("`nan/aa-3`"));
});

test("run --dry-run prints what it would test and spends nothing", async () => {
	const { iduHome, homeDir } = tempHome(test);
	const aaModels = [aaModel("aa-1", 100), aaModel("aa-2", 99)];
	const discovered = discovery([candidate("pi", "nan/aa-1"), candidate("pi", "nan/aa-2")], ["pi"]);
	let calls = 0;
	const deps = runDeps({
		iduHome,
		homeDir,
		records: [],
		discovered,
		aaModels,
		onTest: () => {
			calls += 1;
		},
	});

	const result = await runQueuedModels({ role: "Trabajo", limit: 2, dryRun: true }, deps);

	assert.equal(calls, 0);
	assert.equal(result.dryRun, true);
	assert.equal(result.planned.length, 2);
	assert.equal(result.rows.length, 0);
});

test("queue skips free models that cannot do an agent task and keeps one entry per model across gateways", () => {
	const { iduHome, homeDir } = tempHome(test);
	const discovered = discovery(
		[
			candidate("pi", "nvidia/nemotron-3.5-content-safety:free"),
			candidate("pi", "nvidia/llama-guard-8b:free"),
			candidate("pi", "nvidia/riva-translate-4b-instruct:free"),
			candidate("pi", "liquid/lfm-3-1.7b:free"),
			candidate("pi", "acme/no-tools-70b:free", { supportsToolCall: false }),
			candidate("pi", "meta/muse-ember-1.1:free"),
			candidate("opencode", "opencode/muse-ember-1.1-free", { inlinePricing: { inputPer1M: 0, outputPer1M: 0 } }),
			candidate("pi", "google/gemma-4-26b-a4b-it:free"),
		],
		["pi", "opencode"],
	);

	const entries = buildQueue({ role: "Trabajo", records: [], discovery: discovered, modelsDevJson: {}, iduHome, homeDir });

	assert.deepEqual(entries.map((entry) => entry.profileModel).sort(), [
		"google/gemma-4-26b-a4b-it:free",
		"meta/muse-ember-1.1:free",
	]);
});

test("queue ranks a model only on an exact or normalized AA match, never a family guess, and once per AA model", () => {
	const { iduHome, homeDir } = tempHome(test);
	const catalog = [
		{ ...aaModel("claude-opus-4-8", 70), name: "Claude Opus 4.8" },
		{ ...aaModel("gpt-6-2-sol", 68), name: "GPT-6.2 Sol" },
	];
	const discovered = discovery(
		[
			candidate("opencode", "gmicloud/anthropic/claude-opus-4.6"),
			candidate("opencode", "gmicloud/anthropic/claude-opus-4.8"),
			candidate("pi", "openai/gpt-5.6-sol"),
			candidate("codex", "openai/gpt-6.2-sol"),
			candidate("pi", "openai/gpt-6.2-sol"),
		],
		["opencode", "pi", "codex"],
	);

	const entries = buildQueue({
		role: "Trabajo",
		records: [],
		discovery: discovered,
		aaModels: catalog,
		modelsDevJson: {},
		iduHome,
		homeDir,
	});

	assert.deepEqual(
		entries.map((entry) => [entry.modelKey, entry.reason]),
		[
			["claude-opus-4-8", "top 30 AA #1"],
			["gpt-6-2-sol", "top 30 AA #2"],
		],
	);
});

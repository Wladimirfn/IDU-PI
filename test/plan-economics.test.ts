import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	estimateRunCostUsd,
	loadPlanLimits,
	lookupModelPrice,
	planShareForRun,
	type ModelPrice,
	type RunTokens,
} from "../src/optimizer/plan-economics.js";
import { DEFAULT_PLAN_LIMITS } from "../src/optimizer/plan-limits-data.js";

/** Fresh throwaway home directory, removed when the test ends. */
function tempHome(t: { after(fn: () => void): void }): string {
	const dir = mkdtempSync(join(tmpdir(), "plan-economics-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const MODELS_DEV_FIXTURE = {
	"opencode-go": {
		models: {
			"deepseek-v4.1-flash": {
				cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
			},
		},
	},
};

// ---------------------------------------------------------------- models.dev

test("models.dev lookup: injected JSON resolves opencode-go/<id> as the list price", () => {
	const price = lookupModelPrice("opencode-go/deepseek-v4.1-flash", {
		modelsDevJson: MODELS_DEV_FIXTURE,
	});
	assert.deepEqual(price, {
		inputPer1M: 0.15,
		outputPer1M: 0.6,
		cacheReadPer1M: 0.003,
		source: "models.dev",
	});
});

test("models.dev lookup: falls back to the OpenCode cache when no idu cache exists", (t) => {
	const home = tempHome(t);
	const iduHome = join(home, ".idu");
	const cacheDir = join(home, ".cache", "opencode");
	mkdirSync(cacheDir, { recursive: true });
	writeFileSync(join(cacheDir, "models.json"), JSON.stringify(MODELS_DEV_FIXTURE));

	const price = lookupModelPrice("opencode-go/deepseek-v4.1-flash", { homeDir: home, iduHome });
	assert.deepEqual(price, {
		inputPer1M: 0.15,
		outputPer1M: 0.6,
		cacheReadPer1M: 0.003,
		source: "models.dev",
	});
});

test("models.dev lookup: a fresh idu cache wins over the OpenCode cache", (t) => {
	const home = tempHome(t);
	const iduHome = join(home, ".idu");
	mkdirSync(join(home, ".cache", "opencode"), { recursive: true });
	writeFileSync(
		join(home, ".cache", "opencode", "models.json"),
		JSON.stringify({
			"opencode-go": { models: { "deepseek-v4.1-flash": { cost: { input: 9, output: 9 } } } },
		}),
	);
	mkdirSync(join(iduHome, "cache"), { recursive: true });
	writeFileSync(
		join(iduHome, "cache", "models-dev.json"),
		JSON.stringify({
			"opencode-go": { models: { "deepseek-v4.1-flash": { cost: { input: 1, output: 2 } } } },
		}),
	);

	const fresh = lookupModelPrice("opencode-go/deepseek-v4.1-flash", { homeDir: home, iduHome });
	assert.equal(fresh?.inputPer1M, 1);
	assert.equal(fresh?.outputPer1M, 2);

	// 25 hours later the idu cache is stale; the OpenCode cache takes over.
	const later = () => Date.now() + 25 * 60 * 60 * 1000;
	const stale = lookupModelPrice("opencode-go/deepseek-v4.1-flash", { homeDir: home, iduHome, now: later });
	assert.equal(stale?.inputPer1M, 9);
	assert.equal(stale?.outputPer1M, 9);
});

// -------------------------------------------------------- Command Code catalog

test("command-code lookup: newest catalog file wins and its pricing becomes the list price", (t) => {
	const home = tempHome(t);
	const dir = join(home, ".commandcode", "cache", "model-catalog", "v1");
	mkdirSync(dir, { recursive: true });
	const oldFile = join(dir, "catalog-old.json");
	writeFileSync(
		oldFile,
		JSON.stringify({
			body: { data: [{ id: "deepseek/deepseek-v4.1-flash", pricing: { inputCost: 1, outputCost: 2 } }] },
		}),
	);
	const old = new Date(Date.now() - 60_000);
	utimesSync(oldFile, old, old);
	writeFileSync(
		join(dir, "catalog-new.json"),
		JSON.stringify({
			body: {
				data: [
					{
						id: "deepseek/deepseek-v4.1-flash",
						pricing: { inputCost: 0.66, outputCost: 1.98, cacheReadCost: 0.022 },
					},
				],
			},
		}),
	);

	const price = lookupModelPrice("command-code/deepseek/deepseek-v4.1-flash", { homeDir: home });
	assert.deepEqual(price, {
		inputPer1M: 0.66,
		outputPer1M: 1.98,
		cacheReadPer1M: 0.022,
		source: "commandcode-catalog",
	});
	// The `commandcode/` spelling is the same provider.
	assert.deepEqual(lookupModelPrice("commandcode/deepseek/deepseek-v4.1-flash", { homeDir: home }), price);
});

// ------------------------------------------------------------------ unknowns

test("unknown models resolve to null instead of a guessed price", (t) => {
	const home = tempHome(t);
	assert.equal(lookupModelPrice("opencode-go/not-a-model", { modelsDevJson: MODELS_DEV_FIXTURE }), null);
	assert.equal(lookupModelPrice("command-code/deepseek/not-a-model", { homeDir: home }), null);
	assert.equal(lookupModelPrice("hy4", { homeDir: home }), null);
});

// ------------------------------------------------------------------ cost math

test("estimateRunCostUsd: exact list-price math, rounded to 6 decimals", () => {
	const price: ModelPrice = { inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.003, source: "models.dev" };
	const tokens: RunTokens = {
		uncachedInputTokens: 185000,
		cacheReadTokens: 3172096,
		outputTokens: 9599,
		reasoningTokens: 0,
	};
	// 185000*0.15 + 3172096*0.003 + 9599*0.6 = 43025.688 per 1M tokens,
	// so the run costs 0.043025688 USD -> 0.043026 at 6 decimals.
	assert.equal(estimateRunCostUsd(price, tokens), 0.043026);
});

test("estimateRunCostUsd: missing cache rate falls back to the input rate", () => {
	const price: ModelPrice = { inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: null, source: "models.dev" };
	const tokens: RunTokens = {
		uncachedInputTokens: 1_000_000,
		cacheReadTokens: 1_000_000,
		outputTokens: 0,
		reasoningTokens: null,
	};
	assert.equal(estimateRunCostUsd(price, tokens), 2);
});

test("estimateRunCostUsd: unknown input or output tokens make the cost unknown", () => {
	const price: ModelPrice = { inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: null, source: "models.dev" };
	const base: RunTokens = { uncachedInputTokens: 1, cacheReadTokens: 0, outputTokens: 1, reasoningTokens: 0 };
	assert.equal(estimateRunCostUsd(price, { ...base, uncachedInputTokens: null }), null);
	assert.equal(estimateRunCostUsd(price, { ...base, outputTokens: null }), null);
});

// --------------------------------------------------------------- plan limits

test("loadPlanLimits: a user plan-limits.json overrides only the values it names", (t) => {
	const dir = tempHome(t);
	writeFileSync(
		join(dir, "plan-limits.json"),
		JSON.stringify({
			asOf: "2027-01-01",
			plans: { "opencode-go": { limitsUsd: { "deepseek-v4.1-flash": 50 } } },
		}),
	);

	const limits = loadPlanLimits({ iduHome: dir });
	assert.equal(limits.asOf, "2027-01-01");
	assert.equal(limits.plans["opencode-go"].limitsUsd["deepseek-v4.1-flash"], 50);
	assert.equal(limits.plans["opencode-go"].limitsUsd["mimo-v2.6-flash"], 60);
	// The seed table itself must not be mutated by the merge.
	assert.equal(DEFAULT_PLAN_LIMITS.plans["opencode-go"].limitsUsd["deepseek-v4.1-flash"], 100);
});

test("loadPlanLimits: malformed overrides are ignored and the seed survives", (t) => {
	const dir = tempHome(t);
	writeFileSync(join(dir, "plan-limits.json"), "{ this is not json");
	assert.deepEqual(loadPlanLimits({ iduHome: dir }), DEFAULT_PLAN_LIMITS);

	// Well-formed JSON with wrong value types: the bad entries are skipped.
	writeFileSync(
		join(dir, "plan-limits.json"),
		JSON.stringify({ plans: { "opencode-go": { limitsUsd: { "deepseek-v4.1-flash": "cheap" } } } }),
	);
	const limits = loadPlanLimits({ iduHome: dir });
	assert.equal(limits.plans["opencode-go"].limitsUsd["deepseek-v4.1-flash"], 100);
});

// ------------------------------------------------------------- plan share

test("planShareForRun: $0.043 on deepseek is 0.043% of its $100 limit, ~2325 tasks/month", () => {
	const share = planShareForRun("opencode-go/deepseek-v4.1-flash", 0.043, DEFAULT_PLAN_LIMITS);
	assert.deepEqual(share, {
		plan: "opencode-go",
		limitUsd: 100,
		sharePct: 0.043,
		tasksPerMonth: 2325,
		asOf: "2026-12-09",
	});
});

test("planShareForRun: missing limit or missing cost yields nulls, never a guess", () => {
	const noLimit = planShareForRun("opencode-go/unknown-model", 0.5, DEFAULT_PLAN_LIMITS);
	assert.equal(noLimit.plan, "opencode-go");
	assert.equal(noLimit.limitUsd, null);
	assert.equal(noLimit.sharePct, null);
	assert.equal(noLimit.tasksPerMonth, null);

	const noCost = planShareForRun("opencode-go/deepseek-v4.1-flash", null, DEFAULT_PLAN_LIMITS);
	assert.equal(noCost.limitUsd, 100);
	assert.equal(noCost.sharePct, null);
	assert.equal(noCost.tasksPerMonth, null);

	const unknownPlan = planShareForRun("acme/some-model", 0.5, DEFAULT_PLAN_LIMITS);
	assert.deepEqual(unknownPlan, {
		plan: "acme",
		limitUsd: null,
		sharePct: null,
		tasksPerMonth: null,
		asOf: null,
	});
});

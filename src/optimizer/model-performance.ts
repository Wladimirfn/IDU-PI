/**
 * Per-CLI performance of one model, built from stored `fleet test-model` results
 * (model-tests.jsonl) and today's list prices. Used by the TUI "Detalle" panel and
 * its JSON snapshot so people and agents can compare without rerunning a test.
 */

import { estimateRunCostUsd, loadPlanLimits, lookupModelPrice, planShareForRun, type ModelPrice, type PlanShare } from "./plan-economics.js";
import { readModelTestRecords, type ModelTestRecord, type WorkerGuardScan } from "./test-history.js";

export interface HarnessPerformance {
	harness: string;
	taskId: string;
	testedAt: string;
	effort: string | null;
	score: number;
	failToPassPassed: number;
	failToPassTotal: number;
	regressionsClean: boolean;
	durationMs: number;
	/** Uncached input plus cache reads, or null when the run reported no input tokens. */
	inputTokens: number | null;
	/** Cost at today's list price, recomputed from the stored tokens. */
	listCostUsd: number | null;
	planShare: PlanShare;
	guard: WorkerGuardScan;
}

export interface ModelPerformanceSummary {
	profileModel: string;
	price: ModelPrice | null;
	/** Latest result per CLI, best score first. */
	perHarness: HarnessPerformance[];
}

export function summarizeModelPerformance(
	profileModel: string,
	opts: { iduHome?: string; homeDir?: string; records?: ModelTestRecord[]; modelsDevJson?: unknown } = {},
): ModelPerformanceSummary {
	const records = opts.records ?? readModelTestRecords({ iduHome: opts.iduHome });
	const latest = new Map<string, ModelTestRecord>();
	for (const record of records) {
		if (record.profileModel !== profileModel) continue;
		const current = latest.get(record.harness);
		if (!current || timeOf(record) >= timeOf(current)) latest.set(record.harness, record);
	}

	const price = lookupModelPrice(profileModel, {
		iduHome: opts.iduHome,
		homeDir: opts.homeDir,
		...(opts.modelsDevJson !== undefined ? { modelsDevJson: opts.modelsDevJson } : {}),
	});
	const limits = loadPlanLimits({ iduHome: opts.iduHome });
	const perHarness = [...latest.values()].map((record): HarnessPerformance => {
		const listCostUsd = price !== null ? estimateRunCostUsd(price, record.tokens) : null;
		const { uncachedInputTokens, cacheReadTokens } = record.tokens;
		return {
			harness: record.harness,
			taskId: record.taskId,
			testedAt: record.testedAt,
			effort: record.effort,
			score: record.compositeBenchScore,
			failToPassPassed: record.failToPassPassed,
			failToPassTotal: record.failToPassTotal,
			regressionsClean: record.regressionsClean,
			durationMs: record.durationMs,
			inputTokens: uncachedInputTokens === null ? null : uncachedInputTokens + (cacheReadTokens ?? 0),
			listCostUsd,
			planShare: planShareForRun(profileModel, listCostUsd, limits),
			guard: record.guard,
		};
	});
	perHarness.sort((a, b) => b.score - a.score || a.harness.localeCompare(b.harness));
	return { profileModel, price, perHarness };
}

function timeOf(record: ModelTestRecord): number {
	const time = Date.parse(record.testedAt);
	return Number.isNaN(time) ? 0 : time;
}

const decimalComma = (value: number, digits: number) => value.toFixed(digits).replace(".", ",");
const thousands = (value: number) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ".");

/**
 * Spanish lines for the Detalle panel, matching the `fleet test-model`
 * comparison wording. `currentHarness` gets a star.
 */
export function formatModelPerformanceLines(summary: ModelPerformanceSummary, currentHarness: string): string[] {
	const lines: string[] = [];
	if (summary.price) {
		lines.push(
			`Precio lista: $${decimalComma(summary.price.inputPer1M, 2)} entrada · $${decimalComma(summary.price.outputPer1M, 2)} salida por 1M`,
		);
	}
	if (summary.perHarness.length === 0) {
		lines.push("Sin tests todavía · t para testear");
		return lines;
	}
	const nameWidth = Math.max(...summary.perHarness.map((p) => p.harness.length));
	for (const p of summary.perHarness) {
		const mark = p.harness === currentHarness ? "★" : " ";
		const time = p.durationMs < 60_000 ? `${Math.round(p.durationMs / 1000)} s` : `${Math.round(p.durationMs / 60_000)} min`;
		lines.push(
			`${mark} ${p.harness.padEnd(nameWidth)}  ${decimalComma(p.score, 1)} pts · ${p.failToPassPassed}/${p.failToPassTotal} · suite ${p.regressionsClean ? "pasa" : "falla"} · ${time}`,
		);
		const cost = p.listCostUsd === null ? "costo sin dato" : `~$${decimalComma(p.listCostUsd, 2)}`;
		const share = p.planShare.sharePct;
		const plan =
			share === null
				? "plan sin dato"
				: `plan ~${decimalComma(share, 2)}%${p.planShare.tasksPerMonth !== null ? ` (unas ${thousands(p.planShare.tasksPerMonth)} tareas al mes)` : ""}`;
		const guardBroken = p.guard.iduWorkerChanges > 0 || p.guard.iduCalls > 0;
		const guard = guardBroken ? ` · tocó el guard (${p.guard.iduWorkerChanges} cambios, ${p.guard.iduCalls} llamadas)` : "";
		lines.push(`    ${cost} · ${plan} · ${p.testedAt.slice(0, 10)}${guard}`);
	}
	return lines;
}

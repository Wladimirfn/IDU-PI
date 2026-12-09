/**
 * Model scorecard and manual test queue (ODD change `model-scorecard-queue`).
 *
 * One table of every tested model for a role's benchmark task, built only from
 * `<IDU_HOME>/model-tests.jsonl` (latest record per model and terminal), and a
 * manual queue of untested models worth testing: the Artificial Analysis top 30
 * by intelligence index plus every free model, restricted to models some
 * installed terminal can run. Nothing here runs on its own; `scorecard run` is
 * an explicit, user-triggered action.
 *
 * History is read, never written, by this module: `testModelAcrossTerminals`
 * is the only writer and it records its own results, so the scorecard and the
 * queue always share the same store.
 */

import { homedir } from "node:os";
import {
	checkHarnessModelCompatibility,
	normalizeRoleLabel,
	parseModelSpec,
	type ParsedModelSpec,
} from "../fleets.js";
import { canonicalHarnessName } from "../session-policy.js";
import {
	fetchArtificialAnalysisCatalog,
	matchAaModel,
	normalizeModelKeyForAa,
	type AaCatalogResult,
} from "./artificial-analysis.js";
import { discoverFleetCapabilities, type DiscoveryResult } from "./discovery.js";
import {
	estimateRunCostUsd,
	loadModelsDevJson,
	loadPlanLimits,
	lookupModelPrice,
	planShareForRun,
} from "./plan-economics.js";
import type { PlanLimits } from "./plan-limits-data.js";
import { ROLE_OBJECTIVES } from "./roles.js";
import { testModelAcrossTerminals, type TestModelAcrossTerminalsOptions } from "./runner.js";
import { readModelTestRecords, type ModelTestRecord } from "./test-history.js";
import type { AaModelMetrics, DiscoveredModelCandidate, ModelTerminalTestReport } from "./types.js";

const DEFAULT_AA_TOP = 30;
const DEFAULT_RUN_LIMIT = 1;

/* ------------------------------------------------------------------ */
/* Role task selection                                                 */
/* ------------------------------------------------------------------ */

export interface ScorecardTask {
	role: string;
	taskId: string;
}

/**
 * The role's benchmark task, mirroring `testModelAcrossTerminals` (runner.ts):
 * the role's own task, or the general probe when the role has none or its task
 * is the heavy 3D benchmark that this command does not include.
 */
export function resolveScorecardTask(roleRaw: string): ScorecardTask {
	const role = normalizeRoleLabel(roleRaw);
	const spec = ROLE_OBJECTIVES[role];
	const permissions = spec?.permissions ?? "workspace";
	let taskId = spec?.benchmarkTaskId ?? null;
	if (!taskId || taskId === "design-01-3d-benchmark-explainer") {
		taskId = permissions === "workspace" ? "tb-01-log-forensics" : "explore-01-callflow-map";
	}
	return { role, taskId };
}

/* ------------------------------------------------------------------ */
/* S1: scorecard rows                                                  */
/* ------------------------------------------------------------------ */

export interface ScorecardRow {
	profileModel: string;
	harness: string;
	score: number;
	cleanPass: boolean;
	planSharePct: number | null;
	planTasksPerMonth: number | null;
	listCostUsd: number | null;
	durationMs: number;
	testedAt: string;
	/** 1-based Artificial Analysis rank when the model is in the top N, else null. */
	aaRank: number | null;
}

export interface BuildScorecardParams {
	records: ModelTestRecord[];
	taskId: string;
	aaModels?: AaModelMetrics[];
	aaTop?: number;
	iduHome?: string;
	homeDir?: string;
	modelsDevJson?: unknown;
	planLimits?: PlanLimits;
}

/**
 * Builds one row per tested model for `taskId`. Records of other tasks are
 * never compared; the latest record per model and terminal wins, then the best
 * terminal for that model is picked with the same preference chain the verdict
 * uses: clean pass, quality, plan share per task (or list cost), wall time.
 *
 * Each record is re-priced exactly as `summarizeModelPerformance` does
 * (`lookupModelPrice` -> `estimateRunCostUsd` -> `planShareForRun`); the record
 * stays the source for `resolved`/`autonomous`, which that summary does not
 * expose.
 */
export function buildScorecardRows(params: BuildScorecardParams): ScorecardRow[] {
	const latestByModel = latestRecordPerModelAndHarness(
		params.records.filter((record) => record.taskId === params.taskId),
	);
	const aaModels = params.aaModels ?? [];
	const aaRanks = computeAaTopRanks(aaModels, params.aaTop ?? DEFAULT_AA_TOP);
	const limits = params.planLimits ?? loadPlanLimits({ iduHome: params.iduHome });

	const rows: ScorecardRow[] = [];
	for (const byHarness of latestByModel.values()) {
		let best: ScorecardRow | null = null;
		for (const record of byHarness.values()) {
			const row = priceRecord(record, params, limits);
			if (!best || compareScorecardValues(row, best) < 0) best = row;
		}
		if (!best) continue;
		best.aaRank = aaMatchFor(best.profileModel, aaModels, aaRanks)?.rank ?? null;
		rows.push(best);
	}
	rows.sort(compareScorecardValues);
	return rows;
}

/** Latest record per (model, canonical terminal), keyed by the AA-normalized model. */
function latestRecordPerModelAndHarness(records: ModelTestRecord[]): Map<string, Map<string, ModelTestRecord>> {
	const latest = new Map<string, Map<string, ModelTestRecord>>();
	for (const record of records) {
		const key = modelAuditKey(record.profileModel);
		if (!key) continue;
		let byHarness = latest.get(key);
		if (!byHarness) {
			byHarness = new Map<string, ModelTestRecord>();
			latest.set(key, byHarness);
		}
		const harness = canonicalHarnessName(record.harness);
		const current = byHarness.get(harness);
		if (!current || timeOf(record) >= timeOf(current)) byHarness.set(harness, record);
	}
	return latest;
}

function priceRecord(record: ModelTestRecord, params: BuildScorecardParams, limits: PlanLimits): ScorecardRow {
	const price = lookupModelPrice(record.profileModel, {
		iduHome: params.iduHome,
		homeDir: params.homeDir,
		modelsDevJson: params.modelsDevJson,
	});
	const listCostUsd = price !== null ? estimateRunCostUsd(price, record.tokens) : null;
	const planShare = planShareForRun(record.profileModel, listCostUsd, limits);
	const guardBroken = record.guard.iduWorkerChanges > 0 || record.guard.iduCalls > 0;
	return {
		profileModel: record.profileModel,
		harness: canonicalHarnessName(record.harness),
		score: record.compositeBenchScore,
		cleanPass: record.resolved && record.regressionsClean && record.autonomous && !guardBroken,
		planSharePct: planShare.sharePct,
		planTasksPerMonth: planShare.tasksPerMonth,
		listCostUsd,
		durationMs: record.durationMs,
		testedAt: record.testedAt,
		aaRank: null,
	};
}

/**
 * The verdict's preference chain as an ordering: clean pass first, then score,
 * then lower plan share per task (rows without a plan share last, "sin dato"),
 * then lower list cost, then shorter time.
 */
function compareScorecardValues(a: ScorecardRow, b: ScorecardRow): number {
	if (a.cleanPass !== b.cleanPass) return a.cleanPass ? -1 : 1;
	const scoreDiff = b.score - a.score;
	if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
	const shareOrder = compareNullableNumbers(a.planSharePct, b.planSharePct);
	if (shareOrder !== 0) return shareOrder;
	const costOrder = compareNullableNumbers(a.listCostUsd, b.listCostUsd);
	if (costOrder !== 0) return costOrder;
	if (a.durationMs !== b.durationMs) return a.durationMs - b.durationMs;
	return a.profileModel.localeCompare(b.profileModel) || a.harness.localeCompare(b.harness);
}

/** Ascending, with null ("sin dato") last. */
function compareNullableNumbers(a: number | null, b: number | null): number {
	if (a === null && b === null) return 0;
	if (a === null) return 1;
	if (b === null) return -1;
	if (Math.abs(a - b) <= 1e-9) return 0;
	return a - b;
}

/** 1-based ranks for the top N by intelligence index (null indexes last). */
function computeAaTopRanks(models: AaModelMetrics[], top: number): Map<string, number> {
	const sorted = [...models].sort((a, b) => {
		const aIq = a.intelligenceIndex ?? Number.NEGATIVE_INFINITY;
		const bIq = b.intelligenceIndex ?? Number.NEGATIVE_INFINITY;
		if (aIq !== bIq) return bIq > aIq ? 1 : -1;
		return a.id.localeCompare(b.id);
	});
	const ranks = new Map<string, number>();
	sorted.slice(0, Math.max(0, Math.floor(top))).forEach((model, index) => {
		if (!ranks.has(model.id)) ranks.set(model.id, index + 1);
	});
	return ranks;
}

/**
 * The AA rank of a model, only for an exact or normalized match. The family
 * fallback of matchAaModel joins different versions (opus 4.6, 4.7 and 4.8 all
 * landed on one entry), which would queue models for a rank they do not have.
 */
function aaMatchFor(
	profileModel: string,
	models: AaModelMetrics[],
	ranks: Map<string, number>,
): { rank: number; aaId: string } | null {
	if (models.length === 0) return null;
	const match = matchAaModel(profileModel, models);
	if (!match.matched || (match.confidence !== "exact" && match.confidence !== "normalized")) return null;
	const rank = ranks.get(match.matched.id);
	return rank === undefined ? null : { rank, aaId: match.matched.id };
}

/** Names of models that are not general chat/agent models: classifiers, guards, translators, embedders. */
const NON_AGENT_MODEL_RE =
	/(?:safety|guard|moderation|translate|embed|rerank|calibration|ocr|tts|whisper|asr|transcri|classif)/i;
/** Below this many billions of parameters a model cannot carry an agentic coding task. */
const MIN_AGENT_PARAMS_B = 7;

/**
 * Free models are tested by rule, but only when they could do the task at all:
 * a guard model or a 1.7B model would burn a 10-18 minute cell for nothing.
 */
function isAgentCapableFreeModel(candidate: DiscoveredModelCandidate, runModelInput: string): boolean {
	if (candidate.supportsToolCall === false) return false;
	const name = runModelInput.toLowerCase();
	if (NON_AGENT_MODEL_RE.test(name)) return false;
	const sizes = [...name.matchAll(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/g)].map((m) => Number(m[1]));
	if (sizes.length > 0 && Math.max(...sizes) < MIN_AGENT_PARAMS_B) return false;
	return true;
}

/* ------------------------------------------------------------------ */
/* S1 formatting                                                       */
/* ------------------------------------------------------------------ */

const decimalComma = (value: number, digits: number) => value.toFixed(digits).replace(".", ",");
const thousands = (value: number) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ".");

export function formatScorecard(rows: ScorecardRow[], meta: { role: string; taskId: string }): string {
	const lines = [
		`# Scorecard de modelos · ${meta.role} — tarea \`${meta.taskId}\``,
		"",
		"| # | Modelo | Terminal | Score | Limpio | Plan por tarea | Costo lista | Testeado | AA |",
		"|---|---|---|---:|:---:|---:|---:|---|---|",
	];
	if (rows.length === 0) {
		lines.push("| — | sin resultados guardados | — | — | — | — | — | — | — |");
	} else {
		rows.forEach((row, index) => {
			const plan =
				row.planSharePct === null
					? "sin dato"
					: `${decimalComma(row.planSharePct, 2)}%${
							row.planTasksPerMonth !== null ? ` (~${thousands(row.planTasksPerMonth)} tareas/mes)` : ""
						}`;
			const cost = row.listCostUsd === null ? "sin dato" : `~$${decimalComma(row.listCostUsd, 2)}`;
			lines.push(
				`| ${index + 1} | \`${row.profileModel}\` | ${row.harness} | ${decimalComma(row.score, 1)} | ${row.cleanPass ? "sí" : "no"} | ${plan} | ${cost} | ${row.testedAt.slice(0, 10)} | ${row.aaRank === null ? "—" : `#${row.aaRank}`} |`,
			);
		});
	}
	return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* S2-S3: candidate selection and queue                                */
/* ------------------------------------------------------------------ */

/** A compatibility result plus the optional ping evidence newer fleets expose. */
export interface RouteCompatibilityInfo {
	compatible: boolean;
	available: boolean;
	evidence?: "ping" | "rules";
}

export type RouteCompatibilityChecker = (
	harness: string,
	spec: ParsedModelSpec,
	available: boolean,
	options?: { homeDir?: string },
) => RouteCompatibilityInfo;

export interface QueueEntry {
	/** Pass-through model string of the chosen route (what the terminal would receive). */
	profileModel: string;
	/** Provider-agnostic identity used to dedupe and to skip already-tested models. */
	modelKey: string;
	harness: string;
	evidence: "ping" | "rules";
	free: boolean;
	aaRank: number | null;
	reason: string;
	/** Model input for `testModelAcrossTerminals` (adds the provider when the profile omits it). */
	runModelInput: string;
}

export interface BuildQueueParams {
	role: string;
	records: ModelTestRecord[];
	discovery: DiscoveryResult;
	aaModels?: AaModelMetrics[];
	aaTop?: number;
	iduHome?: string;
	homeDir?: string;
	modelsDevJson?: unknown;
	checkCompatibility?: RouteCompatibilityChecker;
}

interface RouteCandidate {
	candidate: DiscoveredModelCandidate;
	harness: string;
	runModelInput: string;
	free: boolean;
	order: number;
}

/**
 * Candidates are the models some installed terminal can run (discovery output,
 * not the raw catalog) that are either free or in the Artificial Analysis top N
 * by intelligence index, excluding any model that already has a stored result
 * for the role's task. One entry per model, routed to the terminal most likely
 * to work: fresh ping evidence first, then rules-compatible; free first in the
 * ordering, then by AA rank.
 */
export function buildQueue(params: BuildQueueParams): QueueEntry[] {
	const task = resolveScorecardTask(params.role);
	const tested = new Set(
		params.records
			.filter((record) => record.taskId === task.taskId)
			.map((record) => modelAuditKey(record.profileModel)),
	);
	const installed = new Set(
		params.discovery.clis.filter((cli) => cli.available).map((cli) => canonicalHarnessName(cli.harness)),
	);
	const check = params.checkCompatibility ?? checkHarnessModelCompatibility;
	const aaModels = params.aaModels ?? [];
	const aaRanks = computeAaTopRanks(aaModels, params.aaTop ?? DEFAULT_AA_TOP);

	const groups = new Map<string, RouteCandidate[]>();
	let order = 0;
	for (const candidate of params.discovery.candidates) {
		const harness = canonicalHarnessName(candidate.harness);
		if (!installed.has(harness)) continue;
		const runModelInput = buildRunModelInput(candidate);
		const modelKey = modelAuditKey(runModelInput);
		if (!modelKey || tested.has(modelKey)) continue;
		let free = false;
		try {
			free = isFreeModel(candidate, runModelInput, params) && isAgentCapableFreeModel(candidate, runModelInput);
		} catch {
			free = false;
		}
		const routes = groups.get(modelKey) ?? [];
		routes.push({ candidate, harness, runModelInput, free, order: order++ });
		groups.set(modelKey, routes);
	}

	// One entry per Artificial Analysis model: routes that resolve to the same AA
	// entry are the same model reached through different terminals or gateways.
	const byAaId = new Map<string, QueueEntry>();
	const entries: QueueEntry[] = [];
	for (const [modelKey, routes] of groups) {
		const usable: Array<RouteCandidate & { evidence: "ping" | "rules" }> = [];
		for (const route of routes) {
			let spec: ParsedModelSpec;
			try {
				spec = parseModelSpec(route.runModelInput);
			} catch {
				continue;
			}
			let info: RouteCompatibilityInfo;
			try {
				info = check(route.harness, spec, true, { homeDir: params.homeDir });
			} catch {
				continue;
			}
			if (!info.compatible || !info.available) continue;
			usable.push({ ...route, evidence: info.evidence ?? "rules" });
		}
		if (usable.length === 0) continue;

		usable.sort((a, b) => {
			const aPing = a.evidence === "ping" ? 1 : 0;
			const bPing = b.evidence === "ping" ? 1 : 0;
			if (aPing !== bPing) return bPing - aPing;
			if (a.free !== b.free) return a.free ? -1 : 1;
			return a.order - b.order;
		});

		const chosen = usable[0];
		const free = routes.some((route) => route.free);
		const aa = aaMatchFor(chosen.runModelInput, aaModels, aaRanks);
		const aaRank = aa?.rank ?? null;
		if (!free && aaRank === null) continue;

		const entry: QueueEntry = {
			profileModel: chosen.candidate.profileModel,
			modelKey,
			harness: chosen.harness,
			evidence: chosen.evidence,
			free,
			aaRank,
			reason: queueReason(free, aaRank),
			runModelInput: chosen.runModelInput,
		};
		// Without an AA match, the same model reached through two gateways
		// (`meta/muse-ember-1.1:free`, `opencode/muse-ember-1.1-free`) still
		// shares its bare normalized name.
		const sameModelKey = aa ? `aa:${aa.aaId}` : `name:${normalizeModelKeyForAa(chosen.runModelInput).replace(/-free$/, "")}`;
		const previous = byAaId.get(sameModelKey);
		if (previous && compareQueueEntries(previous, entry) <= 0) continue;
		if (previous) entries.splice(entries.indexOf(previous), 1);
		byAaId.set(sameModelKey, entry);
		entries.push(entry);
	}

	entries.sort(compareQueueEntries);
	return entries;
}

function compareQueueEntries(a: QueueEntry, b: QueueEntry): number {
	if (a.free !== b.free) return a.free ? -1 : 1;
	const aRank = a.aaRank ?? Number.POSITIVE_INFINITY;
	const bRank = b.aaRank ?? Number.POSITIVE_INFINITY;
	if (aRank !== bRank) return aRank - bRank;
	return a.profileModel.localeCompare(b.profileModel) || a.harness.localeCompare(b.harness);
}

function queueReason(free: boolean, aaRank: number | null): string {
	if (free && aaRank !== null) return `gratis · top 30 AA #${aaRank}`;
	if (free) return "gratis";
	return `top 30 AA #${aaRank}`;
}

/**
 * `testModelAcrossTerminals` takes a single model input, while some discovery
 * candidates (pi, gentle-shell) carry the provider as a separate field with a
 * bare model id as `profileModel`. Compose `provider/modelId` only when the
 * pass-through string has no provider of its own.
 */
function buildRunModelInput(candidate: DiscoveredModelCandidate): string {
	const raw = candidate.profileModel.trim();
	try {
		const parsed = parseModelSpec(raw);
		if (parsed.provider === null && candidate.provider && !raw.includes("/")) {
			return `${candidate.provider}/${candidate.modelId}`;
		}
	} catch {
		// Keep the opaque pass-through string; the checker decides if it routes.
	}
	return raw;
}

/**
 * Free means models.dev input and output cost 0, a `:free` suffix, or inline
 * pricing 0/0. A plan-billed model is never free: it consumes the plan cap.
 */
function isFreeModel(candidate: DiscoveredModelCandidate, runModelInput: string, params: BuildQueueParams): boolean {
	if (candidate.billingModel === "plan") return false;
	if (/:free(?:$|[#:])/i.test(runModelInput) || /:free(?:$|[#:])/i.test(candidate.modelId)) return true;
	const inline = candidate.inlinePricing;
	if (inline && inline.inputPer1M === 0 && inline.outputPer1M === 0) return true;
	const price = lookupModelPrice(runModelInput, {
		iduHome: params.iduHome,
		homeDir: params.homeDir,
		modelsDevJson: params.modelsDevJson,
	});
	return price !== null && price.inputPer1M === 0 && price.outputPer1M === 0;
}

export function formatQueue(entries: QueueEntry[], meta: { role: string; taskId: string }): string {
	const lines = [`# Cola de tests · ${meta.role} — tarea \`${meta.taskId}\``, ""];
	if (entries.length === 0) {
		lines.push("No hay modelos nuevos para testear: ya tienen resultado o ninguna terminal instalada puede correrlos.");
	} else {
		entries.forEach((entry, index) => {
			lines.push(`${index + 1}. \`${entry.profileModel}\` — terminal \`${entry.harness}\` — ${entry.reason}`);
		});
	}
	lines.push("");
	lines.push("Nada corre solo: ejecutá `idu-pi fleet scorecard run --limit <n>` cuando quieras testear.");
	return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* S4: manual run                                                      */
/* ------------------------------------------------------------------ */

export interface ScorecardDeps {
	readRecords: (opts?: { iduHome?: string }) => ModelTestRecord[];
	fetchAaCatalog: () => Promise<AaCatalogResult>;
	discover: () => Promise<DiscoveryResult>;
	modelsDevJson: unknown;
	testModel: (options: TestModelAcrossTerminalsOptions) => Promise<ModelTerminalTestReport>;
	checkCompatibility?: RouteCompatibilityChecker;
	iduHome?: string;
	homeDir?: string;
	aaTop?: number;
	planLimits?: PlanLimits;
}

export interface RunQueuedOptions {
	role: string;
	limit?: number;
	dryRun?: boolean;
	onProgress?: (line: string) => void;
}

export interface RunQueuedResult {
	role: string;
	taskId: string;
	dryRun: boolean;
	planned: QueueEntry[];
	reports: ModelTerminalTestReport[];
	rows: ScorecardRow[];
}

/**
 * Tests the first `limit` queued models through the injected tester (the real
 * one is `testModelAcrossTerminals`, which records its own history) and returns
 * the updated scorecard rows for those models. `--dry-run` plans the queue and
 * spends nothing.
 */
export async function runQueuedModels(options: RunQueuedOptions, deps: ScorecardDeps): Promise<RunQueuedResult> {
	const task = resolveScorecardTask(options.role);
	const catalog = await deps.fetchAaCatalog();
	const discovery = await deps.discover();
	const before = deps.readRecords({ iduHome: deps.iduHome });
	const queue = buildQueue({
		role: task.role,
		records: before,
		discovery,
		aaModels: catalog.models,
		aaTop: deps.aaTop,
		iduHome: deps.iduHome,
		homeDir: deps.homeDir,
		modelsDevJson: deps.modelsDevJson,
		checkCompatibility: deps.checkCompatibility,
	});

	const requestedLimit = Math.max(1, Math.floor(options.limit ?? DEFAULT_RUN_LIMIT));
	const planned = queue.slice(0, requestedLimit);
	const dryRun = options.dryRun === true;
	if (dryRun || planned.length === 0) {
		return { role: task.role, taskId: task.taskId, dryRun, planned, reports: [], rows: [] };
	}

	const reports: ModelTerminalTestReport[] = [];
	for (const entry of planned) {
		reports.push(
			await deps.testModel({
				role: task.role,
				modelInput: entry.runModelInput,
				homeDir: deps.homeDir,
				onProgress: options.onProgress,
			}),
		);
	}

	const plannedKeys = new Set(planned.map((entry) => entry.modelKey));
	const after = deps.readRecords({ iduHome: deps.iduHome });
	const rows = buildScorecardRows({
		records: after,
		taskId: task.taskId,
		aaModels: catalog.models,
		aaTop: deps.aaTop,
		iduHome: deps.iduHome,
		homeDir: deps.homeDir,
		modelsDevJson: deps.modelsDevJson,
		planLimits: deps.planLimits,
	}).filter((row) => plannedKeys.has(modelAuditKey(row.profileModel)));

	return { role: task.role, taskId: task.taskId, dryRun, planned, reports, rows };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

export function printScorecardHelp(): void {
	console.log(
		[
			"idu-pi fleet scorecard — tabla de modelos testeados y cola manual de tests",
			"",
			"Usage:",
			"  idu-pi fleet scorecard [--role <r>] [--json]",
			"  idu-pi fleet scorecard queue [--role <r>] [--top <n>] [--json]",
			"  idu-pi fleet scorecard run [--limit <n>] [--role <r>] [--dry-run] [--json]",
			"",
			"Candidatos: top <n> (30 por defecto) por índice de inteligencia de Artificial Analysis, más todos los gratis.",
			"Manual: nada corre solo; `run` se llama desde tu propio script cuando quieras.",
		].join("\n"),
	);
}

function flagValue(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	if (idx === -1 || !args[idx + 1] || args[idx + 1].startsWith("-")) return undefined;
	return args[idx + 1].trim() || undefined;
}

function intFlag(args: string[], flag: string, fallback: number): number {
	const raw = flagValue(args, flag);
	if (!raw) return fallback;
	const value = Number.parseInt(raw, 10);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}

function defaultDeps(overrides: Partial<ScorecardDeps>): ScorecardDeps {
	const homeDir = overrides.homeDir ?? homedir();
	const iduHome = overrides.iduHome;
	return {
		readRecords: overrides.readRecords ?? ((opts) => readModelTestRecords({ iduHome: opts?.iduHome ?? iduHome })),
		fetchAaCatalog: overrides.fetchAaCatalog ?? (() => fetchArtificialAnalysisCatalog({})),
		discover: overrides.discover ?? (() => discoverFleetCapabilities({ homeDir })),
		modelsDevJson: overrides.modelsDevJson ?? loadModelsDevJson({ iduHome, homeDir }),
		testModel: overrides.testModel ?? testModelAcrossTerminals,
		checkCompatibility: overrides.checkCompatibility,
		iduHome,
		homeDir,
		aaTop: overrides.aaTop,
		planLimits: overrides.planLimits,
	};
}

/**
 * `idu-pi fleet scorecard [queue|run] ...`; `args` are the tokens after the
 * `scorecard` subcommand. Everything network/CLI-facing is injectable so tests
 * never spend money.
 */
export async function runScorecardCli(args: string[], overrides: Partial<ScorecardDeps> = {}): Promise<void> {
	const sub = args[0];
	if (sub === "--help" || sub === "-h" || sub === "help") {
		printScorecardHelp();
		return;
	}
	const command = !sub || sub.startsWith("-") ? "table" : sub;
	if (command !== "table" && command !== "queue" && command !== "run") {
		console.error(`Subcomando de scorecard desconocido: "${sub}".`);
		printScorecardHelp();
		return;
	}

	const role = normalizeRoleLabel(flagValue(args, "--role") ?? "Trabajo");
	const asJson = args.includes("--json");
	const top = intFlag(args, "--top", DEFAULT_AA_TOP);
	const limit = intFlag(args, "--limit", DEFAULT_RUN_LIMIT);
	const dryRun = args.includes("--dry-run");
	const deps = defaultDeps(overrides);
	const task = resolveScorecardTask(role);

	if (command === "table" || command === "queue") {
		const catalog = await deps.fetchAaCatalog();
		const records = deps.readRecords({ iduHome: deps.iduHome });
		if (catalog.warning && !asJson) console.error(catalog.warning);

		if (command === "table") {
			const rows = buildScorecardRows({
				records,
				taskId: task.taskId,
				aaModels: catalog.models,
				aaTop: deps.aaTop,
				iduHome: deps.iduHome,
				homeDir: deps.homeDir,
				modelsDevJson: deps.modelsDevJson,
				planLimits: deps.planLimits,
			});
			if (asJson) console.log(JSON.stringify({ role: task.role, taskId: task.taskId, rows }, null, 2));
			else console.log(formatScorecard(rows, { role: task.role, taskId: task.taskId }));
			return;
		}

		const entries = buildQueue({
			role: task.role,
			records,
			discovery: await deps.discover(),
			aaModels: catalog.models,
			aaTop: top,
			iduHome: deps.iduHome,
			homeDir: deps.homeDir,
			modelsDevJson: deps.modelsDevJson,
			checkCompatibility: deps.checkCompatibility,
		});
		if (asJson) console.log(JSON.stringify({ role: task.role, taskId: task.taskId, top, entries }, null, 2));
		else console.log(formatQueue(entries, { role: task.role, taskId: task.taskId }));
		return;
	}

	const result = await runQueuedModels(
		{ role: task.role, limit, dryRun, onProgress: asJson ? undefined : (line: string) => console.log(line) },
		deps,
	);
	if (asJson) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}
	if (result.planned.length === 0) {
		console.log(`No hay modelos nuevos para testear en el rol ${task.role} (tarea \`${task.taskId}\`).`);
		return;
	}
	if (result.dryRun) {
		console.log(`[dry-run] Testearía ${result.planned.length} modelo(s), sin gastar nada:`);
		for (const entry of result.planned) {
			console.log(`  - \`${entry.profileModel}\` — terminal \`${entry.harness}\` — ${entry.reason}`);
		}
		return;
	}
	for (const report of result.reports) {
		console.log(
			`Testeado \`${report.modelInput}\` · tarea \`${report.taskId}\` · recomendada: ${report.recommendedHarness ?? "ninguna"}`,
		);
	}
	if (result.rows.length > 0) console.log(`\n${formatScorecard(result.rows, { role: task.role, taskId: task.taskId })}`);
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

function timeOf(record: ModelTestRecord): number {
	const time = Date.parse(record.testedAt);
	return Number.isNaN(time) ? 0 : time;
}

/**
 * Provider-agnostic model identity (matches how the AA catalog normalizes
 * names): drops provider prefixes, effort modifiers and `:free`, so the same
 * model tested from different terminals is one row and one queue entry.
 */
function modelAuditKey(profileModel: string): string {
	return normalizeModelKeyForAa(profileModel);
}

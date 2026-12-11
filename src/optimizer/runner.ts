import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildHarnessInvocation, collectGitChangedFiles, prepareTaskSandbox, resolveNanApiKey, snapshotUserIduFiles, spawnIsolatedWorker } from "../../bench/isolation.js";
import { BENCHMARK_TASKS } from "../../bench/tasks/registry.js";
import { assessAutonomy } from "../../bench/stats.js";
import type { BenchmarkTaskDef } from "../../bench/types.js";
import { buildWorkerArgs, checkCliAvailable, unwrapCmdExecutable } from "../cmdline.js";
import { isDataTier, tierModelRefusal } from "../data-tiers.js";
import { resolveHarnessEffortArg } from "../effort.js";
import { readSettingsFile } from "../config-defaults.js";
import { getIduHome, loadIduConfig } from "../config.js";
import {
	buildDynamicProfileDescription,
	formatProfileFieldsForHarness,
	listCompatibleHarnessesForModel,
	normalizeRoleLabel,
	parseModelSpec,
	resolveAgentProfile,
	resolveUsableFleet,
} from "../fleets.js";
import { writeJsonAtomic } from "../json-file.js";
import { buildWorkerSpawnEnv } from "../runner.js";
import { canonicalHarnessName } from "../session-policy.js";
import { extractCleanSummary } from "../summary.js";
import type { IduConfig, IduProfile, ProfilesConfig, ReasoningEffort } from "../types.js";
import { extractUsage } from "../usage.js";
import { fetchArtificialAnalysisCatalog, matchAaModel, type AaCatalogResult } from "./artificial-analysis.js";
import { discoverFleetCapabilities, type DiscoveryResult } from "./discovery.js";
import {
	estimateRunCostUsd,
	lookupModelPrice,
	planShareForRun,
	refreshModelsDevCache,
	tokensForBilling,
} from "./plan-economics.js";
import { buildRoleProposals, HARNESS_EFFICIENCY_TIEBREAK, matchesRoleFilter, ROLE_OBJECTIVES } from "./roles.js";
import { appendModelTestRecord, findLatestModelTest, scanWorkerGuard, type ModelTestRecord } from "./test-history.js";
import { pingHarnessModel } from "../harness-ping.js";
import { withHomeLock } from "../home-lock.js";
import type {
	AaModelMetrics,
	MiniBenchCellOutcome,
	MiniBenchCellPlan,
	ModelTerminalTestCell,
	ModelTerminalTestReport,
	ModelTestVerdict,
	OptimizeApplyOutcome,
	OptimizeProposal,
	OptimizeRunResult,
	ProfileChangeRecommendation,
	RoleProposalSummary,
} from "./types.js";

export interface ProposeOptions {
	fleet?: string;
	workingDir?: string;
	roles?: string[];
	topN?: number;
	shortlistPerRole?: number;
	freshAa?: boolean;
	freshQuota?: boolean;
	includeHeavyBench?: boolean;
	skipLiveEndpoints?: boolean;
	aaApiKey?: string;
	optimizeDir?: string;
	aaFetcher?: () => Promise<AaCatalogResult>;
	discoverer?: () => Promise<DiscoveryResult>;
}

export interface RunBenchOptions extends ProposeOptions {
	concurrency?: number;
	proposal?: OptimizeProposal;
	cellRunner?: (cell: MiniBenchCellPlan, task: BenchmarkTaskDef) => Promise<MiniBenchCellOutcome>;
	onProgress?: (line: string) => void;
}

export interface ApplyOptions {
	fleet?: string;
	onlyProfiles?: string[];
	runResult?: OptimizeRunResult;
	optimizeDir?: string;
	profilesPath?: string;
	/** Bypass per-profile 7-day promotion cooldown (default: false). */
	ignoreCooldown?: boolean;
	/** Custom cooldown window in ms (default: 7 days). */
	cooldownMs?: number;
}

const DEFAULT_OPTIMIZE_SUBDIR = "optimize";
const DEFAULT_PROMOTION_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

interface CooldownLedger {
	schemaVersion: 1;
	entries: Record<
		string,
		{
			appliedAt: string;
			fleetName: string;
			runId: string;
			harness: string;
			model?: string;
			backupPath?: string | null;
			previousHarness?: string;
			previousModel?: string;
			rolledBackAt?: string;
			suppressedUntil?: string;
		}
	>;
}

function loadCooldownLedger(optDir: string): CooldownLedger {
	const path = join(optDir, "cooldowns.json");
	if (!existsSync(path)) return { schemaVersion: 1, entries: {} };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CooldownLedger>;
		if (parsed && parsed.entries && typeof parsed.entries === "object") {
			return { schemaVersion: 1, entries: { ...parsed.entries } };
		}
	} catch {
		// Corrupted cooldown file falls back to empty cleanly.
	}
	return { schemaVersion: 1, entries: {} };
}

function saveCooldownLedger(optDir: string, ledger: CooldownLedger): void {
	mkdirSync(optDir, { recursive: true });
	writeJsonAtomic(join(optDir, "cooldowns.json"), ledger);
}

function getOptimizeDir(explicit?: string): string {
	return explicit ?? join(getIduHome(), DEFAULT_OPTIMIZE_SUBDIR);
}

function dedupeShortlistCells(roles: RoleProposalSummary[]): MiniBenchCellPlan[] {
	const merged = new Map<string, MiniBenchCellPlan>();
	for (const roleSummary of roles) {
		for (const cell of roleSummary.shortlist) {
			const key = `${cell.harness}::${cell.modelId}::${cell.taskId}`;
			const existing = merged.get(key);
			if (!existing) {
				merged.set(key, { ...cell, targetProfiles: [...cell.targetProfiles] });
			} else {
				const mergedTargets = [...new Set([...existing.targetProfiles, ...cell.targetProfiles])];
				existing.targetProfiles = mergedTargets;
				if (cell.aaScore > existing.aaScore) {
					existing.aaScore = cell.aaScore;
				}
				if (!existing.role.includes(cell.role)) {
					existing.role = `${existing.role}, ${cell.role}`;
				}
			}
		}
	}
	return [...merged.values()];
}

export async function proposeOptimization(options: ProposeOptions = {}): Promise<OptimizeProposal> {
	const aa = options.aaFetcher
		? await options.aaFetcher()
		: await fetchArtificialAnalysisCatalog({
				fresh: options.freshAa,
				apiKey: options.aaApiKey,
			});

	const discovery = options.discoverer
		? await options.discoverer()
		: await discoverFleetCapabilities({
				freshQuota: options.freshQuota,
				skipLiveEndpoints: options.skipLiveEndpoints,
			});

	const effectiveFleet = resolveUsableFleet({
		fleet: options.fleet,
		workingDir: options.workingDir,
	});
	const { profiles } = effectiveFleet.config;
	const roles = buildRoleProposals({
		profiles,
		candidates: discovery.candidates,
		aaCatalog: aa.models,
		quotas: discovery.quotas,
		historicalMetrics: discovery.historicalMetrics,
		selectedRoles: options.roles,
		topN: options.topN,
		shortlistPerRole: options.shortlistPerRole,
		includeHeavyBench: options.includeHeavyBench,
	});

	const shortlist = dedupeShortlistCells(roles);
	const estimatedTotalCostUsd = Number(
		shortlist.reduce((sum, item) => sum + item.estCostUsd, 0).toFixed(4),
	);
	const estimatedDurationSec = shortlist.reduce((sum, item) => sum + item.estDurationSec, 0);
	const estimatedPlanCalls = shortlist.filter((c) => c.billingModel === "plan").length;

	const warnings = [...discovery.warnings];
	if (aa.warning) warnings.push(aa.warning);

	const proposal: OptimizeProposal = {
		schemaVersion: 1,
		generatedAt: new Date().toISOString(),
		iduHome: getIduHome(),
		fleetName: effectiveFleet.fleetName,
		aaSource: aa.source,
		aaFetchedAt: aa.fetchedAt,
		aaModelCount: aa.models.length,
		clis: discovery.clis,
		providers: discovery.providers,
		quotas: discovery.quotas,
		discoveredModelCount: discovery.candidates.length,
		roles,
		shortlist,
		estimatedTotalCostUsd,
		estimatedDurationSec,
		estimatedPlanCalls,
		warnings,
	};

	const optDir = getOptimizeDir(options.optimizeDir);
	mkdirSync(optDir, { recursive: true });
	writeJsonAtomic(join(optDir, "latest-proposal.json"), proposal);

	return proposal;
}

const NAN_CONTROLLED_HARNESSES = new Set([
	"opencode",
	"pi",
	"gentle-shell",
	"commandcode",
	"mcode",
	"qwen",
	"codex",
	"kimi",
]);

function estimateCellCostFromAa(
	cell: MiniBenchCellPlan,
	tokens: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null },
	aaCatalog: AaModelMetrics[],
	reportedCostUsd: number | null,
): number | null {
	if (cell.billingModel === "plan") return 0;
	if (reportedCostUsd !== null) return reportedCostUsd;
	const match = matchAaModel(cell.modelId, aaCatalog).matched;
	if (!match || (match.price1mInputUsd === null && match.price1mOutputUsd === null)) return null;
	if (tokens.inputTokens === null || tokens.outputTokens === null) return null;
	const cached = Math.max(0, Math.min(tokens.cacheReadTokens ?? 0, tokens.inputTokens));
	const uncachedIn = Math.max(0, tokens.inputTokens - cached);
	const inPrice = match.price1mInputUsd ?? match.price1mOutputUsd ?? 0;
	const outPrice = match.price1mOutputUsd ?? match.price1mInputUsd ?? 0;
	const cachedPrice = match.price1mInputUsd !== null ? Math.min(inPrice, inPrice * 0.25) : inPrice;
	const usd = (uncachedIn * inPrice + cached * cachedPrice + tokens.outputTokens * outPrice) / 1_000_000;
	return Number(usd.toFixed(6));
}

function scoreMeasuredCell(outcome: Omit<MiniBenchCellOutcome, "compositeBenchScore">, roleName: string): number {
	if (!outcome.supported || !outcome.resolved) {
		const ratio = outcome.failToPassTotal > 0 ? outcome.failToPassPassed / outcome.failToPassTotal : 0;
		return Number((ratio * 35 + (outcome.regressionsClean ? 10 : 0)).toFixed(2));
	}
	const primaryRole = roleName.split(",")[0].trim();
	const w = ROLE_OBJECTIVES[primaryRole]?.weights ?? {
		intelligence: 0.35,
		coding: 0.25,
		speed: 0.25,
		costEfficiency: 0.15,
		visual3d: 0,
	};
	const latencyPts = Math.max(10, Math.min(100, 100 - ((outcome.durationMs / 1000 - 15) / 150) * 65));
	const costPts =
		outcome.billingModel === "plan" || outcome.costUsd === 0
			? 95
			: outcome.costUsd !== null
				? Math.max(10, Math.min(100, 100 - Math.log10(Math.max(0.0005, outcome.costUsd) * 1000) * 35))
				: 65;
	const qualityPts = outcome.autonomous ? 100 : 85;
	const qualityShare = w.intelligence + w.coding + w.visual3d;
	const score = qualityPts * qualityShare + latencyPts * w.speed + costPts * w.costEfficiency;
	return Number(Math.max(0, Math.min(100, score)).toFixed(2));
}

function stripJsonCommentsForIsolation(input: string): string {
	let out = "";
	let inString = false;
	let escaped = false;
	let i = 0;
	while (i < input.length) {
		const ch = input[i];
		const next = input[i + 1];
		if (inString) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			i++;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			i++;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < input.length && input[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
			i += 2;
			continue;
		}
		out += ch;
		i++;
	}
	return out.replace(/,\s*([}\]])/g, "$1");
}

function insertFlagsBeforePromptArg(args: string[], flags: string[]): string[] {
	const missing = flags.filter((f) => !args.includes(f));
	if (missing.length === 0) return [...args];
	const promptFlagIdx = args.lastIndexOf("-p");
	if (promptFlagIdx !== -1) {
		return [...args.slice(0, promptFlagIdx), ...missing, ...args.slice(promptFlagIdx)];
	}
	if (args.length > 0) {
		return [...args.slice(0, -1), ...missing, args[args.length - 1]];
	}
	return missing;
}

/**
 * Isolates host-authenticated benchmark cells from user plugins (`pi-lens`,
 * `gentle-pi`, OpenCode `skill-registry.ts`, global MCP servers) so read-only
 * sandboxes stay free of plugin side-effect files.
 */
export type BenchCommandRunner = (
	command: string,
	args: string[],
	opts: { env: NodeJS.ProcessEnv; input?: string },
) => { status: number | null; stdout: string; stderr: string };

const defaultBenchCommandRunner: BenchCommandRunner = (command, args, opts) => {
	const resolved = unwrapCmdExecutable(command, args);
	const res = spawnSync(resolved.command, resolved.args, {
		env: opts.env,
		input: opts.input,
		encoding: "utf8",
		timeout: 60_000,
		windowsHide: true,
		maxBuffer: 16 * 1024 * 1024,
	});
	return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
};

function modelArgProvider(args: string[]): string | null {
	const idx = args.findIndex((a) => a === "-m" || a === "--model");
	const value = idx !== -1 ? args[idx + 1] : undefined;
	const slash = value ? value.indexOf("/") : -1;
	return value && slash > 0 ? value.slice(0, slash) : null;
}

/**
 * OpenCode 2.4+ keeps live credentials in its database (`opencode.db`, table
 * `credential`); `auth.json` is a legacy file imported once and then left stale.
 * The sandbox gets only the model provider's credentials, piped from
 * `opencode auth export` in the real environment into `opencode auth import`
 * in the sandbox through stdin, so no file ever holds the secret.
 */
function seedOpenCodeCredentials(
	command: string,
	target: string,
	realEnv: NodeJS.ProcessEnv,
	sandboxEnv: NodeJS.ProcessEnv,
	run: BenchCommandRunner,
): { target: string; ok: boolean; reason?: string } {
	const exported = run(command, ["auth", "export", target, "--standalone"], { env: realEnv });
	if (exported.status !== 0 || !exported.stdout.trim()) {
		return { target, ok: false, reason: `opencode auth export ${target} failed (exit ${exported.status ?? "signal"})` };
	}
	const imported = run(command, ["auth", "import", "--standalone"], { env: sandboxEnv, input: exported.stdout });
	if (imported.status !== 0) {
		return { target, ok: false, reason: `opencode auth import into the sandbox failed (exit ${imported.status ?? "signal"})` };
	}
	return { target, ok: true };
}

/**
 * Deletes the sandbox database that holds seeded credentials (with its SQLite
 * sidecars) before the sandbox itself is removed. The generic sandbox cleanup is
 * best-effort; this one warns loudly with the path when a locked file survives,
 * because that file holds the user's live provider credentials.
 */
export function removeSeededCredentialStore(
	dbPath: string | undefined,
	opts: { remove?: (path: string) => void; warn?: (message: string) => void; attempts?: number; sleep?: (ms: number) => void } = {},
): boolean {
	if (!dbPath) return true;
	// rmSync ignores maxRetries/retryDelay for plain files (they need recursive:true),
	// so a transient Windows lock (EBUSY/EPERM) is retried here explicitly.
	const remove = opts.remove ?? ((p: string) => rmSync(p, { force: true }));
	const attempts = opts.attempts ?? 6;
	const sleep = opts.sleep ?? ((ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
	const warn = opts.warn ?? ((m: string) => console.error(m));
	const leftovers: string[] = [];
	for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
		for (let attempt = 1; attempt <= attempts; attempt += 1) {
			try {
				remove(p);
			} catch {
				// Checked below.
			}
			if (!existsSync(p)) break;
			if (attempt < attempts) sleep(250);
		}
		if (existsSync(p)) leftovers.push(p);
	}
	if (leftovers.length > 0) {
		warn(`[idu-pi] could not delete the benchmark sandbox database that holds your provider credentials; delete it by hand: ${leftovers.join(", ")}`);
		return false;
	}
	return true;
}

export function prepareHostBenchmarkInvocation(params: {
	harness: string;
	command: string;
	args: string[];
	isolationRoot: string;
	runId: string;
	realHome?: string;
	baseEnv?: NodeJS.ProcessEnv;
	/** Injectable for tests; runs `opencode auth export|import`. */
	runCommand?: BenchCommandRunner;
}): {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	/** OpenCode only: whether the sandbox received the provider's live credentials. */
	credentialSeed?: { target: string; ok: boolean; reason?: string };
	/** OpenCode only: the sandbox database that holds the seeded credentials; remove it after the cell. */
	credentialStorePath?: string;
} {
	const harness = canonicalHarnessName(params.harness.trim().toLowerCase());
	const realHome = params.realHome ?? homedir();
	let args = [...params.args];
	const extraEnv: Record<string, string> = {
		IDU_WORKER: "true",
		IDU_ALLOW_DELEGATION: "false",
		IDU_WORKER_ENGRAM_WRITE: "false",
		ENGRAM_READ_ONLY: "1",
		IDU_RUN_ID: params.runId,
		CI: "1",
		NO_COLOR: "1",
	};

	if (harness === "pi" || harness === "gentle-shell") {
		args = insertFlagsBeforePromptArg(args, [
			"--no-extensions",
			"--no-skills",
			"--no-mcp",
			"--no-context-files",
			"--no-session",
		]);
		extraEnv.GENTLE_PI_AGENTS_CHILD = "1";
		extraEnv.GENTLE_PI_AUTONOMOUS_MODE = "1";
		extraEnv.GENTLE_PI_NO_SKILL_REGISTRY = "1";
	} else if (harness === "commandcode") {
		args = insertFlagsBeforePromptArg(args, ["--no-skills", "--no-session"]);
	} else if (harness === "opencode") {
		const ocHome = join(params.isolationRoot, "oc-host");
		const ocCfgDir = join(ocHome, ".config", "opencode");
		const ocDataDir = join(ocHome, ".local", "share", "opencode");
		const ocStateDir = join(ocHome, ".local", "state", "opencode");
		const ocCacheDir = join(ocHome, ".cache", "opencode");
		mkdirSync(ocCfgDir, { recursive: true });
		mkdirSync(ocDataDir, { recursive: true });
		mkdirSync(ocStateDir, { recursive: true });
		mkdirSync(ocCacheDir, { recursive: true });

		const realOcCfgDir = join(realHome, ".config", "opencode");
		const srcCfgPath = existsSync(join(realOcCfgDir, "opencode.jsonc"))
			? join(realOcCfgDir, "opencode.jsonc")
			: existsSync(join(realOcCfgDir, "opencode.json"))
				? join(realOcCfgDir, "opencode.json")
				: null;
		let sanitizedConfigObj: Record<string, unknown> = {};
		if (srcCfgPath) {
			try {
				const parsed = JSON.parse(stripJsonCommentsForIsolation(readFileSync(srcCfgPath, "utf8")));
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					sanitizedConfigObj = { ...(parsed as Record<string, unknown>) };
					delete sanitizedConfigObj.plugin;
					delete sanitizedConfigObj.plugins;
					delete sanitizedConfigObj.mcp;
				}
			} catch {
				// Leave empty object rather than copying unstripped global plugins.
			}
		}
		const isolatedCfgPath = join(ocCfgDir, "opencode.json");
		writeFileSync(isolatedCfgPath, JSON.stringify(sanitizedConfigObj, null, 2), "utf8");

		// Credentials are seeded after the sandbox env is built (see seedOpenCodeCredentials);
		// the legacy auth.json is never copied because OpenCode would import its stale keys.
		const realModelsCache = join(realHome, ".cache", "opencode", "models.json");
		if (existsSync(realModelsCache)) {
			copyFileSync(realModelsCache, join(ocCacheDir, "models.json"));
		}

		extraEnv.HOME = ocHome;
		extraEnv.USERPROFILE = ocHome;
		extraEnv.XDG_CONFIG_HOME = join(ocHome, ".config");
		extraEnv.XDG_DATA_HOME = join(ocHome, ".local", "share");
		extraEnv.XDG_STATE_HOME = join(ocHome, ".local", "state");
		extraEnv.XDG_CACHE_HOME = join(ocHome, ".cache");
		extraEnv.OPENCODE_CONFIG = isolatedCfgPath;
		extraEnv.OPENCODE_DB = join(ocDataDir, "opencode.db");
		args = insertFlagsBeforePromptArg(args, ["--standalone"]);
	}

	const baseEnv = params.baseEnv ?? process.env;
	const env = buildWorkerSpawnEnv(
		{
			harness: params.harness,
			args,
			env: extraEnv,
		},
		baseEnv,
		realHome,
	);
	if (harness === "opencode") {
		const credentialStorePath = env.OPENCODE_DB;
		const target = modelArgProvider(args);
		if (!target) {
			return {
				command: params.command,
				args,
				env,
				credentialStorePath,
				credentialSeed: {
					target: "",
					ok: false,
					reason: "the model has no provider prefix (-m provider/model), so its credentials cannot be seeded into the sandbox",
				},
			};
		}
		const realEnv: NodeJS.ProcessEnv = { ...baseEnv };
		delete realEnv.OPENCODE_DB;
		const credentialSeed = seedOpenCodeCredentials(params.command, target, realEnv, env, params.runCommand ?? defaultBenchCommandRunner);
		return { command: params.command, args, env, credentialSeed, credentialStorePath };
	}
	return { command: params.command, args, env };
}

async function runSingleShortlistCell(
	cell: MiniBenchCellPlan,
	task: BenchmarkTaskDef,
	iduConfig: IduConfig,
	nanKey: string | null,
	aaCatalog: AaModelMetrics[],
	realHome = homedir(),
): Promise<MiniBenchCellOutcome> {
	const runId = `opt_${cell.harness}_${cell.modelId}_${task.id}`;
	const sentinel = `IDU_OPT_SENTINEL_${runId}_${Math.random().toString(36).slice(2, 7)}`;
	const sb = prepareTaskSandbox(task, sentinel);
	let credentialStorePath: string | undefined;

	try {
		const useControlledNan = cell.provider === "nan" && nanKey !== null && NAN_CONTROLLED_HARNESSES.has(cell.harness.toLowerCase());
		let command = "";
		let args: string[] = [];
		let env: NodeJS.ProcessEnv = {};

		if (useControlledNan) {
			const inv = buildHarnessInvocation({
				harness: cell.harness,
				model: {
					id: cell.modelId,
					displayName: cell.modelId,
					providerModelId: cell.modelId,
					pricePer1M: null,
				},
				prompt: task.prompt,
				isolationRoot: sb.isolationRoot,
				track: "controlled",
				apiKey: nanKey!,
				permissionMode: task.permissionMode ?? "workspace",
				...(cell.effort ? { effort: cell.effort } : {}),
			});
			if (!inv.supported) {
				return {
					role: cell.role,
					harness: cell.harness,
					provider: cell.provider,
					modelId: cell.modelId,
					profileModel: cell.profileModel,
					profileProvider: cell.profileProvider,
					billingModel: cell.billingModel,
					taskId: task.id,
					supported: false,
					unsupportedReason: inv.unsupportedReason,
					resolved: false,
					regressionsClean: true,
					autonomous: false,
					failToPassPassed: 0,
					failToPassTotal: 1,
					durationMs: 0,
					totalTokens: null,
					costUsd: null,
					compositeBenchScore: 0,
					summaryPreview: "",
				};
			}
			command = inv.command;
			args = inv.args;
			env = inv.env;
		} else {
			const hostProfile: IduProfile = {
				harness: cell.harness,
				provider: cell.profileProvider,
				model: cell.profileModel,
				...(cell.effort ? { effort: cell.effort } : {}),
				permissions: task.permissionMode ?? "workspace",
			};
			const built = buildWorkerArgs(hostProfile, task.prompt, [], iduConfig, { homeDir: realHome });
			const isolated = prepareHostBenchmarkInvocation({
				harness: cell.harness,
				command: built.command,
				args: built.args,
				isolationRoot: sb.isolationRoot,
				runId,
				realHome,
			});
			credentialStorePath = isolated.credentialStorePath;
			if (isolated.credentialSeed && !isolated.credentialSeed.ok) {
				// Running without the provider's credentials would only fail as a confusing auth error.
				return {
					role: cell.role,
					harness: cell.harness,
					provider: cell.provider,
					modelId: cell.modelId,
					profileModel: cell.profileModel,
					profileProvider: cell.profileProvider,
					billingModel: cell.billingModel,
					taskId: task.id,
					supported: false,
					unsupportedReason: isolated.credentialSeed.reason,
					resolved: false,
					regressionsClean: true,
					autonomous: false,
					failToPassPassed: 0,
					failToPassTotal: 1,
					durationMs: 0,
					totalTokens: null,
					costUsd: null,
					compositeBenchScore: 0,
					summaryPreview: "",
				};
			}
			const unwrapped = unwrapCmdExecutable(isolated.command, isolated.args);
			command = unwrapped.command;
			args = unwrapped.args;
			env = isolated.env;
		}

		const outcome = await spawnIsolatedWorker({
			command,
			args,
			cwd: sb.sandboxDir,
			env,
			timeoutMs: task.timeoutMs,
		});

		const changedFiles = collectGitChangedFiles(sb.sandboxDir, sb.initialCommitSha);
		const usage = extractUsage(outcome.stdout, cell.harness);
		const summary = extractCleanSummary(outcome.stdout, cell.harness);
		const evalRes = await task.evaluate(sb.sandboxDir, {
			summary,
			stdout: outcome.stdout,
			stderr: outcome.stderr,
			changedFiles,
		});
		const autonomy = assessAutonomy({
			exitCode: outcome.exitCode,
			timedOut: outcome.timedOut,
			stdout: outcome.stdout,
			stderr: outcome.stderr,
			spawnError: outcome.spawnError,
		});
		const costUsd = estimateCellCostFromAa(cell, usage.tokens, aaCatalog, usage.reportedCostUsd);
		const tokens = tokensForBilling(cell.harness, usage.tokens);
		const guard = scanWorkerGuard(outcome.stdout);
		const price = lookupModelPrice(cell.profileModel, { homeDir: realHome });
		const listCostUsd = price !== null ? estimateRunCostUsd(price, tokens) : null;
		const planShare = planShareForRun(cell.profileModel, listCostUsd);

		const partial: Omit<MiniBenchCellOutcome, "compositeBenchScore"> = {
			role: cell.role,
			harness: cell.harness,
			provider: cell.provider,
			modelId: cell.modelId,
			profileModel: cell.profileModel,
			profileProvider: cell.profileProvider,
			billingModel: cell.billingModel,
			taskId: task.id,
			supported: true,
			resolved: evalRes.resolved,
			regressionsClean: evalRes.regressionsClean,
			autonomous: autonomy.autonomous,
			failToPassPassed: evalRes.failToPassPassed,
			failToPassTotal: evalRes.failToPassTotal,
			durationMs: outcome.durationMs,
			totalTokens: usage.tokens.totalTokens,
			costUsd,
			summaryPreview: summary.slice(0, 180),
			error: outcome.spawnError,
			tokens,
			listCostUsd,
			planShare,
			guard,
		};

		return {
			...partial,
			compositeBenchScore: scoreMeasuredCell(partial, cell.role),
		};
	} finally {
		removeSeededCredentialStore(credentialStorePath);
		sb.cleanup();
	}
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
	let cursor = 0;
	const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
		while (cursor < items.length) {
			const idx = cursor++;
			await fn(items[idx]);
		}
	});
	await Promise.all(workers);
}

function normalizeProfilePairKey(harness: string, model: string | undefined): string {
	const raw = (model ?? "").trim().toLowerCase();
	const tail = raw.replace(/^custom_provider:/, "");
	return `${harness.trim().toLowerCase()}::${tail}`;
}

function isTransientQuotaFailure(outcome: MiniBenchCellOutcome | undefined): boolean {
	if (!outcome || outcome.resolved) return false;
	const tokensZero = outcome.totalTokens === null || outcome.totalTokens === 0;
	if (!tokensZero) return false;
	return /hit your .*limit|weekly limit|rate.?limit|resets \d|too many requests|\b429\b/i.test(
		outcome.summaryPreview || outcome.error || "",
	);
}

function buildRecommendations(
	proposal: OptimizeProposal,
	outcomes: MiniBenchCellOutcome[],
	selectedRoles?: string[],
): ProfileChangeRecommendation[] {
	const recommendations: ProfileChangeRecommendation[] = [];
	const targetRoles =
		selectedRoles && selectedRoles.length > 0
			? proposal.roles.filter((r) => matchesRoleFilter(r.role, selectedRoles))
			: proposal.roles;

	for (const roleSummary of targetRoles) {
		const roleTaskId = roleSummary.benchmarkTaskId;
		const roleOutcomes = outcomes.filter(
			(o) =>
				o.taskId === roleTaskId &&
				o.role.split(",").map((s) => s.trim()).includes(roleSummary.role),
		);
		const passing = roleOutcomes
			.filter((o) => o.supported && o.resolved && o.regressionsClean && o.autonomous)
			.sort((a, b) => b.compositeBenchScore - a.compositeBenchScore);

		const topAa = roleSummary.topCandidates[0];
		const winner = passing[0];
		const activePairsInRole = new Set(
			roleSummary.currentProfiles.map((p) => normalizeProfilePairKey(p.harness, p.model)),
		);

		for (const cur of roleSummary.currentProfiles) {
			if (!roleTaskId || roleOutcomes.length === 0) {
				if (topAa && (topAa.harness !== cur.harness || topAa.profileModel !== cur.model)) {
					recommendations.push({
						profileName: cur.profileName,
						role: roleSummary.role,
						action: "manual-review",
						current: { harness: cur.harness, provider: cur.provider, model: cur.model },
						recommended: {
							harness: topAa.harness,
							provider: topAa.profileProvider,
							model: topAa.profileModel,
							description: cur.description || `${roleSummary.role} (${topAa.harness} · ${topAa.profileModel})`,
						},
						reason: `Sin mini-bench automático para ${roleSummary.role}; AA sugiere ${topAa.harness} · ${topAa.profileModel} (${topAa.rationale}).`,
						applyAllowed: false,
					});
				} else {
					recommendations.push({
						profileName: cur.profileName,
						role: roleSummary.role,
						action: "keep",
						current: { harness: cur.harness, provider: cur.provider, model: cur.model },
						recommended: {
							harness: cur.harness,
							provider: cur.provider,
							model: cur.model || "",
							description: cur.description || "",
						},
						reason: "Mantiene configuración actual (sin mini-bench requerido).",
						applyAllowed: false,
					});
				}
				continue;
			}

			if (!winner) {
				recommendations.push({
					profileName: cur.profileName,
					role: roleSummary.role,
					action: "keep",
					current: { harness: cur.harness, provider: cur.provider, model: cur.model },
					recommended: {
						harness: cur.harness,
						provider: cur.provider,
						model: cur.model || "",
						description: cur.description || "",
					},
					reason: "Ningún candidato del shortlist superó el mini-bench limpiamente; se mantiene la configuración actual.",
					applyAllowed: false,
				});
				continue;
			}

			const incumbentOutcome = roleOutcomes.find(
				(o) => o.harness === cur.harness && (o.profileModel === cur.model || o.modelId === cur.model),
			);
			const transientQuota = isTransientQuotaFailure(incumbentOutcome);

			// Only swap #1 profile directly when challenger clearly outperforms incumbent (> +5 pts or incumbent failed),
			// while keeping secondary parallel fleet diversity untouched unless it failed cleanly for a non-quota reason.
			// Never overwrite an active profile with a transient subscription limit, and never clone a sibling's pair.
			const matchesWinner =
				winner.harness === cur.harness &&
				(winner.profileModel === cur.model || winner.modelId === cur.model);
			const incumbentMeasured = Boolean(incumbentOutcome);
			const incumbentHealthy = Boolean(
				incumbentOutcome?.supported &&
					incumbentOutcome.resolved &&
					incumbentOutcome.regressionsClean &&
					incumbentOutcome.autonomous,
			);
			const needsReplacement =
				!transientQuota &&
				((cur.rank === 1 &&
					!matchesWinner &&
					(!incumbentHealthy || winner.compositeBenchScore >= (incumbentOutcome?.compositeBenchScore ?? 0) + 5)) ||
					(incumbentMeasured && !incumbentHealthy && !matchesWinner));

			const curPairKey = normalizeProfilePairKey(cur.harness, cur.model);
			const replacement = needsReplacement
				? passing.find((cand) => {
						const candKey = normalizeProfilePairKey(cand.harness, cand.profileModel);
						if (candKey === curPairKey) return false;
						return !activePairsInRole.has(candKey);
					})
				: undefined;
			const validReplacement =
				replacement &&
				(!incumbentHealthy || replacement.compositeBenchScore >= (incumbentOutcome?.compositeBenchScore ?? 0) + 5)
					? replacement
					: undefined;

			if (validReplacement) {
				activePairsInRole.delete(curPairKey);
				activePairsInRole.add(normalizeProfilePairKey(validReplacement.harness, validReplacement.profileModel));
				const matchedPlan = proposal.shortlist.find(
					(c) =>
						c.harness === validReplacement.harness &&
						c.profileModel === validReplacement.profileModel &&
						c.taskId === validReplacement.taskId,
				);
				const sec = (validReplacement.durationMs / 1000).toFixed(1);
				const tokLabel = validReplacement.totalTokens !== null ? `${Math.round(validReplacement.totalTokens / 1000)}k tok` : "tok n/a";
				recommendations.push({
					profileName: cur.profileName,
					role: roleSummary.role,
					action: "update",
					current: { harness: cur.harness, provider: cur.provider, model: cur.model },
					recommended: {
						harness: validReplacement.harness,
						...(validReplacement.profileProvider ? { provider: validReplacement.profileProvider } : {}),
						model: validReplacement.profileModel,
						...(matchedPlan?.effort ? { effort: matchedPlan.effort } : {}),
						description: buildDynamicProfileDescription({
							slotName: cur.profileName,
							role: roleSummary.role,
							rank: cur.rank,
							existingDescription: cur.description,
							harness: validReplacement.harness,
							provider: validReplacement.profileProvider,
							model: validReplacement.profileModel,
							benchmark: {
								taskId: validReplacement.taskId,
								resolved: validReplacement.resolved,
								regressionsClean: validReplacement.regressionsClean,
								durationMs: validReplacement.durationMs,
								totalTokens: validReplacement.totalTokens,
								score: validReplacement.compositeBenchScore,
								recommended: true,
							},
						}),
					},
					reason: `${validReplacement.harness} · ${validReplacement.modelId} obtuvo ${validReplacement.compositeBenchScore} pts (${sec}s, ${tokLabel}) en ${validReplacement.taskId}${incumbentOutcome ? ` vs ${incumbentOutcome.compositeBenchScore} pts actual` : " [titular no evaluado en mini-bench; apply automático bloqueado]"}.`,
					applyAllowed: incumbentMeasured,
				});
			} else {
				const reason = transientQuota
					? `Límite temporal de suscripción (${incumbentOutcome!.summaryPreview.slice(0, 70)}); se conserva titular sin duplicar.`
					: !incumbentMeasured
						? "Titular no evaluado en este mini-bench; no se reemplaza sin medición comparativa."
						: needsReplacement
							? `El ganador (${winner.harness} · ${winner.modelId}) ya está asignado a otro perfil del rol; se conserva diversidad.`
							: matchesWinner
								? `Ya usa el ganador del mini-bench (${winner.harness} · ${winner.modelId}, ${winner.compositeBenchScore} pts).`
								: incumbentHealthy
									? `Titular estable (${incumbentOutcome!.compositeBenchScore} pts en ${winner.taskId}); conserva diversidad paralela en el rol.`
									: "Mantiene configuración actual.";
				recommendations.push({
					profileName: cur.profileName,
					role: roleSummary.role,
					action: "keep",
					current: { harness: cur.harness, provider: cur.provider, model: cur.model },
					recommended: {
						harness: cur.harness,
						provider: cur.provider,
						model: cur.model || "",
						description: cur.description || "",
					},
					reason,
					applyAllowed: false,
				});
			}
		}
	}

	return recommendations;
}

export async function runOptimizationBench(options: RunBenchOptions = {}): Promise<OptimizeRunResult> {
	const optDir = getOptimizeDir(options.optimizeDir);
	const proposalPath = join(optDir, "latest-proposal.json");

	let proposal: OptimizeProposal | undefined = options.proposal;
	if (!proposal && !options.freshAa && !options.freshQuota && existsSync(proposalPath)) {
		try {
			const cachedProposal = JSON.parse(readFileSync(proposalPath, "utf8")) as OptimizeProposal;
			const coversRequested =
				!options.roles?.length ||
				options.roles.every((filter) => cachedProposal.roles.some((r) => matchesRoleFilter(r.role, [filter])));
			if (coversRequested) {
				proposal = cachedProposal;
			}
		} catch {
			// Fall back to fresh proposal generation below.
		}
	}
	if (!proposal) {
		proposal = await proposeOptimization(options);
	}

	const aa = options.aaFetcher
		? await options.aaFetcher()
		: await fetchArtificialAnalysisCatalog({ apiKey: options.aaApiKey });
	const iduConfig = loadIduConfig();
	const nanKey = resolveNanApiKey();
	const beforeIdu = snapshotUserIduFiles();

	const filteredShortlist = options.roles?.length
		? proposal.shortlist.filter((c) =>
				c.role.split(",").some((r) => matchesRoleFilter(r.trim(), options.roles!)),
			)
		: proposal.shortlist;

	const outcomes: MiniBenchCellOutcome[] = [];
	const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 3));
	let finishedCount = 0;

	await runPool(filteredShortlist, concurrency, async (cell) => {
		const task = BENCHMARK_TASKS.find((t) => t.id === cell.taskId);
		if (!task) {
			outcomes.push({
				role: cell.role,
				harness: cell.harness,
				provider: cell.provider,
				modelId: cell.modelId,
				profileModel: cell.profileModel,
				profileProvider: cell.profileProvider,
				billingModel: cell.billingModel,
				taskId: cell.taskId,
				supported: false,
				unsupportedReason: `Task not found: ${cell.taskId}`,
				resolved: false,
				regressionsClean: true,
				autonomous: false,
				failToPassPassed: 0,
				failToPassTotal: 1,
				durationMs: 0,
				totalTokens: null,
				costUsd: null,
				compositeBenchScore: 0,
				summaryPreview: "",
			});
			return;
		}
		const result = options.cellRunner
			? await options.cellRunner(cell, task)
			: await runSingleShortlistCell(cell, task, iduConfig, nanKey, aa.models);
		outcomes.push(result);
		finishedCount++;
		const sec = (result.durationMs / 1000).toFixed(1);
		options.onProgress?.(
			`[${finishedCount}/${filteredShortlist.length}] ${result.role} · ${result.harness}/${result.profileModel} -> resolved=${result.resolved} regClean=${result.regressionsClean} ${sec}s`,
		);
	});

	const afterIdu = snapshotUserIduFiles();
	const userConfigUntouched =
		beforeIdu.profilesSha256 === afterIdu.profilesSha256 &&
		beforeIdu.configSha256 === afterIdu.configSha256;

	const recommendations = buildRecommendations(proposal, outcomes, options.roles).map((rec) =>
		userConfigUntouched
			? rec
			: {
					...rec,
					applyAllowed: false,
					reason: `${rec.reason} [Bloqueado: ~/.idu cambió durante el mini-bench]`,
				},
	);
	const warnings = [...proposal.warnings];
	if (!userConfigUntouched) {
		warnings.push("User ~/.idu config changed during mini-benchmark execution.");
	}

	const runResult: OptimizeRunResult = {
		schemaVersion: 1,
		runId: `opt-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`,
		executedAt: new Date().toISOString(),
		proposalGeneratedAt: proposal.generatedAt,
		fleetName: proposal.fleetName,
		userConfigUntouched,
		outcomes,
		recommendations,
		warnings,
	};

	mkdirSync(optDir, { recursive: true });
	writeJsonAtomic(join(optDir, "latest-run.json"), runResult);
	return runResult;
}

export function applyOptimization(options: ApplyOptions = {}): OptimizeApplyOutcome {
	return withHomeLock(() => applyUnderLock(options));
}

function applyUnderLock(options: ApplyOptions): OptimizeApplyOutcome {
	const optDir = getOptimizeDir(options.optimizeDir);
	const runPath = join(optDir, "latest-run.json");
	const runResult: OptimizeRunResult =
		options.runResult ??
		(() => {
			if (!existsSync(runPath)) {
				throw new Error(`No optimization run found at ${runPath}. Run "idu-pi optimize --run-bench" first.`);
			}
			return JSON.parse(readFileSync(runPath, "utf8")) as OptimizeRunResult;
		})();

	if (runResult.userConfigUntouched === false) {
		throw new Error(
			"Refusing to apply optimization: user ~/.idu config was modified during benchmark execution (userConfigUntouched=false).",
		);
	}

	const resolvedFleet = resolveUsableFleet({ fleet: options.fleet });
	if (runResult.fleetName && resolvedFleet.fleetName !== runResult.fleetName) {
		throw new Error(
			`Refusing to apply optimization: benchmark targeted fleet "${runResult.fleetName}" but apply resolved fleet "${resolvedFleet.fleetName}".`,
		);
	}
	const profilesPath = options.profilesPath ?? resolvedFleet.filePath;
	const currentCfg: ProfilesConfig = existsSync(profilesPath)
		? (readSettingsFile(profilesPath) as unknown as ProfilesConfig)
		: { ...resolvedFleet.config, profiles: { ...resolvedFleet.config.profiles } };

	const updatedProfiles: OptimizeApplyOutcome["updatedProfiles"] = [];
	const skippedProfiles: OptimizeApplyOutcome["skippedProfiles"] = [];
	const cooldownLedger = loadCooldownLedger(optDir);
	const cooldownMs = options.cooldownMs ?? DEFAULT_PROMOTION_COOLDOWN_MS;
	const nowMs = Date.now();

	const onlySet = options.onlyProfiles?.length ? new Set(options.onlyProfiles) : null;
	const recommendedProfile = (existing: IduProfile, rec: (typeof runResult.recommendations)[number]): IduProfile => {
		const next: IduProfile = {
			...existing,
			harness: rec.recommended.harness,
			model: rec.recommended.model,
			description: rec.recommended.description,
		};
		if (rec.recommended.provider) next.provider = rec.recommended.provider;
		else delete next.provider;
		if (rec.recommended.effort) next.effort = rec.recommended.effort;
		else delete next.effort;
		return next;
	};
	const tierRefusal = (next: IduProfile): string | null =>
		isDataTier(currentCfg.tier) ? tierModelRefusal(next, currentCfg.tier) : null;
	const eligibleToApply = runResult.recommendations.filter((rec) => {
		if (onlySet && !onlySet.has(rec.profileName)) return false;
		if (rec.action !== "update" || !rec.applyAllowed) return false;
		const existing = currentCfg.profiles[rec.profileName];
		if (!existing) return false;
		if (existing.harness !== rec.current.harness || (existing.model ?? "") !== (rec.current.model ?? "")) {
			return false;
		}
		if (!options.ignoreCooldown) {
			const prev = cooldownLedger.entries[`${resolvedFleet.fleetName}::${rec.profileName}`];
			if (prev) {
				if (prev.suppressedUntil) {
					const suppressTs = new Date(prev.suppressedUntil).getTime();
					if (Number.isFinite(suppressTs) && nowMs < suppressTs) return false;
				}
				const age = nowMs - new Date(prev.appliedAt).getTime();
				if (Number.isFinite(age) && age < cooldownMs) return false;
			}
		}
		return tierRefusal(recommendedProfile(existing, rec)) === null;
	});

	let backupPath: string | null = null;
	if (eligibleToApply.length > 0 && existsSync(profilesPath)) {
		backupPath = `${profilesPath}.bak-${Date.now()}`;
		copyFileSync(profilesPath, backupPath);
	}

	for (const rec of runResult.recommendations) {
		if (onlySet && !onlySet.has(rec.profileName)) continue;
		const existing = currentCfg.profiles[rec.profileName];
		if (!existing) {
			skippedProfiles.push({ profileName: rec.profileName, reason: "Profile not found in profiles.json" });
			continue;
		}
		if (rec.action !== "update" || !rec.applyAllowed) {
			skippedProfiles.push({ profileName: rec.profileName, reason: rec.reason });
			continue;
		}
		if (existing.harness !== rec.current.harness || (existing.model ?? "") !== (rec.current.model ?? "")) {
			skippedProfiles.push({
				profileName: rec.profileName,
				reason: `Profile drifted since benchmark run (expected ${rec.current.harness}/${rec.current.model ?? ""}, found ${existing.harness}/${existing.model ?? ""})`,
			});
			continue;
		}
		const cooldownKey = `${resolvedFleet.fleetName}::${rec.profileName}`;
		if (!options.ignoreCooldown) {
			const prev = cooldownLedger.entries[cooldownKey];
			if (prev) {
				if (prev.suppressedUntil) {
					const suppressTs = new Date(prev.suppressedUntil).getTime();
					if (Number.isFinite(suppressTs) && nowMs < suppressTs) {
						skippedProfiles.push({
							profileName: rec.profileName,
							reason: `Re-promotion suppressed after rollback until ${prev.suppressedUntil}`,
						});
						continue;
					}
				}
				const age = nowMs - new Date(prev.appliedAt).getTime();
				if (Number.isFinite(age) && age < cooldownMs) {
					const remainingDays = ((cooldownMs - age) / (24 * 60 * 60 * 1000)).toFixed(1);
					skippedProfiles.push({
						profileName: rec.profileName,
						reason: `Promotion cooldown active (${remainingDays}d remaining since ${prev.appliedAt})`,
					});
					continue;
				}
			}
		}
		const before = { harness: existing.harness, provider: existing.provider, model: existing.model };
		const nextProfile = recommendedProfile(existing, rec);
		const refusal = tierRefusal(nextProfile);
		if (refusal) {
			skippedProfiles.push({ profileName: rec.profileName, reason: refusal });
			continue;
		}

		currentCfg.profiles[rec.profileName] = nextProfile;
		cooldownLedger.entries[cooldownKey] = {
			appliedAt: new Date(nowMs).toISOString(),
			fleetName: resolvedFleet.fleetName,
			runId: runResult.runId,
			harness: nextProfile.harness,
			model: nextProfile.model,
			backupPath,
			previousHarness: before.harness,
			previousModel: before.model,
		};
		updatedProfiles.push({
			profileName: rec.profileName,
			before,
			after: { harness: nextProfile.harness, provider: nextProfile.provider, model: nextProfile.model },
		});
	}

	if (updatedProfiles.length > 0) {
		writeJsonAtomic(profilesPath, currentCfg);
		saveCooldownLedger(optDir, cooldownLedger);
	}

	return {
		appliedAt: new Date().toISOString(),
		profilesPath,
		backupPath,
		updatedProfiles,
		skippedProfiles,
	};
}

/* ------------------------------------------------------------------ */
/* Manual model scorecard (S1, S2, S5, S6)                            */
/* ------------------------------------------------------------------ */

interface PreparedProbeCell {
	harness: string;
	formatted: ReturnType<typeof formatProfileFieldsForHarness>;
	effortInfo: ReturnType<typeof resolveHarnessEffortArg>;
	planCell: MiniBenchCellPlan;
}

const PLAN_BILLING_PROVIDERS = new Set(["anthropic", "antigravity", "openai-codex", "command-code", "minimax"]);

function billingModelForProvider(provider: string | null | undefined): "plan" | "api" {
	return provider && PLAN_BILLING_PROVIDERS.has(provider) ? "plan" : "api";
}

/** One runnable probe cell for a model on a terminal, with its resolved effort. */
function prepareProbeCell(params: {
	harness: string;
	parsed: ReturnType<typeof parseModelSpec>;
	requestedEffort: ReasoningEffort | undefined;
	role: string;
	permissions: "read-only" | "workspace";
	taskId: string;
	homeDir: string;
	estDurationSec: number;
	reason: string;
}): PreparedProbeCell {
	const formatted = formatProfileFieldsForHarness(params.harness, params.parsed, { homeDir: params.homeDir });
	const effortInfo = resolveHarnessEffortArg(params.harness, params.requestedEffort, {
		model: formatted.model,
		homeDir: params.homeDir,
	});
	const effectiveCellEffort = effortInfo.supported ? params.requestedEffort : undefined;
	const planCell: MiniBenchCellPlan = {
		role: params.role,
		harness: params.harness,
		provider: params.parsed.provider ?? params.harness,
		modelId: params.parsed.modelId,
		profileModel: formatted.model,
		profileProvider: formatted.provider,
		...(effectiveCellEffort ? { effort: effectiveCellEffort } : {}),
		billingModel: billingModelForProvider(params.parsed.provider),
		taskId: params.taskId,
		permissionMode: params.permissions,
		targetProfiles: [],
		estCostUsd: 0,
		estDurationSec: params.estDurationSec,
		aaScore: 0,
		reason: params.reason,
	};
	return { harness: params.harness, formatted, effortInfo, planCell };
}

/** Maps a runner outcome onto the report's per-terminal cell, preserving scorecard fields. */
function toTerminalTestCell(prepared: PreparedProbeCell, outcome: MiniBenchCellOutcome): ModelTerminalTestCell {
	return {
		harness: prepared.harness,
		compatible: true,
		available: true,
		profileProvider: prepared.formatted.provider,
		profileModel: prepared.formatted.model,
		...(prepared.effortInfo.effective ? { effortApplied: prepared.effortInfo.effective } : {}),
		taskId: prepared.planCell.taskId,
		supported: outcome.supported,
		unsupportedReason: outcome.unsupportedReason,
		resolved: outcome.resolved,
		regressionsClean: outcome.regressionsClean,
		autonomous: outcome.autonomous,
		failToPassPassed: outcome.failToPassPassed,
		failToPassTotal: outcome.failToPassTotal,
		durationMs: outcome.durationMs,
		totalTokens: outcome.totalTokens,
		costUsd: outcome.costUsd,
		compositeBenchScore: outcome.compositeBenchScore,
		summaryPreview: outcome.summaryPreview,
		error: outcome.error,
		...(outcome.tokens ? { tokens: outcome.tokens } : {}),
		...(outcome.listCostUsd !== undefined ? { listCostUsd: outcome.listCostUsd } : {}),
		...(outcome.planShare ? { planShare: outcome.planShare } : {}),
		...(outcome.guard ? { guard: outcome.guard } : {}),
	};
}

/** A stored result becomes the incumbent column, with its cost data recomputed from today's prices. */
function cellFromHistoryRecord(record: ModelTestRecord, homeDir: string): ModelTerminalTestCell {
	const tokens = record.tokens;
	const price = lookupModelPrice(record.profileModel, { homeDir });
	const listCostUsd = price !== null ? estimateRunCostUsd(price, tokens) : null;
	const planShare = planShareForRun(record.profileModel, listCostUsd);
	const knownTokens = [tokens.uncachedInputTokens, tokens.cacheReadTokens, tokens.outputTokens].filter(
		(value): value is number => value !== null,
	);
	const totalTokens = knownTokens.length > 0 ? knownTokens.reduce((sum, value) => sum + value, 0) : null;
	return {
		harness: record.harness,
		compatible: true,
		available: true,
		profileModel: record.profileModel,
		...(record.effort ? { effortApplied: record.effort as ReasoningEffort } : {}),
		taskId: record.taskId,
		supported: true,
		resolved: record.resolved,
		regressionsClean: record.regressionsClean,
		autonomous: record.autonomous,
		failToPassPassed: record.failToPassPassed,
		failToPassTotal: record.failToPassTotal,
		durationMs: record.durationMs,
		totalTokens,
		costUsd: record.costUsd,
		tokens,
		listCostUsd,
		planShare,
		guard: record.guard,
		compositeBenchScore: record.compositeBenchScore,
		summaryPreview: "",
	};
}

/** Appends one executed cell to the history store; a write failure never kills the run. */
function recordModelTestResult(
	cell: ModelTerminalTestCell,
	outcome: MiniBenchCellOutcome,
	params: { role: string; taskId: string; slot: string | null },
): void {
	if (!outcome.supported) return;
	try {
		appendModelTestRecord({
			testedAt: new Date().toISOString(),
			role: params.role,
			taskId: params.taskId,
			harness: cell.harness,
			profileModel: cell.profileModel,
			effort: cell.effortApplied ?? null,
			slot: params.slot,
			resolved: cell.resolved,
			regressionsClean: cell.regressionsClean,
			autonomous: cell.autonomous,
			failToPassPassed: cell.failToPassPassed,
			failToPassTotal: cell.failToPassTotal,
			durationMs: cell.durationMs,
			tokens: cell.tokens ?? {
				uncachedInputTokens: null,
				cacheReadTokens: null,
				outputTokens: null,
				reasoningTokens: null,
			},
			costUsd: cell.costUsd,
			compositeBenchScore: cell.compositeBenchScore,
			guard: cell.guard ?? { iduWorkerChanges: 0, iduCalls: 0 },
		});
	} catch {
		// Losing one history line is better than losing the scorecard.
	}
}

function isCleanPass(cell: ModelTerminalTestCell): boolean {
	// S5: a worker that changed IDU_WORKER or reached idu-pi did not pass cleanly.
	const guardBroken = !!cell.guard && (cell.guard.iduWorkerChanges > 0 || cell.guard.iduCalls > 0);
	return cell.supported && cell.resolved && cell.regressionsClean && cell.autonomous && !guardBroken;
}

/** The candidate column: the recommended terminal, else the best executed cell. */
function pickReportCandidateCell(report: ModelTerminalTestReport): ModelTerminalTestCell | null {
	const executed = report.results.filter((cell) => cell.compatible && cell.available && cell.supported);
	if (report.recommendedHarness) {
		const match = executed.find((cell) => cell.harness === report.recommendedHarness);
		if (match) return match;
	}
	return executed[0] ?? null;
}

/** Lower plan share (or list cost as fallback) wins; different metrics are never mixed. */
function comparePlanMetrics(
	candidate: ModelTerminalTestCell,
	incumbent: ModelTerminalTestCell,
): { winner: "candidate" | "incumbent"; kind: "share" | "cost"; ratio: number } | null {
	const candidateShare = candidate.planShare?.sharePct ?? null;
	const incumbentShare = incumbent.planShare?.sharePct ?? null;
	if (candidateShare !== null && incumbentShare !== null && Math.abs(candidateShare - incumbentShare) > 1e-9) {
		const low = Math.min(candidateShare, incumbentShare);
		return {
			winner: candidateShare < incumbentShare ? "candidate" : "incumbent",
			kind: "share",
			ratio: low > 0 ? Math.max(candidateShare, incumbentShare) / low : Number.POSITIVE_INFINITY,
		};
	}
	const candidateCost = candidate.listCostUsd ?? null;
	const incumbentCost = incumbent.listCostUsd ?? null;
	if (candidateCost !== null && incumbentCost !== null && Math.abs(candidateCost - incumbentCost) > 1e-9) {
		const low = Math.min(candidateCost, incumbentCost);
		return {
			winner: candidateCost < incumbentCost ? "candidate" : "incumbent",
			kind: "cost",
			ratio: low > 0 ? Math.max(candidateCost, incumbentCost) / low : Number.POSITIVE_INFINITY,
		};
	}
	return null;
}

function formatMinutesOrSeconds(durationMs: number): string {
	if (durationMs < 60_000) return `${Math.max(0, Math.round(durationMs / 1000))} s`;
	return `${Math.round(durationMs / 60_000)} min`;
}

function formatRatioValue(ratio: number): string {
	const rounded = ratio >= 10 ? Math.round(ratio) : Math.round(ratio * 10) / 10;
	return String(rounded).replace(".", ",");
}

/**
 * S6 verdict: clean pass first, then a 5-point quality difference, then plan
 * share per task (or list cost), then wall time. Always in Spanish.
 */
function buildModelTestVerdict(
	candidate: ModelTerminalTestCell | null,
	incumbent: ModelTerminalTestReport["incumbent"] | undefined,
): ModelTestVerdict {
	if (!incumbent) {
		return { winner: "none", line: "Veredicto: sin resultado del modelo actual para comparar." };
	}
	const incumbentCell = incumbent.cell;
	const incumbentLabel = incumbent.profileModel || incumbent.harness || "el modelo actual";
	if (!candidate) {
		return {
			winner: "incumbent",
			line: `Veredicto: mantener ${incumbentLabel}; ningún candidato llegó a ejecutarse.`,
		};
	}
	if (!incumbentCell) {
		return { winner: "none", line: `Veredicto: sin resultado del modelo actual (${incumbentLabel}) para comparar.` };
	}

	const candidateClean = isCleanPass(candidate);
	const incumbentClean = isCleanPass(incumbentCell);
	if (candidateClean !== incumbentClean) {
		return candidateClean
			? {
					winner: "candidate",
					line: `Veredicto: cambiar a ${candidate.profileModel}; pasa la tarea limpio y ${incumbentLabel} no.`,
				}
			: {
					winner: "incumbent",
					line: `Veredicto: mantener ${incumbentLabel}; pasa la tarea limpio y ${candidate.profileModel} no.`,
				};
	}

	const scoreDiff = candidate.compositeBenchScore - incumbentCell.compositeBenchScore;
	if (Math.abs(scoreDiff) >= 5) {
		const candidateWon = scoreDiff > 0;
		const model = candidateWon ? candidate.profileModel : incumbentLabel;
		const verb = candidateWon ? "cambiar a" : "mantener";
		return {
			winner: candidateWon ? "candidate" : "incumbent",
			line: `Veredicto: ${verb} ${model}; mejor calidad (+${Math.abs(scoreDiff).toFixed(1).replace(".", ",")} pts).`,
		};
	}

	const sameQuality = "misma calidad y ";
	const plan = comparePlanMetrics(candidate, incumbentCell);
	if (plan) {
		const candidateWon = plan.winner === "candidate";
		const model = candidateWon ? candidate.profileModel : incumbentLabel;
		const verb = candidateWon ? "cambiar a" : "mantener";
		const kind = plan.kind === "share" ? "plan" : "costo";
		const ratioText =
			Number.isFinite(plan.ratio) && plan.ratio >= 1.05
				? `~${formatRatioValue(plan.ratio)}x menos ${kind} por tarea`
				: `menos ${kind} por tarea`;
		return { winner: plan.winner, line: `Veredicto: ${verb} ${model}; ${sameQuality}${ratioText}.` };
	}

	if (candidate.durationMs !== incumbentCell.durationMs) {
		const candidateWon = candidate.durationMs < incumbentCell.durationMs;
		const model = candidateWon ? candidate.profileModel : incumbentLabel;
		const verb = candidateWon ? "cambiar a" : "mantener";
		return {
			winner: candidateWon ? "candidate" : "incumbent",
			line: `Veredicto: ${verb} ${model}; ${sameQuality}más rápido (${formatMinutesOrSeconds(candidate.durationMs)} vs ${formatMinutesOrSeconds(incumbentCell.durationMs)}).`,
		};
	}

	return {
		winner: "tie",
		line: `Veredicto: empate técnico entre ${candidate.profileModel} y ${incumbentLabel}.`,
	};
}

function formatHiddenTests(cell: ModelTerminalTestCell | null | undefined): string {
	if (!cell || !cell.supported) return "sin dato";
	return `${cell.failToPassPassed}/${cell.failToPassTotal}`;
}

function formatSuite(cell: ModelTerminalTestCell | null | undefined): string {
	if (!cell) return "sin dato";
	return cell.regressionsClean ? "pasa" : "falla";
}

function formatCellDuration(cell: ModelTerminalTestCell | null | undefined): string {
	if (!cell || cell.durationMs <= 0) return "sin dato";
	return formatMinutesOrSeconds(cell.durationMs);
}

function formatInputTokens(cell: ModelTerminalTestCell | null | undefined): string {
	const tokens = cell?.tokens;
	if (!tokens || tokens.uncachedInputTokens === null) return "sin dato";
	const total = tokens.uncachedInputTokens + (tokens.cacheReadTokens ?? 0);
	return `${Math.round(total / 1000)}k`;
}

function formatListCost(cell: ModelTerminalTestCell | null | undefined): string {
	const cost = cell?.listCostUsd ?? null;
	if (cost === null) return "sin dato";
	return `~$${cost.toFixed(2).replace(".", ",")}`;
}

function formatThousands(value: number): string {
	return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

function formatPlanShare(cell: ModelTerminalTestCell | null | undefined): string {
	const share = cell?.planShare;
	const pct = share?.sharePct ?? null;
	if (pct === null || pct === undefined) return "sin dato";
	const pctText = pct.toFixed(2).replace(".", ",");
	const tasks = share?.tasksPerMonth ?? null;
	return tasks === null ? `~${pctText}%` : `~${pctText}% (unas ${formatThousands(tasks)} tareas al mes)`;
}

function formatGuard(cell: ModelTerminalTestCell | null | undefined): string {
	const guard = cell?.guard;
	if (!guard) return "sin dato";
	if (guard.iduWorkerChanges === 0 && guard.iduCalls === 0) return "no";
	return `sí (${guard.iduWorkerChanges} cambios, ${guard.iduCalls} llamadas)`;
}

/**
 * Comparison table against the slot's current model (S1/S2), followed by the
 * S6 verdict line. Empty string when there is no incumbent, so callers that do
 * not name a slot keep their previous output untouched.
 */
export function formatModelTestComparison(report: ModelTerminalTestReport): string {
	const incumbent = report.incumbent;
	if (!incumbent) return "";
	const candidate = pickReportCandidateCell(report);
	const candidateLabel = `${candidate?.profileModel ?? report.parsedModel.display} (candidato)`;
	const incumbentDate = incumbent.source === "history" && incumbent.testedAt ? ` · ${incumbent.testedAt.slice(0, 10)}` : "";
	const incumbentLabel = `${incumbent.profileModel || incumbent.harness || "modelo actual"} (${incumbent.slot}, actual)${incumbentDate}`;
	const lines: string[] = [];
	lines.push("");
	lines.push("## Comparación contra el modelo actual");
	lines.push(`| | ${candidateLabel} | ${incumbentLabel} |`);
	lines.push("| --- | ---: | ---: |");
	const row = (label: string, candidateValue: string, incumbentValue: string) => {
		lines.push(`| ${label} | ${candidateValue} | ${incumbentValue} |`);
	};
	row("Pruebas ocultas", formatHiddenTests(candidate), formatHiddenTests(incumbent.cell));
	row("Suite completa", formatSuite(candidate), formatSuite(incumbent.cell));
	row("Tiempo", formatCellDuration(candidate), formatCellDuration(incumbent.cell));
	row("Tokens de entrada", formatInputTokens(candidate), formatInputTokens(incumbent.cell));
	row("Costo estimado al precio de lista", formatListCost(candidate), formatListCost(incumbent.cell));
	row("Plan consumido por tarea", formatPlanShare(candidate), formatPlanShare(incumbent.cell));
	row("Tocó IDU_WORKER o llamó a idu-pi", formatGuard(candidate), formatGuard(incumbent.cell));
	lines.push("");
	lines.push(report.verdict.line);
	return lines.join("\n");
}

export interface TestModelAcrossTerminalsOptions {
	role: string;
	modelInput: string;
	effort?: ReasoningEffort;
	permissions?: "read-only" | "workspace";
	harnesses?: string[];
	includeHeavyBench?: boolean;
	concurrency?: number;
	homeDir?: string;
	aaApiKey?: string;
	aaFetcher?: () => Promise<AaCatalogResult>;
	installedClisOverride?: Array<{ name: string; available: boolean }>;
	cellRunner?: (cell: MiniBenchCellPlan, task: BenchmarkTaskDef) => Promise<MiniBenchCellOutcome>;
	onProgress?: (line: string) => void;
	/** Slot whose current model is the incumbent to compare against (S2). */
	slot?: string;
	/** Fleet that holds the slot; defaults to the effective fleet. */
	fleet?: string;
	/** Project directory used to resolve project-local fleets. */
	workingDir?: string;
	/** Run the incumbent as one extra cell when no stored result exists (default: true). */
	runIncumbent?: boolean;
	/** Write executed cells to the history store; defaults on unless a cellRunner is injected. */
	recordHistory?: boolean;
	/**
	 * Real ping for an available harness the static rules reject (S5). Defaults to
	 * pingHarnessModel unless a cellRunner is injected (tests spend no real call).
	 */
	pingHarness?: (harness: string) => Promise<{ ok: boolean; reason?: string; checkedAt?: string }>;
}

/**
 * Benchmarks ONE user-chosen model (e.g. `nan/kimi-k3.1-pro`) across all compatible
 * installed terminals in isolated sandboxes, returning ranked results and a
 * recommended terminal so the user can accept it or choose one manually.
 */
export async function testModelAcrossTerminals(
	options: TestModelAcrossTerminalsOptions,
): Promise<ModelTerminalTestReport> {
	const canonicalRole = normalizeRoleLabel(options.role);
	const roleSpec = ROLE_OBJECTIVES[canonicalRole];
	const parsedModel = parseModelSpec(options.modelInput);
	const requestedEffort = options.effort ?? parsedModel.effortSuffix;
	const permissions = options.permissions ?? roleSpec?.permissions ?? "workspace";

	let taskId = roleSpec?.benchmarkTaskId ?? null;
	let taskIsFallbackProbe = false;
	if (!taskId || (taskId === "design-01-3d-benchmark-explainer" && !options.includeHeavyBench)) {
		taskId = permissions === "workspace" ? "tb-01-log-forensics" : "explore-01-callflow-map";
		taskIsFallbackProbe = true;
	}
	const task = BENCHMARK_TASKS.find((t) => t.id === taskId);
	if (!task) {
		throw new Error(`No existe tarea de benchmark "${taskId}" para el rol "${canonicalRole}".`);
	}

	const iduConfig = loadIduConfig();
	const installedClis =
		options.installedClisOverride ??
		Object.entries(iduConfig.clis).map(([name, def]) => ({
			name,
			available: checkCliAvailable(def.command),
		}));

	const requestedHarnessSet = options.harnesses?.length
		? new Set(options.harnesses.map((h) => canonicalHarnessName(h.trim().toLowerCase())))
		: null;

	const hostHome = options.homeDir ?? homedir();
	// S4: keep the models.dev list-price cache fresh, but never in tests that
	// inject their own cell runner (no network there).
	if (!options.cellRunner) {
		await refreshModelsDevCache();
	}
	let compatibility = listCompatibleHarnessesForModel(parsedModel, installedClis, { homeDir: hostHome }).filter(
		(c) => !requestedHarnessSet || requestedHarnessSet.has(c.harness),
	);

	// S5: a rules-only rejection is a guess. Before excluding an installed
	// terminal for it, spend one real ping and let the evidence decide.
	const pingHarness =
		options.pingHarness ??
		(options.cellRunner
			? undefined
			: (harness: string) => pingHarnessModel({ harness, modelInput: options.modelInput }, { homeDir: hostHome }));
	const unverified = compatibility.filter((c) => !c.compatible && c.available && c.unverified);
	if (pingHarness && unverified.length > 0) {
		options.onProgress?.(
			`Ping real a ${unverified.map((c) => c.harness).join(", ")}: las reglas los descartan pero no está verificado.`,
		);
		const pinged = new Map(
			await Promise.all(unverified.map(async (c) => [c.harness, await pingHarness(c.harness)] as const)),
		);
		compatibility = compatibility.map((c) => {
			const ping = pinged.get(c.harness);
			if (!ping) return c;
			return ping.ok
				? { harness: c.harness, compatible: true, available: c.available, evidence: "ping" as const, checkedAt: ping.checkedAt }
				: {
						harness: c.harness,
						compatible: false,
						available: c.available,
						reason: `el ping real falló: ${ping.reason ?? "sin detalle"}`,
						evidence: "ping" as const,
						checkedAt: ping.checkedAt,
					};
		});
	}

	const runnable = compatibility.filter((c) => c.compatible && c.available);
	const skippedCells: ModelTerminalTestCell[] = compatibility
		.filter((c) => !c.compatible || !c.available)
		.map((c) => {
			const formatted = formatProfileFieldsForHarness(c.harness, parsedModel, { homeDir: hostHome });
			return {
				harness: c.harness,
				compatible: c.compatible,
				available: c.available,
				incompatibleReason: !c.compatible ? c.reason : "CLI no detectado en PATH",
				profileProvider: formatted.provider,
				profileModel: formatted.model,
				taskId: task.id,
				supported: false,
				unsupportedReason: !c.compatible ? c.reason : "CLI no detectado en PATH",
				resolved: false,
				regressionsClean: true,
				autonomous: false,
				failToPassPassed: 0,
				failToPassTotal: 1,
				durationMs: 0,
				totalTokens: null,
				costUsd: null,
				compositeBenchScore: 0,
				summaryPreview: "",
			};
		});

	const preparedRunnable = runnable.map((item) =>
		prepareProbeCell({
			harness: item.harness,
			parsed: parsedModel,
			requestedEffort,
			role: canonicalRole,
			permissions,
			taskId: task.id,
			homeDir: hostHome,
			estDurationSec: roleSpec?.estBenchDurationSecPerCell ?? 60,
			reason: `Manual model terminal probe (${parsedModel.display})`,
		}),
	);

	const aa = options.aaFetcher
		? await options.aaFetcher()
		: await fetchArtificialAnalysisCatalog({ apiKey: options.aaApiKey }).catch(
				(): AaCatalogResult => ({
					models: [],
					source: "unavailable",
					fetchedAt: null,
				}),
			);
	const nanKey = resolveNanApiKey();
	const beforeIdu = snapshotUserIduFiles();
	const shouldRecordHistory = options.recordHistory === true || options.cellRunner === undefined;

	// S2: resolve the slot's current profile before running anything, so a
	// record written by this very run can never masquerade as a previous result.
	let knownSlotName: string | null = null;
	let incumbentContext: {
		slot: string;
		harness: string;
		profileModel: string;
		effort: ReasoningEffort | null;
		parsed: ReturnType<typeof parseModelSpec> | null;
		history: ModelTestRecord | null;
		matchingCandidate?: PreparedProbeCell;
	} | null = null;
	if (options.slot) {
		const effectiveFleet = resolveUsableFleet({
			fleet: options.fleet,
			...(options.workingDir ? { workingDir: options.workingDir } : {}),
		});
		const resolvedSlot = resolveAgentProfile(effectiveFleet.config.profiles, options.slot);
		const profile = resolvedSlot?.profile;
		const rawModel = (profile?.model ?? "").trim();
		if (resolvedSlot && profile && rawModel) {
			const parsedIncumbent = parseModelSpec(rawModel, profile.provider);
			const formattedIncumbent = formatProfileFieldsForHarness(profile.harness, parsedIncumbent, { homeDir: hostHome });
			const harness = canonicalHarnessName(profile.harness);
			knownSlotName = resolvedSlot.resolvedName;
			incumbentContext = {
				slot: resolvedSlot.resolvedName,
				harness,
				profileModel: formattedIncumbent.model,
				effort: profile.effort ?? parsedIncumbent.effortSuffix ?? null,
				parsed: parsedIncumbent,
				history: findLatestModelTest({ harness, profileModel: formattedIncumbent.model, taskId: task.id }),
				matchingCandidate: preparedRunnable.find(
					(candidate) =>
						canonicalHarnessName(candidate.harness) === harness &&
						candidate.formatted.model === formattedIncumbent.model,
				),
			};
		} else {
			incumbentContext = {
				slot: resolvedSlot?.resolvedName ?? options.slot,
				harness: profile ? canonicalHarnessName(profile.harness) : "",
				profileModel: "",
				effort: profile?.effort ?? null,
				parsed: null,
				history: null,
			};
		}
	}

	const executedCells: ModelTerminalTestCell[] = [];
	const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 3));
	let finished = 0;

	await runPool(preparedRunnable, concurrency, async (prepared) => {
		const outcome = options.cellRunner
			? await options.cellRunner(prepared.planCell, task)
			: await runSingleShortlistCell(prepared.planCell, task, iduConfig, nanKey, aa.models, hostHome);

		const cell = toTerminalTestCell(prepared, outcome);
		executedCells.push(cell);
		if (shouldRecordHistory) {
			recordModelTestResult(cell, outcome, { role: canonicalRole, taskId: task.id, slot: knownSlotName });
		}
		finished++;
		const sec = `${(outcome.durationMs / 1000).toFixed(1)}s`;
		options.onProgress?.(
			`[${finished}/${preparedRunnable.length}] ${prepared.harness} (${parsedModel.display}) -> resolved=${outcome.resolved} regClean=${outcome.regressionsClean} ${sec} score=${outcome.compositeBenchScore}`,
		);
	});

	const afterIdu = snapshotUserIduFiles();
	const userConfigUntouched =
		beforeIdu.profilesSha256 === afterIdu.profilesSha256 &&
		beforeIdu.configSha256 === afterIdu.configSha256;

	executedCells.sort((a, b) => {
		const aPass = isCleanPass(a) ? 1 : 0;
		const bPass = isCleanPass(b) ? 1 : 0;
		if (bPass !== aPass) return bPass - aPass;
		const scoreDiff = b.compositeBenchScore - a.compositeBenchScore;
		if (Math.abs(scoreDiff) > 0.25) return scoreDiff;
		const effDiff =
			(HARNESS_EFFICIENCY_TIEBREAK[b.harness] ?? 0) - (HARNESS_EFFICIENCY_TIEBREAK[a.harness] ?? 0);
		if (effDiff !== 0) return effDiff;
		return a.durationMs - b.durationMs;
	});

	const winner = executedCells.find(isCleanPass) ?? null;
	const recommendedHarness = winner?.harness ?? null;
	let recommendationReason: string;
	if (winner) {
		const sec = `${(winner.durationMs / 1000).toFixed(1)}s`;
		const tok = winner.totalTokens !== null ? `, ${Math.round(winner.totalTokens / 1000)}k tok` : "";
		recommendationReason = `${winner.harness} resolvió ${task.id} limpio (score ${winner.compositeBenchScore}, ${sec}${tok}) entre ${runnable.length} terminal(es) compatible(s).`;
	} else if (runnable.length === 0) {
		recommendationReason = `Ninguna terminal instalada resultó compatible con "${parsedModel.display}".`;
	} else {
		recommendationReason = `Ninguna de las ${runnable.length} terminal(es) probadas pasó ${task.id} limpiamente; podés elegir una terminal manualmente o revisar los logs.`;
	}

	let incumbent: ModelTerminalTestReport["incumbent"];
	if (incumbentContext) {
		const base = {
			slot: incumbentContext.slot,
			harness: incumbentContext.harness,
			profileModel: incumbentContext.profileModel,
			effort: incumbentContext.effort,
		};
		if (incumbentContext.history) {
			incumbent = {
				...base,
				source: "history",
				testedAt: incumbentContext.history.testedAt,
				cell: cellFromHistoryRecord(incumbentContext.history, hostHome),
			};
		} else if (!incumbentContext.parsed || !incumbentContext.profileModel) {
			incumbent = { ...base, source: "unavailable" };
		} else if (incumbentContext.matchingCandidate) {
			// The candidate IS the incumbent: reuse its cell instead of running it twice.
			const match = executedCells.find(
				(cell) =>
					canonicalHarnessName(cell.harness) === incumbentContext!.harness &&
					cell.profileModel === incumbentContext!.profileModel,
			);
			incumbent = {
				...base,
				source: "measured",
				testedAt: new Date().toISOString(),
				...(match ? { cell: match } : {}),
			};
		} else if (options.runIncumbent === false) {
			incumbent = { ...base, source: "unavailable" };
		} else {
			const preparedIncumbent = prepareProbeCell({
				harness: incumbentContext.harness,
				parsed: incumbentContext.parsed,
				requestedEffort: incumbentContext.effort ?? undefined,
				role: canonicalRole,
				permissions,
				taskId: task.id,
				homeDir: hostHome,
				estDurationSec: roleSpec?.estBenchDurationSecPerCell ?? 60,
				reason: `Incumbent slot probe (${incumbentContext.slot})`,
			});
			const incumbentOutcome = options.cellRunner
				? await options.cellRunner(preparedIncumbent.planCell, task)
				: await runSingleShortlistCell(preparedIncumbent.planCell, task, iduConfig, nanKey, aa.models, hostHome);
			const incumbentCell = toTerminalTestCell(preparedIncumbent, incumbentOutcome);
			if (shouldRecordHistory) {
				recordModelTestResult(incumbentCell, incumbentOutcome, {
					role: canonicalRole,
					taskId: task.id,
					slot: knownSlotName,
				});
			}
			options.onProgress?.(
				`[titular] ${preparedIncumbent.harness} (${preparedIncumbent.formatted.model}) -> resolved=${incumbentOutcome.resolved} regClean=${incumbentOutcome.regressionsClean} score=${incumbentOutcome.compositeBenchScore}`,
			);
			incumbent = { ...base, source: "measured", testedAt: new Date().toISOString(), cell: incumbentCell };
		}
	}

	const verdict = buildModelTestVerdict(winner ?? executedCells[0] ?? null, incumbent);

	return {
		testedAt: new Date().toISOString(),
		role: canonicalRole,
		taskId: task.id,
		taskIsFallbackProbe,
		...(requestedEffort ? { requestedEffort } : {}),
		modelInput: options.modelInput,
		parsedModel: {
			provider: parsedModel.provider,
			modelId: parsedModel.modelId,
			display: parsedModel.display,
		},
		recommendedHarness,
		recommendationReason,
		userConfigUntouched,
		// S6: every cell says whether a real ping or the static rules decided it.
		results: [...executedCells, ...skippedCells].map((cell) => {
			const compat = compatibility.find((c) => c.harness === cell.harness);
			return compat?.evidence
				? {
						...cell,
						compatibilityEvidence: compat.evidence,
						...(compat.checkedAt ? { compatibilityCheckedAt: compat.checkedAt } : {}),
					}
				: cell;
		}),
		...(incumbent ? { incumbent } : {}),
		verdict,
	};
}

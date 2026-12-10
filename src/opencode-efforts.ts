/**
 * The efforts each OpenCode model really accepts.
 *
 * OpenCode refuses a run whose effort the model lacks ("Variant unavailable"),
 * and the model list it used to leave on disk is no longer updated. Its local
 * server knows the answer, and asking it calls no model.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { unwrapCmdExecutable } from "./cmdline.js";
import { getIduHome } from "./config-defaults.js";
import { extractModelEffortSuffix, findNearestSupportedEffort, REASONING_EFFORT_LEVELS } from "./effort.js";
import { readJsonFile, writeJsonAtomic } from "./json-file.js";
import { canonicalHarnessName } from "./session-policy.js";
import type { IduProfile, ReasoningEffort } from "./types.js";

const FRESH_MS = 24 * 60 * 60 * 1000;
/** Free models come and go, so one that is missing is looked up again sooner. */
const MISSING_FRESH_MS = 10 * 60 * 1000;

interface EffortFile {
	checkedAt: string;
	models: Record<string, ReasoningEffort[]>;
}

/** Reads the answer of OpenCode's `model.list`; null when it is not one or is still empty. */
export function parseOpenCodeModels(raw: string): Record<string, ReasoningEffort[]> | null {
	try {
		const data = (JSON.parse(raw) as { data?: unknown }).data;
		if (!Array.isArray(data) || data.length === 0) return null;
		const models: Record<string, ReasoningEffort[]> = {};
		for (const model of data as Array<{ id?: unknown; providerID?: unknown; variants?: unknown }>) {
			if (typeof model?.id !== "string" || typeof model.providerID !== "string" || !Array.isArray(model.variants)) continue;
			const names = model.variants.map((v: unknown) => (v && typeof v === "object" ? (v as { id?: unknown }).id : v));
			// OpenCode spells "off" as `none`.
			models[`${model.providerID}/${model.id}`.toLowerCase()] = REASONING_EFFORT_LEVELS.filter((level) => names.includes(level === "off" ? "none" : level));
		}
		return models;
	} catch {
		return null;
	}
}

function askOpenCode(command: string, cwd: string): Promise<string> {
	const exec = unwrapCmdExecutable(command, ["api", "GET", `/api/model?location%5Bdirectory%5D=${encodeURIComponent(cwd)}`]);
	return new Promise((done) => {
		execFile(exec.command, exec.args, { cwd, timeout: 20_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (_err, stdout) => done(String(stdout ?? "")));
	});
}

/** The levels a model accepts, empty when it has none to choose, or null when nobody knows. */
export async function openCodeEfforts(
	model: string,
	options: { command: string; cwd: string; iduHome?: string; now?: number; ask?: typeof askOpenCode },
): Promise<ReasoningEffort[] | null> {
	const path = join(options.iduHome ?? getIduHome(), "cache", "opencode-efforts.json");
	const key = model.toLowerCase();
	const now = options.now ?? Date.now();
	let cached: EffortFile | null = null;
	try {
		cached = readJsonFile<EffortFile>(path);
	} catch {
		/* a damaged cache is asked again */
	}
	const known = cached?.models && Object.hasOwn(cached.models, key) && Array.isArray(cached.models[key]) ? cached.models[key] : null;
	const age = now - Date.parse(cached?.checkedAt ?? "");
	if (age >= 0 && age < (known ? FRESH_MS : MISSING_FRESH_MS)) return known;

	const ask = options.ask ?? askOpenCode;
	// The first answer after OpenCode starts is an empty list.
	const models = parseOpenCodeModels(await ask(options.command, options.cwd)) ?? parseOpenCodeModels(await ask(options.command, options.cwd));
	if (!models) return known;
	try {
		writeJsonAtomic(path, { checkedAt: new Date(now).toISOString(), models } satisfies EffortFile);
	} catch {
		/* only the reuse is lost */
	}
	return Object.hasOwn(models, key) ? models[key] : null;
}

/**
 * The profile with an effort its model accepts, and what changed. Untouched
 * when it already fits, when it names none, or when the levels are unknown.
 */
export async function fitOpenCodeEffort(
	profile: IduProfile,
	options: Parameters<typeof openCodeEfforts>[1],
): Promise<{ profile: IduProfile; note?: string }> {
	if (canonicalHarnessName(profile.harness) !== "opencode" || !profile.model) return { profile };
	const { baseModel, embeddedEffort } = extractModelEffortSuffix("opencode", profile.model);
	const wanted = profile.effort ?? embeddedEffort;
	if (!wanted) return { profile };
	const model = profile.provider && !baseModel.startsWith(`${profile.provider}/`) ? `${profile.provider}/${baseModel}` : baseModel;
	const levels = await openCodeEfforts(model, options).catch(() => null);
	const { effort: _dropped, ...rest } = profile;
	if (levels?.includes(wanted)) return { profile: wanted === "off" ? { ...rest, model: `${baseModel}#none` } : profile };
	if (!levels) return { profile };
	// Turning thinking off is never the nearest thing to asking for some.
	const thinking = levels.filter((level) => level !== "off");
	const effort = thinking.length > 0 ? findNearestSupportedEffort(wanted, thinking) : undefined;
	return {
		profile: { ...rest, model: baseModel, ...(effort ? { effort } : {}) },
		note: `${model} no admite el esfuerzo "${wanted}" (${thinking.length > 0 ? `admite ${levels.join(", ")}` : "no tiene niveles"}): se usa ${effort ? `"${effort}"` : "el del modelo"}`,
	};
}

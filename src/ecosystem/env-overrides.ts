import { existsSync } from "node:fs";
import { isAbsolute, join, parse as parsePath } from "node:path";

import { getIduHome } from "../config-defaults.js";
import { readJsonFile } from "../json-file.js";

/**
 * Copy-safe cache environment variable injection from Tier-1 machine config
 * (`<iduHome>/config.json` -> `ecosystem.envOverrides`).
 *
 * Design invariants:
 * - Never depends on Engram or any external MCP server at runtime.
 * - Allowlists copy-safe cache directories only; blocks security-sensitive
 *   process variables and hardlink-sensitive package stores (`pnpm`, `uv`) by
 *   default unless explicitly opted in.
 * - Verifies that the target volume root is currently mounted so unplugging an
 *   external `fast_scratch` drive degrades cleanly instead of breaking builds.
 * - Never overwrites an env variable already provided by the caller or project.
 */

export const COPY_SAFE_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
	"GRADLE_USER_HOME",
	"PIP_CACHE_DIR",
	"NPM_CONFIG_CACHE",
	"HF_HOME",
	"TORCH_HOME",
	"CARGO_HOME",
	"GOPATH",
	"GOMODCACHE",
	"XDG_CACHE_HOME",
	"NUGET_PACKAGES",
	"MAVEN_OPTS",
	"TMP",
	"TEMP",
]);

export const HARDLINK_SENSITIVE_ENV_VARS: ReadonlySet<string> = new Set([
	"PNPM_HOME",
	"PNPM_STORE_DIR",
	"UV_CACHE_DIR",
]);

export const BLOCKED_SECURITY_ENV_VARS: ReadonlySet<string> = new Set([
	"PATH",
	"PATHEXT",
	"COMSPEC",
	"SYSTEMROOT",
	"WINDIR",
	"NODE_OPTIONS",
	"NODE_PATH",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"PYTHONPATH",
	"SHELL",
	"HOME",
	"USERPROFILE",
]);

export interface EcosystemEnvOverrideEntry {
	value: string;
	enabled?: boolean;
	allowHardlinkSensitive?: boolean;
}

export type EcosystemEnvOverridesConfig = Record<string, string | EcosystemEnvOverrideEntry>;

interface ConfigWithEnvOverrides {
	ecosystem?: {
		envOverrides?: EcosystemEnvOverridesConfig;
	};
}

export interface ResolveEnvOverridesOptions {
	iduHome?: string;
	existingEnv?: NodeJS.ProcessEnv;
	/** Injectable root existence check for pure unit tests. */
	isRootMounted?: (rootPath: string) => boolean;
	/** Injectable override map; skips reading `<iduHome>/config.json` when supplied. */
	overrides?: EcosystemEnvOverridesConfig;
}

export interface SkippedEnvOverride {
	key: string;
	reason:
		| "disabled"
		| "already-set"
		| "security-blocked"
		| "hardlink-sensitive-blocked"
		| "not-allowlisted"
		| "invalid-path"
		| "volume-unmounted";
}

export interface ResolvedEnvOverrides {
	applied: Record<string, string>;
	skipped: SkippedEnvOverride[];
}

function defaultIsRootMounted(rootPath: string): boolean {
	try {
		return existsSync(rootPath);
	} catch {
		return false;
	}
}

export function resolveEcosystemEnvOverrides(
	options: ResolveEnvOverridesOptions = {},
): ResolvedEnvOverrides {
	const applied: Record<string, string> = {};
	const skipped: SkippedEnvOverride[] = [];

	let rawOverrides = options.overrides;
	if (!rawOverrides) {
		const configPath = join(options.iduHome ?? getIduHome(), "config.json");
		const parsed = readJsonFile<ConfigWithEnvOverrides>(configPath);
		rawOverrides = parsed?.ecosystem?.envOverrides;
	}

	if (!rawOverrides || typeof rawOverrides !== "object") {
		return { applied, skipped };
	}

	const existing = options.existingEnv ?? {};
	const isRootMounted = options.isRootMounted ?? defaultIsRootMounted;

	for (const [rawKey, rawEntry] of Object.entries(rawOverrides)) {
		const key = rawKey.trim();
		if (!key) continue;
		const upper = key.toUpperCase();

		const entry: EcosystemEnvOverrideEntry =
			typeof rawEntry === "string"
				? { value: rawEntry, enabled: true }
				: rawEntry && typeof rawEntry === "object"
					? rawEntry
					: { value: "", enabled: false };

		if (entry.enabled === false) {
			skipped.push({ key, reason: "disabled" });
			continue;
		}
		if (BLOCKED_SECURITY_ENV_VARS.has(upper)) {
			skipped.push({ key, reason: "security-blocked" });
			continue;
		}
		if (HARDLINK_SENSITIVE_ENV_VARS.has(upper)) {
			if (entry.allowHardlinkSensitive !== true) {
				skipped.push({ key, reason: "hardlink-sensitive-blocked" });
				continue;
			}
		} else if (!COPY_SAFE_ENV_ALLOWLIST.has(upper)) {
			skipped.push({ key, reason: "not-allowlisted" });
			continue;
		}

		// Never clobber an explicit environment variable already present in base or spec env.
		const existingVal = existing[key] ?? existing[upper];
		if (typeof existingVal === "string" && existingVal.trim().length > 0) {
			skipped.push({ key, reason: "already-set" });
			continue;
		}

		const value = typeof entry.value === "string" ? entry.value.trim() : "";
		if (!value || !isAbsolute(value)) {
			skipped.push({ key, reason: "invalid-path" });
			continue;
		}

		const root = parsePath(value).root;
		if (!root || !isRootMounted(root)) {
			skipped.push({ key, reason: "volume-unmounted" });
			continue;
		}

		applied[key] = value;
	}

	return { applied, skipped };
}

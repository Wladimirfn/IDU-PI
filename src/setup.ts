/**
 * setup.ts — writes the idu-pi entry into Pi's MCP config (`~/.pi/agent/mcp.json`).
 *
 * `scripts/install.mjs` has called `cli.js setup mcp-init` since before v2.1.0. The
 * v2.1.0 rewrite (4f58c8d) archived the old setup module and nothing replaced it: the
 * CLI printed its usage, exited 0, and the installer reported success without
 * configuring anything. This restores the MCP half of the old command with the same
 * contract: merge without clobbering other servers, back up before writing, keep an
 * existing idu-pi entry unless --force, and --dry-run writes nothing.
 *
 * The old command also installed a Pi extension (`.pi/extensions/idu-pi-commands.ts`)
 * that only registered /idu and /idu-off, which called CLI commands removed with the
 * supervisor plan. It was deleted from the repo; nothing replaces it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_PROFILES, getIduProfilesPath } from "./config-defaults.js";
import { isDataTier, tierModelRefusal } from "./data-tiers.js";
import { readDeclaredTier } from "./fleets.js";
import type { ProfilesConfig } from "./types.js";
import { withHomeLock } from "./home-lock.js";
import { writeTextAtomic } from "./json-file.js";

export interface PiMcpServerEntry {
	command: string;
	args: string[];
	cwd: string;
	lifecycle: "lazy";
	directTools: true;
}

export interface McpInitOptions {
	agentDir: string;
	mcpServerPath: string;
	force?: boolean;
	dryRun?: boolean;
	now?: () => Date;
}

export type McpInitStatus = "installed" | "updated" | "exists" | "dry_run";

export interface McpInitResult {
	status: McpInitStatus;
	mcpConfigPath: string;
	backupPath?: string;
	/** The config that was written, or would be written on dry-run, or is kept on exists. */
	config: Record<string, unknown>;
	summary: string;
}

/** Same resolution as scripts/install.mjs: PI_CODING_AGENT_DIR, else ~/.pi/agent. */
export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_CODING_AGENT_DIR?.trim();
	const home = env.USERPROFILE || env.HOME || homedir();
	return resolve(override || join(home, ".pi", "agent"));
}

export function buildPiMcpEntry(mcpServerPath: string): PiMcpServerEntry {
	const serverPath = resolve(mcpServerPath);
	return {
		command: "node",
		args: [serverPath],
		// dist/src/mcp-server.js -> package root
		cwd: resolve(dirname(serverPath), "..", ".."),
		lifecycle: "lazy",
		directTools: true,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads mcp.json. A missing or unparsable file reads as empty; the caller backs it up before writing. */
function readMcpConfig(path: string): { config: Record<string, unknown>; servers: Record<string, unknown> } {
	if (!existsSync(path)) return { config: {}, servers: {} };
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (isRecord(parsed)) {
			return { config: parsed, servers: isRecord(parsed.mcpServers) ? parsed.mcpServers : {} };
		}
	} catch {
		// fall through: an invalid file is preserved by the backup, then replaced
	}
	return { config: {}, servers: {} };
}

function timestamp(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function installPiMcpConfig(options: McpInitOptions): McpInitResult {
	const agentDir = resolve(options.agentDir);
	const mcpConfigPath = join(agentDir, "mcp.json");
	const { config: existing, servers } = readMcpConfig(mcpConfigPath);
	const entry = buildPiMcpEntry(options.mcpServerPath);
	const hadEntry = Object.hasOwn(servers, "idu-pi");

	if (hadEntry && !options.force) {
		return {
			status: "exists",
			mcpConfigPath,
			config: existing,
			summary: `idu-pi ya está en ${mcpConfigPath}; no lo toqué (usa --force para reemplazarlo).`,
		};
	}

	const next = { ...existing, mcpServers: { ...servers, "idu-pi": entry } };
	if (options.dryRun) {
		return {
			status: "dry_run",
			mcpConfigPath,
			config: next,
			summary: `Dry-run: escribiría idu-pi en ${mcpConfigPath}. No escribí nada.`,
		};
	}

	mkdirSync(agentDir, { recursive: true });
	let backupPath: string | undefined;
	if (existsSync(mcpConfigPath)) {
		const now = options.now ?? (() => new Date());
		backupPath = join(agentDir, `mcp.backup-${timestamp(now())}.json`);
		writeFileSync(backupPath, readFileSync(mcpConfigPath, "utf8"), "utf8");
	}
	writeFileSync(mcpConfigPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	return {
		status: hadEntry ? "updated" : "installed",
		mcpConfigPath,
		backupPath,
		config: next,
		summary: `${hadEntry ? "Reemplacé" : "Agregué"} idu-pi en ${mcpConfigPath}${backupPath ? ` (backup: ${backupPath})` : ""}.`,
	};
}

export interface ProfilesInitOptions {
	profilesPath?: string;
	force?: boolean;
	/** Add only the default slots missing from an existing file; existing profiles stay as they are. */
	merge?: boolean;
	dryRun?: boolean;
	now?: () => Date;
}

export interface ProfilesInitResult {
	status: McpInitStatus;
	profilesPath: string;
	backupPath?: string;
	config: ProfilesConfig;
	/** Slots `--merge` added (or would add, on a dry run). */
	added?: string[];
	summary: string;
}

/** Splits the default slots by what the file's data tier accepts; without a tier, all of them. */
function defaultSlotsForTier(tier: unknown): { allowed: string[]; note: (names: string[]) => string } {
	const names = Object.keys(DEFAULT_PROFILES.profiles);
	if (!isDataTier(tier)) return { allowed: names, note: () => "" };
	const allowed = names.filter((name) => tierModelRefusal(DEFAULT_PROFILES.profiles[name], tier) === null);
	return {
		allowed,
		note: (wanted) => {
			const refused = wanted.filter((name) => !allowed.includes(name));
			return refused.length > 0 ? ` No agregué los que el nivel "${tier}" no permite: ${refused.join(", ")}.` : "";
		},
	};
}

/** `profiles-init --merge`: adds the missing default slots, keeps every existing profile and field. */
function mergeProfilesConfig(profilesPath: string, options: ProfilesInitOptions): ProfilesInitResult {
	const raw = readFileSync(profilesPath, "utf8");
	let existing: ProfilesConfig;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed) || !isRecord(parsed.profiles)) throw new Error("falta el bloque profiles");
		existing = parsed as unknown as ProfilesConfig;
	} catch (err) {
		throw new Error(`profiles-init --merge: no pude leer ${profilesPath} (${err instanceof Error ? err.message : String(err)}); no lo toqué.`);
	}
	const missing = Object.keys(DEFAULT_PROFILES.profiles).filter((name) => !Object.prototype.hasOwnProperty.call(existing.profiles, name));
	const slots = defaultSlotsForTier(existing.tier);
	const added = missing.filter((name) => slots.allowed.includes(name));
	const note = slots.note(missing);
	if (added.length === 0) {
		const summary = note ? `No cambié ${profilesPath}.${note}` : `${profilesPath} ya tiene todos los perfiles por defecto; no lo toqué.`;
		return { status: "exists", profilesPath, config: existing, added, summary };
	}
	const now = options.now ?? (() => new Date());
	const next: ProfilesConfig = { ...existing, profiles: { ...existing.profiles }, updatedAt: now().toISOString() };
	for (const name of added) next.profiles[name] = structuredClone(DEFAULT_PROFILES.profiles[name]);
	const list = added.join(", ");
	if (options.dryRun) {
		return { status: "dry_run", profilesPath, config: next, added, summary: `Dry-run: agregaría ${added.length} perfil(es) a ${profilesPath}: ${list}. No escribí nada.${note}` };
	}
	const backupPath = join(dirname(profilesPath), `profiles.backup-${timestamp(now())}.json`);
	writeFileSync(backupPath, raw, "utf8");
	writeTextAtomic(profilesPath, `${JSON.stringify(next, null, 2)}\n`);
	return {
		status: "updated",
		profilesPath,
		backupPath,
		config: next,
		added,
		summary: `Agregué ${added.length} perfil(es) a ${profilesPath}: ${list}. Tus perfiles existentes quedaron igual (backup: ${backupPath}).${note}`,
	};
}

/** Seeds `profiles.json` with the calibrated 26-agent default fleet when absent (or `--force`). */
export function installProfilesConfig(options: ProfilesInitOptions = {}): ProfilesInitResult {
	// A dry run writes nothing, not even the lock.
	return options.dryRun ? installProfiles(options) : withHomeLock(() => installProfiles(options));
}

function installProfiles(options: ProfilesInitOptions): ProfilesInitResult {
	const profilesPath = resolve(options.profilesPath ?? getIduProfilesPath());
	const hadFile = existsSync(profilesPath);
	if (options.merge && options.force) {
		throw new Error("profiles-init: --merge y --force no se pueden usar juntos (--merge conserva tus perfiles, --force los reemplaza).");
	}
	if (hadFile && options.merge) return mergeProfilesConfig(profilesPath, options);

	if (hadFile && !options.force) {
		let existing: ProfilesConfig = { profiles: {} };
		try {
			const parsed: unknown = JSON.parse(readFileSync(profilesPath, "utf8"));
			if (isRecord(parsed) && isRecord(parsed.profiles)) {
				existing = parsed as unknown as ProfilesConfig;
			}
		} catch {
			// keep fallback summary; do not overwrite user file without --force
		}
		return {
			status: "exists",
			profilesPath,
			config: existing,
			summary: `profiles.json ya existe en ${profilesPath}; no lo toqué (usa --force para reemplazarlo).`,
		};
	}

	const now = options.now ?? (() => new Date());
	// Replacing the slots must not drop the data tier along with them.
	const { tier, damaged } = readDeclaredTier(profilesPath);
	const slots = defaultSlotsForTier(tier);
	const note = damaged
		? " El archivo anterior estaba dañado y tenía un nivel de datos: márcalo de nuevo con idu-pi fleet tier default <nivel>."
		: slots.note(Object.keys(DEFAULT_PROFILES.profiles));
	const next: ProfilesConfig = {
		...(tier !== undefined ? { tier: tier as ProfilesConfig["tier"] } : {}),
		profiles: Object.fromEntries(slots.allowed.map((name) => [name, structuredClone(DEFAULT_PROFILES.profiles[name])])),
		replaceDefaults: true,
		updatedAt: now().toISOString(),
	};

	if (options.dryRun) {
		return {
			status: "dry_run",
			profilesPath,
			config: next,
			summary: `Dry-run: escribiría ${Object.keys(next.profiles).length} perfiles por rol en ${profilesPath}. No escribí nada.${note}`,
		};
	}

	mkdirSync(dirname(profilesPath), { recursive: true });
	let backupPath: string | undefined;
	if (hadFile) {
		backupPath = join(dirname(profilesPath), `profiles.backup-${timestamp(now())}.json`);
		writeFileSync(backupPath, readFileSync(profilesPath, "utf8"), "utf8");
	}
	writeTextAtomic(profilesPath, `${JSON.stringify(next, null, 2)}\n`);
	return {
		status: hadFile ? "updated" : "installed",
		profilesPath,
		backupPath,
		config: next,
		summary: `${hadFile ? "Reemplacé" : "Instalé"} ${Object.keys(next.profiles).length} perfiles en ${profilesPath}${backupPath ? ` (backup: ${backupPath})` : ""}.${note}`,
	};
}

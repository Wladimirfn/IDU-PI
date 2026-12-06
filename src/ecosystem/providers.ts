import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { DEFAULT_CONFIG } from "../config-defaults.js";
import { loadIduConfig } from "../config.js";
import { resolveEffectiveFleet } from "../fleets.js";
import { readJsonFile } from "../json-file.js";
import { canonicalHarnessName } from "../session-policy.js";
import type { IduConfig, IduProfile } from "../types.js";
import type { ExternalClaimEntry, ListeningPortInfo, ProcessIdentity } from "./types.js";

/**
 * Versioned ecosystem knowledge. Bumping either version is a deliberate data
 * change, not a behavior change: the classifier reads these tables as facts.
 */
export const EXTERNAL_PROVIDER_VERSION = 1;
export const HARNESS_EXECUTABLE_MAP_VERSION = 1;
export const ECOSYSTEM_SERVICE_CATALOG_VERSION = 1;

/**
 * A completely pluggable evidence source. idu-pi hardcodes no user-specific
 * tool: a provider announces its own name, decides whether it is present, and
 * returns the resources it already owns.
 */
export interface ExternalClaimProvider {
	name: string;
	detect(): boolean;
	readClaims(): ExternalClaimEntry[];
}

// --- Harness executables -----------------------------------------------------

const DEFAULT_HARNESS_COMMANDS: Record<string, string> = {
	opencode: "opencode",
	claude: "claude",
	pi: "pi",
	"gentle-shell": "gentle-shell",
	antigravity: "agy",
	commandcode: "cmdc",
	mcode: "mcode",
	codex: "codex",
	kimi: "kimi",
	qwen: "qwen",
};

export interface HarnessExecutableMap {
	version: number;
	/** Normalized executable basename -> canonical harness name. */
	byExecutable: Record<string, string>;
	/** Canonical harness name -> executable aliases it may run as. */
	byHarness: Record<string, string[]>;
}

export interface HarnessExecutableDiscoveryOptions {
	/** Injected configuration; defaults to the live idu config. */
	config?: Pick<IduConfig, "clis">;
	/** Injected fleet profiles; defaults to the effective fleet on disk. */
	profiles?: Record<string, Pick<IduProfile, "harness">>;
}

/**
 * Lowercase executable key: basename only, without quotes and Windows script
 * or executable suffixes. Used for process-name and command-line comparison.
 */
export function normalizeExecutableName(raw: string): string {
	const trimmed = raw.trim().replace(/^"+|"+$/g, "");
	if (!trimmed) return "";
	const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const base = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
	return base.toLowerCase().replace(/\.(?:exe|com|bat|cmd|ps1)$/i, "");
}

function loadDefaultConfig(): Pick<IduConfig, "clis"> {
	try {
		return loadIduConfig();
	} catch {
		return DEFAULT_CONFIG;
	}
}

function loadDefaultProfiles(): Record<string, Pick<IduProfile, "harness">> {
	try {
		return resolveEffectiveFleet({}).config.profiles;
	} catch {
		return {};
	}
}

/**
 * Maps every configured harness to the executable names it may appear as.
 * Fleet profiles contribute harnesses that the base config does not list, and
 * the built-in table guarantees the canonical defaults even on a fresh home.
 */
export function discoverHarnessExecutables(
	options: HarnessExecutableDiscoveryOptions = {},
): HarnessExecutableMap {
	const config = options.config ?? loadDefaultConfig();
	const profiles = options.profiles ?? loadDefaultProfiles();

	const commandByHarness = new Map<string, string>();
	for (const [key, definition] of Object.entries(config.clis ?? {})) {
		const harness = canonicalHarnessName(key);
		const command = definition.command?.trim();
		if (command && !commandByHarness.has(harness)) {
			commandByHarness.set(harness, command);
		}
	}
	for (const profile of Object.values(profiles)) {
		if (!profile?.harness) continue;
		const harness = canonicalHarnessName(String(profile.harness));
		if (!commandByHarness.has(harness) && DEFAULT_HARNESS_COMMANDS[harness]) {
			commandByHarness.set(harness, DEFAULT_HARNESS_COMMANDS[harness]);
		}
	}
	for (const [harness, command] of Object.entries(DEFAULT_HARNESS_COMMANDS)) {
		if (!commandByHarness.has(harness)) commandByHarness.set(harness, command);
	}

	const byExecutable: Record<string, string> = {};
	const byHarness: Record<string, string[]> = {};
	for (const [harness, command] of commandByHarness) {
		for (const alias of [command, harness]) {
			const key = normalizeExecutableName(alias);
			if (!key) continue;
			if (!byExecutable[key]) byExecutable[key] = harness;
			const list = byHarness[harness] ?? [];
			if (!list.includes(key)) list.push(key);
			byHarness[harness] = list;
		}
	}

	return {
		version: HARNESS_EXECUTABLE_MAP_VERSION,
		byExecutable,
		byHarness,
	};
}

export interface ProcessExecutableView {
	name: string;
	exePath: string;
	commandLine: string;
}

/**
 * Interpreters that execute a script passed as an argument. Only these may be
 * classified by inspecting their argument vector; an editor or browser is
 * never a harness just because a path it opened contains a harness name.
 */
const SCRIPT_RUNTIME_EXECUTABLES: ReadonlySet<string> = new Set([
	"node",
	"bun",
	"deno",
	"python",
	"python3",
	"pwsh",
	"powershell",
	"cmd",
	"bash",
	"sh",
]);

const SHELL_RUNTIME_EXECUTABLES: ReadonlySet<string> = new Set([
	"pwsh",
	"powershell",
	"cmd",
	"bash",
	"sh",
]);

/** Flags whose following token is data, never a script entrypoint. */
const FLAGS_WITH_VALUES: ReadonlySet<string> = new Set([
	"-c",
	"-e",
	"-m",
	"-p",
	"-r",
	"--command",
	"--eval",
	"--experimental-loader",
	"--import",
	"--loader",
	"--module",
	"--print",
	"--require",
]);

const SHELL_COMMAND_SWITCHES: ReadonlySet<string> = new Set([
	"/c",
	"/k",
	"-c",
	"-command",
	"--command",
]);

const SCRIPT_EXTENSION_RE = /\.(?:exe|com|bat|cmd|ps1|[cm]?js|jsx|tsx?|[cm]ts|py|pyw|rb|pl|php)$/i;

/**
 * Package directories that unambiguously identify a harness entrypoint. These
 * are matched as complete path segments, so `C:\Users\dev\IDU-PI` never
 * matches bare `pi`.
 */
const HARNESS_SCRIPT_MARKERS: ReadonlyArray<{ segments: readonly string[]; harness: string }> = [
	{ segments: ["@anthropic-ai", "claude-code"], harness: "claude" },
	{ segments: ["@opencode", "cli"], harness: "opencode" },
	{ segments: ["claude-code"], harness: "claude" },
	{ segments: ["command-code"], harness: "commandcode" },
	{ segments: ["codex"], harness: "codex" },
	{ segments: ["kimi-code"], harness: "kimi" },
	{ segments: ["qwen-code"], harness: "qwen" },
	{ segments: ["gentle-shell"], harness: "gentle-shell" },
	{ segments: ["pi-coding-agent"], harness: "pi" },
];

/** Bare basenames that are too generic to identify a harness by themselves. */
const AMBIGUOUS_SCRIPT_BASENAMES: ReadonlySet<string> = new Set(["pi"]);

/**
 * Splits a command line into argv, honoring single and double quotes. Windows
 * backslashes are preserved verbatim so executable paths survive parsing.
 */
function splitCommandLine(commandLine: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	const flush = (): void => {
		if (current) tokens.push(current);
		current = "";
	};
	for (const char of commandLine) {
		if (quote) {
			if (char === quote) quote = null;
			else current += char;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			continue;
		}
		if (/\s/.test(char)) {
			flush();
			continue;
		}
		current += char;
	}
	flush();
	return tokens;
}

function normalizeScriptBasename(raw: string): string {
	return normalizeExecutableName(raw).replace(
		/\.(?:[cm]?js|jsx|tsx?|[cm]ts|py|pyw|rb|pl|php)$/i,
		"",
	);
}

function looksLikeScriptPath(token: string): boolean {
	return token.includes("/") || token.includes("\\") || SCRIPT_EXTENSION_RE.test(token);
}

function containsSegmentSequence(
	segments: readonly string[],
	sequence: readonly string[],
): boolean {
	if (sequence.length === 0 || segments.length < sequence.length) return false;
	for (let start = 0; start <= segments.length - sequence.length; start += 1) {
		let matches = true;
		for (let offset = 0; offset < sequence.length; offset += 1) {
			if (segments[start + offset] !== sequence[offset]) {
				matches = false;
				break;
			}
		}
		if (matches) return true;
	}
	return false;
}

function mapKnowsHarness(map: HarnessExecutableMap, harness: string): boolean {
	if ((map.byHarness[harness]?.length ?? 0) > 0) return true;
	return Object.values(map.byExecutable).includes(harness);
}

/**
 * Resolves a script entrypoint to a harness only when the file's basename or
 * its package directory actually names one. Arbitrary arguments such as
 * `--project pi` or a folder called `IDU-PI` never match.
 */
function matchHarnessScript(scriptPath: string, map: HarnessExecutableMap): string | null {
	const normalized = scriptPath.replace(/\\/g, "/").toLowerCase();
	const basename = normalizeScriptBasename(normalized);
	if (basename && !AMBIGUOUS_SCRIPT_BASENAMES.has(basename)) {
		const direct = map.byExecutable[basename];
		if (direct) return direct;
	}

	const segments = normalized.split("/").filter(Boolean);
	for (const marker of HARNESS_SCRIPT_MARKERS) {
		if (!containsSegmentSequence(segments, marker.segments)) continue;
		if (mapKnowsHarness(map, marker.harness)) return marker.harness;
	}
	return null;
}

/**
 * Returns the harness that owns this executable, either directly or because a
 * node/bun/python/shell wrapper actually executes a harness entrypoint.
 *
 * Only the wrapper's script argument is inspected, never every whitespace
 * token: an editor opening `C:\Users\dev\IDU-PI` or a command carrying
 * `--project pi` must not be mistaken for an agent.
 */
export function resolveHarnessForProcess(
	proc: ProcessExecutableView,
	map: HarnessExecutableMap,
): string | null {
	const direct =
		map.byExecutable[normalizeExecutableName(proc.exePath)] ??
		map.byExecutable[normalizeExecutableName(proc.name)];
	if (direct) return direct;

	const runtime =
		normalizeExecutableName(proc.exePath) || normalizeExecutableName(proc.name);
	if (!SCRIPT_RUNTIME_EXECUTABLES.has(runtime)) return null;

	const tokens = splitCommandLine(proc.commandLine);
	if (tokens.length < 2) return null;

	if (SHELL_RUNTIME_EXECUTABLES.has(runtime)) {
		for (let index = 1; index < tokens.length - 1; index += 1) {
			const token = tokens[index].toLowerCase();
			if (!SHELL_COMMAND_SWITCHES.has(token)) continue;
			const command = normalizeExecutableName(tokens[index + 1]);
			return command ? (map.byExecutable[command] ?? null) : null;
		}
	}

	for (let index = 1; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token.startsWith("-") || (runtime === "cmd" && token.startsWith("/"))) {
			if (FLAGS_WITH_VALUES.has(token.toLowerCase())) index += 1;
			continue;
		}
		if (!looksLikeScriptPath(token)) continue;
		return matchHarnessScript(token, map);
	}
	return null;
}

// --- Known ecosystem services ------------------------------------------------

export interface KnownEcosystemService {
	name: string;
	ports?: readonly number[];
	executables?: readonly string[];
	pathFragments?: readonly string[];
	commandFragments?: readonly string[];
}

export const KNOWN_ECOSYSTEM_SERVICES: readonly KnownEcosystemService[] = [
	{
		name: "voicebox",
		ports: [17493],
		executables: ["voicebox", "voicebox-server"],
		pathFragments: ["voicebox"],
	},
	{
		name: "lofi-live",
		ports: [5180],
		executables: ["lofi-live", "lofilive"],
		pathFragments: ["lofi-live", "lofilive"],
	},
	{
		name: "iduframe-studio",
		executables: ["iduframe", "hyperframes"],
		pathFragments: ["iduframe", "hyperframes"],
	},
	{
		name: "blender",
		executables: ["blender"],
	},
	{
		name: "playwright",
		executables: ["playwright"],
		pathFragments: ["ms-playwright", "playwright-core", "playwright"],
	},
	{
		name: "engram-mcp",
		executables: ["engram", "engram-mcp"],
		commandFragments: ["engram"],
	},
];

export interface MatchedEcosystemService {
	service: string;
	evidence: string;
}

export function findKnownEcosystemServiceByPort(
	port: number,
	catalog: readonly KnownEcosystemService[] = KNOWN_ECOSYSTEM_SERVICES,
): string | null {
	for (const service of catalog) {
		if (service.ports?.includes(port)) return service.name;
	}
	return null;
}

/**
 * Matches one process against the versioned service catalog. `ports` should be
 * the sockets owned by this process; the caller is responsible for filtering.
 */
export function matchKnownEcosystemService(
	proc: ProcessExecutableView,
	ports: readonly ListeningPortInfo[] = [],
	catalog: readonly KnownEcosystemService[] = KNOWN_ECOSYSTEM_SERVICES,
): MatchedEcosystemService | null {
	const exeKey = normalizeExecutableName(proc.exePath);
	const nameKey = normalizeExecutableName(proc.name);
	const exePath = proc.exePath.toLowerCase().replace(/\\/g, "/");
	const commandLine = proc.commandLine.toLowerCase().replace(/\\/g, "/");

	for (const service of catalog) {
		const port = ports.find((candidate) => service.ports?.includes(candidate.port));
		if (port) {
			return { service: service.name, evidence: `port:${port.port}` };
		}
	}

	for (const service of catalog) {
		if (!service.executables || service.executables.length === 0) continue;
		for (const executable of service.executables) {
			const key = normalizeExecutableName(executable);
			if (key === exeKey || key === nameKey) {
				return { service: service.name, evidence: `executable:${key}` };
			}
		}
	}

	for (const service of catalog) {
		const fragment = service.pathFragments?.find((candidate) => exePath.includes(candidate.toLowerCase()));
		if (fragment) {
			return { service: service.name, evidence: `path:${fragment}` };
		}
	}

	for (const service of catalog) {
		const fragment = service.commandFragments?.find((candidate) => commandLine.includes(candidate.toLowerCase()));
		if (fragment) {
			return { service: service.name, evidence: `command:${fragment}` };
		}
	}

	return null;
}

// --- Built-in pi-lens provider ----------------------------------------------

export const PI_LENS_PROVIDER_NAME = "pi-lens";

export function getPiLensInstancesPath(homeDir: string = homedir()): string {
	return join(homeDir, ".pi-lens", "instances.json");
}

export interface PiLensProviderOptions {
	/** Overrides the home directory used to locate `~/.pi-lens/instances.json`. */
	homeDir?: string;
	/** Exact file override, used by tests and embedded callers. */
	filePath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalPositiveInt(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isInteger(parsed) && parsed > 0) return parsed;
	}
	return undefined;
}

function readPiLensIdentity(record: Record<string, unknown>): ProcessIdentity | undefined {
	const nested = record.identity;
	if (isRecord(nested)) {
		const pid = optionalPositiveInt(nested.pid);
		const bootId = optionalString(nested.bootId);
		const startTime = optionalString(nested.startTime);
		const exePath = optionalString(nested.exePath);
		if (pid && bootId && startTime !== undefined && exePath !== undefined) {
			return { pid, bootId, startTime, exePath };
		}
	}

	const pid = optionalPositiveInt(record.pid) ?? optionalPositiveInt(record.processId);
	const bootId = optionalString(record.bootId);
	const startTime = optionalString(record.startTime);
	const exePath = optionalString(record.exePath) ?? optionalString(record.executablePath);
	if (pid && bootId && startTime !== undefined && exePath !== undefined) {
		return { pid, bootId, startTime, exePath };
	}
	return undefined;
}

function parsePiLensEntry(raw: unknown, index: number): ExternalClaimEntry | null {
	if (!isRecord(raw)) return null;
	const pid =
		optionalPositiveInt(raw.pid) ??
		optionalPositiveInt(raw.processId) ??
		optionalPositiveInt(raw.process_id);
	const ports = raw.ports;
	const port =
		optionalPositiveInt(raw.port) ??
		(Array.isArray(ports) ? optionalPositiveInt(ports[0]) : undefined);
	if (pid === undefined && port === undefined) return null;

	const name =
		optionalString(raw.name) ??
		optionalString(raw.label) ??
		optionalString(raw.service) ??
		optionalString(raw.purpose) ??
		`pi-lens-instance-${pid ?? port ?? index}`;

	return {
		provider: PI_LENS_PROVIDER_NAME,
		name,
		kind: pid !== undefined ? "process" : "port",
		pid,
		port,
		identity: readPiLensIdentity(raw),
		harness: optionalString(raw.harness),
		sessionId: optionalString(raw.sessionId) ?? optionalString(raw.session_id),
		purpose: optionalString(raw.purpose),
		claimedAt: optionalString(raw.claimedAt) ?? optionalString(raw.createdAt),
	};
}

/** Reads a pi-lens instances file; missing, unreadable, or corrupt means empty. */
export function readPiLensClaims(filePath: string): ExternalClaimEntry[] {
	const parsed = readJsonFile<unknown>(filePath);
	if (!parsed) return [];

	let list: unknown[] = [];
	if (Array.isArray(parsed)) {
		list = parsed;
	} else if (isRecord(parsed)) {
		for (const key of ["instances", "claims", "entries", "sessions"]) {
			if (Array.isArray(parsed[key])) {
				list = parsed[key] as unknown[];
				break;
			}
		}
	}

	const claims: ExternalClaimEntry[] = [];
	for (const [index, entry] of list.entries()) {
		const claim = parsePiLensEntry(entry, index);
		if (claim) claims.push(claim);
	}
	return claims;
}

/**
 * Optional built-in provider. It activates only when the file exists, and a
 * missing, unreadable, or corrupt file degrades to an empty claim list.
 */
export function createPiLensInstanceProvider(
	options: PiLensProviderOptions = {},
): ExternalClaimProvider {
	const filePath = options.filePath ?? getPiLensInstancesPath(options.homeDir);
	return {
		name: PI_LENS_PROVIDER_NAME,
		detect: () => existsSync(filePath),
		readClaims: () => readPiLensClaims(filePath),
	};
}

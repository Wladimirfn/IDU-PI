import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { IDU_HOME } from "./config.js";
import { redactSecretsInText } from "./security-scan.js";
import type { MemoryCandidate } from "./types.js";

/**
 * Verified read-only Engram MCP tool allowlist (`engram mcp --tools=<csv>`).
 * Exposes all read/query/diagnostic tools while omitting every write/mutation/
 * judgment tool at the Engram MCP server boundary itself.
 */
export const ENGRAM_READ_ONLY_TOOLS = [
	"mem_search",
	"mem_context",
	"mem_get_observation",
	"mem_search_prompts",
	"mem_stats",
	"mem_timeline",
	"mem_current_project",
	"mem_list_projects",
	"mem_suggest_topic_key",
	"mem_compare",
	"mem_doctor",
] as const;

export const ENGRAM_READ_ONLY_TOOLS_CSV = ENGRAM_READ_ONLY_TOOLS.join(",");

/**
 * Engram mutation & lifecycle tools blocked for delegated workers by default so
 * only the orchestrator owns persistent memory writes, session lifecycle, and
 * conflict judgment. Together with `ENGRAM_READ_ONLY_TOOLS`, this covers all 27
 * Engram v3.7.2 MCP tools (`11` read-only + `16` write/lifecycle).
 */
export const ENGRAM_WRITE_TOOLS = [
	"mem_save",
	"mem_update",
	"mem_delete",
	"mem_merge_projects",
	"mem_session_start",
	"mem_session_end",
	"mem_session_finalize",
	"mem_session_summary",
	"mem_save_prompt",
	"mem_capture_passive",
	"mem_judge",
	"mem_judge_many",
	"mem_pin",
	"mem_unpin",
	"mem_consolidate",
	"mem_review",
] as const;

export const WORKER_ENGRAM_READONLY_DIRECTIVE =
	"[IDU Memory Policy] Engram is READ-ONLY for workers. Do NOT call mem_save/mem_update/mem_judge. " +
	'If you discover durable findings, append a JSON block `{"memory_candidates":[{"title":"...","type":"discovery|bugfix|decision","content":"..."}]}` for the orchestrator to review.';

/**
 * Comma-separated tool list for Claude Code's `--disallowedTools` flag.
 */
export function buildClaudeDisallowedEngramTools(): string {
	return ENGRAM_WRITE_TOOLS.map((tool) => `mcp__engram__${tool}`).join(",");
}

/**
 * Comma-separated tool list for Pi / Gentle Shell's `--exclude-tools` flag,
 * acting as belt-and-suspenders alongside `--mcp-config`.
 */
export function buildPiExcludedEngramTools(): string {
	const names: string[] = [];
	for (const tool of ENGRAM_WRITE_TOOLS) {
		names.push(tool, `engram_${tool}`, `mcp__engram__${tool}`);
	}
	return names.join(",");
}

export interface PiReadOnlyMcpOptions {
	harness?: string;
	homeDir?: string;
	iduHome?: string;
	sourceMcpPath?: string;
	outputPath?: string;
	engramBin?: string;
}

/**
 * Clones the user's Pi / Gentle Shell `mcp.json` into `~/.idu/runtime/` and
 * rewrites ONLY `mcpServers.engram` to start `engram mcp --tools=<read-only>`.
 * Returns the generated config path, or `null` if no `engram` server is
 * configured (never injects an Engram server the user did not enable).
 */
export function buildPiReadOnlyEngramMcpConfig(options: PiReadOnlyMcpOptions = {}): string | null {
	const harness = (options.harness || "pi").trim().toLowerCase();
	const homeDir = options.homeDir ?? homedir();
	const iduHome = options.iduHome ?? IDU_HOME;

	let sourcePath = options.sourceMcpPath;
	if (!sourcePath) {
		const gentlePath = join(homeDir, ".pi", "gentle-ai", "mcp.json");
		const agentPath = join(homeDir, ".pi", "agent", "mcp.json");
		sourcePath = harness === "gentle-shell" && existsSync(gentlePath) ? gentlePath : agentPath;
	}

	if (!existsSync(sourcePath)) return null;

	let parsed: Record<string, unknown>;
	try {
		const raw = JSON.parse(readFileSync(sourcePath, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		parsed = raw as Record<string, unknown>;
	} catch {
		return null;
	}

	const servers = parsed.mcpServers;
	if (!servers || typeof servers !== "object" || Array.isArray(servers)) return null;
	if (!Object.prototype.hasOwnProperty.call(servers, "engram")) return null;

	const clonedServers = { ...(servers as Record<string, unknown>) };
	clonedServers.engram = {
		command: options.engramBin?.trim() || "engram",
		args: ["mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`],
	};

	const safeHarness = harness.replace(/[^a-z0-9_-]/g, "") || "pi";
	const outputPath = options.outputPath ?? join(iduHome, "runtime", `readonly-engram-${safeHarness}-mcp.json`);
	mkdirSync(dirname(outputPath), { recursive: true });
	const serialized = JSON.stringify({ ...parsed, mcpServers: clonedServers }, null, 2);
	const tmpPath = `${outputPath}.${process.pid}.tmp`;
	try {
		writeFileSync(tmpPath, serialized, "utf8");
		renameSync(tmpPath, outputPath);
	} catch {
		writeFileSync(outputPath, serialized, "utf8");
	}
	return outputPath;
}

/**
 * Checks whether `~/.codex/config.toml` configures `[mcp_servers.engram]`.
 */
export function hasCodexEngramServer(homeDir: string = homedir()): boolean {
	const configPath = join(homeDir, ".codex", "config.toml");
	if (!existsSync(configPath)) return false;
	try {
		const raw = readFileSync(configPath, "utf8");
		return /^\s*\[mcp_servers\.engram\]/m.test(raw);
	} catch {
		return false;
	}
}

/**
 * Returns the Codex `-c` override argument forcing `mcp_servers.engram` to
 * start with Engram's native read-only `--tools` allowlist.
 */
export function buildCodexReadOnlyEngramConfigArg(): string {
	return `mcp_servers.engram.args=["mcp","--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}"]`;
}

/**
 * Detects whether OpenCode's user config (`opencode.jsonc` or `opencode.json`)
 * declares an `engram` MCP server and extracts its configured binary path when
 * available.
 */
export function detectOpenCodeEngramServer(
	homeDir: string = homedir(),
): { configured: boolean; command?: string } {
	const candidates = [
		join(homeDir, ".config", "opencode", "opencode.jsonc"),
		join(homeDir, ".config", "opencode", "opencode.json"),
	];
	for (const filePath of candidates) {
		if (!existsSync(filePath)) continue;
		try {
			const raw = readFileSync(filePath, "utf8");
			const match = raw.match(/"engram"\s*:\s*\{([\s\S]*?)\}/);
			if (!match) continue;
			const body = match[1];
			if (!/"command"\s*:/.test(body)) {
				return { configured: true };
			}
			const cmdMatch = body.match(/"command"\s*:\s*\[\s*"((?:\\.|[^"\\])+)"/);
			if (cmdMatch) {
				try {
					const binary = JSON.parse(`"${cmdMatch[1]}"`) as string;
					return { configured: true, command: binary };
				} catch {
					return { configured: true };
				}
			}
			return { configured: true };
		} catch {
			// continue to next candidate
		}
	}
	return { configured: false };
}

export interface OpenCodeReadOnlyOptions {
	overrideMcp?: boolean;
	engramCommand?: string;
}

/**
 * Merges read-only Engram tool denials (and optional server-level `mcp.engram`
 * `--tools` override) into OpenCode's in-memory `OPENCODE_CONFIG_CONTENT` JSON
 * without touching user config files on disk.
 */
export function mergeOpenCodeReadOnlyEngramConfig(
	existingJson?: string,
	options: OpenCodeReadOnlyOptions = {},
): string {
	let base: Record<string, unknown> = {};
	if (existingJson && existingJson.trim()) {
		try {
			const parsed = JSON.parse(existingJson);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				base = parsed as Record<string, unknown>;
			}
		} catch {
			// Ignore malformed upstream env JSON; still enforce denials safely.
		}
	}
	const existingTools =
		base.tools && typeof base.tools === "object" && !Array.isArray(base.tools)
			? { ...(base.tools as Record<string, unknown>) }
			: {};
	for (const tool of ENGRAM_WRITE_TOOLS) {
		existingTools[`engram_${tool}`] = false;
	}

	const existingMcp =
		base.mcp && typeof base.mcp === "object" && !Array.isArray(base.mcp)
			? { ...(base.mcp as Record<string, unknown>) }
			: undefined;
	const shouldOverrideMcp = Boolean(
		options.overrideMcp || (existingMcp && Object.prototype.hasOwnProperty.call(existingMcp, "engram")),
	);
	const nextMcp = shouldOverrideMcp
		? {
				...(existingMcp ?? {}),
				engram: {
					type: "local",
					command: [
						options.engramCommand?.trim() || "engram",
						"mcp",
						`--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`,
					],
				},
			}
		: existingMcp;

	return JSON.stringify({
		...base,
		tools: existingTools,
		...(nextMcp ? { mcp: nextMcp } : {}),
	});
}

function posixSingleQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Creates a POSIX executable `engram` shim inside `<iduHome>/runtime/readonly-engram-bin/`
 * that delegates to `engram-readonly-shim.js`. Returns the directory to prepend
 * to `PATH`, or `null` on Windows where native harness flags enforce read-only
 * without risking `spawn EINVAL` on `.cmd` shims.
 */
export function ensurePosixReadOnlyEngramShim(
	iduHome: string,
	shimScriptPath: string,
	options: { forcePosix?: boolean; nodePath?: string } = {},
): string | null {
	if (process.platform === "win32" && !options.forcePosix) return null;
	const shimDir = join(iduHome, "runtime", "readonly-engram-bin");
	const shimPath = join(shimDir, "engram");
	const nodePath = options.nodePath ?? process.execPath;
	const script = `#!/bin/sh\nexec ${posixSingleQuote(nodePath)} ${posixSingleQuote(shimScriptPath)} "$@"\n`;
	mkdirSync(shimDir, { recursive: true });
	const needsWrite = !existsSync(shimPath) || readFileSync(shimPath, "utf8") !== script;
	if (needsWrite) {
		writeFileSync(shimPath, script, { encoding: "utf8", mode: 0o755 });
	}
	if (process.platform !== "win32") {
		try {
			chmodSync(shimPath, 0o755);
		} catch {
			// best effort
		}
	}
	return shimDir;
}

function normalizeCandidate(raw: unknown): MemoryCandidate | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	const title = typeof rec.title === "string" ? redactSecretsInText(rec.title.trim()) : "";
	const content = typeof rec.content === "string" ? redactSecretsInText(rec.content.trim()) : "";
	if (!title || !content || title === "..." || content === "...") return null;
	const type = typeof rec.type === "string" && rec.type.trim() ? rec.type.trim() : "discovery";
	if (type.includes("|")) return null;
	const topicKey =
		typeof rec.topic_key === "string" && rec.topic_key.trim()
			? rec.topic_key.trim()
			: typeof rec.topicKey === "string" && rec.topicKey.trim()
				? rec.topicKey.trim()
				: undefined;
	return {
		title: title.slice(0, 140),
		type: type.slice(0, 40),
		content: content.slice(0, 2_000),
		...(topicKey ? { topic_key: topicKey.slice(0, 120) } : {}),
	};
}

/**
 * Extracts structured `memory_candidates` proposals emitted by a worker inside
 * fenced JSON blocks or inline JSON objects so the orchestrator can decide
 * which items to persist into Engram.
 */
export function extractMemoryCandidates(text: string): MemoryCandidate[] {
	if (!text || !text.includes("memory_candidates")) return [];

	const seen = new Set<string>();
	const results: MemoryCandidate[] = [];

	const collectFromParsed = (parsed: unknown): void => {
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const list = (parsed as { memory_candidates?: unknown }).memory_candidates;
		if (!Array.isArray(list)) return;
		for (const item of list) {
			const norm = normalizeCandidate(item);
			if (!norm) continue;
			const key = `${norm.title.toLowerCase()}::${norm.type.toLowerCase()}`;
			if (seen.has(key)) continue;
			seen.add(key);
			results.push(norm);
			if (results.length >= 12) return;
		}
	};

	// 1. Check fenced JSON blocks first
	const fencedRe = /```(?:json)?\s*([\s\S]*?)```/gi;
	let match: RegExpExecArray | null;
	while ((match = fencedRe.exec(text)) !== null) {
		const block = match[1]?.trim() ?? "";
		if (!block.includes("memory_candidates")) continue;
		try {
			collectFromParsed(JSON.parse(block));
		} catch {
			// Ignore non-JSON fenced blocks
		}
	}

	// 2. Fallback: scan balanced JSON object starting around "memory_candidates"
	if (results.length === 0) {
		const idx = text.indexOf('"memory_candidates"');
		if (idx !== -1) {
			const start = text.lastIndexOf("{", idx);
			if (start !== -1) {
				let depth = 0;
				let inStr = false;
				let esc = false;
				for (let i = start; i < text.length; i++) {
					const ch = text[i];
					if (inStr) {
						if (esc) esc = false;
						else if (ch === "\\") esc = true;
						else if (ch === '"') inStr = false;
						continue;
					}
					if (ch === '"') inStr = true;
					else if (ch === "{") depth++;
					else if (ch === "}") {
						depth--;
						if (depth === 0) {
							try {
								collectFromParsed(JSON.parse(text.slice(start, i + 1)));
							} catch {
								// ignore malformed snippet
							}
							break;
						}
					}
				}
			}
		}
	}

	return results;
}

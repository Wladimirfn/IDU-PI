import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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
	"mem_doctor",
] as const;

export const ENGRAM_READ_ONLY_TOOLS_CSV = ENGRAM_READ_ONLY_TOOLS.join(",");

/**
 * Engram mutation & lifecycle tools blocked for delegated workers by default so
 * only the orchestrator owns persistent memory writes, session lifecycle, and
 * conflict judgment. Together with `ENGRAM_READ_ONLY_TOOLS`, this covers all 27
 * Engram v3.7.2 MCP tools (`10` pure read-only + `17` write/mutation/lifecycle).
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
	"mem_compare",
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
 * acting as belt-and-suspenders alongside `--mcp-config` and the OS-level shim.
 */
export function buildPiExcludedEngramTools(): string {
	const names: string[] = [];
	for (const tool of ENGRAM_WRITE_TOOLS) {
		names.push(tool, `engram_${tool}`, `mcp__engram__${tool}`);
	}
	return names.join(",");
}

/**
 * Explicit `--tools` allowlist for read-only Pi / Gentle Shell profiles
 * (`explore-*`, `audit-*`): keeps file/shell mutations (`bash`, `edit`, `write`)
 * and all Engram write tools unavailable while preserving `codegraph_explore`
 * and all 11 read-only Engram tools.
 */
export function buildPiReadOnlyToolsAllowlist(): string {
	const tools: string[] = [
		"read",
		"grep",
		"find",
		"ls",
		"codegraph_explore",
	];
	for (const tool of ENGRAM_READ_ONLY_TOOLS) {
		tools.push(tool, `engram_${tool}`);
	}
	return tools.join(",");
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

function stripJsoncCommentsAndTrailingCommas(input: string): string {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		const next = input[i + 1];
		if (inString) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < input.length && input[i] !== "\n") i++;
			if (i < input.length) out += "\n";
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
			i += 1;
			continue;
		}
		out += ch;
	}
	return out.replace(/,\s*([}\]])/g, "$1");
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
			try {
				const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(raw)) as {
					mcp?: {
						engram?: { command?: unknown };
						servers?: { engram?: { command?: unknown } };
					};
				};
				const entry = parsed?.mcp?.engram ?? parsed?.mcp?.servers?.engram;
				if (entry && typeof entry === "object") {
					const cmd = Array.isArray(entry.command)
						? entry.command[0]
						: typeof entry.command === "string"
							? entry.command
							: undefined;
					return typeof cmd === "string" && cmd.trim()
						? { configured: true, command: cmd.trim() }
						: { configured: true };
				}
				continue;
			} catch {
				// Fall back to regex only if the JSONC file is syntactically malformed.
			}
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
	const existingMcpServers =
		existingMcp?.servers &&
		typeof existingMcp.servers === "object" &&
		!Array.isArray(existingMcp.servers)
			? { ...(existingMcp.servers as Record<string, unknown>) }
			: undefined;
	const shouldOverrideMcp = Boolean(
		options.overrideMcp ||
			(existingMcp && Object.prototype.hasOwnProperty.call(existingMcp, "engram")) ||
			(existingMcpServers && Object.prototype.hasOwnProperty.call(existingMcpServers, "engram")),
	);
	const engramEntry = {
		type: "local",
		command: [
			options.engramCommand?.trim() || "engram",
			"mcp",
			`--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`,
		],
	};
	const nextMcp = shouldOverrideMcp
		? {
				...(existingMcp ?? {}),
				servers: {
					...(existingMcpServers ?? {}),
					engram: engramEntry,
				},
			}
		: existingMcp;
	if (nextMcp && Object.prototype.hasOwnProperty.call(nextMcp, "engram")) {
		delete (nextMcp as Record<string, unknown>).engram;
	}

	return JSON.stringify({
		...base,
		tools: existingTools,
		...(nextMcp ? { mcp: nextMcp } : {}),
	});
}

function posixSingleQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

const WINDOWS_ENGRAM_SHIM_VERSION = `win-pe-v1:${ENGRAM_READ_ONLY_TOOLS_CSV}`;

function buildWindowsEngramShimCsSource(): string {
	return `using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;

internal static class EngramReadOnlyShim {
	private const string ReadOnlyToolsCsv = "${ENGRAM_READ_ONLY_TOOLS_CSV}";
	private static readonly HashSet<string> MutatingCommands = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
		"save", "delete", "import", "init", "migrate-copy"
	};
	private static readonly HashSet<string> MutatingFlags = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
		"--apply", "--fix", "--resolve"
	};

	private static string QuoteArg(string arg) {
		if (arg == null) return "\\"\\"";
		if (arg.Length == 0) return "\\"\\"";
		bool needsQuotes = false;
		for (int i = 0; i < arg.Length; i++) {
			char c = arg[i];
			if (c == ' ' || c == '\\t' || c == '\\n' || c == '\\v' || c == '"') {
				needsQuotes = true;
				break;
			}
		}
		if (!needsQuotes) return arg;
		var sb = new StringBuilder();
		sb.Append('"');
		int backslashes = 0;
		for (int i = 0; i < arg.Length; i++) {
			char c = arg[i];
			if (c == '\\\\') {
				backslashes++;
			} else if (c == '"') {
				sb.Append('\\\\', backslashes * 2 + 1);
				sb.Append('"');
				backslashes = 0;
			} else {
				if (backslashes > 0) {
					sb.Append('\\\\', backslashes);
					backslashes = 0;
				}
				sb.Append(c);
			}
		}
		if (backslashes > 0) sb.Append('\\\\', backslashes * 2);
		sb.Append('"');
		return sb.ToString();
	}

	private static string JoinArgs(List<string> args) {
		var sb = new StringBuilder();
		for (int i = 0; i < args.Count; i++) {
			if (i > 0) sb.Append(' ');
			sb.Append(QuoteArg(args[i]));
		}
		return sb.ToString();
	}

	private static string StripDirFromPath(string pathVal, string dirToStrip) {
		if (string.IsNullOrEmpty(pathVal) || string.IsNullOrEmpty(dirToStrip)) return pathVal ?? "";
		string normTarget = Path.GetFullPath(dirToStrip).TrimEnd('\\\\', '/');
		var kept = new List<string>();
		foreach (string rawSeg in pathVal.Split(';')) {
			string seg = rawSeg.Trim();
			if (seg.Length == 0) continue;
			try {
				string normSeg = Path.GetFullPath(seg).TrimEnd('\\\\', '/');
				if (string.Equals(normSeg, normTarget, StringComparison.OrdinalIgnoreCase)) continue;
			} catch {
				if (string.Equals(seg.TrimEnd('\\\\', '/'), normTarget, StringComparison.OrdinalIgnoreCase)) continue;
			}
			kept.Add(rawSeg);
		}
		return string.Join(";", kept.ToArray());
	}

	private static string FindRealEngram(string cleanedPath) {
		string envReal = Environment.GetEnvironmentVariable("IDU_REAL_ENGRAM_BIN");
		if (!string.IsNullOrEmpty(envReal) && File.Exists(envReal)) return envReal;
		if (!string.IsNullOrEmpty(cleanedPath)) {
			foreach (string rawSeg in cleanedPath.Split(';')) {
				string seg = rawSeg.Trim().Trim('"');
				if (seg.Length == 0) continue;
				string candidate = Path.Combine(seg, "engram.exe");
				if (File.Exists(candidate)) return candidate;
			}
		}
		return !string.IsNullOrEmpty(envReal) ? envReal : "engram.exe";
	}

	public static int Main(string[] args) {
		bool enforce = string.Equals(Environment.GetEnvironmentVariable("IDU_WORKER"), "true", StringComparison.Ordinal)
			&& string.Equals(Environment.GetEnvironmentVariable("IDU_WORKER_ENGRAM_WRITE"), "false", StringComparison.Ordinal);

		var finalArgs = new List<string>(args);
		if (enforce) {
			int firstIdx = -1;
			for (int i = 0; i < args.Length; i++) {
				if (!args[i].StartsWith("-", StringComparison.Ordinal)) {
					firstIdx = i;
					break;
				}
			}
			if (firstIdx >= 0) {
				string cmd = args[firstIdx].Trim();
				if (string.Equals(cmd, "mcp", StringComparison.OrdinalIgnoreCase)) {
					finalArgs = new List<string>();
					for (int i = 0; i < args.Length; i++) {
						string tok = args[i];
						if (string.Equals(tok, "--tools", StringComparison.OrdinalIgnoreCase)) {
							i++;
							continue;
						}
						if (tok.StartsWith("--tools=", StringComparison.OrdinalIgnoreCase)) {
							continue;
						}
						finalArgs.Add(tok);
					}
					finalArgs.Add("--tools=" + ReadOnlyToolsCsv);
				} else {
					bool blocked = MutatingCommands.Contains(cmd);
					if (!blocked && string.Equals(cmd, "projects", StringComparison.OrdinalIgnoreCase)
						&& firstIdx + 1 < args.Length
						&& string.Equals(args[firstIdx + 1].Trim(), "merge", StringComparison.OrdinalIgnoreCase)) {
						blocked = true;
					}
					if (!blocked && (string.Equals(cmd, "conflicts", StringComparison.OrdinalIgnoreCase)
						|| string.Equals(cmd, "doctor", StringComparison.OrdinalIgnoreCase))) {
						for (int i = 0; i < args.Length; i++) {
							if (MutatingFlags.Contains(args[i])) {
								blocked = true;
								break;
							}
						}
					}
					if (blocked) {
						Console.Error.WriteLine("[idu-pi] Engram is READ-ONLY for idu-pi workers (IDU_WORKER_ENGRAM_WRITE=false). Blocked mutating command \\"engram " + cmd + "\\". Return memory_candidates for the orchestrator to review.");
						return 2;
					}
				}
			}
		}

		string shimDir = Environment.GetEnvironmentVariable("IDU_ENGRAM_SHIM_DIR");
		if (string.IsNullOrEmpty(shimDir)) {
			try { shimDir = Path.GetDirectoryName(typeof(EngramReadOnlyShim).Assembly.Location); } catch {}
		}
		string cleanedPath = StripDirFromPath(Environment.GetEnvironmentVariable("PATH"), shimDir);
		string realBin = FindRealEngram(cleanedPath);

		var psi = new ProcessStartInfo {
			FileName = realBin,
			Arguments = JoinArgs(finalArgs),
			UseShellExecute = false
		};
		psi.EnvironmentVariables["PATH"] = cleanedPath;
		string engramBin = psi.EnvironmentVariables["ENGRAM_BIN"];
		if (!string.IsNullOrEmpty(engramBin) && !string.IsNullOrEmpty(shimDir)) {
			try {
				if (Path.GetFullPath(engramBin).StartsWith(Path.GetFullPath(shimDir), StringComparison.OrdinalIgnoreCase)) {
					psi.EnvironmentVariables["ENGRAM_BIN"] = realBin;
				}
			} catch {}
		}

		try {
			using (var proc = Process.Start(psi)) {
				if (proc == null) return 127;
				proc.WaitForExit();
				return proc.ExitCode;
			}
		} catch (Exception ex) {
			Console.Error.WriteLine("[idu-pi] Failed to launch real engram binary \\"" + realBin + "\\": " + ex.Message);
			return 127;
		}
	}
}
`;
}

/**
 * Compiles and caches a native Windows PE `engram.exe` shim inside
 * `<iduHome>/runtime/readonly-engram-bin/` using the built-in .NET Framework
 * `csc.exe` compiler. Unlike `.cmd` wrappers, a native `.exe` works with
 * `spawn(..., { shell: false })`, Rust `Command::new("engram")`, Go, Node,
 * `cmdc`, `agy`, `mcode`, `codex`, `pi`, and shell subcommands alike.
 */
export function ensureWindowsReadOnlyEngramShim(
	iduHome: string,
	options: { cscPath?: string } = {},
): string | null {
	if (process.platform !== "win32") return null;
	const shimDir = join(iduHome, "runtime", "readonly-engram-bin");
	const exePath = join(shimDir, "engram.exe");
	const versionPath = join(shimDir, "engram.exe.version");
	if (existsSync(exePath) && existsSync(versionPath)) {
		try {
			if (readFileSync(versionPath, "utf8").trim() === WINDOWS_ENGRAM_SHIM_VERSION) {
				return shimDir;
			}
		} catch {
			// recompile below
		}
	}

	const cscCandidates = [
		options.cscPath,
		join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
		join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
	].filter((p): p is string => Boolean(p && existsSync(p)));
	if (cscCandidates.length === 0) return null;

	mkdirSync(shimDir, { recursive: true });
	const stamp = `${process.pid}-${Date.now()}`;
	const csPath = join(shimDir, `engram-shim-${stamp}.cs`);
	const tmpExePath = join(shimDir, `engram-${stamp}.exe`);
	try {
		writeFileSync(csPath, buildWindowsEngramShimCsSource(), "utf8");
		execFileSync(
			cscCandidates[0],
			["/nologo", "/optimize+", "/target:exe", `/out:${tmpExePath}`, csPath],
			{ stdio: "ignore", windowsHide: true, timeout: 15_000 },
		);
		if (!existsSync(tmpExePath)) return null;
		try {
			renameSync(tmpExePath, exePath);
		} catch {
			// Another worker may have already installed or locked `engram.exe`.
			if (!existsSync(exePath)) return null;
		}
		try {
			writeFileSync(versionPath, `${WINDOWS_ENGRAM_SHIM_VERSION}\n`, "utf8");
		} catch {
			// best effort
		}
		return shimDir;
	} catch {
		return existsSync(exePath) ? shimDir : null;
	} finally {
		for (const tmp of [csPath, tmpExePath]) {
			try {
				if (existsSync(tmp)) unlinkSync(tmp);
			} catch {
				// best effort
			}
		}
	}
}

/**
 * Creates a POSIX executable `engram` shim inside `<iduHome>/runtime/readonly-engram-bin/`
 * that delegates to `engram-readonly-shim.js`.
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

/**
 * Ensures the platform-appropriate native read-only `engram` shim exists:
 * - Windows (`win32`): native PE `engram.exe` compiled via built-in `csc.exe`
 * - POSIX (Linux/macOS): executable `#!/bin/sh` `engram` invoking `engram-readonly-shim.js`
 */
export function ensureReadOnlyEngramShim(
	iduHome: string,
	shimScriptPath: string,
): { shimDir: string; shimBin: string } | null {
	if (process.platform === "win32") {
		const shimDir = ensureWindowsReadOnlyEngramShim(iduHome);
		return shimDir ? { shimDir, shimBin: join(shimDir, "engram.exe") } : null;
	}
	if (!existsSync(shimScriptPath)) return null;
	const shimDir = ensurePosixReadOnlyEngramShim(iduHome, shimScriptPath);
	return shimDir ? { shimDir, shimBin: join(shimDir, "engram") } : null;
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

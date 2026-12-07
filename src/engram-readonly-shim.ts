#!/usr/bin/env node
import { spawn } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ENGRAM_READ_ONLY_TOOLS_CSV } from "./worker-memory.js";

export interface EngramShimDecision {
	blocked: boolean;
	reason?: string;
	args: string[];
}

const MUTATING_CLI_COMMANDS = new Set([
	"save",
	"delete",
	"import",
	"init",
	"migrate-copy",
]);

const MUTATING_FLAGS = new Set(["--apply", "--fix", "--resolve"]);

/**
 * Rewrites `engram` CLI invocations when running inside a read-only idu-pi worker:
 * - `engram mcp [...]` is forced to `--tools=<10 read-only tools>`
 * - mutating CLI subcommands (`save`, `delete`, `import`, `init`, `migrate-copy`,
 *   `projects merge`, `conflicts/doctor --apply`) are blocked with a clear error
 * - read-only CLI commands (`search`, `context`, `stats`, `timeline`, `doctor`,
 *   `projects list`, `ps`, `--help`, `--version`) pass through unchanged.
 */
export function rewriteEngramArgsForReadOnly(args: readonly string[]): EngramShimDecision {
	const raw = [...args];
	const firstIdx = raw.findIndex((arg) => !arg.startsWith("-"));
	if (firstIdx === -1) {
		return { blocked: false, args: raw };
	}

	const cmd = raw[firstIdx].trim().toLowerCase();
	if (cmd === "mcp") {
		const filtered: string[] = [];
		for (let i = 0; i < raw.length; i++) {
			const token = raw[i];
			if (token === "--tools") {
				i += 1; // skip value
				continue;
			}
			if (token.startsWith("--tools=")) {
				continue;
			}
			filtered.push(token);
		}
		filtered.push(`--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`);
		return { blocked: false, args: filtered };
	}

	const blockedReason =
		`Engram is READ-ONLY for idu-pi workers (IDU_WORKER_ENGRAM_WRITE=false). ` +
		`Blocked mutating command "engram ${raw.slice(firstIdx, firstIdx + 2).join(" ")}". ` +
		`Return memory_candidates in your output for the orchestrator to review and persist.`;

	if (MUTATING_CLI_COMMANDS.has(cmd)) {
		return { blocked: true, reason: blockedReason, args: raw };
	}

	const subcmd = raw[firstIdx + 1]?.trim().toLowerCase();
	if (cmd === "projects" && subcmd === "merge") {
		return { blocked: true, reason: blockedReason, args: raw };
	}

	if ((cmd === "conflicts" || cmd === "doctor") && raw.some((t) => MUTATING_FLAGS.has(t))) {
		return { blocked: true, reason: blockedReason, args: raw };
	}

	return { blocked: false, args: raw };
}

/**
 * Removes `dirToStrip` from a PATH string so the shim never recurses into itself.
 */
export function stripDirFromPath(
	pathEnv: string | undefined,
	dirToStrip: string | undefined,
	pathDelimiter: string = delimiter,
): string {
	if (!pathEnv) return "";
	if (!dirToStrip) return pathEnv;
	const target = resolve(dirToStrip);
	return pathEnv
		.split(pathDelimiter)
		.filter((segment) => {
			if (!segment) return false;
			try {
				return resolve(segment) !== target;
			} catch {
				return segment !== dirToStrip;
			}
		})
		.join(pathDelimiter);
}

function runShimMain(): void {
	const rawArgs = process.argv.slice(2);
	const enforceReadOnly =
		process.env.IDU_WORKER === "true" && process.env.IDU_WORKER_ENGRAM_WRITE === "false";

	const decision = enforceReadOnly
		? rewriteEngramArgsForReadOnly(rawArgs)
		: { blocked: false, args: rawArgs };

	if (decision.blocked) {
		process.stderr.write(`[idu-pi] ${decision.reason}\n`);
		process.exit(2);
	}

	const realBin = process.env.IDU_REAL_ENGRAM_BIN?.trim() || "engram";
	const childEnv: NodeJS.ProcessEnv = { ...process.env };
	const shimDir = process.env.IDU_ENGRAM_SHIM_DIR?.trim();
	if (shimDir) {
		childEnv.PATH = stripDirFromPath(childEnv.PATH, shimDir);
	}
	if (childEnv.ENGRAM_BIN && shimDir && resolve(childEnv.ENGRAM_BIN).startsWith(resolve(shimDir))) {
		childEnv.ENGRAM_BIN = realBin;
	}

	const child = spawn(realBin, decision.args, {
		stdio: "inherit",
		env: childEnv,
		shell: false,
	});
	child.on("error", (err) => {
		process.stderr.write(`[idu-pi] Failed to launch real engram binary "${realBin}": ${err.message}\n`);
		process.exit(127);
	});
	child.on("exit", (code, signal) => {
		if (typeof code === "number") {
			process.exit(code);
		}
		if (signal) {
			process.kill(process.pid, signal);
		}
		process.exit(1);
	});
}

const isMainModule =
	Boolean(process.argv[1]) &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
	runShimMain();
}

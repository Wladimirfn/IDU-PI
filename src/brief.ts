import { safeGitEnv } from "./git-safe.js";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { WORKER_ENGRAM_READONLY_DIRECTIVE } from "./worker-memory.js";

export type BriefRole = "explore" | "work" | "audit" | "arch" | "eco";

export const BRIEF_ROLES: readonly BriefRole[] = ["explore", "work", "audit", "arch", "eco"];

const ROLE_DEFAULTS: Record<BriefRole, { profile: string; readOnly: boolean; label: string }> = {
	explore: { profile: "explore-1", readOnly: true, label: "Read-only exploration" },
	work: { profile: "work-1", readOnly: false, label: "Scoped workspace implementation" },
	audit: { profile: "audit-1", readOnly: true, label: "Independent adversarial audit" },
	arch: { profile: "arch-1", readOnly: true, label: "Architecture & blast-radius review" },
	eco: { profile: "eco-1", readOnly: true, label: "Read-only machine/ecosystem analysis" },
};

export interface BuildWorkerBriefOptions {
	task: string;
	role?: BriefRole;
	cwd?: string;
	oddPath?: string;
	autoOdd?: boolean;
	files?: readonly string[];
	tests?: string;
	forbid?: readonly string[];
	allowEngramWrite?: boolean;
	/** Pre-inject bounded host-side git metadata (`git log -n 5` + referenced commit stats) at $0. Defaults to true for read-only roles. */
	includeGitContext?: boolean;
}

export interface BuiltWorkerBrief {
	prompt: string;
	role: BriefRole;
	suggestedProfile: string;
	readOnly: boolean;
	allowEngramWrite: boolean;
	oddPath: string | null;
	charCount: number;
}

/**
 * Locates the most recently modified task document under `<cwd>/odd/tasks/`.
 */
export function findLatestOddTask(cwd: string = process.cwd()): string | null {
	const dir = join(cwd, "odd", "tasks");
	if (!existsSync(dir)) return null;
	let best: { path: string; mtimeMs: number } | null = null;
	try {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".md")) continue;
			const full = join(dir, name);
			try {
				const st = statSync(full);
				if (!st.isFile()) continue;
				if (!best || st.mtimeMs > best.mtimeMs) {
					best = { path: full, mtimeMs: st.mtimeMs };
				}
			} catch {
				// ignore unreadable file
			}
		}
	} catch {
		return null;
	}
	return best ? relative(cwd, best.path).replace(/\\/g, "/") : null;
}

const COMMIT_REF_RE = /\b([0-9a-f]{7,40})\b/gi;

function runBoundedGit(cwd: string, args: string[], timeoutMs = 1500): string | null {
	try {
		const out = execFileSync("git", args, {
			cwd,
			env: safeGitEnv(cwd),
			encoding: "utf8",
			timeout: timeoutMs,
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		});
		return out.trim() || null;
	} catch {
		return null;
	}
}

function extractCompactHunkHeaders(diffText: string, maxLines = 40): string[] {
	const out: string[] = [];
	for (const line of diffText.split(/\r?\n/)) {
		if (line.startsWith("+++ b/")) {
			out.push(`  ${line.slice(6)}:`);
		} else if (line.startsWith("@@ ")) {
			out.push(`    ${line}`);
		}
		if (out.length >= maxLines) break;
	}
	return out;
}

/**
 * Collects compact, read-only git metadata on the host ($0 tokens, zero shell
 * granted to workers) so shell-less read-only workers (`pi`, `gentle-shell`)
 * never burn hundreds of thousands of tokens manually reading `.git/logs/HEAD`
 * or paginating 3,000-line files blindly.
 */
export function collectBoundedGitContext(
	cwd: string,
	task: string,
	opts?: { maxChars?: number },
): string | null {
	const maxChars = Math.max(400, opts?.maxChars ?? 3200);
	const branch = runBoundedGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
	if (!branch) return null;

	const logLines = runBoundedGit(cwd, ["log", "-n", "5", "--oneline", "--no-color"]);
	const sections: string[] = [`Git Context (host-provided, read-only):`, `- Branch: ${branch}`];
	if (logLines) {
		sections.push(`- Recent commits:\n${logLines.split(/\r?\n/).map((l) => `  ${l}`).join("\n")}`);
	}

	const candidateRefs = Array.from(
		new Set(Array.from(task.matchAll(COMMIT_REF_RE)).map((m) => m[1])),
	).slice(0, 4);

	let attachedCommits = 0;
	for (const ref of candidateRefs) {
		if (attachedCommits >= 2) break;
		const objType = runBoundedGit(cwd, ["cat-file", "-t", ref]);
		if (objType !== "commit") continue;
		const statOut = runBoundedGit(cwd, ["show", "--no-textconv", "--no-ext-diff", "--stat", "--no-color", "--format=medium", ref]);
		if (!statOut) continue;
		const clippedStat = statOut.split(/\r?\n/).slice(0, 24).join("\n");
		sections.push(`- Commit ${ref} (--stat):\n${clippedStat}`);

		// Include compact hunk line headers (`@@ -a,b +c,d @@`) without diff body
		// so read-only workers can jump directly to changed line windows.
		const unifiedOut = runBoundedGit(cwd, ["show", "--no-textconv", "--no-ext-diff", "--unified=0", "--no-color", "--format=", ref]);
		if (unifiedOut) {
			const hunks = extractCompactHunkHeaders(unifiedOut, 40);
			if (hunks.length > 0) {
				sections.push(
					`- Commit ${ref} changed line ranges (jump directly to these windows instead of reading whole files):\n${hunks.join("\n")}`,
				);
			}
		}
		attachedCommits += 1;
	}

	const combined = sections.join("\n");
	return combined.length > maxChars ? `${combined.slice(0, maxChars - 24)}\n... (git context clipped)` : combined;
}

/**
 * Generates a compact, privacy-hardened worker brief ready to pass directly to
 * `idu_delegate`, eliminating repetitive manual boilerplate across orchestrator turns.
 */
export function buildWorkerBrief(options: BuildWorkerBriefOptions): BuiltWorkerBrief {
	const role: BriefRole = options.role ?? "work";
	const spec = ROLE_DEFAULTS[role];
	const cwd = options.cwd ?? process.cwd();
	const allowEngramWrite = options.allowEngramWrite === true;
	const oddPath =
		options.oddPath?.trim() || (options.autoOdd ? findLatestOddTask(cwd) : null) || null;
	const files = (options.files ?? []).map((f) => f.trim()).filter(Boolean);
	const extraForbids = (options.forbid ?? []).map((f) => f.trim()).filter(Boolean);
	const shouldIncludeGit = options.includeGitContext ?? spec.readOnly;
	const gitContext = shouldIncludeGit ? collectBoundedGitContext(cwd, options.task) : null;

	const lines: string[] = [
		`Role: ${spec.label} (${spec.profile}).`,
		`Task: ${options.task.trim()}`,
	];

	if (oddPath) {
		lines.push(`ODD Task Doc: ${oddPath} (read for context; do not overwrite orchestrator tracking unless asked).`);
	}
	if (gitContext) {
		lines.push(gitContext);
	}
	if (files.length > 0) {
		lines.push(`Allowed Scope: ${files.join(", ")}`);
	}
	if (options.tests?.trim()) {
		lines.push(`Required Verification: ${options.tests.trim()}`);
	}

	const guardrails: string[] = [
		spec.readOnly
			? "Read-only: do NOT edit files, run mutating commands, or commit."
			: "Stay strictly within Allowed Scope; do NOT touch unrelated files or add Co-Authored-By.",
		"Privacy: never print secrets, API keys, tokens, or raw credential/config file contents.",
		...extraForbids,
	];

	lines.push("Guardrails:");
	for (const g of guardrails) {
		lines.push(`- ${g}`);
	}

	if (!allowEngramWrite) {
		lines.push(WORKER_ENGRAM_READONLY_DIRECTIVE);
	}

	lines.push("Deliverable: report root cause/findings, exact files changed (if any), and real command/test output.");

	const prompt = lines.join("\n");
	return {
		prompt,
		role,
		suggestedProfile: spec.profile,
		readOnly: spec.readOnly,
		allowEngramWrite,
		oddPath,
		charCount: prompt.length,
	};
}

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

	const lines: string[] = [
		`Role: ${spec.label} (${spec.profile}).`,
		`Task: ${options.task.trim()}`,
	];

	if (oddPath) {
		lines.push(`ODD Task Doc: ${oddPath} (read for context; do not overwrite orchestrator tracking unless asked).`);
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

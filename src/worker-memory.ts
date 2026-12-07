import { redactSecretsInText } from "./security-scan.js";
import type { MemoryCandidate } from "./types.js";

/**
 * Engram mutation tools blocked for delegated workers by default so only the
 * orchestrator owns persistent memory writes and conflict judgment.
 * Read tools (`mem_search`, `mem_context`, `mem_get_observation`, etc.) remain
 * available to workers.
 */
export const ENGRAM_WRITE_TOOLS = [
	"mem_save",
	"mem_update",
	"mem_session_summary",
	"mem_session_end",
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
 * Merges read-only Engram tool denials into OpenCode's in-memory
 * `OPENCODE_CONFIG_CONTENT` JSON without touching user config files on disk.
 */
export function mergeOpenCodeReadOnlyEngramConfig(existingJson?: string): string {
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
	return JSON.stringify({
		...base,
		tools: existingTools,
	});
}

function normalizeCandidate(raw: unknown): MemoryCandidate | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	const title = typeof rec.title === "string" ? redactSecretsInText(rec.title.trim()) : "";
	const content = typeof rec.content === "string" ? redactSecretsInText(rec.content.trim()) : "";
	if (!title || !content) return null;
	const type = typeof rec.type === "string" && rec.type.trim() ? rec.type.trim() : "discovery";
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

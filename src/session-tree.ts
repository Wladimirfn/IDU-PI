import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ensureIduDirectories, IDU_SESSIONS_DIR } from "./config.js";
import { higherTier, isDataTier } from "./data-tiers.js";
import { aliasToUuid } from "./session-ids.js";
import type { DataTier, SessionTreeEntry } from "./types.js";

const SESSION_TREE_PATH = join(IDU_SESSIONS_DIR, "tree.json");
const SESSION_TREE_LOG_PATH = join(IDU_SESSIONS_DIR, "tree.jsonl");

/**
 * The session tree is a log of upserts, not a document.
 *
 * It used to be one JSON object rewritten in full by every finished run. Two
 * runs finishing at the same time (which `idu_delegate_parallel` produces on
 * purpose) read the same tree, both wrote, and one session vanished. And a
 * reader that caught the file mid-rewrite got unparseable JSON, was handed an
 * empty object, and then wrote that object back over everything.
 *
 * An append has neither failure. Every run appends one line; a line that does
 * not parse costs one run's record, never the file.
 */
export function loadSessionTree(): Record<string, SessionTreeEntry> {
	ensureIduDirectories();
	migrateSessionTreeJson();

	if (!existsSync(SESSION_TREE_LOG_PATH)) return {};
	const out: Record<string, SessionTreeEntry> = {};
	let raw: string;
	try {
		raw = readFileSync(SESSION_TREE_LOG_PATH, "utf8");
	} catch {
		return {};
	}
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const record = JSON.parse(trimmed) as { key?: unknown; entry?: unknown };
			if (typeof record?.key !== "string" || !record.entry || typeof record.entry !== "object") continue;
			out[record.key] = record.entry as SessionTreeEntry;
		} catch {
			/* one torn line costs one run's record, not the tree */
		}
	}
	return out;
}

/**
 * The highest data tier any run of these sessions had.
 *
 * Looks past the tree's `folder::id` key on purpose: the same conversation can
 * be resumed from another folder or by its native id. It also reads the run
 * records, because the tree only learns about a run when it finishes, so an
 * active or crashed run would otherwise look like it had no tier.
 */
export function findSessionTier(tree: Record<string, SessionTreeEntry>, sessionIds: Array<string | undefined>): DataTier | undefined {
	const given = sessionIds.map((id) => id?.trim()).filter((id): id is string => Boolean(id));
	if (given.length === 0) return undefined;
	const ids = new Set(given.flatMap((id) => [id, aliasToUuid(id)]));
	let tier: DataTier | undefined;
	const consider = (run: { sessionId?: string; nativeSessionId?: string; tier?: unknown }): void => {
		if (!isDataTier(run.tier)) return;
		if (ids.has(run.sessionId ?? "") || ids.has(run.nativeSessionId ?? "")) tier = higherTier(tier, run.tier);
	};
	for (const entry of Object.values(tree)) consider(entry);
	for (const file of readdirSync(IDU_SESSIONS_DIR)) {
		if (!file.endsWith(".json")) continue;
		try {
			const raw = readFileSync(join(IDU_SESSIONS_DIR, file), "utf8");
			if (raw.includes('"tier"')) consider(JSON.parse(raw));
		} catch {
			/* a torn or vanished record belongs to one run, not to this lookup */
		}
	}
	return tier;
}

/**
 * Records one session entry by appending it. The caller must not load, mutate
 * and save: that shape is what loses entries when two writers overlap, and
 * verifying after the write does not help because the loser already returned.
 */
export function upsertSessionTreeEntry(key: string, entry: SessionTreeEntry): void {
	ensureIduDirectories();
	migrateSessionTreeJson();
	appendFileSync(SESSION_TREE_LOG_PATH, `${JSON.stringify({ key, entry })}\n`, "utf8");
}

/**
 * Brings a `tree.json` written by the previous format over, once. The old file
 * is renamed rather than deleted, and an unreadable one is left untouched.
 */
function migrateSessionTreeJson(): void {
	if (!existsSync(SESSION_TREE_PATH)) return;
	if (existsSync(SESSION_TREE_LOG_PATH) && readFileSyncSafe(SESSION_TREE_LOG_PATH) !== "") return;

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(SESSION_TREE_PATH, "utf8"));
	} catch {
		// Torn legacy file. Leaving it in place keeps it recoverable by hand;
		// writing an empty log over it would destroy it.
		return;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

	const payload = Object.entries(parsed as Record<string, SessionTreeEntry>)
		.map(([key, entry]) => `${JSON.stringify({ key, entry })}\n`)
		.join("");
	if (payload) appendFileSync(SESSION_TREE_LOG_PATH, payload, "utf8");
	try {
		renameSync(SESSION_TREE_PATH, `${SESSION_TREE_PATH}.migrated-${randomUUID().slice(0, 8)}`);
	} catch {
		/* migration already succeeded; leaving the old file is the safe outcome */
	}
}

function readFileSyncSafe(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

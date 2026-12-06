import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";

import { getIduHome } from "../config-defaults.js";
import { errorCode } from "../errors.js";
import type {
	EcosystemClaimKind,
	EcosystemClaimRecord,
	EcosystemSessionRecord,
	ProcessIdentity,
} from "./types.js";

export type {
	EcosystemClaimKind,
	EcosystemClaimRecord,
	EcosystemSessionRecord,
} from "./types.js";

/**
 * Machine-wide ecosystem registry.
 *
 * Same failure model as `session-tree.ts` and `decision-ledger.ts`: the two
 * files are append-only JSONL logs, never documents. Every writer appends one
 * complete line, so two processes finishing at the same instant cannot read
 * the same state, both write, and lose one entry. A torn trailing line costs
 * exactly one record, because replay skips the line that does not parse.
 *
 * Replay is last-wins per key: `heartbeatSession` and `endSession` append an
 * updated copy of the same session record instead of rewriting the log.
 */

export const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
/** Ended sessions and released claims older than this are removed by compaction. */
export const DEFAULT_REGISTRY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const COMPACTION_LOCK_TIMEOUT_MS = 2 * 60 * 1000;

export interface RegistryOptions {
	/** Isolated home for tests; defaults to the live `getIduHome()` on every call. */
	iduHome?: string;
	now?: () => number;
}

export function getRegistryDir(options: RegistryOptions = {}): string {
	return join(options.iduHome ?? getIduHome(), "ecosystem");
}

export function getSessionsLogPath(options: RegistryOptions = {}): string {
	return join(getRegistryDir(options), "sessions.jsonl");
}

export function getClaimsLogPath(options: RegistryOptions = {}): string {
	return join(getRegistryDir(options), "claims.jsonl");
}

function resolveNow(options: RegistryOptions): number {
	return (options.now ?? Date.now)();
}

function isoNow(options: RegistryOptions): string {
	return new Date(resolveNow(options)).toISOString();
}

function currentOsUser(): string {
	try {
		return userInfo().username || "unknown";
	} catch {
		return process.env.USERNAME || process.env.USER || "unknown";
	}
}

function ensureRegistryDir(options: RegistryOptions): string {
	const dir = getRegistryDir(options);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function isSessionRecord(value: unknown): value is EcosystemSessionRecord {
	if (!value || typeof value !== "object") return false;
	const record = value as Partial<EcosystemSessionRecord>;
	return (
		typeof record.sessionId === "string" &&
		typeof record.startedAt === "string" &&
		typeof record.lastHeartbeatAt === "string"
	);
}

function isClaimRecord(value: unknown): value is EcosystemClaimRecord {
	if (!value || typeof value !== "object") return false;
	const record = value as Partial<EcosystemClaimRecord>;
	return (
		typeof record.claimId === "string" &&
		typeof record.sessionId === "string" &&
		typeof record.kind === "string" &&
		typeof record.purpose === "string" &&
		typeof record.createdAt === "string"
	);
}

function readLog<T>(
	path: string,
	isValid: (value: unknown) => value is T,
	keyOf: (record: T) => string,
): Map<string, T> {
	const records = new Map<string, T>();
	if (!existsSync(path)) return records;
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return records;
	}
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isValid(parsed)) records.set(keyOf(parsed), parsed);
		} catch {
			/* one torn line costs one record, never the log */
		}
	}
	return records;
}

export interface RegistryState {
	sessions: Map<string, EcosystemSessionRecord>;
	claims: Map<string, EcosystemClaimRecord>;
}

export function loadRegistryState(options: RegistryOptions = {}): RegistryState {
	return {
		sessions: readLog(getSessionsLogPath(options), isSessionRecord, (record) => record.sessionId),
		claims: readLog(getClaimsLogPath(options), isClaimRecord, (record) => record.claimId),
	};
}

function appendRecord(path: string, record: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
}

export interface RegisterSessionInput {
	sessionId: string;
	harness?: string;
	model?: string;
	projectPath?: string;
	parentSessionId?: string;
	osUser?: string;
	rootIdentity?: ProcessIdentity;
	ttlMs?: number;
}

/**
 * Registers a session (or refreshes it). `startedAt` is only set by the first
 * caller to observe the session; a re-registration keeps the original start.
 */
export function registerSession(
	input: RegisterSessionInput,
	options: RegistryOptions = {},
): EcosystemSessionRecord {
	ensureRegistryDir(options);
	const heartbeatAt = isoNow(options);
	const existing = loadRegistryState(options).sessions.get(input.sessionId);
	const record: EcosystemSessionRecord = {
		sessionId: input.sessionId,
		harness: input.harness?.trim() || "unknown",
		model: input.model,
		projectPath: input.projectPath ?? process.cwd(),
		parentSessionId: input.parentSessionId ?? existing?.parentSessionId,
		osUser: input.osUser ?? currentOsUser(),
		rootIdentity: input.rootIdentity ?? existing?.rootIdentity,
		startedAt: existing?.startedAt ?? heartbeatAt,
		lastHeartbeatAt: heartbeatAt,
		ttlMs: input.ttlMs ?? existing?.ttlMs ?? DEFAULT_SESSION_TTL_MS,
	};
	appendRecord(getSessionsLogPath(options), record);
	return record;
}

export function heartbeatSession(
	sessionId: string,
	options: RegistryOptions = {},
): EcosystemSessionRecord | null {
	ensureRegistryDir(options);
	const existing = loadRegistryState(options).sessions.get(sessionId);
	if (!existing) return null;
	const record: EcosystemSessionRecord = {
		...existing,
		lastHeartbeatAt: isoNow(options),
	};
	appendRecord(getSessionsLogPath(options), record);
	return record;
}

export function endSession(
	sessionId: string,
	options: RegistryOptions = {},
): EcosystemSessionRecord | null {
	ensureRegistryDir(options);
	const existing = loadRegistryState(options).sessions.get(sessionId);
	if (!existing) return null;
	if (existing.endedAt) return existing;
	const record: EcosystemSessionRecord = {
		...existing,
		endedAt: isoNow(options),
	};
	appendRecord(getSessionsLogPath(options), record);
	return record;
}

export interface AddClaimInput {
	sessionId: string;
	kind: EcosystemClaimKind;
	purpose: string;
	identity?: ProcessIdentity;
	port?: number;
	path?: string;
	regenerable?: boolean;
	stopHint?: string;
	ttlMs?: number;
}

export function addClaim(
	input: AddClaimInput,
	options: RegistryOptions = {},
): EcosystemClaimRecord {
	ensureRegistryDir(options);
	const record: EcosystemClaimRecord = {
		claimId: randomUUID(),
		sessionId: input.sessionId,
		kind: input.kind,
		identity: input.identity,
		port: input.port,
		path: input.path,
		purpose: input.purpose,
		regenerable: input.regenerable,
		stopHint: input.stopHint,
		createdAt: isoNow(options),
		ttlMs: input.ttlMs ?? DEFAULT_CLAIM_TTL_MS,
	};
	appendRecord(getClaimsLogPath(options), record);
	return record;
}

export type ReleaseClaimResult =
	| { ok: true; claim: EcosystemClaimRecord }
	| { ok: false; reason: "not_found" | "not_owner" | "already_released" };

export function releaseClaim(
	claimId: string,
	sessionId: string,
	options: RegistryOptions = {},
): ReleaseClaimResult {
	ensureRegistryDir(options);
	const claim = loadRegistryState(options).claims.get(claimId);
	if (!claim) return { ok: false, reason: "not_found" };
	// Ownership is checked before the released flag: session B must never learn
	// it can mutate session A's record, even one that is already released.
	if (claim.sessionId !== sessionId) return { ok: false, reason: "not_owner" };
	if (claim.releasedAt) return { ok: false, reason: "already_released" };
	const released: EcosystemClaimRecord = {
		...claim,
		releasedAt: isoNow(options),
	};
	appendRecord(getClaimsLogPath(options), released);
	return { ok: true, claim: released };
}

/** Releases every still-open claim owned by the session and returns how many. */
export function releaseAllSessionClaims(
	sessionId: string,
	options: RegistryOptions = {},
): number {
	ensureRegistryDir(options);
	const state = loadRegistryState(options);
	const releasedAt = isoNow(options);
	let released = 0;
	for (const claim of state.claims.values()) {
		if (claim.sessionId !== sessionId || claim.releasedAt) continue;
		appendRecord(getClaimsLogPath(options), { ...claim, releasedAt });
		released += 1;
	}
	return released;
}

export interface CompactRegistryOptions extends RegistryOptions {
	retentionMs?: number;
}

export interface CompactRegistryResult {
	compacted: boolean;
	droppedSessions: number;
	droppedClaims: number;
	totalSessions: number;
	totalClaims: number;
	reason?: "locked";
}

interface CompactionLock {
	release: () => void;
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM means the process exists but belongs to another user.
		return errorCode(err) === "EPERM";
	}
}

function reclaimCompactionLock(lockPath: string): boolean {
	const quarantine = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
	try {
		renameSync(lockPath, quarantine);
	} catch {
		return false;
	}
	try {
		unlinkSync(quarantine);
	} catch {
		/* best effort: a leftover quarantine file is inert */
	}
	return true;
}

function acquireCompactionLock(dir: string): CompactionLock | null {
	const lockPath = join(dir, "compact.lock");
	const token = randomUUID();
	const body = JSON.stringify({ pid: process.pid, time: new Date().toISOString(), token });
	const tryWrite = (): boolean => {
		try {
			const fd = openSync(lockPath, "wx");
			writeFileSync(fd, body, "utf8");
			closeSync(fd);
			return true;
		} catch (err) {
			if (errorCode(err) === "EEXIST") return false;
			throw err;
		}
	};

	if (!tryWrite()) {
		let stale = true;
		try {
			const data = JSON.parse(readFileSync(lockPath, "utf8")) as {
				pid?: unknown;
				time?: unknown;
			};
			const pid = typeof data.pid === "number" ? data.pid : 0;
			const time = typeof data.time === "string" ? Date.parse(data.time) : NaN;
			// A lock held by a live process is respected; a lock left by a dead
			// process, or one old enough to be abandoned, is reclaimed.
			stale =
				!isProcessAlive(pid) ||
				!Number.isFinite(time) ||
				Date.now() - time > COMPACTION_LOCK_TIMEOUT_MS;
		} catch {
			stale = true;
		}
		if (!stale) return null;
		if (!reclaimCompactionLock(lockPath) || !tryWrite()) return null;
	}

	return {
		release: () => {
			try {
				const data = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: unknown };
				if (data.token === token) unlinkSync(lockPath);
			} catch {
				/* already released or replaced by a reclaimer */
			}
		},
	};
}

function serializeLog(records: Array<Record<string, unknown>>): string {
	return records.length === 0 ? "" : `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function readTextSafe(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

function writeTextAtomic(path: string, payload: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmpPath = `${path}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
	writeFileSync(tmpPath, payload, "utf8");
	let retries = 5;
	while (retries > 0) {
		try {
			renameSync(tmpPath, path);
			return;
		} catch (err) {
			retries -= 1;
			if (retries === 0) {
				// Last resort, mirroring writeJsonAtomic: losing the compaction
				// result is less harmful than leaving the temp file behind.
				writeFileSync(path, payload, "utf8");
				try {
					unlinkSync(tmpPath);
				} catch {
					/* orphaned temp file */
				}
				return;
			}
			if (errorCode(err) !== "EPERM" && errorCode(err) !== "EACCES" && errorCode(err) !== "EBUSY") {
				throw err;
			}
		}
	}
}

/**
 * Rewrites one append-only log with the records that survive `shouldDrop`.
 *
 * Appenders do not take the compaction lock, so the first snapshot may race
 * an append. Before committing the rename the log is read again; when it grew
 * or changed, the filter is applied to the newer bytes instead. That closes
 * the realistic window without making every heartbeat take a lock.
 */
function compactLog<T>(
	path: string,
	parse: (value: unknown) => T | null,
	keyOf: (record: T) => string,
	shouldDrop: (record: T) => boolean,
): { dropped: number; kept: number } {
	if (!existsSync(path)) return { dropped: 0, kept: 0 };
	let raw = readTextSafe(path);
	let dropped = 0;
	let keptCount = 0;

	for (let attempt = 0; attempt < 2; attempt++) {
		// Replay first, then filter. The log holds historical snapshots of the
		// same key (an add followed by a heartbeat or release); filtering line
		// by line would let an older active snapshot keep a released entry alive.
		const replay = new Map<string, T>();
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let value: unknown;
			try {
				value = JSON.parse(trimmed);
			} catch {
				// Torn trailing line: compaction is allowed to discard it. It was
				// never readable as an entry in the first place.
				continue;
			}
			const record = parse(value);
			if (record) replay.set(keyOf(record), record);
		}
		const kept = new Map<string, T>();
		dropped = 0;
		for (const record of replay.values()) {
			if (shouldDrop(record)) {
				dropped += 1;
				continue;
			}
			kept.set(keyOf(record), record);
		}
		keptCount = kept.size;
		const payload = serializeLog([...kept.values()] as Array<Record<string, unknown>>);

		const latestRaw = readTextSafe(path);
		if (latestRaw === raw) {
			// The write itself is a temp file plus an atomic rename with the
			// same Windows retry policy as writeJsonAtomic.
			writeTextAtomic(path, payload);
			return { dropped, kept: keptCount };
		}
		// A writer appended during compaction. Recompute from the newer bytes
		// so a heartbeat or a fresh claim is never swallowed by the rewrite.
		raw = latestRaw;
	}

	// Still changing after two passes: compact the latest snapshot we saw.
	const replay = new Map<string, T>();
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let value: unknown;
		try {
			value = JSON.parse(trimmed);
		} catch {
			continue;
		}
		const record = parse(value);
		if (record) replay.set(keyOf(record), record);
	}
	const kept = new Map<string, T>();
	dropped = 0;
	for (const record of replay.values()) {
		if (shouldDrop(record)) {
			dropped += 1;
			continue;
		}
		kept.set(keyOf(record), record);
	}
	writeTextAtomic(path, serializeLog([...kept.values()] as Array<Record<string, unknown>>));
	return { dropped, kept: kept.size };
}

/**
 * Drops ended sessions and released claims older than the retention window.
 * Active sessions and unreleased claims are never dropped, regardless of age.
 * Election is one `wx` lock; the rewrite is temp-file plus rename.
 */
export function compactRegistry(
	options: CompactRegistryOptions = {},
): CompactRegistryResult {
	const dir = ensureRegistryDir(options);
	const lock = acquireCompactionLock(dir);
	if (!lock) {
		const state = loadRegistryState(options);
		return {
			compacted: false,
			droppedSessions: 0,
			droppedClaims: 0,
			totalSessions: state.sessions.size,
			totalClaims: state.claims.size,
			reason: "locked",
		};
	}

	try {
		const nowMs = resolveNow(options);
		const retentionMs = options.retentionMs ?? DEFAULT_REGISTRY_RETENTION_MS;

		const sessions = compactLog<EcosystemSessionRecord>(
			getSessionsLogPath(options),
			(value) => (isSessionRecord(value) ? value : null),
			(record) => record.sessionId,
			(record) => {
				if (!record.endedAt) return false;
				const endedMs = Date.parse(record.endedAt);
				return Number.isFinite(endedMs) && nowMs - endedMs > retentionMs;
			},
		);
		const claims = compactLog<EcosystemClaimRecord>(
			getClaimsLogPath(options),
			(value) => (isClaimRecord(value) ? value : null),
			(record) => record.claimId,
			(record) => {
				if (!record.releasedAt) return false;
				const releasedMs = Date.parse(record.releasedAt);
				return Number.isFinite(releasedMs) && nowMs - releasedMs > retentionMs;
			},
		);

		return {
			compacted: true,
			droppedSessions: sessions.dropped,
			droppedClaims: claims.dropped,
			totalSessions: sessions.kept,
			totalClaims: claims.kept,
		};
	} finally {
		lock.release();
	}
}

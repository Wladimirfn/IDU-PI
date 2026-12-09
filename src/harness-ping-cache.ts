/**
 * Cached evidence of whether a harness can actually run a model.
 *
 * The static compatibility rules in fleets.ts guess from config files, and a
 * guess goes stale: a gateway that serves a model the local config never
 * declared was reported INCOMPATIBLE even though a real call worked. A ping is
 * one real turn; its result is kept here so the TUI, `fleet set-agent` and the
 * optimizer can read it without spending another call.
 *
 * This module only reads and writes the cache. It imports nothing from
 * fleets.ts so fleets.ts can consult it without a cycle.
 */
import { join } from "node:path";
import { getIduHome } from "./config-defaults.js";
import { readJsonFile, writeJsonAtomic } from "./json-file.js";
import { canonicalHarnessName } from "./session-policy.js";
import type { StructuredErrorClass } from "./types.js";

/** A passing ping is good for a day: the route rarely breaks on its own. */
export const PING_OK_TTL_MS = 24 * 60 * 60 * 1000;
/** A failing ping heals fast, so a transient network error does not stick. */
export const PING_FAIL_TTL_MS = 15 * 60 * 1000;

export interface PingCacheEntry {
	ok: boolean;
	reason?: string;
	errorClass?: StructuredErrorClass;
	checkedAt: string;
	durationMs: number;
}

interface PingCacheFile {
	version: 1;
	entries: Record<string, PingCacheEntry>;
}

export interface PingCacheOptions {
	iduHome?: string;
	now?: number;
}

/** The part of a parsed model spec the cache needs; matches ParsedModelSpec. */
export interface PingModelRef {
	provider: string | null;
	modelId: string;
}

export function pingCachePath(iduHome: string = getIduHome()): string {
	return join(iduHome, "cache", "harness-pings.json");
}

export function pingCacheKey(harness: string, spec: PingModelRef): string {
	const model = spec.provider ? `${spec.provider}/${spec.modelId}` : spec.modelId;
	return `${canonicalHarnessName(harness.trim().toLowerCase())}|${model.toLowerCase()}`;
}

function isEntry(value: unknown): value is PingCacheEntry {
	if (!value || typeof value !== "object") return false;
	const e = value as Partial<PingCacheEntry>;
	return typeof e.ok === "boolean" && typeof e.checkedAt === "string" && Number.isFinite(Date.parse(e.checkedAt));
}

function readCacheFile(iduHome?: string): PingCacheFile {
	let raw: PingCacheFile | null = null;
	try {
		raw = readJsonFile<PingCacheFile>(pingCachePath(iduHome));
	} catch {
		raw = null;
	}
	if (raw?.version !== 1 || !raw.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)) {
		return { version: 1, entries: {} };
	}
	const entries: Record<string, PingCacheEntry> = {};
	for (const [key, value] of Object.entries(raw.entries)) {
		if (isEntry(value)) entries[key] = value;
	}
	return { version: 1, entries };
}

/** The fresh entry for this harness and model, or null when there is none. */
export function readPingEvidence(
	harness: string,
	spec: PingModelRef,
	options: PingCacheOptions = {},
): PingCacheEntry | null {
	const entry = readCacheFile(options.iduHome).entries[pingCacheKey(harness, spec)];
	if (!entry) return null;
	const age = (options.now ?? Date.now()) - Date.parse(entry.checkedAt);
	const ttl = entry.ok ? PING_OK_TTL_MS : PING_FAIL_TTL_MS;
	if (!Number.isFinite(age) || age < 0 || age >= ttl) return null;
	return entry;
}

/** Stores a ping result. A cache that cannot be written never fails the caller. */
export function recordPingResult(
	harness: string,
	spec: PingModelRef,
	result: Omit<PingCacheEntry, "checkedAt">,
	options: PingCacheOptions = {},
): PingCacheEntry {
	const entry: PingCacheEntry = {
		ok: result.ok,
		...(result.reason ? { reason: result.reason } : {}),
		...(result.errorClass ? { errorClass: result.errorClass } : {}),
		checkedAt: new Date(options.now ?? Date.now()).toISOString(),
		durationMs: result.durationMs,
	};
	try {
		const file = readCacheFile(options.iduHome);
		file.entries[pingCacheKey(harness, spec)] = entry;
		writeJsonAtomic(pingCachePath(options.iduHome), file);
	} catch {
		// The ping result is still returned; only the reuse is lost.
	}
	return entry;
}

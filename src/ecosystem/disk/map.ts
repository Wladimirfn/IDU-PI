import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename } from "node:path";

import { getHardwareProfile } from "../probe.js";
import type { HardwareProfile, SupportedPlatform } from "../types.js";
import { isPathExcluded, loadDiskExclusions, type DiskExclusionEntry } from "./exclusions.js";
import { openDiskIndex } from "./index.js";
import { renderFloorplanHtml } from "./map-template.js";
import {
	processDiskDecisions,
	type DiskDecisionAction,
	type DiskDecisionRequest,
	type DiskMapNodeRef,
	type ProcessDiskDecisionsResult,
} from "./plan.js";
import {
	findExactDuplicates,
	queryColdCandidates,
	queryDuplicatedKnownFolders,
	queryLargestDirectories,
	queryStaleGitRepos,
	queryToolCaches,
} from "./query.js";

/**
 * S9 — Ephemeral RAM-only Floorplan Disk Map server.
 *
 * Security & zero-residue invariants:
 * - Binds exclusively to `127.0.0.1:0` (OS-assigned random loopback port).
 * - Never writes any `.html` file to `%TEMP%`, `~/.idu/`, or the workspace.
 * - `GET /?t=<bootToken>` authenticates with a timing-safe random token and
 *   serves the compiled HTML + compact JSON payload (`<= 50` nodes) with a
 *   fresh single-use `actionToken` (CSRF) and strict CSP.
 * - `POST /decide` verifies `Host`, `Origin`/`Sec-Fetch-Site`, body size cap
 *   (`256 KiB`), and single-use `X-Idu-Action-Token`, processes decisions via
 *   `exclusions.json` + 2-phase `DiskActionPlan`, and immediately calls
 *   `server.close()`.
 * - Auto-shuts down after `idleTimeoutMs` (default 3 min) so no server or port
 *   ever stays leaked.
 */

export type DiskMapFocus = "ambiguous" | "all" | "duplicates" | "cold" | "caches";

export const DISK_MAP_FOCUSES: readonly DiskMapFocus[] = [
	"ambiguous",
	"all",
	"duplicates",
	"cold",
	"caches",
];

export const DISK_MAP_DEFAULT_IDLE_MS = 3 * 60 * 1000;
export const DISK_MAP_MAX_NODES = 50;
const MAX_DECIDE_BODY_BYTES = 256 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FloorplanNode extends DiskMapNodeRef {
	ageDays: number;
	ageBand: "active" | "aging" | "cold";
	onPrimaryOs: boolean;
	isAggregate?: boolean;
}

export interface DiskMapPayload {
	schemaVersion: 1;
	generatedAt: string;
	focus: DiskMapFocus;
	coldVaultMount: string | null;
	primaryOsVolId: string | null;
	totalBytes: number;
	totalMatchedNodes: number;
	excludedCount: number;
	nodes: FloorplanNode[];
}

export interface BuildDiskMapPayloadOptions {
	iduHome?: string;
	dbPath?: string;
	focus?: DiskMapFocus;
	nodeIds?: readonly string[];
	coldDays?: number;
	maxNodes?: number;
	includeDuplicates?: boolean;
	hardware?: HardwareProfile | null;
	exclusions?: DiskExclusionEntry[];
	platform?: SupportedPlatform;
	now?: () => number;
}

export interface StartDiskMapServerOptions extends BuildDiskMapPayloadOptions {
	payload?: DiskMapPayload;
	idleTimeoutMs?: number;
	openBrowser?: boolean;
	/** Call `server.unref()` so an MCP/TUI host process can exit cleanly. */
	unref?: boolean;
	source?: "floorplan-ui" | "cli" | "mcp";
	/** Injectable browser opener for tests. */
	openUrlFn?: (url: string) => Promise<boolean>;
	/** Optional callback invoked right when `POST /decide` succeeds. */
	onDecide?: (result: ProcessDiskDecisionsResult) => void;
}

export interface RunningDiskMapServer {
	url: string;
	port: number;
	bootToken: string;
	expiresAt: string;
	payload: DiskMapPayload;
	/** Resolves once `POST /decide` completes, idle timeout fires, or `close()` is called. */
	done: Promise<{
		reason: "decided" | "timeout" | "closed";
		result?: ProcessDiskDecisionsResult;
	}>;
	close: () => Promise<void>;
	browserOpened: boolean;
}

function makeNodeId(category: string, targetPath: string): string {
	return `node-${createHash("sha256").update(`${category}:${targetPath}`).digest("hex").slice(0, 12)}`;
}

function computeAgeBand(ageDays: number): "active" | "aging" | "cold" {
	if (ageDays < 30) return "active";
	if (ageDays <= 180) return "aging";
	return "cold";
}

function daysSince(mtimeMs: number, nowMs: number): number {
	if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return 0;
	return Math.max(0, Math.floor((nowMs - mtimeMs) / DAY_MS));
}

function safeTokenEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

/**
 * Queries `storage_index.db` (metadata-only) and produces a compact JSON
 * payload (`<= maxNodes`) focused on ambiguous disk items, filtering out any
 * Tier-1 exclusions from `~/.idu/ecosystem/exclusions.json`.
 */
export async function buildDiskMapPayload(
	options: BuildDiskMapPayloadOptions = {},
): Promise<DiskMapPayload> {
	const nowMs = (options.now ?? Date.now)();
	const platform = options.platform ?? (process.platform as SupportedPlatform);
	const focus: DiskMapFocus = options.focus ?? "ambiguous";
	const coldDays = options.coldDays ?? 180;
	const maxNodes = Math.max(5, Math.min(DISK_MAP_MAX_NODES, options.maxNodes ?? DISK_MAP_MAX_NODES));

	let hardware = options.hardware ?? null;
	if (hardware === null && options.hardware === undefined) {
		try {
			hardware = await getHardwareProfile({ iduHome: options.iduHome });
		} catch {
			hardware = null;
		}
	}

	const primaryOsVolId = hardware?.volumeRoles.primaryOs ?? null;
	const coldVaultId = hardware?.volumeRoles.coldVault ?? null;
	const coldVaultMount =
		coldVaultId && hardware
			? (hardware.volumes.find((v) => v.id === coldVaultId)?.mount ?? null)
			: null;

	const exclusions =
		options.exclusions ?? loadDiskExclusions({ iduHome: options.iduHome, platform });

	const handle = openDiskIndex({ iduHome: options.iduHome, dbPath: options.dbPath });
	const rawNodes: FloorplanNode[] = [];
	const seenPaths = new Set<string>();
	let excludedCount = 0;

	const pushNode = (node: FloorplanNode): void => {
		if (isPathExcluded(node.path, exclusions, platform)) {
			excludedCount += 1;
			return;
		}
		const key = `${node.category}:${node.path.toLowerCase()}`;
		if (seenPaths.has(key)) return;
		seenPaths.add(key);
		rawNodes.push(node);
	};

	try {
		const db = handle.db;
		const sumDirSize = (dirPath: string): { sizeBytes: number; mtimeMs: number } => {
			try {
				const sepWin = `${dirPath.replace(/[\\/]+$/, "")}\\`;
				const sepPosix = `${dirPath.replace(/[\\/]+$/, "")}/`;
				const row = db
					.prepare(
						`SELECT COALESCE(SUM(size_bytes), 0) AS total, COALESCE(MAX(mtime_ms), 0) AS max_mtime
						 FROM entries
						 WHERE entry_type = 'file' AND (path = ? OR path LIKE ? OR path LIKE ?)`,
					)
					.get(dirPath, `${sepWin}%`, `${sepPosix}%`) as
					| { total?: number; max_mtime?: number }
					| undefined;
				return {
					sizeBytes: Math.max(1, Number(row?.total ?? 0)),
					mtimeMs: Number(row?.max_mtime ?? 0),
				};
			} catch {
				return { sizeBytes: 1, mtimeMs: 0 };
			}
		};

		const wantDuplicates = focus === "ambiguous" || focus === "all" || focus === "duplicates";
		const wantCold = focus === "ambiguous" || focus === "all" || focus === "cold";
		const wantCaches = focus === "ambiguous" || focus === "all" || focus === "caches";
		const wantHeavy = focus === "all";

		if (wantDuplicates) {
			const knownGroups = queryDuplicatedKnownFolders(db);
			for (const group of knownGroups) {
				const activeCopies = group.copies.filter(
					(c) => !isPathExcluded(c.path, exclusions, platform),
				);
				if (activeCopies.length < 2) continue;
				const enriched = activeCopies.map((c) => {
					const stats = sumDirSize(c.path);
					return { ...c, sizeBytes: stats.sizeBytes, mtimeMs: stats.mtimeMs };
				});
				const sorted = [...enriched].sort((a, b) => b.sizeBytes - a.sizeBytes);
				const primary = sorted[0]!;
				for (let i = 0; i < sorted.length; i++) {
					const folder = sorted[i]!;
					const ageDays = daysSince(folder.mtimeMs, nowMs);
					pushNode({
						id: makeNodeId("duplicated-folder", folder.path),
						label: `${group.kind} (${basename(folder.path) || folder.path})`,
						path: folder.path,
						volId: folder.volId,
						sizeBytes: folder.sizeBytes,
						mtimeMs: folder.mtimeMs,
						ageDays,
						ageBand: computeAgeBand(ageDays),
						category: "duplicated-folder",
						copyCount: sorted.length,
						onPrimaryOs: primaryOsVolId !== null && folder.volId === primaryOsVolId,
						keepPath: i === 0 ? undefined : primary.path,
						duplicatePaths: i === 0 ? undefined : [folder.path],
						isDirectory: true,
					});
				}
			}

			if (options.includeDuplicates || focus === "duplicates") {
				const exact = await findExactDuplicates(db, {
					minBytes: 1,
					iduHome: options.iduHome,
					dbPath: options.dbPath,
				});
				for (const grp of exact.duplicateGroups) {
					const keep = grp.files[0];
					const dupes = grp.files.slice(1);
					if (!keep || dupes.length === 0) continue;
					const firstDupe = dupes[0]!;
					pushNode({
						id: makeNodeId("duplicate-group", `${grp.hash}:${firstDupe.path}`),
						label: `${basename(firstDupe.path)} (${grp.files.length} copies)`,
						path: firstDupe.path,
						volId: firstDupe.volId,
						sizeBytes: grp.wastedBytes || grp.sizeBytes * dupes.length,
						mtimeMs: nowMs,
						ageDays: 0,
						ageBand: "aging",
						category: "duplicate-group",
						copyCount: grp.files.length,
						onPrimaryOs: primaryOsVolId !== null && firstDupe.volId === primaryOsVolId,
						keepPath: keep.path,
						duplicatePaths: dupes.map((d) => d.path),
						sha256: grp.hash,
						isDirectory: false,
					});
				}
			}
		}

		if (wantCold) {
			const stale = await queryStaleGitRepos(db, { staleDays: 90, nowMs });
			for (const repo of stale.repos) {
				const mtimeMs = repo.headMtimeMs ?? 0;
				const ageDays = repo.headAgeDays ?? daysSince(mtimeMs, nowMs);
				const repoStats = sumDirSize(repo.repoPath);
				pushNode({
					id: makeNodeId("cold-repo", repo.repoPath),
					label: `${basename(repo.repoPath) || repo.repoPath} (git)`,
					path: repo.repoPath,
					volId: repo.volId ?? "unknown",
					sizeBytes: repoStats.sizeBytes,
					mtimeMs,
					ageDays,
					ageBand: computeAgeBand(ageDays),
					category: "cold-repo",
					copyCount: 1,
					onPrimaryOs: primaryOsVolId !== null && repo.volId === primaryOsVolId,
					isDirectory: true,
				});
			}

			const cold = queryColdCandidates(db, { olderThanDays: coldDays, minBytes: 1, nowMs });
			for (const cand of cold.candidates) {
				const ageDays = cand.ageDays ?? daysSince(cand.mtimeMs, nowMs);
				pushNode({
					id: makeNodeId("cold-dir", cand.path),
					label: basename(cand.path) || cand.path,
					path: cand.path,
					volId: cand.volId,
					sizeBytes: cand.sizeBytes,
					mtimeMs: cand.mtimeMs,
					ageDays,
					ageBand: computeAgeBand(ageDays),
					category: "cold-dir",
					copyCount: 1,
					onPrimaryOs: primaryOsVolId !== null && cand.volId === primaryOsVolId,
					isDirectory: false,
				});
			}
		}

		if (wantCaches) {
			const caches = queryToolCaches(db);
			for (const cache of caches) {
				pushNode({
					id: makeNodeId("tool-cache", cache.rootPath),
					label: `${cache.tool} cache`,
					path: cache.rootPath,
					volId: cache.volId,
					sizeBytes: Math.max(1, cache.sizeBytes),
					mtimeMs: nowMs,
					ageDays: 0,
					ageBand: "active",
					category: "tool-cache",
					copyCount: 1,
					onPrimaryOs: primaryOsVolId !== null && cache.volId === primaryOsVolId,
					hardlinkSensitive: cache.cacheKind === "hardlink-sensitive",
					isDirectory: true,
				});
			}
		}

		if (wantHeavy || rawNodes.length === 0) {
			const heavy = queryLargestDirectories(db, { limit: maxNodes * 4, minBytes: 1 });
			// Deduplicate overlapping ancestor/descendant directories so a parent
			// and its nested children are never both plotted as sibling treemap
			// blocks (which would double-count bytes). If one child accounts for
			// >= 90% of a wrapper directory, skip the wrapper to surface the real payload.
			const normDir = (p: string) =>
				p
					.replace(/\\/g, "/")
					.replace(/\/+$/, "")
					.toLowerCase();
			const isChildOf = (child: string, parent: string) =>
				child !== parent && child.startsWith(`${parent}/`);
			const nonOverlapping: typeof heavy.directories = [];
			const sortedHeavy = heavy.directories.map((d) => ({ dir: d, norm: normDir(d.path) }));
			for (const entry of sortedHeavy) {
				// Skip single-child wrapper directories (>= 90% of size inside one direct/nested child)
				const dominantChild = sortedHeavy.find(
					(other) =>
						isChildOf(other.norm, entry.norm) &&
						other.dir.sizeBytes >= entry.dir.sizeBytes * 0.9,
				);
				if (dominantChild) continue;
				// Skip if an already-kept ancestor or descendant overlaps this path
				const overlaps = nonOverlapping.some((kept) => {
					const kn = normDir(kept.path);
					return kn === entry.norm || isChildOf(entry.norm, kn) || isChildOf(kn, entry.norm);
				});
				if (overlaps) continue;
				nonOverlapping.push(entry.dir);
				if (nonOverlapping.length >= maxNodes) break;
			}
			for (const dir of nonOverlapping) {
				pushNode({
					id: makeNodeId("heavy-dir", dir.path),
					label: basename(dir.path) || dir.path,
					path: dir.path,
					volId: dir.volId,
					sizeBytes: dir.sizeBytes,
					mtimeMs: nowMs,
					ageDays: 0,
					ageBand: "active",
					category: "heavy-dir",
					copyCount: 1,
					onPrimaryOs: primaryOsVolId !== null && dir.volId === primaryOsVolId,
					isDirectory: true,
				});
			}
		}
	} finally {
		handle.close();
	}

	let filtered = rawNodes;
	if (options.nodeIds && options.nodeIds.length > 0) {
		const wanted = new Set(options.nodeIds.map((id) => id.trim()).filter(Boolean));
		filtered = rawNodes.filter((n) => wanted.has(n.id));
	}

	filtered.sort((a, b) => b.sizeBytes - a.sizeBytes || a.id.localeCompare(b.id));
	const totalMatchedNodes = filtered.length;

	let nodes = filtered;
	if (filtered.length > maxNodes) {
		const head = filtered.slice(0, maxNodes - 1);
		const tail = filtered.slice(maxNodes - 1);
		const tailBytes = tail.reduce((acc, n) => acc + n.sizeBytes, 0);
		nodes = [
			...head,
			{
				id: "node-others-aggregate",
				label: `Otros (${tail.length} items)`,
				path: `${tail.length} smaller items collapsed`,
				volId: "mixed",
				sizeBytes: tailBytes,
				mtimeMs: nowMs,
				ageDays: 0,
				ageBand: "aging",
				category: "heavy-dir",
				copyCount: 1,
				onPrimaryOs: false,
				isAggregate: true,
			},
		];
	}

	const totalBytes = nodes.reduce((acc, n) => acc + n.sizeBytes, 0);

	return {
		schemaVersion: 1,
		generatedAt: new Date(nowMs).toISOString(),
		focus,
		coldVaultMount,
		primaryOsVolId,
		totalBytes,
		totalMatchedNodes,
		excludedCount,
		nodes,
	};
}

/**
 * Opens a localhost URL in the user's default browser without invoking a shell
 * command string interpolation. Best-effort: returns `false` on headless hosts.
 */
export function openBrowserUrl(
	url: string,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	return new Promise((resolve) => {
		let cmd: string;
		let args: string[];
		if (platform === "win32") {
			cmd = "cmd.exe";
			args = ["/c", "start", "", url];
		} else if (platform === "darwin") {
			cmd = "open";
			args = [url];
		} else {
			cmd = "xdg-open";
			args = [url];
		}
		execFile(cmd, args, { windowsHide: true, timeout: 5_000 }, (err) => {
			resolve(!err);
		});
	});
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > MAX_DECIDE_BODY_BYTES) {
				reject(new Error("BODY_TOO_LARGE"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const text = Buffer.concat(chunks).toString("utf8");
				resolve(JSON.parse(text));
			} catch {
				reject(new Error("INVALID_JSON"));
			}
		});
		req.on("error", reject);
	});
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	res.end(text);
}

/**
 * Starts the ephemeral RAM-only loopback HTTP server serving the Floorplan UI.
 */
export async function startDiskMapServer(
	options: StartDiskMapServerOptions = {},
): Promise<RunningDiskMapServer> {
	const payload = options.payload ?? (await buildDiskMapPayload(options));
	const idleTimeoutMs = Math.max(
		1_000,
		Math.min(10 * 60 * 1000, options.idleTimeoutMs ?? DISK_MAP_DEFAULT_IDLE_MS),
	);
	const bootToken = randomBytes(24).toString("hex");
	const actionToken = randomBytes(24).toString("hex");
	const html = renderFloorplanHtml({
		payloadJson: JSON.stringify(payload),
		actionToken,
		idleTimeoutSec: Math.round(idleTimeoutMs / 1000),
	});

	let decided = false;
	let closed = false;
	let idleTimer: NodeJS.Timeout | null = null;
	let resolveDone!: (value: {
		reason: "decided" | "timeout" | "closed";
		result?: ProcessDiskDecisionsResult;
	}) => void;
	const done = new Promise<{
		reason: "decided" | "timeout" | "closed";
		result?: ProcessDiskDecisionsResult;
	}>((resolve) => {
		resolveDone = resolve;
	});

	let boundPort = 0;

	const server: Server = createServer(async (req, res) => {
		const expectedHost = `127.0.0.1:${boundPort}`;
		const hostHeader = (req.headers.host ?? "").toLowerCase();
		if (hostHeader !== expectedHost) {
			sendJson(res, 403, { error: "Forbidden host header." });
			return;
		}

		const parsedUrl = new URL(req.url ?? "/", `http://${expectedHost}`);

		if (req.method === "GET" && parsedUrl.pathname === "/") {
			const supplied = parsedUrl.searchParams.get("t") ?? "";
			if (!supplied || !safeTokenEquals(supplied, bootToken)) {
				sendJson(res, 403, { error: "Invalid or missing boot token." });
				return;
			}
			resetIdleTimer();
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer",
				"Content-Security-Policy":
					"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
			});
			res.end(html);
			return;
		}

		if (req.method === "POST" && parsedUrl.pathname === "/decide") {
			const origin = req.headers.origin;
			if (origin && origin !== `http://${expectedHost}`) {
				sendJson(res, 403, { error: "Cross-origin request rejected." });
				return;
			}
			const secFetchSite = req.headers["sec-fetch-site"];
			if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
				sendJson(res, 403, { error: "Cross-site fetch rejected." });
				return;
			}
			const suppliedAction = String(req.headers["x-idu-action-token"] ?? "");
			if (!suppliedAction || !safeTokenEquals(suppliedAction, actionToken)) {
				sendJson(res, 403, { error: "Invalid action token." });
				return;
			}
			if (decided) {
				sendJson(res, 409, { error: "Decisions already submitted for this session." });
				return;
			}

			let body: unknown;
			try {
				body = await readJsonBody(req);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				sendJson(res, msg === "BODY_TOO_LARGE" ? 413 : 400, { error: msg });
				return;
			}

			const rawList =
				body && typeof body === "object" && Array.isArray((body as { decisions?: unknown }).decisions)
					? (body as { decisions: unknown[] }).decisions
					: null;
			if (!rawList) {
				sendJson(res, 400, { error: "Expected { decisions: [...] }." });
				return;
			}

			const validActions = new Set<DiskDecisionAction>([
				"keep",
				"clean_duplicate",
				"move_cold",
				"mark_cloud",
			]);
			const decisions: DiskDecisionRequest[] = [];
			for (const entry of rawList) {
				if (!entry || typeof entry !== "object") continue;
				const rec = entry as Record<string, unknown>;
				const nodeId = typeof rec.nodeId === "string" ? rec.nodeId : "";
				const action = typeof rec.action === "string" ? (rec.action as DiskDecisionAction) : null;
				if (!nodeId || !action || !validActions.has(action)) continue;
				decisions.push({
					nodeId,
					action,
					reason: typeof rec.reason === "string" ? rec.reason : undefined,
				});
			}

			decided = true;
			const result = processDiskDecisions({
				decisions,
				nodes: payload.nodes.filter((n) => !n.isAggregate),
				coldVaultMount: payload.coldVaultMount,
				iduHome: options.iduHome,
				platform: options.platform,
				now: options.now,
				source: options.source ?? "floorplan-ui",
			});
			options.onDecide?.(result);
			sendJson(res, 200, result);
			// Release port immediately after response finishes flushing.
			res.on("finish", () => {
				void shutdown("decided", result);
			});
			return;
		}

		sendJson(res, 404, { error: "Not found." });
	});

	const shutdown = (
		reason: "decided" | "timeout" | "closed",
		result?: ProcessDiskDecisionsResult,
	): Promise<void> => {
		if (closed) return Promise.resolve();
		closed = true;
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = null;
		}
		return new Promise((resolve) => {
			server.close(() => {
				resolveDone({ reason, result });
				resolve();
			});
			// Force-drop keep-alive sockets so shutdown is instant.
			server.closeAllConnections?.();
		});
	};

	const resetIdleTimer = (): void => {
		if (idleTimer) clearTimeout(idleTimer);
		idleTimer = setTimeout(() => {
			void shutdown("timeout");
		}, idleTimeoutMs);
		if (options.unref) idleTimer.unref?.();
	};

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});

	const addr = server.address();
	boundPort = typeof addr === "object" && addr ? addr.port : 0;
	if (options.unref) server.unref();
	resetIdleTimer();

	const url = `http://127.0.0.1:${boundPort}/?t=${bootToken}`;
	const expiresAt = new Date((options.now ?? Date.now)() + idleTimeoutMs).toISOString();

	let browserOpened = false;
	if (options.openBrowser === true) {
		const opener = options.openUrlFn ?? ((u: string) => openBrowserUrl(u));
		browserOpened = await opener(url);
	}

	return {
		url,
		port: boundPort,
		bootToken,
		expiresAt,
		payload,
		done,
		close: () => shutdown("closed"),
		browserOpened,
	};
}

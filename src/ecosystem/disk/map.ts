import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename } from "node:path";

import { getHardwareProfile } from "../probe.js";
import type { HardwareProfile, SupportedPlatform, VolumeInfo } from "../types.js";
import { isPathExcluded, loadDiskExclusions, type DiskExclusionEntry } from "./exclusions.js";
import { getScanStates, openDiskIndex } from "./index.js";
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
import {
	getDefaultSystemSkipDirs,
	isVolumeRootPath,
	scanSection,
	type ScanProgress,
	type ScanResult,
} from "./scan.js";

/**
 * S9 — Ephemeral RAM-only Floorplan Disk Map server.
 *
 * Security & zero-residue invariants:
 * - Binds exclusively to `127.0.0.1:0` (OS-assigned random loopback port).
 * - Never writes any `.html` file to `%TEMP%`, `~/.idu/`, or the workspace.
 * - `GET /?t=<bootToken>` authenticates with a timing-safe random token and
 *   serves the compiled HTML + compact JSON payload (`<= 30` nodes per level)
 *   with a fresh single-use `actionToken` (CSRF) and strict CSP.
 * - `GET /children?path=<dir>` authenticates with `X-Idu-Action-Token` + `Host`
 *   to support instant hierarchical drill-down with automatic single-child
 *   chain collapse from `storage_index.db`.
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
export const DISK_MAP_MAX_NODES = 30;
const MAX_DECIDE_BODY_BYTES = 256 * 1024;
const MAX_CHAIN_COLLAPSE_HOPS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

export type ContentKind =
	| "sdk-toolchain"
	| "tool-cache"
	| "installer-archive"
	| "duplicate"
	| "git-repo"
	| "folder"
	| "file";

export interface FloorplanNode extends DiskMapNodeRef {
	ageDays: number;
	ageBand: "active" | "aging" | "cold";
	contentKind: ContentKind;
	onPrimaryOs: boolean;
	hasChildren?: boolean;
	collapsedLabel?: string;
	isAggregate?: boolean;
}

export type FloorplanVolumeRole = "primary_os" | "fast_scratch" | "cold_vault";

export interface FloorplanVolumeSummary {
	id: string;
	mount: string;
	label: string;
	role: FloorplanVolumeRole | null;
	mediaType: string | null;
	busType: string | null;
	isRemovable: boolean;
	totalBytes: number;
	freeBytes: number;
	usedBytes: number;
	usedPct: number;
	alert: boolean;
	indexedBytes: number;
	indexedFiles: number;
	indexedDirs: number;
	scanStatus: "complete" | "partial" | "scanning" | "unindexed";
	indexedSections: string[];
	lastScannedAt: string | null;
}

export interface FloorplanMachineTotals {
	totalBytes: number;
	freeBytes: number;
	usedBytes: number;
	indexedBytes: number;
	volumeCount: number;
	indexedVolumeCount: number;
}

export interface FloorplanScanStatus {
	scanning: boolean;
	activeVolId: string | null;
	queue: string[];
	completed: string[];
	progress: ScanProgress | null;
	error: string | null;
}

export interface DiskMapPayload {
	schemaVersion: 1;
	generatedAt: string;
	focus: DiskMapFocus;
	volId: string | null;
	coldVaultMount: string | null;
	primaryOsVolId: string | null;
	volumes: FloorplanVolumeSummary[];
	machineTotals: FloorplanMachineTotals;
	totalBytes: number;
	totalMatchedNodes: number;
	excludedCount: number;
	nodes: FloorplanNode[];
}

export interface DirectoryChildrenResult {
	ok: true;
	requestedPath: string;
	resolvedPath: string;
	collapsedSegments: string[];
	totalBytes: number;
	nodes: FloorplanNode[];
}

export interface BuildDiskMapPayloadOptions {
	iduHome?: string;
	dbPath?: string;
	focus?: DiskMapFocus;
	volId?: string | null;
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
	/** Injectable volume scanner for deterministic tests. */
	scanVolumeFn?: (
		volume: { id: string; mount: string },
		signal: AbortSignal,
		onProgress: (progress: ScanProgress) => void,
	) => Promise<ScanResult>;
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

const SDK_TOOLCHAIN_RE =
	/(?:^|[\\/])(?:sdk|toolchains?|llvm|clang|bisheng|ndk|jdk|jre|openharmony|hms|command-?line-?tools|android-sdk|xcode|rustup|mingw|msvc|huawei|devecostudio)(?:[\\/]|$)/i;
const INSTALLER_ARCHIVE_RE =
	/\.(?:exe|msi|zip|7z|rar|tar|gz|tgz|xz|bz2|iso|dmg|pkg|apk|aab|whl|deb|rpm)$/i;
const INSTALLER_NAME_RE = /(?:installer|setup|dist|release|devecostudio)/i;

/**
 * Classifies a filesystem node into a visual content category so the Floorplan
 * palette differentiates SDKs, caches, installers, duplicates, repos, and
 * generic folders rather than rendering a monochrome age slab.
 */
export function classifyContentKind(
	targetPath: string,
	category: DiskMapNodeRef["category"],
	isDirectory: boolean,
): ContentKind {
	if (category === "duplicated-folder" || category === "duplicate-group") return "duplicate";
	if (category === "tool-cache") return "tool-cache";
	if (category === "cold-repo") return "git-repo";
	const leaf = basename(targetPath) || targetPath;
	if (INSTALLER_ARCHIVE_RE.test(leaf)) return "installer-archive";
	if (SDK_TOOLCHAIN_RE.test(targetPath)) return "sdk-toolchain";
	if (INSTALLER_NAME_RE.test(leaf)) return "installer-archive";
	return isDirectory ? "folder" : "file";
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

function normalizePathKey(p: string): string {
	return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isChildPath(childNorm: string, parentNorm: string): boolean {
	return childNorm !== parentNorm && childNorm.startsWith(`${parentNorm}/`);
}

interface RawChildRow {
	vol_id: string;
	path: string;
	name: string;
	entry_type: string;
	size_bytes: number;
	mtime_ms: number;
}

/**
 * Queries direct children of `targetPath` from `storage_index.db`, automatically
 * collapsing single-child intermediate directory chains (up to 8 hops) so the
 * Floorplan jumps straight to the first meaningful branching level.
 */
export function queryDirectoryChildren(
	targetPath: string,
	options: {
		iduHome?: string;
		dbPath?: string;
		primaryOsVolId?: string | null;
		exclusions?: DiskExclusionEntry[];
		platform?: SupportedPlatform;
		now?: () => number;
		maxNodes?: number;
	} = {},
): DirectoryChildrenResult {
	const nowMs = (options.now ?? Date.now)();
	const platform = options.platform ?? (process.platform as SupportedPlatform);
	const primaryOsVolId = options.primaryOsVolId ?? null;
	const exclusions =
		options.exclusions ?? loadDiskExclusions({ iduHome: options.iduHome, platform });
	const maxNodes = Math.max(10, Math.min(60, options.maxNodes ?? 48));

	const handle = openDiskIndex({ iduHome: options.iduHome, dbPath: options.dbPath });
	try {
		const db = handle.db;

		const normalizeDirForQuery = (raw: string): { win: string; posix: string; winLike: string; posixLike: string } => {
			const trimmed = raw.trim();
			if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) {
				const drive = trimmed.slice(0, 2);
				return {
					win: `${drive}\\`,
					posix: `${drive}/`,
					winLike: `${drive}\\%`,
					posixLike: `${drive}/%`,
				};
			}
			if (trimmed === "/") {
				return { win: "/", posix: "/", winLike: "/%", posixLike: "/%" };
			}
			const cleaned = trimmed.replace(/[\\/]+$/, "");
			const win = cleaned.replace(/\//g, "\\");
			const posix = cleaned.replace(/\\/g, "/");
			return { win, posix, winLike: `${win}\\%`, posixLike: `${posix}/%` };
		};

		const fetchDirect = (parentPath: string): RawChildRow[] => {
			const norm = normalizeDirForQuery(parentPath);
			const stmt = db.prepare(
				`SELECT vol_id, path, name, entry_type, size_bytes, mtime_ms
				 FROM entries
				 WHERE parent_path = ? OR parent_path = ? OR LOWER(parent_path) = LOWER(?)`,
			);
			return stmt.all(norm.win, norm.posix, norm.win) as unknown as RawChildRow[];
		};

		const sumDirStats = (dirPath: string): { sizeBytes: number; mtimeMs: number; childCount: number } => {
			const norm = normalizeDirForQuery(dirPath);
			const row = db
				.prepare(
					`SELECT COALESCE(SUM(size_bytes), 0) AS total, COALESCE(MAX(mtime_ms), 0) AS max_mtime
					 FROM entries
					 WHERE entry_type = 'file' AND (path LIKE ? OR path LIKE ?)`,
				)
				.get(norm.winLike, norm.posixLike) as
				| { total?: number; max_mtime?: number }
				| undefined;
			const countRow = db
				.prepare(
					`SELECT COUNT(1) AS cnt FROM entries WHERE parent_path = ? OR parent_path = ?`,
				)
				.get(norm.win, norm.posix) as { cnt?: number } | undefined;
			return {
				sizeBytes: Math.max(0, Number(row?.total ?? 0)),
				mtimeMs: Number(row?.max_mtime ?? 0),
				childCount: Number(countRow?.cnt ?? 0),
			};
		};

		let currentPath = targetPath;
		const collapsedSegments: string[] = [];
		let directRows = fetchDirect(currentPath).filter(
			(r) => !isPathExcluded(r.path, exclusions, platform),
		);

		// Auto-collapse single-child directory chains (e.g. a/b/c/d -> jump directly to d).
		for (let hop = 0; hop < MAX_CHAIN_COLLAPSE_HOPS; hop++) {
			if (directRows.length !== 1) break;
			const only = directRows[0]!;
			if (only.entry_type !== "dir") break;
			const nextRows = fetchDirect(only.path).filter(
				(r) => !isPathExcluded(r.path, exclusions, platform),
			);
			if (nextRows.length === 0) break;
			collapsedSegments.push(only.name || basename(only.path));
			currentPath = only.path;
			directRows = nextRows;
		}

		const nodes: FloorplanNode[] = [];
		for (const row of directRows) {
			const isDir = row.entry_type === "dir";
			let sizeBytes = Math.max(0, Number(row.size_bytes) || 0);
			let mtimeMs = Number(row.mtime_ms) || 0;
			let hasChildren = false;
			if (isDir) {
				const stats = sumDirStats(row.path);
				sizeBytes = stats.sizeBytes;
				if (stats.mtimeMs > 0) mtimeMs = stats.mtimeMs;
				hasChildren = stats.childCount > 0;
			}
			if (sizeBytes <= 0 && !hasChildren) continue;
			const ageDays = daysSince(mtimeMs, nowMs);
			const category: DiskMapNodeRef["category"] = isDir ? "heavy-dir" : "cold-dir";
			nodes.push({
				id: makeNodeId(category, row.path),
				label: row.name || basename(row.path) || row.path,
				path: row.path,
				volId: row.vol_id,
				sizeBytes: Math.max(1, sizeBytes),
				mtimeMs,
				ageDays,
				ageBand: computeAgeBand(ageDays),
				contentKind: classifyContentKind(row.path, category, isDir),
				category,
				copyCount: 1,
				onPrimaryOs: primaryOsVolId !== null && row.vol_id === primaryOsVolId,
				isDirectory: isDir,
				hasChildren,
			});
		}

		nodes.sort((a, b) => b.sizeBytes - a.sizeBytes || a.label.localeCompare(b.label));
		const capped = nodes.slice(0, maxNodes);
		const totalBytes = capped.reduce((acc, n) => acc + n.sizeBytes, 0);

		return {
			ok: true,
			requestedPath: targetPath,
			resolvedPath: currentPath,
			collapsedSegments,
			totalBytes,
			nodes: capped,
		};
	} finally {
		handle.close();
	}
}

function volIdKey(volId: string, platform: SupportedPlatform): string {
	const trimmed = volId.trim();
	return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function resolveVolumeRole(
	volId: string,
	hardware: HardwareProfile | null,
	platform: SupportedPlatform,
): FloorplanVolumeRole | null {
	if (!hardware) return null;
	const key = volIdKey(volId, platform);
	if (hardware.volumeRoles.primaryOs && volIdKey(hardware.volumeRoles.primaryOs, platform) === key) {
		return "primary_os";
	}
	if (
		hardware.volumeRoles.fastScratch &&
		volIdKey(hardware.volumeRoles.fastScratch, platform) === key
	) {
		return "fast_scratch";
	}
	if (hardware.volumeRoles.coldVault && volIdKey(hardware.volumeRoles.coldVault, platform) === key) {
		return "cold_vault";
	}
	return null;
}

function buildVolumeSummaries(
	db: ReturnType<typeof openDiskIndex>["db"],
	hardware: HardwareProfile | null,
	platform: SupportedPlatform,
): { volumes: FloorplanVolumeSummary[]; machineTotals: FloorplanMachineTotals } {
	const scanStates = getScanStates(db);
	const entryAggRows = db
		.prepare(
			`SELECT
				vol_id,
				COALESCE(SUM(CASE WHEN entry_type = 'file' THEN size_bytes ELSE 0 END), 0) AS indexed_bytes,
				COALESCE(SUM(CASE WHEN entry_type = 'file' THEN 1 ELSE 0 END), 0) AS indexed_files,
				COALESCE(SUM(CASE WHEN entry_type = 'dir' THEN 1 ELSE 0 END), 0) AS indexed_dirs
			 FROM entries
			 GROUP BY vol_id`,
		)
		.all() as unknown as Array<{
		vol_id: string;
		indexed_bytes: number;
		indexed_files: number;
		indexed_dirs: number;
	}>;

	const entryStatsByVol = new Map<
		string,
		{ indexedBytes: number; indexedFiles: number; indexedDirs: number; rawId: string }
	>();
	for (const row of entryAggRows) {
		if (!row.vol_id) continue;
		const key = volIdKey(row.vol_id, platform);
		const prev = entryStatsByVol.get(key);
		entryStatsByVol.set(key, {
			rawId: prev?.rawId ?? row.vol_id,
			indexedBytes: (prev?.indexedBytes ?? 0) + Math.max(0, Number(row.indexed_bytes) || 0),
			indexedFiles: (prev?.indexedFiles ?? 0) + Math.max(0, Number(row.indexed_files) || 0),
			indexedDirs: (prev?.indexedDirs ?? 0) + Math.max(0, Number(row.indexed_dirs) || 0),
		});
	}

	const scansByVol = new Map<string, typeof scanStates>();
	for (const state of scanStates) {
		if (!state.volId) continue;
		const key = volIdKey(state.volId, platform);
		const list = scansByVol.get(key) ?? [];
		list.push(state);
		scansByVol.set(key, list);
	}

	const summaries: FloorplanVolumeSummary[] = [];
	const seenKeys = new Set<string>();
	const thresholds = hardware?.thresholds;
	const hwVolumes: readonly VolumeInfo[] = (hardware?.volumes ?? []).filter((v) => !v.isNetwork);

	const deriveScanInfo = (volKey: string, mount: string) => {
		const stats = entryStatsByVol.get(volKey);
		const scans = scansByVol.get(volKey) ?? [];
		const indexedBytes = stats?.indexedBytes ?? 0;
		const indexedFiles = stats?.indexedFiles ?? 0;
		const indexedDirs = stats?.indexedDirs ?? 0;
		const indexedSections = scans.map((s) => s.sectionPath);
		let lastScannedAt: string | null = null;
		let hasRootComplete = false;
		let isScanning = false;
		for (const s of scans) {
			if (s.status === "scanning") isScanning = true;
			if (s.scannedAt && (!lastScannedAt || s.scannedAt > lastScannedAt)) {
				lastScannedAt = s.scannedAt;
			}
			const matchesMount =
				mount &&
				(normalizePathKey(s.sectionPath) === normalizePathKey(mount) ||
					isVolumeRootPath(s.sectionPath, platform));
			if (matchesMount && s.status === "complete") {
				hasRootComplete = true;
			}
		}
		let scanStatus: FloorplanVolumeSummary["scanStatus"];
		if (isScanning) scanStatus = "scanning";
		else if (hasRootComplete) scanStatus = "complete";
		else if (indexedFiles > 0 || indexedDirs > 0 || scans.length > 0) scanStatus = "partial";
		else scanStatus = "unindexed";
		return { indexedBytes, indexedFiles, indexedDirs, scanStatus, indexedSections, lastScannedAt };
	};

	for (const vol of hwVolumes) {
		const key = volIdKey(vol.id, platform);
		seenKeys.add(key);
		const totalBytes = Math.max(0, Number(vol.totalBytes) || 0);
		const freeBytes = Math.max(0, Math.min(totalBytes, Number(vol.freeBytes) || 0));
		const usedBytes = Math.max(0, totalBytes - freeBytes);
		const usedPct = totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0;
		const alert =
			totalBytes > 0 &&
			Boolean(
				thresholds &&
					(freeBytes / totalBytes < thresholds.diskAlertFreeFraction ||
						freeBytes < thresholds.diskAlertMinFreeBytes),
			);
		const scan = deriveScanInfo(key, vol.mount);
		summaries.push({
			id: vol.id,
			mount: vol.mount,
			label: vol.label || "",
			role: resolveVolumeRole(vol.id, hardware, platform),
			mediaType: vol.mediaType,
			busType: vol.busType,
			isRemovable: vol.isRemovable,
			totalBytes,
			freeBytes,
			usedBytes,
			usedPct,
			alert,
			...scan,
		});
	}

	// Preserve indexed volumes not currently reported by hardware probe (e.g. detached drive or synthetic test DB).
	for (const [key, stats] of entryStatsByVol.entries()) {
		if (seenKeys.has(key)) continue;
		seenKeys.add(key);
		const mount =
			platform === "win32" && /^[A-Za-z]:$/.test(stats.rawId)
				? `${stats.rawId}\\`
				: stats.rawId;
		const scan = deriveScanInfo(key, mount);
		summaries.push({
			id: stats.rawId,
			mount,
			label: "",
			role: resolveVolumeRole(stats.rawId, hardware, platform),
			mediaType: null,
			busType: null,
			isRemovable: false,
			totalBytes: 0,
			freeBytes: 0,
			usedBytes: 0,
			usedPct: 0,
			alert: false,
			...scan,
		});
	}

	summaries.sort((a, b) => {
		if (a.role === "primary_os" && b.role !== "primary_os") return -1;
		if (b.role === "primary_os" && a.role !== "primary_os") return 1;
		return a.id.localeCompare(b.id);
	});

	const machineTotals: FloorplanMachineTotals = {
		totalBytes: summaries.reduce((acc, v) => acc + v.totalBytes, 0),
		freeBytes: summaries.reduce((acc, v) => acc + v.freeBytes, 0),
		usedBytes: summaries.reduce((acc, v) => acc + v.usedBytes, 0),
		indexedBytes: summaries.reduce((acc, v) => acc + v.indexedBytes, 0),
		volumeCount: summaries.length,
		indexedVolumeCount: summaries.filter((v) => v.scanStatus !== "unindexed").length,
	};

	return { volumes: summaries, machineTotals };
}

/**
 * Queries `storage_index.db` (metadata-only) and produces a compact JSON
 * payload (`<= maxNodes`) focused on top-level non-overlapping disk nodes,
 * filtering out Tier-1 exclusions from `~/.idu/ecosystem/exclusions.json`.
 */
export async function buildDiskMapPayload(
	options: BuildDiskMapPayloadOptions = {},
): Promise<DiskMapPayload> {
	const nowMs = (options.now ?? Date.now)();
	const platform = options.platform ?? (process.platform as SupportedPlatform);
	const focus: DiskMapFocus = options.focus ?? "ambiguous";
	const selectedVolId = options.volId?.trim() || null;
	const selectedVolKey = selectedVolId ? volIdKey(selectedVolId, platform) : null;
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
	let volumes: FloorplanVolumeSummary[] = [];
	let machineTotals: FloorplanMachineTotals = {
		totalBytes: 0,
		freeBytes: 0,
		usedBytes: 0,
		indexedBytes: 0,
		volumeCount: 0,
		indexedVolumeCount: 0,
	};

	const pushNode = (node: FloorplanNode): void => {
		if (selectedVolKey && volIdKey(node.volId, platform) !== selectedVolKey) {
			return;
		}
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
		const volSummary = buildVolumeSummaries(db, hardware, platform);
		volumes = volSummary.volumes;
		machineTotals = volSummary.machineTotals;
		const sumDirSize = (dirPath: string): { sizeBytes: number; mtimeMs: number; hasChildren: boolean } => {
			try {
				const cleanWin = dirPath.replace(/[\\/]+$/, "").replace(/\//g, "\\");
				const cleanPosix = dirPath.replace(/[\\/]+$/, "").replace(/\\/g, "/");
				const row = db
					.prepare(
						`SELECT COALESCE(SUM(size_bytes), 0) AS total, COALESCE(MAX(mtime_ms), 0) AS max_mtime
						 FROM entries
						 WHERE entry_type = 'file' AND (path = ? OR path LIKE ? OR path LIKE ?)`,
					)
					.get(dirPath, `${cleanWin}\\%`, `${cleanPosix}/%`) as
					| { total?: number; max_mtime?: number }
					| undefined;
				const cnt = db
					.prepare(
						`SELECT COUNT(1) AS cnt FROM entries WHERE parent_path = ? OR parent_path = ?`,
					)
					.get(cleanWin, cleanPosix) as { cnt?: number } | undefined;
				return {
					sizeBytes: Math.max(1, Number(row?.total ?? 0)),
					mtimeMs: Number(row?.max_mtime ?? 0),
					hasChildren: Number(cnt?.cnt ?? 0) > 0,
				};
			} catch {
				return { sizeBytes: 1, mtimeMs: 0, hasChildren: false };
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
					return { ...c, ...stats };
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
						contentKind: "duplicate",
						category: "duplicated-folder",
						copyCount: sorted.length,
						onPrimaryOs: primaryOsVolId !== null && folder.volId === primaryOsVolId,
						keepPath: i === 0 ? undefined : primary.path,
						duplicatePaths: i === 0 ? undefined : [folder.path],
						isDirectory: true,
						hasChildren: folder.hasChildren,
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
						contentKind: "duplicate",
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
					contentKind: "git-repo",
					category: "cold-repo",
					copyCount: 1,
					onPrimaryOs: primaryOsVolId !== null && repo.volId === primaryOsVolId,
					isDirectory: true,
					hasChildren: repoStats.hasChildren,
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
					contentKind: classifyContentKind(cand.path, "cold-dir", false),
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
				const stats = sumDirSize(cache.rootPath);
				pushNode({
					id: makeNodeId("tool-cache", cache.rootPath),
					label: `${cache.tool} cache`,
					path: cache.rootPath,
					volId: cache.volId,
					sizeBytes: Math.max(1, cache.sizeBytes),
					mtimeMs: stats.mtimeMs || nowMs,
					ageDays: daysSince(stats.mtimeMs || nowMs, nowMs),
					ageBand: computeAgeBand(daysSince(stats.mtimeMs || nowMs, nowMs)),
					contentKind: "tool-cache",
					category: "tool-cache",
					copyCount: 1,
					onPrimaryOs: primaryOsVolId !== null && cache.volId === primaryOsVolId,
					hardlinkSensitive: cache.cacheKind === "hardlink-sensitive",
					isDirectory: true,
					hasChildren: stats.hasChildren,
				});
			}
		}

		if (wantHeavy || rawNodes.length === 0) {
			const heavy = queryLargestDirectories(db, {
				limit: maxNodes * 4,
				minBytes: 1,
				volId: selectedVolId ?? undefined,
			});
			// Deduplicate overlapping ancestor/descendant directories so a parent
			// and its nested children are never both plotted as sibling treemap
			// blocks (which would double-count bytes). If one child accounts for
			// >= 90% of a wrapper directory, skip the wrapper to surface the real payload.
			const nonOverlapping: typeof heavy.directories = [];
			const sortedHeavy = heavy.directories.map((d) => ({ dir: d, norm: normalizePathKey(d.path) }));
			for (const entry of sortedHeavy) {
				const dominantChild = sortedHeavy.find(
					(other) =>
						isChildPath(other.norm, entry.norm) &&
						other.dir.sizeBytes >= entry.dir.sizeBytes * 0.9,
				);
				if (dominantChild) continue;
				const overlaps = nonOverlapping.some((kept) => {
					const kn = normalizePathKey(kept.path);
					return kn === entry.norm || isChildPath(entry.norm, kn) || isChildPath(kn, entry.norm);
				});
				if (overlaps) continue;
				nonOverlapping.push(entry.dir);
				if (nonOverlapping.length >= maxNodes) break;
			}
			for (const dir of nonOverlapping) {
				const stats = sumDirSize(dir.path);
				const mtimeMs = stats.mtimeMs || nowMs;
				const ageDays = daysSince(mtimeMs, nowMs);
				pushNode({
					id: makeNodeId("heavy-dir", dir.path),
					label: basename(dir.path) || dir.path,
					path: dir.path,
					volId: dir.volId,
					sizeBytes: dir.sizeBytes,
					mtimeMs,
					ageDays,
					ageBand: computeAgeBand(ageDays),
					contentKind: classifyContentKind(dir.path, "heavy-dir", true),
					category: "heavy-dir",
					copyCount: 1,
					onPrimaryOs: primaryOsVolId !== null && dir.volId === primaryOsVolId,
					isDirectory: true,
					hasChildren: stats.hasChildren,
				});
			}
		}

		// Fallback for a volume that has only root-level files (no indexed subdirectories).
		if (selectedVolId && rawNodes.length === 0) {
			const matchedVol = volumes.find(
				(v) => volIdKey(v.id, platform) === selectedVolKey && v.indexedFiles > 0,
			);
			if (matchedVol?.mount) {
				const direct = queryDirectoryChildren(matchedVol.mount, {
					iduHome: options.iduHome,
					dbPath: options.dbPath,
					primaryOsVolId,
					exclusions,
					platform,
					now: options.now,
					maxNodes,
				});
				for (const child of direct.nodes) pushNode(child);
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
				contentKind: "folder",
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
		volId: selectedVolId,
		coldVaultMount,
		primaryOsVolId,
		volumes,
		machineTotals,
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

	// Track all nodes served (root + any drilled-down children) so `POST /decide`
	// can validate decisions made at any folder depth without widening trust.
	const knownNodes = new Map<string, FloorplanNode>();
	for (const node of payload.nodes) {
		if (!node.isAggregate) knownNodes.set(node.id, node);
	}

	let decided = false;
	let closed = false;
	let idleTimer: NodeJS.Timeout | null = null;
	let activeScanController: AbortController | null = null;
	const scanState: FloorplanScanStatus = {
		scanning: false,
		activeVolId: null,
		queue: [],
		completed: [],
		progress: null,
		error: null,
	};
	let latestVolumes = payload.volumes.filter((v) => v.mount.trim().length > 0);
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

	const checkSameOrigin = (req: IncomingMessage, expectedHost: string): string | null => {
		const origin = req.headers.origin;
		if (origin && origin !== `http://${expectedHost}`) {
			return "Cross-origin request rejected.";
		}
		const secFetchSite = req.headers["sec-fetch-site"];
		if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
			return "Cross-site fetch rejected.";
		}
		return null;
	};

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

		if (req.method === "GET" && parsedUrl.pathname === "/payload") {
			const suppliedAction = String(req.headers["x-idu-action-token"] ?? "");
			if (!suppliedAction || !safeTokenEquals(suppliedAction, actionToken)) {
				sendJson(res, 403, { error: "Invalid action token." });
				return;
			}
			const rawVol = parsedUrl.searchParams.get("vol")?.trim() ?? "";
			const volId = rawVol && rawVol.toLowerCase() !== "all" ? rawVol : null;
			const rawFocus = parsedUrl.searchParams.get("focus")?.trim() as DiskMapFocus | undefined;
			const focus =
				rawFocus && DISK_MAP_FOCUSES.includes(rawFocus) ? rawFocus : options.focus ?? payload.focus;
			resetIdleTimer();
			try {
				const freshPayload = await buildDiskMapPayload({
					...options,
					volId,
					focus,
				});
				latestVolumes = freshPayload.volumes.filter((v) => v.mount.trim().length > 0);
				for (const node of freshPayload.nodes) {
					if (!node.isAggregate) knownNodes.set(node.id, node);
				}
				sendJson(res, 200, freshPayload);
			} catch (err) {
				sendJson(res, 500, {
					error: err instanceof Error ? err.message : String(err),
				});
			}
			return;
		}

		if (req.method === "GET" && parsedUrl.pathname === "/scan-status") {
			const suppliedAction = String(req.headers["x-idu-action-token"] ?? "");
			if (!suppliedAction || !safeTokenEquals(suppliedAction, actionToken)) {
				sendJson(res, 403, { error: "Invalid action token." });
				return;
			}
			if (!scanState.scanning) resetIdleTimer();
			sendJson(res, 200, scanState);
			return;
		}

		if (req.method === "POST" && parsedUrl.pathname === "/scan") {
			const originErr = checkSameOrigin(req, expectedHost);
			if (originErr) {
				sendJson(res, 403, { error: originErr });
				return;
			}
			const suppliedAction = String(req.headers["x-idu-action-token"] ?? "");
			if (!suppliedAction || !safeTokenEquals(suppliedAction, actionToken)) {
				sendJson(res, 403, { error: "Invalid action token." });
				return;
			}
			if (scanState.scanning) {
				sendJson(res, 409, { error: "A disk scan is already running.", status: scanState });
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

			const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
			const scanAll = rec.all === true;
			const reqVolId = typeof rec.volId === "string" ? rec.volId.trim() : "";
			const platform = options.platform ?? (process.platform as SupportedPlatform);

			let targets: FloorplanVolumeSummary[] = [];
			if (scanAll) {
				const pending = latestVolumes.filter((v) => v.scanStatus !== "complete");
				targets = pending.length > 0 ? pending : [...latestVolumes];
			} else if (reqVolId) {
				const matched = latestVolumes.find(
					(v) => volIdKey(v.id, platform) === volIdKey(reqVolId, platform),
				);
				if (!matched) {
					sendJson(res, 400, { error: `Unknown or unmounted volume '${reqVolId}'.` });
					return;
				}
				targets = [matched];
			} else {
				sendJson(res, 400, { error: "Expected { volId } or { all: true }." });
				return;
			}

			if (targets.length === 0) {
				sendJson(res, 400, { error: "No scannable volumes available." });
				return;
			}

			const controller = new AbortController();
			activeScanController = controller;
			scanState.scanning = true;
			scanState.activeVolId = targets[0]!.id;
			scanState.queue = targets.map((t) => t.id);
			scanState.completed = [];
			scanState.progress = null;
			scanState.error = null;
			if (idleTimer) {
				clearTimeout(idleTimer);
				idleTimer = null;
			}

			const runVolumeScan =
				options.scanVolumeFn ??
				((vol: { id: string; mount: string }, signal: AbortSignal, onProgress: (p: ScanProgress) => void) =>
					scanSection({
						rootPath: vol.mount,
						volId: vol.id,
						dbPath: options.dbPath,
						iduHome: options.iduHome,
						lowPriority: true,
						signal,
						skipDirs: getDefaultSystemSkipDirs(vol.mount, platform),
						onProgress,
					}));

			void (async () => {
				try {
					for (const vol of targets) {
						if (controller.signal.aborted || closed) break;
						scanState.activeVolId = vol.id;
						scanState.progress = {
							dirsScanned: 0,
							filesScanned: 0,
							totalBytes: 0,
							currentPath: vol.mount,
						};
						await runVolumeScan({ id: vol.id, mount: vol.mount }, controller.signal, (p) => {
							scanState.progress = p;
						});
						if (!controller.signal.aborted) {
							scanState.completed.push(vol.id);
							scanState.queue = scanState.queue.filter((id) => id !== vol.id);
						}
					}
				} catch (err) {
					if (!controller.signal.aborted) {
						scanState.error = err instanceof Error ? err.message : String(err);
					}
				} finally {
					scanState.scanning = false;
					scanState.activeVolId = null;
					activeScanController = null;
					if (!closed) resetIdleTimer();
				}
			})();

			sendJson(res, 202, { ok: true, status: scanState });
			return;
		}

		if (req.method === "GET" && parsedUrl.pathname === "/children") {
			const suppliedAction = String(req.headers["x-idu-action-token"] ?? "");
			if (!suppliedAction || !safeTokenEquals(suppliedAction, actionToken)) {
				sendJson(res, 403, { error: "Invalid action token." });
				return;
			}
			const targetPath = parsedUrl.searchParams.get("path") ?? "";
			if (!targetPath.trim()) {
				sendJson(res, 400, { error: "Missing 'path' query parameter." });
				return;
			}
			resetIdleTimer();
			try {
				const result = queryDirectoryChildren(targetPath, {
					iduHome: options.iduHome,
					dbPath: options.dbPath,
					primaryOsVolId: payload.primaryOsVolId,
					exclusions: options.exclusions,
					platform: options.platform,
					now: options.now,
				});
				for (const node of result.nodes) {
					if (!node.isAggregate) knownNodes.set(node.id, node);
				}
				sendJson(res, 200, result);
			} catch (err) {
				sendJson(res, 500, {
					error: err instanceof Error ? err.message : String(err),
				});
			}
			return;
		}

		if (req.method === "POST" && parsedUrl.pathname === "/decide") {
			const originErr = checkSameOrigin(req, expectedHost);
			if (originErr) {
				sendJson(res, 403, { error: originErr });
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
				nodes: [...knownNodes.values()],
				coldVaultMount: payload.coldVaultMount,
				iduHome: options.iduHome,
				platform: options.platform,
				now: options.now,
				source: options.source ?? "floorplan-ui",
			});
			options.onDecide?.(result);
			sendJson(res, 200, result);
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
		if (activeScanController) {
			activeScanController.abort();
			activeScanController = null;
		}
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = null;
		}
		return new Promise((resolve) => {
			server.close(() => {
				resolveDone({ reason, result });
				resolve();
			});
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

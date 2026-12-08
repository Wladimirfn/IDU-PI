import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { getIduHome } from "./config.js";
import { redactSecretsInText } from "./security-scan.js";
import type { FailureOrigin, RunRecord } from "./types.js";

export type FailureProvenance = "trusted_runner_metadata" | "trusted_postflight_gate";
export type ExcerptProvenance = "untrusted_worker_output" | "trusted_postflight_gate" | "trusted_runner_metadata";

export interface FailureWarrant {
	runId?: string;
	sessionId?: string;
	projectId?: string;
	workingDir?: string;
	cliVersion?: string;
	cliBinarySha256?: string;
	briefHash?: string;
	failureOrigin?: FailureOrigin;
	source: "session_record" | "decision_ledger";
	/** Provenance of the structured classification metadata (never the untrusted log text). */
	provenance: FailureProvenance;
	/** Explicit provenance of the excerpt payload so downstream consumers never treat stdout as trusted. */
	excerptProvenance: ExcerptProvenance;
	logPath?: string;
	byteStart?: number;
	byteEnd?: number;
	sliceSha256?: string;
	excerpt: string;
	observedAt: string;
}

export interface FailureCluster {
	phi: string;
	source: "session_record" | "decision_ledger";
	errorClass: string;
	failureOrigin: FailureOrigin;
	harness: string;
	cliVersion: string;
	profile: string;
	model: string;
	count: number;
	distinctSessions: number;
	distinctBriefs: number;
	firstSeen: string;
	lastSeen: string;
	provenance: FailureProvenance;
	warrants: FailureWarrant[];
}

export interface DarkTelemetryCounts {
	invalidJsonFiles: number;
	skippedNonRunFiles: number;
	invalidTimestamps: number;
	unreadableDecisionLines: number;
}

export interface FailureMineReport {
	minedAt: string;
	iduHome: string;
	days: number;
	minCount: number;
	projectPath?: string;
	scannedSessions: number;
	scannedDecisions: number;
	totalFailureEvents: number;
	darkTelemetry: DarkTelemetryCounts;
	clusters: FailureCluster[];
}

export interface MineFailureOptions {
	iduHome?: string;
	days?: number;
	minCount?: number;
	maxExcerptBytes?: number;
	nowMs?: number;
	/** Optional project workingDir filter (Layer 2 project-scoped mining). */
	projectPath?: string;
}

const DEFAULT_DAYS = 7;
const DEFAULT_MIN_COUNT = 1;
const DEFAULT_MAX_EXCERPT_BYTES = 2048;

function inferOriginFromErrorClass(errorClass: string): FailureOrigin {
	if (
		errorClass === "QUOTA_EXHAUSTED" ||
		errorClass === "AUTH_EXPIRED" ||
		errorClass === "MODEL_NOT_IN_PLAN" ||
		errorClass === "PROVIDER_UNAVAILABLE"
	) {
		return "provider_or_account";
	}
	if (
		errorClass === "HARD_CAP_TIMEOUT" ||
		errorClass === "IDLE_TIMEOUT" ||
		errorClass === "EXECUTION_TIMEOUT"
	) {
		return "timeout";
	}
	if (
		errorClass === "HOST_WINDOWS_FS_OR_DEFENDER" ||
		errorClass === "SPAWN_BINARY_NOT_FOUND" ||
		errorClass === "SPAWN_FAILED"
	) {
		return "host_os";
	}
	if (
		errorClass === "HARNESS_ERROR_ENVELOPE" ||
		errorClass === "MALFORMED_TOOL_CALL_TEXT" ||
		errorClass === "EMPTY_TERMINAL_RESULT"
	) {
		return "cli_protocol";
	}
	if (errorClass === "NONZERO_EXIT" || errorClass.startsWith("EXIT_CODE_")) {
		return "worker_exit";
	}
	return "unknown";
}

/**
 * Classifies a RunRecord strictly from closed runner/parser-computed enum fields
 * (`errorClass`, `anomalyCode`, `status`, `exitCode`). NEVER substring-scans
 * untrusted worker stdout, `resultSummary`, or raw error strings.
 */
function classifySessionFailure(record: RunRecord): { errorClass: string; failureOrigin: FailureOrigin } | null {
	if (record.status === "completed") return null;
	if (record.status === "running" || record.status === "pending") return null;

	if (typeof record.errorClass === "string" && record.errorClass.trim()) {
		const errorClass = record.errorClass.trim();
		return {
			errorClass,
			failureOrigin: record.failureOrigin ?? inferOriginFromErrorClass(errorClass),
		};
	}

	// Legacy records created before Phase 1 (still strictly enum/status/exitCode, never substring-mined)
	if (record.anomalyCode) {
		return { errorClass: record.anomalyCode, failureOrigin: "cli_protocol" };
	}
	if (record.status === "timeout") {
		return { errorClass: "EXECUTION_TIMEOUT", failureOrigin: "timeout" };
	}
	if (typeof record.exitCode === "number") {
		return { errorClass: `EXIT_CODE_${record.exitCode}`, failureOrigin: "worker_exit" };
	}
	return { errorClass: "WORKER_FAILED", failureOrigin: "unknown" };
}

function readBoundedLogTail(
	logPath: string | undefined,
	logsDir: string,
	maxBytes: number,
): { byteStart: number; byteEnd: number; sliceSha256: string; excerpt: string } | null {
	if (!logPath) return null;
	const resolvedLog = resolve(logPath);
	const resolvedLogsDir = resolve(logsDir);
	const normLog = process.platform === "win32" ? resolvedLog.toLowerCase() : resolvedLog;
	const normDir = process.platform === "win32" ? resolvedLogsDir.toLowerCase() : resolvedLogsDir;
	const dirPrefix = normDir.endsWith(sep) ? normDir : `${normDir}${sep}`;
	if (!normLog.startsWith(dirPrefix)) return null;
	if (!existsSync(resolvedLog)) return null;

	try {
		const stat = statSync(resolvedLog);
		if (!stat.isFile() || stat.size === 0) return null;
		const byteEnd = stat.size;
		const byteStart = Math.max(0, byteEnd - maxBytes);
		const length = byteEnd - byteStart;
		const buf = Buffer.alloc(length);
		const fd = openSync(resolvedLog, "r");
		try {
			readSync(fd, buf, 0, length, byteStart);
		} finally {
			closeSync(fd);
		}
		const rawSlice = buf.toString("utf8");
		const redacted = redactSecretsInText(rawSlice);
		const sliceSha256 = createHash("sha256").update(buf).digest("hex");
		return {
			byteStart,
			byteEnd,
			sliceSha256,
			excerpt: redacted.trim(),
		};
	} catch {
		return null;
	}
}

function computePhi(
	source: string,
	errorClass: string,
	harness: string,
	profile: string,
	model: string,
	cliVersion: string,
): string {
	return createHash("sha256")
		.update(`${source}|${errorClass}|${harness}|${profile}|${model}|${cliVersion}`)
		.digest("hex")
		.slice(0, 16);
}

function normalizePathForCompare(p: string): string {
	const resolved = resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function mineFailureWarrants(opts: MineFailureOptions = {}): FailureMineReport {
	const iduHome = opts.iduHome ?? getIduHome();
	const days = Math.max(1, opts.days ?? DEFAULT_DAYS);
	const minCount = Math.max(1, opts.minCount ?? DEFAULT_MIN_COUNT);
	const maxExcerptBytes = Math.max(256, opts.maxExcerptBytes ?? DEFAULT_MAX_EXCERPT_BYTES);
	const nowMs = opts.nowMs ?? Date.now();
	const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;
	const projectFilterNorm = opts.projectPath ? normalizePathForCompare(opts.projectPath) : undefined;
	const projectFilterName = opts.projectPath ? basename(resolve(opts.projectPath)).toLowerCase() : undefined;

	const sessionsDir = join(iduHome, "sessions");
	const logsDir = join(iduHome, "logs");
	const ledgerPath = join(iduHome, "decisions.jsonl");

	let scannedSessions = 0;
	let scannedDecisions = 0;
	let totalFailureEvents = 0;
	const darkTelemetry: DarkTelemetryCounts = {
		invalidJsonFiles: 0,
		skippedNonRunFiles: 0,
		invalidTimestamps: 0,
		unreadableDecisionLines: 0,
	};

	const clusterMap = new Map<
		string,
		{ cluster: FailureCluster; sessions: Set<string>; briefs: Set<string> }
	>();

	const recordEvent = (params: {
		source: "session_record" | "decision_ledger";
		provenance: FailureProvenance;
		errorClass: string;
		failureOrigin: FailureOrigin;
		harness: string;
		cliVersion: string;
		profile: string;
		model: string;
		sessionKey: string;
		briefKey?: string;
		warrant: FailureWarrant;
	}): void => {
		totalFailureEvents += 1;
		const phi = computePhi(
			params.source,
			params.errorClass,
			params.harness,
			params.profile,
			params.model,
			params.cliVersion,
		);
		let entry = clusterMap.get(phi);
		if (!entry) {
			entry = {
				cluster: {
					phi,
					source: params.source,
					errorClass: params.errorClass,
					failureOrigin: params.failureOrigin,
					harness: params.harness,
					cliVersion: params.cliVersion,
					profile: params.profile,
					model: params.model,
					count: 0,
					distinctSessions: 0,
					distinctBriefs: 0,
					firstSeen: params.warrant.observedAt,
					lastSeen: params.warrant.observedAt,
					provenance: params.provenance,
					warrants: [],
				},
				sessions: new Set<string>(),
				briefs: new Set<string>(),
			};
			clusterMap.set(phi, entry);
		}
		entry.cluster.count += 1;
		entry.sessions.add(params.sessionKey);
		entry.cluster.distinctSessions = entry.sessions.size;
		if (params.briefKey) {
			entry.briefs.add(params.briefKey);
			entry.cluster.distinctBriefs = entry.briefs.size;
		}
		if (params.warrant.observedAt < entry.cluster.firstSeen) {
			entry.cluster.firstSeen = params.warrant.observedAt;
		}
		if (params.warrant.observedAt > entry.cluster.lastSeen) {
			entry.cluster.lastSeen = params.warrant.observedAt;
		}
		if (entry.cluster.warrants.length < 10) {
			entry.cluster.warrants.push(params.warrant);
		}
	};

	if (existsSync(sessionsDir)) {
		let files: string[] = [];
		try {
			files = readdirSync(sessionsDir).filter((f) => f.endsWith(".json"));
		} catch {
			files = [];
		}
		for (const file of files) {
			const fullPath = join(sessionsDir, file);
			let rec: RunRecord;
			try {
				rec = JSON.parse(readFileSync(fullPath, "utf8")) as RunRecord;
			} catch {
				darkTelemetry.invalidJsonFiles += 1;
				continue;
			}
			if (!rec || typeof rec.runId !== "string" || typeof rec.status !== "string") {
				darkTelemetry.skippedNonRunFiles += 1;
				continue;
			}

			if (projectFilterNorm) {
				const recWorkingDir = rec.request?.workingDir;
				if (!recWorkingDir || normalizePathForCompare(recWorkingDir) !== projectFilterNorm) {
					continue;
				}
			}

			scannedSessions += 1;
			const observedAt = rec.completedAt || rec.startedAt;
			const tsMs = observedAt ? new Date(observedAt).getTime() : NaN;
			if (!Number.isFinite(tsMs)) {
				darkTelemetry.invalidTimestamps += 1;
				continue;
			}
			if (tsMs < cutoffMs) continue;

			const classified = classifySessionFailure(rec);
			if (!classified) continue;

			const tail = readBoundedLogTail(rec.logPath, logsDir, maxExcerptBytes);
			const model = rec.reportedModel || rec.profile?.model || "default";
			const cliVersion = rec.cliVersion || "unknown";
			const workingDir = rec.request?.workingDir;
			const projectId = workingDir ? basename(resolve(workingDir)) : undefined;

			// Never fall back to untrusted worker `resultSummary`; when no log tail
			// exists, emit only the closed enum (or redacted runner error for host_os/timeout).
			const runnerOnlyExcerpt =
				classified.failureOrigin === "host_os" || classified.failureOrigin === "timeout"
					? redactSecretsInText(rec.error || classified.errorClass).slice(0, maxExcerptBytes)
					: classified.errorClass;

			recordEvent({
				source: "session_record",
				provenance: "trusted_runner_metadata",
				errorClass: classified.errorClass,
				failureOrigin: classified.failureOrigin,
				harness: rec.profile?.harness || "unknown",
				cliVersion,
				profile: rec.request?.profile || "unknown",
				model,
				sessionKey: rec.sessionId || rec.runId,
				briefKey: rec.briefHash,
				warrant: {
					runId: rec.runId,
					sessionId: rec.sessionId,
					...(projectId ? { projectId } : {}),
					...(workingDir ? { workingDir } : {}),
					...(rec.cliVersion ? { cliVersion: rec.cliVersion } : {}),
					...(rec.cliBinarySha256 ? { cliBinarySha256: rec.cliBinarySha256 } : {}),
					...(rec.briefHash ? { briefHash: rec.briefHash } : {}),
					failureOrigin: classified.failureOrigin,
					source: "session_record",
					provenance: "trusted_runner_metadata",
					excerptProvenance: tail ? "untrusted_worker_output" : "trusted_runner_metadata",
					...(tail
						? {
								logPath: rec.logPath,
								byteStart: tail.byteStart,
								byteEnd: tail.byteEnd,
								sliceSha256: tail.sliceSha256,
								excerpt: tail.excerpt,
							}
						: { excerpt: runnerOnlyExcerpt }),
					observedAt: observedAt as string,
				},
			});
		}
	}

	if (existsSync(ledgerPath)) {
		try {
			const raw = readFileSync(ledgerPath, "utf8");
			for (const line of raw.split(/\r?\n/)) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				let entry: {
					decision?: string;
					decidedAt?: string;
					targetKind?: string;
					targetId?: string;
					rationale?: string;
					projectId?: string;
				};
				try {
					entry = JSON.parse(trimmed);
				} catch {
					darkTelemetry.unreadableDecisionLines += 1;
					continue;
				}
				scannedDecisions += 1;
				if (
					entry.decision !== "postflight_blast_radius_violation" &&
					entry.decision !== "postflight_tcb_unauthorized" &&
					entry.decision !== "postflight_coupling_violation" &&
					entry.decision !== "postflight_git_unavailable"
				) {
					continue;
				}
				if (projectFilterName && (entry.projectId || "").toLowerCase() !== projectFilterName) {
					continue;
				}
				const observedAt = entry.decidedAt;
				const tsMs = observedAt ? new Date(observedAt).getTime() : NaN;
				if (!Number.isFinite(tsMs)) {
					darkTelemetry.invalidTimestamps += 1;
					continue;
				}
				if (tsMs < cutoffMs) continue;

				recordEvent({
					source: "decision_ledger",
					provenance: "trusted_postflight_gate",
					errorClass: entry.decision.toUpperCase(),
					failureOrigin: "cli_protocol",
					harness: "postflight",
					cliVersion: "builtin",
					profile: "postflight-gate",
					model: "deterministic",
					sessionKey: entry.targetId || (observedAt as string),
					warrant: {
						projectId: entry.projectId || "quality-gate",
						failureOrigin: "cli_protocol",
						source: "decision_ledger",
						provenance: "trusted_postflight_gate",
						excerptProvenance: "trusted_postflight_gate",
						excerpt: redactSecretsInText(entry.rationale || entry.decision).slice(0, maxExcerptBytes),
						observedAt: observedAt as string,
					},
				});
			}
		} catch {
			// unreadable ledger ignored safely
		}
	}

	const clusters = [...clusterMap.values()]
		.map((v) => v.cluster)
		.filter((c) => c.count >= minCount)
		.sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen));

	return {
		minedAt: new Date(nowMs).toISOString(),
		iduHome,
		days,
		minCount,
		...(opts.projectPath ? { projectPath: resolve(opts.projectPath) } : {}),
		scannedSessions,
		scannedDecisions,
		totalFailureEvents,
		darkTelemetry,
		clusters,
	};
}

export function formatFailureWarrantsMarkdown(report: FailureMineReport): string {
	const dt = report.darkTelemetry;
	const dtParts: string[] = [];
	if (dt.invalidJsonFiles > 0) dtParts.push(`invalidJson=${dt.invalidJsonFiles}`);
	if (dt.invalidTimestamps > 0) dtParts.push(`invalidTs=${dt.invalidTimestamps}`);
	if (dt.unreadableDecisionLines > 0) dtParts.push(`badDecisions=${dt.unreadableDecisionLines}`);
	const dtSuffix = dtParts.length > 0 ? ` | **DarkTelemetry**: ${dtParts.join(", ")}` : "";

	const lines: string[] = [
		`# IDU-PI Failure Warrants (last ${report.days}d, min-count=${report.minCount})`,
		"",
		`- **Scanned**: ${report.scannedSessions} session records, ${report.scannedDecisions} decision entries | **Events**: ${report.totalFailureEvents} | **Clusters**: ${report.clusters.length}${dtSuffix}`,
		"",
	];
	if (report.clusters.length === 0) {
		lines.push("No recurring failures matched the current window/threshold.");
		return lines.join("\n");
	}
	lines.push("| phi | Error Class | Origin | Harness | CLI Ver | Profile | Model | Count | Sessions | Last Seen |");
	lines.push("| --- | --- | --- | --- | --- | --- | --- | ---: | ---: | --- |");
	for (const c of report.clusters) {
		lines.push(
			`| \`${c.phi}\` | \`${c.errorClass}\` | \`${c.failureOrigin}\` | \`${c.harness}\` | \`${c.cliVersion}\` | \`${c.profile}\` | \`${c.model}\` | ${c.count} | ${c.distinctSessions} | ${c.lastSeen} |`,
		);
	}
	return lines.join("\n");
}

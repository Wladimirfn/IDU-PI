import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { getIduHome } from "./config.js";
import { redactSecretsInText } from "./security-scan.js";
import type { RunRecord } from "./types.js";

export type FailureProvenance = "trusted_core_exit" | "trusted_postflight_gate";

export interface FailureWarrant {
	runId?: string;
	sessionId?: string;
	projectId?: string;
	source: "session_record" | "decision_ledger";
	provenance: FailureProvenance;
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
	harness: string;
	profile: string;
	model: string;
	count: number;
	distinctSessions: number;
	firstSeen: string;
	lastSeen: string;
	provenance: FailureProvenance;
	warrants: FailureWarrant[];
}

export interface FailureMineReport {
	minedAt: string;
	iduHome: string;
	days: number;
	minCount: number;
	scannedSessions: number;
	scannedDecisions: number;
	totalFailureEvents: number;
	clusters: FailureCluster[];
}

export interface MineFailureOptions {
	iduHome?: string;
	days?: number;
	minCount?: number;
	maxExcerptBytes?: number;
	nowMs?: number;
}

const DEFAULT_DAYS = 7;
const DEFAULT_MIN_COUNT = 1;
const DEFAULT_MAX_EXCERPT_BYTES = 2048;

function classifySessionFailure(record: RunRecord): string | null {
	if (record.status === "completed") return null;
	if (record.status === "running" || record.status === "pending") return null;
	if (record.anomalyCode) return record.anomalyCode;
	if (record.status === "timeout") {
		const err = (record.error || "").toLowerCase();
		if (err.includes("hard cap")) return "HARD_CAP_TIMEOUT";
		if (err.includes("inactivity") || err.includes("idle")) return "IDLE_TIMEOUT";
		return "EXECUTION_TIMEOUT";
	}
	// Classify strictly from runner/kernel-owned error metadata, never from untrusted worker resultSummary.
	const kernelErr = (record.error || "").toLowerCase();
	if (kernelErr.includes("403") || kernelErr.includes("model_not_in_plan") || kernelErr.includes("provider not available")) {
		return "ROUTE_OR_PLAN_REJECTED";
	}
	if (kernelErr.includes("weekly limit") || kernelErr.includes("rate limit") || kernelErr.includes("quota")) {
		return "QUOTA_OR_RATE_LIMIT";
	}
	if (kernelErr.includes("enoent") || kernelErr.includes("spawn")) {
		return "SPAWN_FAILED";
	}
	return typeof record.exitCode === "number" ? `EXIT_CODE_${record.exitCode}` : "WORKER_FAILED";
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
	const normPrefix = normDir.endsWith(sep) ? normDir : `${normDir}${sep}`;
	if (!normLog.startsWith(normPrefix) || !existsSync(resolvedLog)) return null;

	try {
		const st = statSync(resolvedLog);
		if (!st.isFile() || st.size === 0) return null;
		const length = Math.min(st.size, maxBytes);
		const byteStart = st.size - length;
		const buf = Buffer.alloc(length);
		const fd = openSync(resolvedLog, "r");
		try {
			readSync(fd, buf, 0, length, byteStart);
		} finally {
			closeSync(fd);
		}
		const sliceSha256 = createHash("sha256").update(buf).digest("hex");
		const excerpt = redactSecretsInText(buf.toString("utf8")).trim();
		return { byteStart, byteEnd: st.size, sliceSha256, excerpt };
	} catch {
		return null;
	}
}

function computePhi(parts: readonly string[]): string {
	return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

/**
 * Deterministically mines recurring worker failures and postflight violations
 * from local `~/.idu` stores without invoking any LLM.
 */
export function mineFailureWarrants(options: MineFailureOptions = {}): FailureMineReport {
	const iduHome = options.iduHome ?? getIduHome();
	const days = Math.max(1, options.days ?? DEFAULT_DAYS);
	const minCount = Math.max(1, options.minCount ?? DEFAULT_MIN_COUNT);
	const maxExcerptBytes = Math.max(256, Math.min(8192, options.maxExcerptBytes ?? DEFAULT_MAX_EXCERPT_BYTES));
	const nowMs = options.nowMs ?? Date.now();
	const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;

	const sessionsDir = join(iduHome, "sessions");
	const logsDir = join(iduHome, "logs");
	const ledgerPath = join(iduHome, "decisions.jsonl");

	let scannedSessions = 0;
	let scannedDecisions = 0;
	let totalFailureEvents = 0;

	const clusterMap = new Map<
		string,
		{
			cluster: FailureCluster;
			sessions: Set<string>;
		}
	>();

	const recordEvent = (params: {
		source: "session_record" | "decision_ledger";
		provenance: FailureProvenance;
		errorClass: string;
		harness: string;
		profile: string;
		model: string;
		sessionKey: string;
		warrant: FailureWarrant;
	}): void => {
		totalFailureEvents += 1;
		const phi = computePhi([
			params.source,
			params.errorClass,
			params.harness,
			params.profile,
			params.model,
		]);
		const existing = clusterMap.get(phi);
		if (!existing) {
			const sessions = new Set<string>([params.sessionKey]);
			clusterMap.set(phi, {
				sessions,
				cluster: {
					phi,
					source: params.source,
					errorClass: params.errorClass,
					harness: params.harness,
					profile: params.profile,
					model: params.model,
					count: 1,
					distinctSessions: 1,
					firstSeen: params.warrant.observedAt,
					lastSeen: params.warrant.observedAt,
					provenance: params.provenance,
					warrants: [params.warrant],
				},
			});
			return;
		}
		existing.sessions.add(params.sessionKey);
		existing.cluster.count += 1;
		existing.cluster.distinctSessions = existing.sessions.size;
		if (params.warrant.observedAt < existing.cluster.firstSeen) {
			existing.cluster.firstSeen = params.warrant.observedAt;
		}
		if (params.warrant.observedAt > existing.cluster.lastSeen) {
			existing.cluster.lastSeen = params.warrant.observedAt;
		}
		if (existing.cluster.warrants.length < 5) {
			existing.cluster.warrants.push(params.warrant);
		}
	};

	if (existsSync(sessionsDir)) {
		for (const name of readdirSync(sessionsDir)) {
			if (!name.endsWith(".json")) continue;
			const fullPath = join(sessionsDir, name);
			let rec: RunRecord;
			try {
				rec = JSON.parse(readFileSync(fullPath, "utf8")) as RunRecord;
			} catch {
				continue;
			}
			if (!rec || typeof rec.runId !== "string" || typeof rec.status !== "string") continue;
			scannedSessions += 1;
			const observedAt = rec.completedAt || rec.startedAt;
			const tsMs = observedAt ? new Date(observedAt).getTime() : NaN;
			if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;

			const errorClass = classifySessionFailure(rec);
			if (!errorClass) continue;

			const tail = readBoundedLogTail(rec.logPath, logsDir, maxExcerptBytes);
			const fallbackExcerpt = redactSecretsInText(rec.error || rec.resultSummary || errorClass).slice(
				0,
				maxExcerptBytes,
			);
			recordEvent({
				source: "session_record",
				provenance: "trusted_core_exit",
				errorClass,
				harness: rec.profile?.harness || "unknown",
				profile: rec.request?.profile || "unknown",
				model: rec.profile?.model || "default",
				sessionKey: rec.sessionId || rec.runId,
				warrant: {
					runId: rec.runId,
					sessionId: rec.sessionId,
					source: "session_record",
					provenance: "trusted_core_exit",
					...(tail
						? {
								logPath: rec.logPath,
								byteStart: tail.byteStart,
								byteEnd: tail.byteEnd,
								sliceSha256: tail.sliceSha256,
								excerpt: tail.excerpt,
							}
						: { excerpt: fallbackExcerpt }),
					observedAt: observedAt || new Date(nowMs).toISOString(),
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
					continue;
				}
				scannedDecisions += 1;
				if (
					entry.decision !== "postflight_blast_radius_violation" &&
					entry.decision !== "postflight_git_unavailable"
				) {
					continue;
				}
				const observedAt = entry.decidedAt || new Date(nowMs).toISOString();
				const tsMs = new Date(observedAt).getTime();
				if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;

				recordEvent({
					source: "decision_ledger",
					provenance: "trusted_postflight_gate",
					errorClass: entry.decision.toUpperCase(),
					harness: "postflight",
					profile: "postflight-gate",
					model: "deterministic",
					sessionKey: entry.targetId || observedAt,
					warrant: {
						projectId: entry.projectId || "quality-gate",
						source: "decision_ledger",
						provenance: "trusted_postflight_gate",
						excerpt: redactSecretsInText(entry.rationale || entry.decision).slice(0, maxExcerptBytes),
						observedAt,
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
		scannedSessions,
		scannedDecisions,
		totalFailureEvents,
		clusters,
	};
}

export function formatFailureWarrantsMarkdown(report: FailureMineReport): string {
	const lines: string[] = [
		`# IDU-PI Failure Warrants (last ${report.days}d, min-count=${report.minCount})`,
		"",
		`- **Scanned**: ${report.scannedSessions} session records, ${report.scannedDecisions} decision entries | **Events**: ${report.totalFailureEvents} | **Clusters**: ${report.clusters.length}`,
		"",
	];
	if (report.clusters.length === 0) {
		lines.push("No recurring failures matched the current window/threshold.");
		return lines.join("\n");
	}
	lines.push("| phi | Error Class | Harness | Profile | Model | Count | Sessions | Last Seen |");
	lines.push("| --- | --- | --- | --- | --- | ---: | ---: | --- |");
	for (const c of report.clusters) {
		lines.push(
			`| \`${c.phi}\` | \`${c.errorClass}\` | \`${c.harness}\` | \`${c.profile}\` | \`${c.model}\` | ${c.count} | ${c.distinctSessions} | ${c.lastSeen} |`,
		);
	}
	return lines.join("\n");
}

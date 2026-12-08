import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { getIduHome } from "./config.js";
import { mineFailureWarrants } from "./failure-miner.js";
import { loadProjectChecks } from "./project-checks.js";
import type { RunRecord } from "./types.js";

export type NativeTestFrameworkName =
	| "vitest"
	| "jest"
	| "node:test"
	| "pytest"
	| "gradle"
	| "cargo"
	| "go"
	| "unknown";

export interface DetectedNativeTestSuite {
	framework: NativeTestFrameworkName;
	testDir: string;
	fileExtension: string;
	runCommand: string;
}

export interface ProjectProfileTelemetry {
	profile: string;
	role: string;
	harness: string;
	model: string;
	totalRuns: number;
	completedRuns: number;
	qualityFailures: number;
	excludedNoiseRuns: number;
	distinctBriefs: number;
	/** Raw run-level success rate excluding provider/host noise. */
	cleanRunSuccessRate: number;
	/** Brief-deduplicated success rate so 1 broken prompt retried 5x does not bias profile quality. */
	briefDedupedSuccessRate: number;
	medianDurationMs: number | null;
	confidence: "low" | "medium" | "high";
}

export interface NativeTestGraduationProposal {
	proposalId: string;
	kind: "native_regression_test" | "declarative_coupling_rule";
	phi: string;
	errorClass: string;
	occurrences: number;
	distinctSessions: number;
	targetPath: string;
	framework: NativeTestFrameworkName;
	rationale: string;
	prChecklist: string[];
}

export interface ProjectTelemetryReport {
	schemaVersion: 1;
	generatedAt: string;
	projectId: string;
	projectPath: string;
	days: number;
	checksFilePresent: boolean;
	checksRulesCount: number;
	nativeTestSuite: DetectedNativeTestSuite;
	scannedProjectRuns: number;
	profiles: ProjectProfileTelemetry[];
	/** Advisory passive routing hints per role (informational only; requires >= 5 distinct briefs). */
	recommendedByRole: Record<
		string,
		{ profile: string; briefDedupedSuccessRate: number; distinctBriefs: number; confidence: "medium" | "high" }
	>;
	nativeTestProposals: NativeTestGraduationProposal[];
	snapshotPath?: string;
}

export interface CollectProjectTelemetryOptions {
	projectPath: string;
	iduHome?: string;
	days?: number;
	nowMs?: number;
	writeSnapshot?: boolean;
}

const EXCLUDED_NOISE_CLASSES = new Set([
	"QUOTA_EXHAUSTED",
	"AUTH_EXPIRED",
	"MODEL_NOT_IN_PLAN",
	"PROVIDER_UNAVAILABLE",
	"HOST_WINDOWS_FS_OR_DEFENDER",
	"SPAWN_BINARY_NOT_FOUND",
	"SPAWN_FAILED",
]);

function normalizePathKey(p: string): string {
	const resolved = resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isExcludedNoise(rec: RunRecord): boolean {
	if (rec.failureOrigin === "provider_or_account" || rec.failureOrigin === "host_os") return true;
	if (rec.errorClass && EXCLUDED_NOISE_CLASSES.has(rec.errorClass)) return true;
	return false;
}

function extractRolePrefix(profileName: string): string {
	const m = profileName.match(/^([a-z]+)-\d+$/i);
	return m ? m[1].toLowerCase() : profileName.toLowerCase();
}

function computeMedian(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function detectNativeTestFramework(repoRoot: string): DetectedNativeTestSuite {
	const pkgPath = join(repoRoot, "package.json");
	if (existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
				scripts?: Record<string, string>;
				devDependencies?: Record<string, string>;
				dependencies?: Record<string, string>;
			};
			const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
			const testScript = (pkg.scripts?.test ?? "").toLowerCase();
			const testDir = existsSync(join(repoRoot, "tests")) ? "tests" : "test";
			const isTs = existsSync(join(repoRoot, "tsconfig.json"));
			const ext = isTs ? ".test.ts" : ".test.mjs";

			if (deps.vitest || testScript.includes("vitest")) {
				return { framework: "vitest", testDir, fileExtension: ext, runCommand: "npx vitest run" };
			}
			if (deps.jest || testScript.includes("jest")) {
				return { framework: "jest", testDir, fileExtension: ext, runCommand: "npx jest" };
			}
			return {
				framework: "node:test",
				testDir,
				fileExtension: ext,
				runCommand: pkg.scripts?.test ? "npm test" : "node --test",
			};
		} catch {
			// fall through
		}
	}

	if (existsSync(join(repoRoot, "pyproject.toml")) || existsSync(join(repoRoot, "pytest.ini"))) {
		return { framework: "pytest", testDir: "tests", fileExtension: ".py", runCommand: "pytest" };
	}
	if (
		existsSync(join(repoRoot, "build.gradle.kts")) ||
		existsSync(join(repoRoot, "build.gradle")) ||
		existsSync(join(repoRoot, "settings.gradle.kts")) ||
		existsSync(join(repoRoot, "settings.gradle")) ||
		existsSync(join(repoRoot, "gradlew")) ||
		existsSync(join(repoRoot, "gradlew.bat"))
	) {
		const isKotlin =
			existsSync(join(repoRoot, "build.gradle.kts")) ||
			existsSync(join(repoRoot, "settings.gradle.kts")) ||
			existsSync(join(repoRoot, "app", "build.gradle.kts"));
		const testDir = existsSync(join(repoRoot, "app", "src", "test")) ? "app/src/test" : "src/test";
		const runCommand = existsSync(join(repoRoot, "gradlew.bat"))
			? ".\\gradlew.bat test"
			: existsSync(join(repoRoot, "gradlew"))
				? "./gradlew test"
				: "gradle test";
		return {
			framework: "gradle",
			testDir,
			fileExtension: isKotlin ? "Test.kt" : "Test.java",
			runCommand,
		};
	}
	if (existsSync(join(repoRoot, "Cargo.toml"))) {
		return { framework: "cargo", testDir: "tests", fileExtension: ".rs", runCommand: "cargo test" };
	}
	if (existsSync(join(repoRoot, "go.mod"))) {
		return { framework: "go", testDir: ".", fileExtension: "_test.go", runCommand: "go test ./..." };
	}

	return { framework: "unknown", testDir: "tests", fileExtension: ".test.txt", runCommand: "run project test suite" };
}

export function getProjectTelemetrySnapshotPath(projectPath: string, iduHome?: string): string {
	const resolved = resolve(projectPath);
	const safeName = basename(resolved)
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "") || "project";
	const pathHash = createHash("sha256").update(normalizePathKey(resolved)).digest("hex").slice(0, 8);
	return join(iduHome ?? getIduHome(), "project-telemetry", `${safeName}-${pathHash}.json`);
}

function writeJsonAtomicLocal(filePath: string, data: unknown): void {
	const dir = join(filePath, "..");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	const serialized = JSON.stringify(data, null, 2) + "\n";
	writeFileSync(tmp, serialized, "utf8");
	try {
		renameSync(tmp, filePath);
	} catch {
		writeFileSync(filePath, serialized, "utf8");
	}
}

/**
 * Passively aggregates per-project profile telemetry and native PR test
 * graduation proposals at $0 from real runs. Strictly isolated by `projectPath`
 * so failures from Project A never leak into Project B.
 */
export function collectProjectTelemetry(opts: CollectProjectTelemetryOptions): ProjectTelemetryReport {
	const iduHome = opts.iduHome ?? getIduHome();
	const projectPath = resolve(opts.projectPath);
	const projectNorm = normalizePathKey(projectPath);
	const projectId = basename(projectPath) || "project";
	const days = Math.max(1, opts.days ?? 14);
	const nowMs = opts.nowMs ?? Date.now();
	const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;

	const sessionsDir = join(iduHome, "sessions");
	const checks = loadProjectChecks(projectPath);
	const nativeTestSuite = detectNativeTestFramework(projectPath);

	interface ProfileBucket {
		profile: string;
		harness: string;
		model: string;
		totalRuns: number;
		completedRuns: number;
		qualityFailures: number;
		excludedNoiseRuns: number;
		durations: number[];
		/** briefKey -> true if at least one run succeeded, false if all failed. */
		briefOutcomes: Map<string, boolean>;
	}

	const buckets = new Map<string, ProfileBucket>();
	let scannedProjectRuns = 0;

	if (existsSync(sessionsDir)) {
		let files: string[] = [];
		try {
			files = readdirSync(sessionsDir).filter((f) => f.endsWith(".json"));
		} catch {
			files = [];
		}

		for (const file of files) {
			let rec: RunRecord;
			try {
				rec = JSON.parse(readFileSync(join(sessionsDir, file), "utf8")) as RunRecord;
			} catch {
				continue;
			}
			if (!rec || typeof rec.runId !== "string" || typeof rec.status !== "string") continue;
			if (rec.status === "running" || rec.status === "pending") continue;
			if (!rec.request?.workingDir || normalizePathKey(rec.request.workingDir) !== projectNorm) continue;

			const tsStr = rec.completedAt || rec.startedAt;
			const tsMs = tsStr ? new Date(tsStr).getTime() : NaN;
			if (!Number.isFinite(tsMs) || tsMs < cutoffMs) continue;

			scannedProjectRuns += 1;
			const profileName = rec.request?.profile || "unknown";
			const harness = rec.profile?.harness || "unknown";
			const model = rec.reportedModel || rec.profile?.model || "default";

			let bucket = buckets.get(profileName);
			if (!bucket) {
				bucket = {
					profile: profileName,
					harness,
					model,
					totalRuns: 0,
					completedRuns: 0,
					qualityFailures: 0,
					excludedNoiseRuns: 0,
					durations: [],
					briefOutcomes: new Map<string, boolean>(),
				};
				buckets.set(profileName, bucket);
			} else {
				bucket.harness = harness;
				bucket.model = model;
			}

			if (rec.status !== "completed" && isExcludedNoise(rec)) {
				bucket.excludedNoiseRuns += 1;
				continue;
			}

			bucket.totalRuns += 1;
			const succeeded = rec.status === "completed";
			if (succeeded) {
				bucket.completedRuns += 1;
			} else {
				bucket.qualityFailures += 1;
			}

			const durationMs =
				typeof rec.elapsedMs === "number" && rec.elapsedMs > 0
					? rec.elapsedMs
					: rec.startedAt && rec.completedAt
						? new Date(rec.completedAt).getTime() - new Date(rec.startedAt).getTime()
						: NaN;
			if (Number.isFinite(durationMs) && durationMs > 0) {
				bucket.durations.push(durationMs);
			}

			const briefKey = rec.briefHash || rec.runId;
			const prev = bucket.briefOutcomes.get(briefKey);
			bucket.briefOutcomes.set(briefKey, prev === true || succeeded);
		}
	}

	const profiles: ProjectProfileTelemetry[] = [...buckets.values()]
		.map((b) => {
			const distinctBriefs = b.briefOutcomes.size;
			const briefWins = [...b.briefOutcomes.values()].filter(Boolean).length;
			const cleanRunSuccessRate = b.totalRuns > 0 ? b.completedRuns / b.totalRuns : 0;
			const briefDedupedSuccessRate = distinctBriefs > 0 ? briefWins / distinctBriefs : 0;
			const confidence: "low" | "medium" | "high" =
				distinctBriefs >= 10 ? "high" : distinctBriefs >= 5 ? "medium" : "low";
			return {
				profile: b.profile,
				role: extractRolePrefix(b.profile),
				harness: b.harness,
				model: b.model,
				totalRuns: b.totalRuns,
				completedRuns: b.completedRuns,
				qualityFailures: b.qualityFailures,
				excludedNoiseRuns: b.excludedNoiseRuns,
				distinctBriefs,
				cleanRunSuccessRate,
				briefDedupedSuccessRate,
				medianDurationMs: computeMedian(b.durations),
				confidence,
			};
		})
		.sort(
			(a, b) =>
				b.briefDedupedSuccessRate - a.briefDedupedSuccessRate ||
				b.distinctBriefs - a.distinctBriefs ||
				a.profile.localeCompare(b.profile),
		);

	const recommendedByRole: ProjectTelemetryReport["recommendedByRole"] = {};
	for (const p of profiles) {
		if (p.confidence === "low") continue;
		const existing = recommendedByRole[p.role];
		if (
			!existing ||
			p.briefDedupedSuccessRate > existing.briefDedupedSuccessRate ||
			(p.briefDedupedSuccessRate === existing.briefDedupedSuccessRate &&
				p.distinctBriefs > existing.distinctBriefs)
		) {
			recommendedByRole[p.role] = {
				profile: p.profile,
				briefDedupedSuccessRate: p.briefDedupedSuccessRate,
				distinctBriefs: p.distinctBriefs,
				confidence: p.confidence,
			};
		}
	}

	// Build native PR test-graduation proposals (never shadow scripts in .idu/vaccines/)
	const mined = mineFailureWarrants({ iduHome, projectPath, days, minCount: 2, nowMs });
	const nativeTestProposals: NativeTestGraduationProposal[] = [];

	for (const cluster of mined.clusters) {
		if (cluster.failureOrigin === "provider_or_account" || cluster.failureOrigin === "host_os") continue;
		if (cluster.distinctSessions < 2) continue;

		const isPostflight = cluster.source === "decision_ledger";
		const slug = `${cluster.errorClass}-${cluster.phi.slice(0, 6)}`
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-");

		if (isPostflight) {
			nativeTestProposals.push({
				proposalId: `prop-${cluster.phi.slice(0, 8)}`,
				kind: "declarative_coupling_rule",
				phi: cluster.phi,
				errorClass: cluster.errorClass,
				occurrences: cluster.count,
				distinctSessions: cluster.distinctSessions,
				targetPath: ".idu/checks.json",
				framework: nativeTestSuite.framework,
				rationale: `Recurring ${cluster.errorClass} (${cluster.count}x across ${cluster.distinctSessions} sessions) in ${projectId}. Capture the recurring file dependency as a declarative coupling rule in .idu/checks.json via PR.`,
				prChecklist: [
					"Add declarative whenChanged -> requireAlsoChanged rule in .idu/checks.json (zero executable code)",
					"Verify postflight catches a missing coupled file and passes when both files are updated",
				],
			});
		} else {
			const targetFile =
				nativeTestSuite.framework === "pytest"
					? `${nativeTestSuite.testDir}/test_regression_${slug.replace(/-/g, "_")}.py`
					: `${nativeTestSuite.testDir}/regression-${slug}${nativeTestSuite.fileExtension}`;
			nativeTestProposals.push({
				proposalId: `prop-${cluster.phi.slice(0, 8)}`,
				kind: "native_regression_test",
				phi: cluster.phi,
				errorClass: cluster.errorClass,
				occurrences: cluster.count,
				distinctSessions: cluster.distinctSessions,
				targetPath: targetFile,
				framework: nativeTestSuite.framework,
				rationale: `Recurring ${cluster.errorClass} on ${cluster.profile} (${cluster.count}x across ${cluster.distinctSessions} sessions) in ${projectId}. Graduate into a permanent native ${nativeTestSuite.framework} regression test via PR so it runs in CI even without idu-pi.`,
				prChecklist: [
					`Write minimal native ${nativeTestSuite.framework} test at ${targetFile}`,
					`Verify it passes under "${nativeTestSuite.runCommand}"`,
					"Open PR for human review (never execute autogenerated scripts outside Git)",
				],
			});
		}
	}

	const report: ProjectTelemetryReport = {
		schemaVersion: 1,
		generatedAt: new Date(nowMs).toISOString(),
		projectId,
		projectPath,
		days,
		checksFilePresent: checks.present,
		checksRulesCount: checks.doc.couplingRules.length,
		nativeTestSuite,
		scannedProjectRuns,
		profiles,
		recommendedByRole,
		nativeTestProposals,
	};

	if (opts.writeSnapshot) {
		const snapshotPath = getProjectTelemetrySnapshotPath(projectPath, iduHome);
		report.snapshotPath = snapshotPath;
		writeJsonAtomicLocal(snapshotPath, report);
	}

	return report;
}

export function formatProjectTelemetryMarkdown(report: ProjectTelemetryReport): string {
	const lines: string[] = [
		`# IDU-PI Project Immunity — ${report.projectId} (last ${report.days}d)`,
		"",
		`- **Project**: \`${report.projectPath}\``,
		`- **Declarative checks**: ${report.checksFilePresent ? `.idu/checks.json (${report.checksRulesCount} rule(s))` : "none (.idu/checks.json not present)"}`,
		`- **Native test suite**: \`${report.nativeTestSuite.framework}\` (\`${report.nativeTestSuite.runCommand}\`)`,
		`- **Scanned runs**: ${report.scannedProjectRuns} | **Profiles**: ${report.profiles.length} | **PR Proposals**: ${report.nativeTestProposals.length}`,
		"",
	];

	if (report.profiles.length > 0) {
		lines.push("## Passive Profile Telemetry (isolated to this project)");
		lines.push("| Profile | Harness | Model | Clean Runs | Briefs | Brief Success | Noise Excluded | Confidence |");
		lines.push("| --- | --- | --- | ---: | ---: | ---: | ---: | --- |");
		for (const p of report.profiles) {
			lines.push(
				`| \`${p.profile}\` | \`${p.harness}\` | \`${p.model}\` | ${p.totalRuns} | ${p.distinctBriefs} | ${(p.briefDedupedSuccessRate * 100).toFixed(0)}% | ${p.excludedNoiseRuns} | ${p.confidence} |`,
			);
		}
		lines.push("");
	}

	if (report.nativeTestProposals.length > 0) {
		lines.push("## Native Test / Coupling Rule Graduation Proposals (via PR)");
		for (const prop of report.nativeTestProposals) {
			lines.push(
				`- **${prop.proposalId}** (\`${prop.kind}\` -> \`${prop.targetPath}\`): ${prop.rationale}`,
			);
		}
		lines.push("");
	}

	return lines.join("\n");
}

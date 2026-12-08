import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildWorkerBrief, collectBoundedGitContext } from "../src/brief.js";
import {
	evaluateAdmission,
	HARD_FREE_RAM_FLOOR_BYTES,
} from "../src/ecosystem/admission.js";
import { DEFAULT_THRESHOLDS } from "../src/ecosystem/roles.js";

const GiB = 1024 ** 3;

test("collectBoundedGitContext injects branch, recent log, and referenced commit --stat at $0 while ignoring non-commit hex", () => {
	const repoDir = mkdtempSync(join(tmpdir(), "idu-brief-git-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: repoDir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
		writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
		execFileSync("git", ["add", "app.ts"], { cwd: repoDir });
		execFileSync("git", ["commit", "-q", "-m", "feat: initial app"], { cwd: repoDir });
		const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
			cwd: repoDir,
			encoding: "utf8",
		}).trim();

		const ctx = collectBoundedGitContext(
			repoDir,
			`Audit commit ${sha} and also check hex deadbeef9999`,
		);
		assert.ok(ctx, "git context should be collected on a valid git repo");
		assert.match(ctx!, /Git Context \(host-provided, read-only\):/);
		assert.match(ctx!, /feat: initial app/);
		assert.match(ctx!, new RegExp(`Commit ${sha} \\(--stat\\):`));
		assert.match(ctx!, /app\.ts/);
		assert.match(ctx!, /changed line ranges/i);
		assert.match(ctx!, /@@ -0,0 \+1 @@/);
		assert.ok(!ctx!.includes("Commit deadbeef9999"), "non-commit hex strings must be ignored");

		const brief = buildWorkerBrief({
			role: "explore",
			cwd: repoDir,
			task: `Inspect commit ${sha} for regressions`,
		});
		assert.match(brief.prompt, /Git Context \(host-provided, read-only\):/);
		assert.match(brief.prompt, /app\.ts/);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

test("admission.ts queues spawns immediately below 1.5 GiB hard free-RAM floor without waiting 120s", () => {
	// 0.92 GiB free on 16 GiB host at t=0 (sustained=0ms < 120_000ms)
	const burstSnapshot = {
		hardware: {
			schemaVersion: 1 as const,
			capturedAt: new Date().toISOString(),
			platform: "win32" as const,
			arch: "x64",
			bootId: "boot-1",
			cpu: { vendor: "amd" as const, model: "test", physicalCores: 8, logicalCores: 16, temperatureC: null, temperatureReason: null },
			memory: { totalBytes: 16 * GiB, availableBytes: Math.round(0.92 * GiB), usedPercent: 94.25 },
			gpus: [],
			volumes: [],
			volumeRoles: { primaryOs: "C:", fastScratch: null, coldVault: null },
			thresholds: { ...DEFAULT_THRESHOLDS, ramSustainedMs: 120_000 },
		},
		live: {
			schemaVersion: 1 as const,
			capturedAt: new Date().toISOString(),
			bootId: "boot-1",
			memory: { totalBytes: 16 * GiB, availableBytes: Math.round(0.92 * GiB), usedPercent: 94.25 },
			cpuLoadPct: 40,
			gpus: [],
			volumes: [],
		},
		flags: { userActiveHeavy: [] },
	};

	const decision = evaluateAdmission({
		requestedWorkers: 1,
		profileName: "explore-1",
		snapshot: burstSnapshot,
		nowMs: 1000,
	});
	assert.equal(HARD_FREE_RAM_FLOOR_BYTES, Math.round(1.5 * GiB));
	assert.equal(decision.action, "queue", "0.92 GiB free must trigger instant queue without waiting 120s");
	assert.equal(decision.allowedConcurrency, 0);
	assert.equal(decision.lowerWorkerPriority, true);
	assert.equal(decision.pauseDiskScan, true);
	assert.ok(decision.reasons.some((r) => /instant RAM floor/i.test(r)));

	// Healthy 4 GiB free still proceeds cleanly
	const healthySnapshot = {
		...burstSnapshot,
		live: {
			...burstSnapshot.live,
			memory: { totalBytes: 16 * GiB, availableBytes: 4 * GiB, usedPercent: 75 },
		},
	};
	const okDecision = evaluateAdmission({
		requestedWorkers: 1,
		profileName: "explore-1",
		snapshot: healthySnapshot,
		nowMs: 1000,
	});
	assert.equal(okDecision.action, "proceed");
	assert.equal(okDecision.allowedConcurrency, 1);
});

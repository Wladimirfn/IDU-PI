import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runPostflight, runPreflight } from "../src/quality.js";

test("preflight baseline excludes pre-existing dirty files from postflight blast-radius noise", () => {
	const repoDir = mkdtempSync(join(tmpdir(), "idu-baseline-repo-"));
	const iduHome = mkdtempSync(join(tmpdir(), "idu-baseline-home-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: repoDir });
		writeFileSync(join(repoDir, "dirty-before.txt"), "already dirty before task\n", "utf8");

		const pre = runPreflight({
			request: "Add feature module",
			expectedFiles: ["src/feature.ts"],
			cwd: repoDir,
			iduHome,
		});
		assert.equal(pre.gitAvailable, true);
		assert.deepEqual(pre.baselineFiles, ["dirty-before.txt"]);

		mkdirSync(join(repoDir, "src"), { recursive: true });
		writeFileSync(join(repoDir, "src", "feature.ts"), "export const ok = true;\n", "utf8");

		const post = runPostflight({
			taskId: "baseline-clean",
			expectedFiles: ["src/feature.ts"],
			cwd: repoDir,
			iduHome,
		});
		assert.equal(post.baselineUsed, true);
		assert.deepEqual(post.preExistingDirtyFiles, ["dirty-before.txt"]);
		assert.deepEqual(post.observedChangedFiles, ["src/feature.ts"]);
		assert.deepEqual(post.unexpectedFiles, []);
		assert.equal(post.matchesIntent, true);
		assert.equal(post.blastRadiusSafe, true);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("postflight blocks unauthorized TCB touches under broad wildcards and preflight flags pre-dirty TCB files", () => {
	const repoDir = mkdtempSync(join(tmpdir(), "idu-tcb-block-repo-"));
	const iduHome = mkdtempSync(join(tmpdir(), "idu-tcb-block-home-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: repoDir });
		mkdirSync(join(repoDir, "src"), { recursive: true });

		// Baseline is clean at preflight
		runPreflight({
			request: "Edit src files",
			expectedFiles: ["src/**"],
			cwd: repoDir,
			iduHome,
		});

		// Worker modifies a TCB file covered only by a broad wildcard `src/**`
		writeFileSync(join(repoDir, "src", "mcp-server.ts"), "// unauthorized edit\n", "utf8");

		const postWildcard = runPostflight({
			taskId: "tcb-wildcard-attempt",
			expectedFiles: ["src/**"],
			cwd: repoDir,
			iduHome,
		});
		assert.equal(postWildcard.matchesIntent, true);
		assert.equal(postWildcard.tcbTouched, true);
		assert.deepEqual(postWildcard.unauthorizedTcbFiles, ["src/mcp-server.ts"]);
		assert.equal(postWildcard.blastRadiusSafe, false, "broad wildcard must NOT authorize TCB modifications");

		// Explicit non-wildcard declaration authorizes the TCB edit
		const postExplicit = runPostflight({
			taskId: "tcb-explicit",
			expectedFiles: ["src/mcp-server.ts"],
			cwd: repoDir,
			iduHome,
		});
		assert.equal(postExplicit.tcbTouched, true);
		assert.deepEqual(postExplicit.unauthorizedTcbFiles, []);
		assert.equal(postExplicit.blastRadiusSafe, true);

		// A subsequent preflight omitting expectedFiles still escalates because TCB is dirty in the worktree
		const preDirtyTcb = runPreflight({
			request: "Touch unrelated docs",
			expectedFiles: ["README.md"],
			cwd: repoDir,
			iduHome,
		});
		assert.equal(preDirtyTcb.tcbTouched, true);
		assert.equal(preDirtyTcb.risk, "high");
		assert.equal(preDirtyTcb.okToProceed, false);
		assert.deepEqual(preDirtyTcb.tcbTouchedFiles, ["src/mcp-server.ts"]);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
		rmSync(iduHome, { recursive: true, force: true });
	}
});

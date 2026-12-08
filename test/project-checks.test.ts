import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { evaluateProjectChecks, loadProjectChecks } from "../src/project-checks.js";
import { runPostflight, runPreflight } from "../src/quality.js";

test("declarative .idu/checks.json blocks postflight on missing coupled files, validates package scripts strictly, and passes when satisfied", () => {
	const repoDir = mkdtempSync(join(tmpdir(), "idu-checks-repo-"));
	const iduHome = mkdtempSync(join(tmpdir(), "idu-checks-home-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: repoDir });
		mkdirSync(join(repoDir, ".idu"), { recursive: true });
		mkdirSync(join(repoDir, "prisma"), { recursive: true });
		mkdirSync(join(repoDir, "src", "generated"), { recursive: true });

		writeFileSync(
			join(repoDir, "package.json"),
			JSON.stringify({
				name: "sample-app",
				scripts: {
					test: "vitest run",
					"test:schema": "vitest run tests/schema.test.ts",
				},
			}),
			"utf8",
		);

		writeFileSync(
			join(repoDir, ".idu", "checks.json"),
			JSON.stringify({
				schemaVersion: 1,
				couplingRules: [
					{
						id: "prisma-client-sync",
						description: "Schema changes require regenerating src/generated/**",
						whenChanged: ["prisma/schema.prisma"],
						requireAlsoChanged: ["src/generated/**"],
						recommendedPackageScript: "test:schema",
						severity: "error",
					},
					{
						id: "reject-shell-injection-script",
						description: "Must reject arbitrary shell strings in script ref",
						whenChanged: ["prisma/schema.prisma"],
						recommendedPackageScript: "test && calc.exe",
						severity: "warn",
					},
				],
			}),
			"utf8",
		);

		// Baseline before task (includes .idu/checks.json and package.json)
		runPreflight({
			request: "Update Prisma schema",
			expectedFiles: ["prisma/schema.prisma", "src/generated/**"],
			cwd: repoDir,
			iduHome,
		});

		// Touch ONLY prisma/schema.prisma (forgetting src/generated/**)
		writeFileSync(join(repoDir, "prisma", "schema.prisma"), "model User { id Int @id }\n", "utf8");

		const postBlocked = runPostflight({
			taskId: "prisma-missing-gen",
			expectedFiles: ["prisma/schema.prisma", "src/generated/**"],
			cwd: repoDir,
			iduHome,
		});
		assert.equal(postBlocked.matchesIntent, true);
		assert.equal(postBlocked.blastRadiusSafe, false, "error-severity coupling violation must block blastRadiusSafe");
		assert.equal(postBlocked.couplingViolations.length, 1);
		assert.equal(postBlocked.couplingViolations[0].ruleId, "prisma-client-sync");
		assert.deepEqual(postBlocked.recommendedScripts, ["test:schema"]);

		const ledgerRaw = readFileSync(join(iduHome, "decisions.jsonl"), "utf8");
		assert.match(ledgerRaw, /postflight_coupling_violation/);

		// Verify unsafe shell string was rejected into invalidScriptRefs
		const directEval = evaluateProjectChecks(["prisma/schema.prisma"], repoDir);
		assert.deepEqual(directEval.recommendedScripts, ["test:schema"]);
		assert.equal(directEval.invalidScriptRefs.length, 1);
		assert.equal(directEval.invalidScriptRefs[0].ruleId, "reject-shell-injection-script");

		// Now regenerate src/generated/client.ts -> postflight passes cleanly!
		writeFileSync(join(repoDir, "src", "generated", "client.ts"), "export const User = {};\n", "utf8");
		const postClean = runPostflight({
			taskId: "prisma-synced",
			expectedFiles: ["prisma/schema.prisma", "src/generated/**"],
			cwd: repoDir,
			iduHome,
		});
		assert.equal(postClean.blastRadiusSafe, true);
		assert.deepEqual(postClean.couplingViolations, []);
		assert.deepEqual(postClean.recommendedScripts, ["test:schema"]);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("malformed .idu/checks.json fails open with parseError instead of crashing", () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-checks-corrupt-"));
	try {
		mkdirSync(join(dir, ".idu"), { recursive: true });
		writeFileSync(join(dir, ".idu", "checks.json"), "{not-valid-json", "utf8");
		const loaded = loadProjectChecks(dir);
		assert.equal(loaded.present, true);
		assert.equal(loaded.valid, false);
		assert.ok(loaded.parseError);

		const evaluated = evaluateProjectChecks(["src/app.ts"], dir);
		assert.equal(evaluated.checksFileValid, false);
		assert.deepEqual(evaluated.violations, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test(".idu/checks.json prefixed with Windows PowerShell UTF-8 BOM (0xEF 0xBB 0xBF) parses and enforces coupling rules cleanly", () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-checks-bom-"));
	try {
		mkdirSync(join(dir, ".idu"), { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			`\uFEFF${JSON.stringify({ name: "win-app", scripts: { test: "node --test" } })}`,
			"utf8",
		);
		writeFileSync(
			join(dir, ".idu", "checks.json"),
			`\uFEFF${JSON.stringify({
				schemaVersion: 1,
				couplingRules: [
					{
						id: "bom-rule",
						description: "BOM test rule",
						whenChanged: ["src/a.ts"],
						requireAlsoChanged: ["tests/a.test.ts"],
						recommendedPackageScript: "test",
						severity: "error",
					},
				],
			})}`,
			"utf8",
		);

		const loaded = loadProjectChecks(dir);
		assert.equal(loaded.valid, true, `BOM-prefixed checks.json must parse cleanly, got: ${loaded.parseError}`);
		const evaluated = evaluateProjectChecks(["src/a.ts"], dir);
		assert.equal(evaluated.violations.length, 1);
		assert.equal(evaluated.violations[0].ruleId, "bom-rule");
		assert.deepEqual(evaluated.recommendedScripts, ["test"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

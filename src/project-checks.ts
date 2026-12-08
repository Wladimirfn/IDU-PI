import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type CouplingRuleSeverity = "error" | "warn";

export interface CouplingRule {
	id: string;
	description: string;
	/** File paths or globs that trigger this rule when changed. */
	whenChanged: string[];
	/** File paths or globs where at least one must also be changed when triggered. */
	requireAlsoChanged?: string[];
	/** Optional allowlisted script key in package.json#scripts (advisory hint only, NEVER shell-executed here). */
	recommendedPackageScript?: string;
	severity?: CouplingRuleSeverity;
}

export interface ProjectChecksDocument {
	schemaVersion: 1;
	couplingRules: CouplingRule[];
}

export interface CouplingViolation {
	ruleId: string;
	description: string;
	severity: CouplingRuleSeverity;
	triggeredBy: string[];
	missingPatterns: string[];
	recommendedScript?: string;
}

export interface ProjectChecksEvaluation {
	checksFilePresent: boolean;
	checksFileValid: boolean;
	parseError?: string;
	rulesEvaluated: number;
	violations: CouplingViolation[];
	recommendedScripts: string[];
	invalidScriptRefs: Array<{ ruleId: string; scriptName: string }>;
}

const SAFE_SCRIPT_KEY_RE = /^[a-zA-Z0-9:._-]+$/;

function globToRegExp(pattern: string): RegExp {
	let re = "^";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				if (pattern[i + 2] === "/") {
					re += "(?:.*/)?";
					i += 2;
				} else {
					re += ".*";
					i += 1;
				}
			} else {
				re += "[^/]*";
			}
		} else if (ch === "?") {
			re += "[^/]";
		} else {
			re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	re += "$";
	return new RegExp(re);
}

function matchesPattern(filePath: string, pattern: string): boolean {
	const normFile = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
	const normPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!normFile || !normPattern) return false;
	if (normFile === normPattern) return true;
	if (normPattern.includes("*") || normPattern.includes("?")) {
		return globToRegExp(normPattern).test(normFile);
	}
	const dirPrefix = normPattern.endsWith("/") ? normPattern : `${normPattern}/`;
	return normFile.startsWith(dirPrefix);
}

function stripUtf8Bom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readPackageScriptKeys(repoRoot: string): Set<string> {
	const pkgPath = join(repoRoot, "package.json");
	if (!existsSync(pkgPath)) return new Set();
	try {
		const pkg = JSON.parse(stripUtf8Bom(readFileSync(pkgPath, "utf8"))) as { scripts?: unknown };
		if (pkg && pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)) {
			return new Set(Object.keys(pkg.scripts as Record<string, unknown>));
		}
	} catch {
		// unreadable package.json yields empty allowlist
	}
	return new Set();
}

export function getProjectChecksPath(repoRoot: string): string {
	return join(repoRoot, ".idu", "checks.json");
}

/**
 * Loads declarative, git-versioned coupling rules from `<repoRoot>/.idu/checks.json`.
 * Pure data only: never executes code, never evaluates shell strings, fails open
 * with an explicit `parseError` if malformed.
 */
export function loadProjectChecks(repoRoot: string): {
	present: boolean;
	valid: boolean;
	doc: ProjectChecksDocument;
	parseError?: string;
} {
	const checksPath = getProjectChecksPath(repoRoot);
	if (!existsSync(checksPath)) {
		return {
			present: false,
			valid: true,
			doc: { schemaVersion: 1, couplingRules: [] },
		};
	}

	try {
		const parsed = JSON.parse(stripUtf8Bom(readFileSync(checksPath, "utf8"))) as Partial<ProjectChecksDocument>;
		if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.couplingRules)) {
			return {
				present: true,
				valid: false,
				doc: { schemaVersion: 1, couplingRules: [] },
				parseError: "Expected object with couplingRules array in .idu/checks.json",
			};
		}

		const rules: CouplingRule[] = [];
		for (const raw of parsed.couplingRules) {
			if (!raw || typeof raw !== "object") continue;
			const id = typeof raw.id === "string" ? raw.id.trim() : "";
			const whenChanged = Array.isArray(raw.whenChanged)
				? raw.whenChanged.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
				: [];
			if (!id || whenChanged.length === 0) continue;

			const requireAlsoChanged = Array.isArray(raw.requireAlsoChanged)
				? raw.requireAlsoChanged.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
				: undefined;
			const recommendedPackageScript =
				typeof raw.recommendedPackageScript === "string" && raw.recommendedPackageScript.trim()
					? raw.recommendedPackageScript.trim()
					: undefined;
			const severity: CouplingRuleSeverity = raw.severity === "warn" ? "warn" : "error";

			rules.push({
				id,
				description: typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : id,
				whenChanged,
				...(requireAlsoChanged && requireAlsoChanged.length > 0 ? { requireAlsoChanged } : {}),
				...(recommendedPackageScript ? { recommendedPackageScript } : {}),
				severity,
			});
		}

		return {
			present: true,
			valid: true,
			doc: { schemaVersion: 1, couplingRules: rules },
		};
	} catch (err) {
		return {
			present: true,
			valid: false,
			doc: { schemaVersion: 1, couplingRules: [] },
			parseError: err instanceof Error ? err.message : String(err),
		};
	}
}

export function evaluateProjectChecks(
	changedFiles: string[],
	repoRoot: string,
): ProjectChecksEvaluation {
	const loaded = loadProjectChecks(repoRoot);
	if (!loaded.present || !loaded.valid) {
		return {
			checksFilePresent: loaded.present,
			checksFileValid: loaded.valid,
			...(loaded.parseError ? { parseError: loaded.parseError } : {}),
			rulesEvaluated: 0,
			violations: [],
			recommendedScripts: [],
			invalidScriptRefs: [],
		};
	}

	const normalizedFiles = changedFiles.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, ""));
	const pkgScripts = readPackageScriptKeys(repoRoot);
	const violations: CouplingViolation[] = [];
	const recommendedScriptsSet = new Set<string>();
	const invalidScriptRefs: Array<{ ruleId: string; scriptName: string }> = [];

	for (const rule of loaded.doc.couplingRules) {
		const triggeredBy = normalizedFiles.filter((f) =>
			rule.whenChanged.some((pat) => matchesPattern(f, pat)),
		);
		if (triggeredBy.length === 0) continue;

		let validScriptRef: string | undefined;
		if (rule.recommendedPackageScript) {
			if (
				SAFE_SCRIPT_KEY_RE.test(rule.recommendedPackageScript) &&
				pkgScripts.has(rule.recommendedPackageScript)
			) {
				validScriptRef = rule.recommendedPackageScript;
				recommendedScriptsSet.add(validScriptRef);
			} else {
				invalidScriptRefs.push({
					ruleId: rule.id,
					scriptName: rule.recommendedPackageScript,
				});
			}
		}

		if (rule.requireAlsoChanged && rule.requireAlsoChanged.length > 0) {
			const satisfied = normalizedFiles.some((f) =>
				rule.requireAlsoChanged!.some((pat) => matchesPattern(f, pat)),
			);
			if (!satisfied) {
				violations.push({
					ruleId: rule.id,
					description: rule.description,
					severity: rule.severity ?? "error",
					triggeredBy,
					missingPatterns: rule.requireAlsoChanged,
					...(validScriptRef ? { recommendedScript: validScriptRef } : {}),
				});
			}
		}
	}

	return {
		checksFilePresent: true,
		checksFileValid: true,
		rulesEvaluated: loaded.doc.couplingRules.length,
		violations,
		recommendedScripts: [...recommendedScriptsSet].sort(),
		invalidScriptRefs,
	};
}

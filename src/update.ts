/**
 * `idu-pi update`: applies the right update mechanism for each tool's source
 * and verifies the version afterwards (#729).
 *
 * - idu-pi (git checkout): refuses a dirty tree, fast-forwards the upstream,
 *   reinstalls dependencies only when the manifest or lockfile changed, builds,
 *   checks `idu-pi --version`, and prints the commits it brought in.
 * - Go tools (gentle-ai, engram): `go install <module>@latest` with GOBIN set
 *   to the directory of the binary that actually runs, so an engram installed
 *   outside GOPATH is replaced in place instead of duplicated.
 * Each update records the human action it leaves pending (shown by doctor).
 */
import { dirname, join } from "node:path";
import { readChangelog, type ChangelogEntry } from "./changelog.js";
import {
	collectDoctorReport,
	compareVersions,
	defaultDoctorDeps,
	githubRepoOf,
	isCheckoutRoot,
	parseVersion,
	recordPendingAction,
	type DoctorDeps,
	type ToolName,
	type ToolStatus,
} from "./doctor.js";

export type UpdateTarget = "idu-pi" | "gentle-ai" | "engram";
export const UPDATE_TARGETS: UpdateTarget[] = ["idu-pi", "gentle-ai", "engram"];

export interface UpdateStep {
	tool: UpdateTarget;
	status: "updated" | "current" | "dry_run" | "failed" | "skipped";
	from: string | null;
	to: string | null;
	commands: string[];
	message: string;
	changelog?: ChangelogEntry[];
	/** For Go tools: the release comparison between the installed and the new version. */
	changesUrl?: string;
	pendingAction?: string;
}

export interface UpdateDeps extends DoctorDeps {
	/** Runs a build/install command for the idu-pi checkout; defaults to `run`. `env` is merged over the process environment. */
	runInRepo?: (command: string, args: string[], cwd: string, env?: Record<string, string>) => { status: number | null; stdout: string; stderr: string };
}

export interface UpdateOptions {
	dryRun?: boolean;
	now?: () => Date;
}

const PENDING: Record<UpdateTarget, string> = {
	"idu-pi": "restart your MCP clients (Claude Code, OpenCode, Pi, Codex) so they load the rebuilt idu-pi MCP server",
	"gentle-ai": "run `gentle-ai sync`, then restart OpenCode so its background launchers reload",
	engram: "restart your MCP clients so they reconnect to the new engram server",
};

const fmt = (command: string, args: string[]) => [command, ...args].join(" ");

/**
 * Lets a pnpm whose version differs from `packageManager` run instead of trying
 * to switch to the pinned one. Needed once corepack is gone (Node 25+): a global
 * pnpm 11 then tries to fetch the pinned pnpm 12, which fails on Windows and
 * rewrites pnpm-lock.yaml on the way. `--frozen-lockfile` still refuses any
 * install that would change the lockfile. Unknown to older pnpm, which ignores it.
 */
export const PNPM_VERSION_SWITCH_OFF: Record<string, string> = { pnpm_config_pm_on_fail: "ignore" };

export interface PnpmRunner {
	command: string;
	prefix: string[];
	env?: Record<string, string>;
}

/** corepack honours the pinned pnpm; without it (Node 25+), the pnpm on PATH. */
export function resolvePnpm(which: (command: string) => string | null): PnpmRunner | null {
	if (which("corepack")) return { command: "corepack", prefix: ["pnpm"] };
	if (which("pnpm")) return { command: "pnpm", prefix: [], env: PNPM_VERSION_SWITCH_OFF };
	return null;
}

const NO_PNPM = "neither corepack nor pnpm is on PATH (Node 25+ no longer ships corepack): install pnpm with `npm install -g pnpm` and run the update again";

function fmtPnpm(pnpm: PnpmRunner, args: string[]): string {
	const env = Object.entries(pnpm.env ?? {}).map(([k, v]) => `${k}=${v} `).join("");
	return `${env}${fmt(pnpm.command, [...pnpm.prefix, ...args])}`;
}


function updateIduPi(deps: UpdateDeps, options: UpdateOptions): UpdateStep {
	const step: UpdateStep = { tool: "idu-pi", status: "failed", from: deps.iduVersion, to: null, commands: [], message: "" };
	const root = deps.iduRoot;
	if (!root) return { ...step, message: "could not find the idu-pi checkout (package.json)" };
	const git = (...args: string[]) => deps.run("git", ["-C", root, ...args]);
	if (!isCheckoutRoot(root, deps)) {
		return { ...step, status: "skipped", message: `${root} is not the root of a git checkout; update it with the installer that put it there` };
	}
	// Untracked files count too: a pull or build could overwrite them. Ignored files (dist/, node_modules/) do not.
	const dirty = git("status", "--porcelain", "--untracked-files=all").stdout.trim();
	if (dirty) return { ...step, message: `the checkout has uncommitted or untracked changes; commit, stash or remove them first:\n${dirty}` };
	const upstream = git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
	if (upstream.status !== 0) return { ...step, message: "the current branch has no upstream to fast-forward from" };

	// Checked before pulling: a pull that cannot be built leaves a broken install.
	const pnpm = resolvePnpm(deps.which);
	if (!pnpm) return { ...step, message: NO_PNPM };
	const installArgs = ["install", "--frozen-lockfile", "--ignore-scripts"];
	const buildArgs = ["build"];
	step.commands = [
		fmt("git", ["pull", "--ff-only"]),
		`${fmtPnpm(pnpm, installArgs)} (only when package.json or pnpm-lock.yaml changed)`,
		fmtPnpm(pnpm, buildArgs),
		"idu-pi --version",
		"idu-pi core install --target installed",
	];
	if (options.dryRun) return { ...step, status: "dry_run", message: `would fast-forward ${upstream.stdout.trim()} in ${root}` };

	const before = git("rev-parse", "HEAD").stdout.trim();
	const pull = git("pull", "--ff-only");
	if (pull.status !== 0) return { ...step, message: `git pull --ff-only failed: ${(pull.stderr || pull.stdout).trim()}` };
	const after = git("rev-parse", "HEAD").stdout.trim();
	if (after === before) return { ...step, status: "current", to: deps.iduVersion, message: `already at ${upstream.stdout.trim()}` };

	const runInRepo =
		deps.runInRepo ??
		((command, args, cwd, env) => deps.run(deps.platform === "win32" ? `${command}.cmd` : command, args, { cwd, env: env ? { ...process.env, ...env } : undefined }));
	const manifestChanged = git("diff", "--name-only", before, after, "--", "package.json", "pnpm-lock.yaml").stdout.trim() !== "";
	if (manifestChanged) {
		const res = runInRepo(pnpm.command, [...pnpm.prefix, ...installArgs], root, pnpm.env);
		if (res.status !== 0) return { ...step, message: `dependency install failed: ${(res.stderr || res.stdout).trim().slice(-400)}` };
	}
	const built = runInRepo(pnpm.command, [...pnpm.prefix, ...buildArgs], root, pnpm.env);
	if (built.status !== 0) return { ...step, message: `build failed: ${(built.stderr || built.stdout).trim().slice(-400)}` };

	const version = deps.run(process.execPath, [join(root, "dist", "src", "cli.js"), "--version"]);
	const to = parseVersion(version.stdout);
	if (version.status !== 0 || !to) return { ...step, message: `the rebuilt CLI did not report a version: ${(version.stderr || version.stdout).trim()}` };

	// The fleet core block in each CLI's instruction file comes from this code. Refresh it
	// with the rebuilt CLI wherever the user already installed it; never add new files here.
	const core = deps.run(process.execPath, [join(root, "dist", "src", "cli.js"), "core", "install", "--target", "installed"]);
	const coreNote =
		core.status === 0
			? "; refreshed the fleet core block where it was installed"
			: "; could not refresh the fleet core block, run `idu-pi core install --target installed`";

	let changelog: ChangelogEntry[] = [];
	try {
		changelog = readChangelog({ repoDir: root, since: before }).entries;
	} catch {
		// the summary is informative; the update itself succeeded
	}
	recordPendingAction(deps.statePath, "idu-pi", PENDING["idu-pi"], options.now?.());
	return {
		...step,
		status: "updated",
		to,
		changelog,
		pendingAction: PENDING["idu-pi"],
		message: `fast-forwarded ${before.slice(0, 7)}..${after.slice(0, 7)} (${changelog.length} commits), built and verified idu-pi ${to}${coreNote}`,
	};
}

function updateGoTool(tool: "gentle-ai" | "engram", status: ToolStatus, deps: UpdateDeps, options: UpdateOptions): UpdateStep {
	const step: UpdateStep = { tool, status: "failed", from: status.version, to: null, commands: [], message: "" };
	if (!status.path) return { ...step, status: "skipped", message: `${tool} is not installed (not on PATH)` };
	if (status.source !== "go-module" || !status.module) {
		return { ...step, status: "skipped", message: `${tool} at ${status.path} was not built with go install; update it with its own installer` };
	}
	const gobin = dirname(status.path);
	const target = `${status.module}@latest`;
	step.commands = [`GOBIN=${gobin} go install ${target}`, `${tool} --version`];
	if (options.dryRun) return { ...step, status: "dry_run", message: `would install ${target} into ${gobin}` };

	const res = deps.run("go", ["install", target], { env: { ...process.env, GOBIN: gobin } });
	if (res.status !== 0) {
		const detail = (res.stderr || res.stdout).trim().slice(-400);
		const locked = /access is denied|text file busy|being used by another process/i.test(detail);
		return {
			...step,
			message: locked
				? `${status.path} is in use (an MCP client keeps it running): close those clients and run the update again. ${detail}`
				: `go install ${target} failed: ${detail}`,
		};
	}
	const check = deps.run(status.path, ["--version"]);
	const to = check.status === 0 ? parseVersion(check.stdout) : null;
	if (!to) return { ...step, message: `${tool} --version failed after the install (exit ${check.status}): ${(check.stderr || check.stdout).trim().slice(-300)}` };
	if (status.version && compareVersions(to, status.version) === 0) {
		return { ...step, status: "current", to, message: `${tool} ${to} is already the latest` };
	}
	recordPendingAction(deps.statePath, tool as ToolName, PENDING[tool], options.now?.());
	const repo = githubRepoOf(status.module);
	const changesUrl = repo && status.version ? `https://github.com/${repo}/compare/v${status.version}...v${to}` : undefined;
	return { ...step, status: "updated", to, changesUrl, pendingAction: PENDING[tool], message: `${tool} ${status.version ?? "?"} -> ${to} in ${gobin}` };
}

export async function runUpdate(targets: UpdateTarget[], deps: UpdateDeps = defaultDoctorDeps(), options: UpdateOptions = {}): Promise<UpdateStep[]> {
	const report = await collectDoctorReport(deps, { offline: true });
	const steps: UpdateStep[] = [];
	for (const tool of targets) {
		if (tool === "idu-pi") {
			steps.push(updateIduPi(deps, options));
		} else {
			const status = report.find((t) => t.name === tool) as ToolStatus;
			steps.push(updateGoTool(tool, status, deps, options));
		}
	}
	return steps;
}

export function formatUpdateSteps(steps: UpdateStep[]): string {
	const out: string[] = [];
	for (const s of steps) {
		out.push(`${s.tool}: ${s.status} — ${s.message}`);
		if (s.status === "dry_run") for (const c of s.commands) out.push(`    ${c}`);
		if (s.changelog?.length) {
			out.push("  changes:");
			for (const e of s.changelog.slice(0, 30)) out.push(`    ${e.hash}  ${e.subject}`);
			if (s.changelog.length > 30) out.push(`    ... ${s.changelog.length - 30} more (idu-pi changelog --since ${s.changelog[s.changelog.length - 1].hash}~1)`);
		}
		if (s.changesUrl) out.push(`  changes: ${s.changesUrl}`);
		if (s.pendingAction) out.push(`  pending: ${s.pendingAction} (then: idu-pi doctor --ack ${s.tool})`);
	}
	return out.join("\n");
}

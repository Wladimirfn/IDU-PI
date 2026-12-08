/**
 * `idu-pi doctor`: one table for the heterogeneous toolchain (#729).
 *
 * For each tool it reports where the binary that actually runs lives, its
 * version, how it was installed (`source`), the latest release when it can be
 * learned without mutating anything, and whether a human action (a restart) is
 * still pending after an update. Doctor is read-only: no `git fetch`, no
 * installs; only `--ack` writes, to clear a pending action the user has done.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { getIduHome } from "./config-defaults.js";
import { packageRoot, readPackageVersion } from "./version.js";

export type ToolName = "idu-pi" | "gentle-ai" | "engram" | "gentle-pi";
export type ToolSource = "repo" | "go-module" | "npm" | "binary" | "missing";

export interface ToolStatus {
	name: ToolName;
	path: string | null;
	version: string | null;
	source: ToolSource;
	/** Go module path embedded in the binary (`go version -m`), when there is one. */
	module: string | null;
	latest: string | null;
	updateAvailable: boolean | null;
	needsRestart: boolean;
	pendingAction: string | null;
	/** The command that updates this tool correctly, or null when idu-pi cannot. */
	update: string | null;
	notes: string[];
}

export interface RunResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

export interface DoctorDeps {
	which(command: string): string | null;
	run(command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }): RunResult;
	/** Latest release tag (without a leading "v") of a GitHub `owner/repo`, or null. */
	fetchLatestRelease(repo: string): Promise<string | null>;
	iduRoot: string | null;
	iduVersion: string;
	statePath: string;
	platform: NodeJS.Platform;
}

export interface DoctorOptions {
	/** Skip every network call (`latest` stays null). */
	offline?: boolean;
}

interface PendingState {
	pending: Partial<Record<ToolName, { action: string; since: string }>>;
}

const GO_TOOLS: ToolName[] = ["gentle-ai", "engram"];

export function defaultDoctorStatePath(): string {
	return join(getIduHome(), "doctor-state.json");
}

export function defaultDoctorDeps(): DoctorDeps {
	return {
		which: findOnPath,
		run: (command, args, options) => runCommand(command, args, options),
		fetchLatestRelease: fetchGithubLatestRelease,
		iduRoot: packageRoot(),
		iduVersion: readPackageVersion(),
		statePath: defaultDoctorStatePath(),
		platform: process.platform,
	};
}

/** PATH lookup that honours PATHEXT on Windows; returns an absolute path or null. */
export function findOnPath(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
	const dirs = (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : delimiter).filter(Boolean);
	const exts = platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT;.PS1").toLowerCase().split(";")] : [""];
	for (const dir of dirs) {
		for (const ext of exts) {
			const candidate = join(dir, command + ext);
			if (existsSync(candidate) && (platform !== "win32" || ext !== "")) return resolve(candidate);
		}
	}
	return null;
}

async function fetchGithubLatestRelease(repo: string): Promise<string | null> {
	try {
		const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
			headers: { Accept: "application/vnd.github+json", "User-Agent": "idu-pi-doctor" },
			signal: AbortSignal.timeout(6000),
		});
		if (!res.ok) return null;
		const body = (await res.json()) as { tag_name?: string };
		return body.tag_name ? body.tag_name.replace(/^v/, "") : null;
	} catch {
		return null;
	}
}

/** Quotes one argument for a cmd.exe command line. */
function cmdQuote(arg: string): string {
	return /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

/**
 * spawnSync that can also run Windows `.cmd`/`.bat` shims (npm links, corepack):
 * those cannot be spawned directly, so they go through `cmd.exe /d /s /c` with a
 * verbatim, fully quoted command line, which keeps paths with spaces intact.
 */
export function runCommand(
	command: string,
	args: string[],
	options?: { cwd?: string; env?: NodeJS.ProcessEnv },
	platform: NodeJS.Platform = process.platform,
): RunResult {
	const shim = platform === "win32" && /\.(cmd|bat)$/i.test(command);
	const res = shim
		? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${[command, ...args].map(cmdQuote).join(" ")}"`], {
				encoding: "utf8",
				cwd: options?.cwd,
				env: options?.env ?? process.env,
				timeout: 300_000,
				windowsHide: true,
				windowsVerbatimArguments: true,
			})
		: spawnSync(command, args, { encoding: "utf8", cwd: options?.cwd, env: options?.env ?? process.env, timeout: 300_000, windowsHide: true });
	return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr || (res.error ? String(res.error) : "") };
}

/** True when `root` is itself the top level of a git checkout, not a folder nested inside another repository. */
export function isCheckoutRoot(root: string, deps: Pick<DoctorDeps, "run" | "platform">): boolean {
	const top = deps.run("git", ["-C", root, "rev-parse", "--show-toplevel"]);
	return top.status === 0 && samePath(top.stdout.trim(), root, deps.platform);
}

export function parseVersion(text: string): string | null {
	return text.match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] ?? null;
}

/** -1, 0 or 1 comparing dotted numeric versions; pre-release suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
	const pa = a.split(/[-+]/)[0].split(".").map(Number);
	const pb = b.split(/[-+]/)[0].split(".").map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d < 0 ? -1 : 1;
	}
	return 0;
}

/** `go version -m` output → module path of the main package and its module. */
export function parseGoBuildInfo(text: string): { path: string; module: string; version: string | null } | null {
	const path = text.match(/^\s*path\s+(\S+)/m)?.[1];
	const mod = text.match(/^\s*mod\s+(\S+)\s+(\S+)/m);
	if (!path || !mod) return null;
	return { path, module: mod[1], version: mod[2] === "(devel)" ? null : mod[2].replace(/^v/, "") };
}

/** `github.com/Owner/repo/v3` → `Owner/repo`. */
export function githubRepoOf(module: string): string | null {
	const m = module.match(/^github\.com\/([^/]+)\/([^/]+)/i);
	return m ? `${m[1]}/${m[2]}` : null;
}

/** Canonical path: resolves symlinks and expands Windows 8.3 short names (C:\Users\RUNNER~1). */
function canonical(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return resolve(path);
	}
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
	const na = canonical(a).replace(/[\\/]+$/, "");
	const nb = canonical(b).replace(/[\\/]+$/, "");
	return platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** Directories `go install` writes to: GOBIN, else every GOPATH entry's `bin`. */
export function goInstallDirs(deps: DoctorDeps): string[] {
	const res = deps.run("go", ["env", "GOBIN", "GOPATH"]);
	if (res.status !== 0) return [];
	const [gobin = "", gopath = ""] = res.stdout.split(/\r?\n/);
	if (gobin.trim()) return [gobin.trim()];
	return gopath
		.split(deps.platform === "win32" ? ";" : ":")
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => join(p, "bin"));
}

export function readPendingState(statePath: string): PendingState {
	try {
		const parsed = JSON.parse(readFileSync(statePath, "utf8")) as PendingState;
		return parsed && typeof parsed.pending === "object" && parsed.pending ? parsed : { pending: {} };
	} catch {
		return { pending: {} };
	}
}

function writePendingState(statePath: string, state: PendingState): void {
	mkdirSync(dirname(statePath), { recursive: true });
	writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/** Records a human action that an update left pending (shown as `needsRestart`). */
export function recordPendingAction(statePath: string, tool: ToolName, action: string, now: Date = new Date()): void {
	const state = readPendingState(statePath);
	state.pending[tool] = { action, since: now.toISOString() };
	writePendingState(statePath, state);
}

/** Clears a pending action once the user has done it. Returns false when none was pending. */
export function ackPendingAction(statePath: string, tool: ToolName): boolean {
	const state = readPendingState(statePath);
	if (!state.pending[tool]) return false;
	delete state.pending[tool];
	writePendingState(statePath, state);
	return true;
}

function base(name: ToolName): ToolStatus {
	return { name, path: null, version: null, source: "missing", module: null, latest: null, updateAvailable: null, needsRestart: false, pendingAction: null, update: null, notes: [] };
}

async function inspectIduPi(deps: DoctorDeps, offline: boolean): Promise<ToolStatus> {
	const status = base("idu-pi");
	status.path = deps.iduRoot;
	status.version = deps.iduVersion === "unknown" ? null : deps.iduVersion;
	if (!deps.iduRoot) return status;
	const git = (...args: string[]) => deps.run("git", ["-C", deps.iduRoot as string, ...args]);
	if (!isCheckoutRoot(deps.iduRoot, deps)) {
		status.source = /node_modules/.test(deps.iduRoot) ? "npm" : "binary";
		status.notes.push("not a git checkout: update it with the installer that put it here");
		return status;
	}
	status.source = "repo";
	status.update = "idu-pi update --idupi";
	const head = git("rev-parse", "HEAD").stdout.trim();
	const upstream = git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
	if (upstream.status !== 0) {
		status.notes.push("the current branch has no upstream; update cannot fast-forward it");
		status.update = null;
		return status;
	}
	if (offline) return status;
	const [remote, ...branchParts] = upstream.stdout.trim().split("/");
	const remoteHead = git("ls-remote", remote, `refs/heads/${branchParts.join("/")}`).stdout.split(/\s/)[0]?.trim();
	if (!remoteHead) {
		status.notes.push(`could not read ${upstream.stdout.trim()} (offline or no access)`);
		return status;
	}
	status.latest = remoteHead.slice(0, 7);
	status.updateAvailable = remoteHead !== head && git("merge-base", "--is-ancestor", remoteHead, "HEAD").status !== 0;
	return status;
}

async function inspectGoTool(name: ToolName, deps: DoctorDeps, offline: boolean, installDirs: string[]): Promise<ToolStatus> {
	const status = base(name);
	const path = deps.which(name);
	if (!path) {
		status.notes.push(`${name} is not on PATH`);
		return status;
	}
	status.path = path;
	status.version = parseVersion(deps.run(path, ["--version"]).stdout);
	const info = parseGoBuildInfo(deps.run("go", ["version", "-m", path]).stdout);
	if (!info) {
		status.source = "binary";
		status.notes.push("no Go build info (go missing, or not built with go install): update it with its own installer");
		return status;
	}
	status.source = "go-module";
	status.module = info.path;
	status.version ??= info.version;
	const dir = dirname(path);
	const inGoBin = installDirs.some((d) => samePath(d, dir, deps.platform));
	status.update = `idu-pi update --${name}`;
	if (!inGoBin) {
		status.notes.push(
			`installed outside GOPATH/bin (${dir}): a plain \`go install\` would write a duplicate to ${installDirs[0] ?? "GOPATH/bin"} ` +
				`and leave this one unchanged; \`${status.update}\` installs into ${dir} with GOBIN.`,
		);
	}
	const repo = githubRepoOf(info.module);
	if (!offline && repo) {
		status.latest = await deps.fetchLatestRelease(repo);
		if (status.latest && status.version) status.updateAvailable = compareVersions(status.version, status.latest) < 0;
	}
	return status;
}

/**
 * gentle-pi is published to npm as `gentle-pi`, but its command is `gentle-shell`
 * since the project was renamed; `gentle-pi` is kept as a fallback for old links.
 */
async function inspectGentlePi(deps: DoctorDeps, offline: boolean): Promise<ToolStatus> {
	const status = base("gentle-pi");
	const path = deps.which("gentle-shell") ?? deps.which("gentle-pi");
	if (!path) return status;
	status.path = path;
	status.version = parseVersion(deps.run(path, ["--version"]).stdout);
	if (/npm/i.test(path)) {
		status.source = "npm";
		status.update = "npm install -g gentle-pi@latest";
	} else {
		status.source = "binary";
		status.notes.push("linked from its own checkout: update that repository, idu-pi does not");
	}
	if (!offline) {
		status.latest = await deps.fetchLatestRelease("Gentleman-Programming/gentle-shell");
		if (status.latest && status.version) status.updateAvailable = compareVersions(status.version, status.latest) < 0;
	}
	return status;
}

export async function collectDoctorReport(deps: DoctorDeps = defaultDoctorDeps(), options: DoctorOptions = {}): Promise<ToolStatus[]> {
	const offline = options.offline === true;
	const installDirs = deps.which("go") ? goInstallDirs(deps) : [];
	const tools = [
		await inspectIduPi(deps, offline),
		...(await Promise.all(GO_TOOLS.map((name) => inspectGoTool(name, deps, offline, installDirs)))),
		await inspectGentlePi(deps, offline),
	];
	const pending = readPendingState(deps.statePath).pending;
	for (const tool of tools) {
		const p = pending[tool.name];
		if (p) {
			tool.needsRestart = true;
			tool.pendingAction = p.action;
		}
	}
	return tools;
}

export function formatDoctorReport(tools: ToolStatus[]): string {
	const rows = tools.map((t) => [
		t.name,
		t.version ?? "-",
		t.latest ?? "-",
		t.updateAvailable === true ? "yes" : t.updateAvailable === false ? "no" : "?",
		t.source,
		t.path ?? "-",
	]);
	const head = ["tool", "version", "latest", "update", "source", "path"];
	const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
	const line = (r: string[]) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]))).join("  ");
	const out = [line(head), ...rows.map(line)];
	for (const t of tools) {
		for (const note of t.notes) out.push(`  ${t.name}: ${note}`);
		if (t.needsRestart) out.push(`  ${t.name}: PENDING ${t.pendingAction} (then: idu-pi doctor --ack ${t.name})`);
		if (t.updateAvailable && t.update) out.push(`  ${t.name}: update with \`${t.update}\``);
	}
	return out.join("\n");
}

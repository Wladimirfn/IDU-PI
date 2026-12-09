import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	ackPendingAction,
	collectDoctorReport,
	defaultDoctorDeps,
	formatDoctorReport,
	parseGoBuildInfo,
	recordPendingAction,
	runCommand,
	type DoctorDeps,
	type RunResult,
} from "../src/doctor.js";
import { runUpdate } from "../src/update.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "src", "cli.js");

const GOPATH = "/home/u/go";
const GENTLE = `${GOPATH}/bin/gentle-ai`;
const ENGRAM = "/home/u/.local/share/engram/bin/engram";
const ENGRAM_MODULE = "github.com/Gentleman-Programming/engram/v3/cmd/engram";
const GENTLE_MODULE = "github.com/gentleman-programming/gentle-ai/v5/cmd/gentle-ai";

function withTmp(fn: (dir: string) => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "idu-doctor-"));
	return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const ok = (stdout: string): RunResult => ({ status: 0, stdout, stderr: "" });

/** A machine with gentle-ai in GOPATH/bin and engram installed outside it. */
function fakeMachine(statePath: string, over: Partial<DoctorDeps> = {}) {
	const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
	const versions: Record<string, string> = { [GENTLE]: "5.1.0", [ENGRAM]: "3.7.2" };
	const fetched: string[] = [];
	const deps: DoctorDeps = {
		which: (c) => ({ go: "/usr/bin/go", "gentle-ai": GENTLE, engram: ENGRAM })[c] ?? null,
		run: (command, args, options) => {
			calls.push({ command, args, env: options?.env });
			const key = [command, ...args].join(" ");
			if (key === "go env GOBIN GOPATH") return ok(`\n${GOPATH}\n`);
			if (key === `go version -m ${GENTLE}`) return ok(`${GENTLE}: go1.25\n\tpath\t${GENTLE_MODULE}\n\tmod\tgithub.com/gentleman-programming/gentle-ai/v5\tv5.1.0\th1:x=\n`);
			if (key === `go version -m ${ENGRAM}`) return ok(`${ENGRAM}: go1.26\n\tpath\t${ENGRAM_MODULE}\n\tmod\tgithub.com/Gentleman-Programming/engram/v3\tv3.7.2\t\n`);
			if (args[0] === "--version" && versions[command]) return ok(`${command.split("/").pop()} ${versions[command]}\n`);
			return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
		},
		fetchLatestRelease: async (repo) => {
			fetched.push(repo);
			return { "gentleman-programming/gentle-ai": "5.2.0", "Gentleman-Programming/engram": "3.7.2" }[repo] ?? null;
		},
		iduRoot: null,
		iduVersion: "2.3.0",
		statePath,
		platform: "linux",
		...over,
	};
	return { deps, calls, versions, fetched };
}

test("doctor reports path, version, source, latest and needsRestart per tool", async () => {
	await withTmp(async (dir) => {
		const { deps } = fakeMachine(join(dir, "doctor-state.json"));
		const report = await collectDoctorReport(deps);
		for (const t of report) {
			for (const key of ["path", "version", "source", "latest", "needsRestart"]) assert.ok(key in t, `${t.name} lacks ${key}`);
		}
		const gentle = report.find((t) => t.name === "gentle-ai")!;
		assert.equal(gentle.path, GENTLE);
		assert.equal(gentle.version, "5.1.0");
		assert.equal(gentle.source, "go-module");
		assert.equal(gentle.latest, "5.2.0");
		assert.equal(gentle.updateAvailable, true);
		assert.equal(gentle.update, "idu-pi update --gentle-ai");
		assert.deepEqual(gentle.notes, []);
		assert.equal(report.find((t) => t.name === "gentle-pi")!.source, "missing");
		assert.match(formatDoctorReport(report), /gentle-ai\s+5\.1\.0\s+5\.2\.0\s+yes\s+go-module/);
	});
});

test("doctor detects an engram installed outside GOPATH and never suggests a duplicating go install", async () => {
	await withTmp(async (dir) => {
		const { deps } = fakeMachine(join(dir, "doctor-state.json"));
		const engram = (await collectDoctorReport(deps)).find((t) => t.name === "engram")!;
		assert.equal(engram.source, "go-module");
		assert.equal(engram.module, ENGRAM_MODULE);
		assert.equal(engram.updateAvailable, false);
		assert.equal(engram.update, "idu-pi update --engram");
		assert.match(engram.notes.join("\n"), /outside GOPATH\/bin/);
		assert.match(engram.notes.join("\n"), /GOBIN/);
		assert.doesNotMatch(engram.update ?? "", /^go install/);
	});
});

test("doctor --offline makes no network call", async () => {
	await withTmp(async (dir) => {
		const { deps, fetched } = fakeMachine(join(dir, "doctor-state.json"));
		const report = await collectDoctorReport(deps, { offline: true });
		assert.deepEqual(fetched, []);
		assert.ok(report.every((t) => t.latest === null));
	});
});

test("a pending human action shows as needsRestart until it is acknowledged", async () => {
	await withTmp(async (dir) => {
		const statePath = join(dir, "doctor-state.json");
		const { deps } = fakeMachine(statePath);
		recordPendingAction(statePath, "gentle-ai", "restart OpenCode");
		let gentle = (await collectDoctorReport(deps, { offline: true })).find((t) => t.name === "gentle-ai")!;
		assert.equal(gentle.needsRestart, true);
		assert.equal(gentle.pendingAction, "restart OpenCode");
		assert.equal(ackPendingAction(statePath, "gentle-ai"), true);
		assert.equal(ackPendingAction(statePath, "gentle-ai"), false);
		gentle = (await collectDoctorReport(deps, { offline: true })).find((t) => t.name === "gentle-ai")!;
		assert.equal(gentle.needsRestart, false);
	});
});

test("update installs a Go tool into the directory of the binary that runs, then verifies it", async () => {
	await withTmp(async (dir) => {
		const statePath = join(dir, "doctor-state.json");
		const machine = fakeMachine(statePath);
		const baseRun = machine.deps.run;
		machine.deps.run = (command, args, options) => {
			if (command === "go" && args[0] === "install") {
				machine.calls.push({ command, args, env: options?.env });
				machine.versions[ENGRAM] = "3.8.0";
				return ok("");
			}
			return baseRun(command, args, options);
		};
		const [step] = await runUpdate(["engram"], machine.deps);
		assert.equal(step.status, "updated", step.message);
		assert.equal(step.from, "3.7.2");
		assert.equal(step.to, "3.8.0");
		const install = machine.calls.find((c) => c.command === "go" && c.args[0] === "install")!;
		assert.deepEqual(install.args, ["install", `${ENGRAM_MODULE}@latest`]);
		assert.equal(install.env?.GOBIN, dirname(ENGRAM));
		assert.match(JSON.parse(readFileSync(statePath, "utf8")).pending.engram.action, /restart/);
	});
});

test("update reports a locked Go binary instead of a generic failure, and --dry-run runs nothing", async () => {
	await withTmp(async (dir) => {
		const machine = fakeMachine(join(dir, "doctor-state.json"));
		const baseRun = machine.deps.run;
		machine.deps.run = (command, args, options) =>
			command === "go" && args[0] === "install" ? { status: 1, stdout: "", stderr: "open engram.exe: Access is denied." } : baseRun(command, args, options);
		const [locked] = await runUpdate(["engram"], machine.deps);
		assert.equal(locked.status, "failed");
		assert.match(locked.message, /in use/);

		const dry = fakeMachine(join(dir, "dry.json"));
		const [planned] = await runUpdate(["gentle-ai"], dry.deps, { dryRun: true });
		assert.equal(planned.status, "dry_run");
		assert.deepEqual(planned.commands[0], `GOBIN=${dirname(GENTLE)} go install ${GENTLE_MODULE}@latest`);
		assert.ok(!dry.calls.some((c) => c.args[0] === "install"));
	});
});

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
function git(cwd: string, ...args: string[]): string {
	const res = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", env: GIT_ENV });
	assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
	return res.stdout.trim();
}

/** A bare remote, an installed clone, and a second clone that pushes one more commit. */
function repoPair(dir: string, nextCommit: { file: string; content: string; message: string }) {
	const remote = join(dir, "remote.git");
	const installed = join(dir, "installed");
	const other = join(dir, "other");
	git(dir, "init", "-q", "--bare", remote);
	git(dir, "clone", "-q", remote, installed);
	writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "idu-pi", version: "2.3.0" }));
	writeFileSync(join(installed, ".gitignore"), "dist/\n");
	git(installed, "add", ".");
	git(installed, "commit", "-q", "-m", "chore: initial");
	git(installed, "push", "-q", "origin", "HEAD:main");
	git(installed, "branch", "-q", "--set-upstream-to=origin/main");
	git(dir, "clone", "-q", remote, other);
	writeFileSync(join(other, nextCommit.file), nextCommit.content);
	git(other, "add", ".");
	git(other, "commit", "-q", "-m", nextCommit.message);
	git(other, "push", "-q", "origin", "HEAD:main");
	return { installed, remoteHead: git(other, "rev-parse", "HEAD") };
}

function iduDeps(root: string, statePath: string, builds: string[][]): DoctorDeps & { runInRepo: (c: string, a: string[], cwd: string) => RunResult } {
	return {
		...defaultDoctorDeps(),
		which: (c) => (c === "corepack" ? "/usr/bin/corepack" : null),
		iduRoot: root,
		iduVersion: "2.3.0",
		statePath,
		runInRepo: (command, args, cwd) => {
			builds.push([command, ...args]);
			if (args.includes("build")) {
				mkdirSync(join(cwd, "dist", "src"), { recursive: true });
				writeFileSync(join(cwd, "dist", "src", "cli.js"), 'console.log("idu-pi 2.4.0");\n');
			}
			return ok("");
		},
	};
}

test("update --idupi fast-forwards a clean checkout, reinstalls when the lockfile changed, builds and verifies", async () => {
	await withTmp(async (dir) => {
		const { installed, remoteHead } = repoPair(dir, { file: "package.json", content: JSON.stringify({ name: "idu-pi", version: "2.4.0" }), message: "feat: bump to 2.4.0" });
		const builds: string[][] = [];
		const statePath = join(dir, "doctor-state.json");
		const [step] = await runUpdate(["idu-pi"], iduDeps(installed, statePath, builds));
		assert.equal(step.status, "updated", step.message);
		assert.equal(step.to, "2.4.0");
		assert.equal(git(installed, "rev-parse", "HEAD"), remoteHead);
		assert.deepEqual(builds.map((b) => b.slice(1, 3).join(" ")), ["pnpm install", "pnpm build"]);
		assert.deepEqual(step.changelog?.map((e) => e.subject), ["feat: bump to 2.4.0"]);
		assert.ok(JSON.parse(readFileSync(statePath, "utf8")).pending["idu-pi"]);

		const builds2: string[][] = [];
		const [again] = await runUpdate(["idu-pi"], iduDeps(installed, join(dir, "s2.json"), builds2));
		assert.equal(again.status, "current");
		assert.deepEqual(builds2, []);
	});
});

test("update --idupi refreshes the fleet core block where it is already installed, with the rebuilt CLI", async () => {
	await withTmp(async (dir) => {
		const { installed } = repoPair(dir, { file: "notes.txt", content: "x", message: "docs: notes" });
		const argsLog = join(dir, "cli-args.log");
		const deps = {
			...iduDeps(installed, join(dir, "s.json"), []),
			runInRepo: (_command: string, args: string[], cwd: string) => {
				if (args.includes("build")) {
					mkdirSync(join(cwd, "dist", "src"), { recursive: true });
					// The rebuilt CLI records every invocation, then answers --version.
					writeFileSync(
						join(cwd, "dist", "src", "cli.js"),
						`require("fs").appendFileSync(${JSON.stringify(argsLog)}, process.argv.slice(2).join(" ") + "\\n");\nconsole.log("idu-pi 2.4.0");\n`,
					);
				}
				return ok("");
			},
		};
		const [step] = await runUpdate(["idu-pi"], deps);
		assert.equal(step.status, "updated", step.message);
		assert.ok(step.commands.includes("idu-pi core install --target installed"), step.commands.join(" | "));
		assert.match(step.message, /refreshed the fleet core block/);
		assert.ok(readFileSync(argsLog, "utf8").split("\n").includes("core install --target installed"));
	});
});

test("update --idupi builds without reinstalling when only code changed, and refuses a dirty tree", async () => {
	await withTmp(async (dir) => {
		const { installed } = repoPair(dir, { file: "notes.txt", content: "x", message: "docs: notes" });
		writeFileSync(join(installed, "package.json"), "{}");
		const builds: string[][] = [];
		const [dirty] = await runUpdate(["idu-pi"], iduDeps(installed, join(dir, "s.json"), builds));
		assert.equal(dirty.status, "failed");
		assert.match(dirty.message, /uncommitted/);
		assert.deepEqual(builds, []);

		git(installed, "checkout", "--", "package.json");
		const [step] = await runUpdate(["idu-pi"], iduDeps(installed, join(dir, "s.json"), builds));
		assert.equal(step.status, "updated", step.message);
		assert.deepEqual((builds as string[][]).map((b) => b.slice(1, 3).join(" ")), ["pnpm build"]);
	});
});

test("update --idupi without corepack (Node 25+) installs and builds with the pnpm on PATH, ignoring the pinned-version switch", async () => {
	await withTmp(async (dir) => {
		const { installed, remoteHead } = repoPair(dir, { file: "package.json", content: JSON.stringify({ name: "idu-pi", version: "2.4.0" }), message: "feat: bump to 2.4.0" });
		const builds: Array<{ argv: string[]; env?: Record<string, string> }> = [];
		const deps = {
			...iduDeps(installed, join(dir, "s.json"), []),
			which: (c: string) => (c === "pnpm" ? "/usr/local/bin/pnpm" : null),
			runInRepo: (command: string, args: string[], cwd: string, env?: Record<string, string>) => {
				builds.push({ argv: [command, ...args], env });
				if (args.includes("build")) {
					mkdirSync(join(cwd, "dist", "src"), { recursive: true });
					writeFileSync(join(cwd, "dist", "src", "cli.js"), 'console.log("idu-pi 2.4.0");\n');
				}
				return ok("");
			},
		};
		const [step] = await runUpdate(["idu-pi"], deps);
		assert.equal(step.status, "updated", step.message);
		assert.equal(git(installed, "rev-parse", "HEAD"), remoteHead);
		assert.deepEqual(builds.map((b) => b.argv.slice(0, 2).join(" ")), ["pnpm install", "pnpm build"]);
		for (const b of builds) assert.equal(b.env?.pnpm_config_pm_on_fail, "ignore");
		assert.ok(step.commands.some((c) => c.startsWith("pnpm_config_pm_on_fail=ignore pnpm install")), step.commands.join(" | "));
	});
});

test("update --idupi with neither corepack nor pnpm fails before pulling and says how to install pnpm", async () => {
	await withTmp(async (dir) => {
		const { installed } = repoPair(dir, { file: "notes.txt", content: "x", message: "docs: notes" });
		const before = git(installed, "rev-parse", "HEAD");
		const builds: string[][] = [];
		const deps = { ...iduDeps(installed, join(dir, "s.json"), builds), which: () => null };
		const [step] = await runUpdate(["idu-pi"], deps);
		assert.equal(step.status, "failed");
		assert.match(step.message, /npm install -g pnpm/);
		assert.equal(git(installed, "rev-parse", "HEAD"), before, "must not pull when it cannot build");
		assert.deepEqual(builds, []);
	});
});

test("doctor finds gentle-pi by its gentle-shell command and reports the npm release", async () => {
	await withTmp(async (dir) => {
		const SHELL = "/home/u/.npm-global/bin/gentle-shell";
		const { deps, versions, fetched } = fakeMachine(join(dir, "doctor-state.json"));
		const which = deps.which;
		deps.which = (c) => (c === "gentle-shell" ? SHELL : which(c));
		versions[SHELL] = "5.1.0";
		const fetch = deps.fetchLatestRelease;
		deps.fetchLatestRelease = async (repo) => (repo === "Gentleman-Programming/gentle-shell" ? (fetched.push(repo), "5.2.1") : fetch(repo));
		const pi = (await collectDoctorReport(deps)).find((t) => t.name === "gentle-pi")!;
		assert.equal(pi.path, SHELL);
		assert.equal(pi.version, "5.1.0");
		assert.equal(pi.source, "npm");
		assert.equal(pi.latest, "5.2.1");
		assert.equal(pi.updateAvailable, true);
		assert.equal(pi.update, "npm install -g gentle-pi@latest");
		assert.ok(!pi.notes.some((n) => /own checkout/.test(n)), pi.notes.join(" | "));

		const offline = (await collectDoctorReport(deps, { offline: true })).find((t) => t.name === "gentle-pi")!;
		assert.equal(offline.latest, null);
	});
});

test("doctor still finds a legacy gentle-pi command linked from a checkout", async () => {
	await withTmp(async (dir) => {
		const LEGACY = "/home/u/src/gentle-shell/bin/gentle-pi";
		const { deps, versions } = fakeMachine(join(dir, "doctor-state.json"));
		const which = deps.which;
		deps.which = (c) => (c === "gentle-pi" ? LEGACY : which(c));
		versions[LEGACY] = "5.0.0";
		const pi = (await collectDoctorReport(deps, { offline: true })).find((t) => t.name === "gentle-pi")!;
		assert.equal(pi.path, LEGACY);
		assert.equal(pi.version, "5.0.0");
		assert.equal(pi.source, "binary");
		assert.equal(pi.update, null);
		assert.ok(pi.notes.some((n) => /own checkout/.test(n)), pi.notes.join(" | "));
	});
});

test("update --idupi on Windows without corepack runs pnpm.cmd with the process environment plus the switch-off variable", async () => {
	await withTmp(async (dir) => {
		const { installed } = repoPair(dir, { file: "package.json", content: JSON.stringify({ name: "idu-pi", version: "2.4.0" }), message: "feat: bump to 2.4.0" });
		// Without runInRepo, so the default Windows wrapper is the code under test.
		const { runInRepo: _injected, ...base } = iduDeps(installed, join(dir, "s.json"), []);
		const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
		const deps: DoctorDeps = {
			...base,
			platform: "win32",
			which: (c) => (c === "pnpm" ? "C:\\npm\\pnpm.cmd" : null),
			run: (command, args, options) => {
				if (command !== "pnpm.cmd") return base.run(command, args, options);
				calls.push({ command, args, env: options?.env });
				if (args.includes("build")) {
					mkdirSync(join(installed, "dist", "src"), { recursive: true });
					writeFileSync(join(installed, "dist", "src", "cli.js"), 'console.log("idu-pi 2.4.0");\n');
				}
				return ok("");
			},
		};
		const [step] = await runUpdate(["idu-pi"], deps);
		assert.equal(step.status, "updated", step.message);
		assert.deepEqual(calls.map((c) => c.args[0]), ["install", "build"]);
		for (const c of calls) {
			assert.equal(c.env?.pnpm_config_pm_on_fail, "ignore");
			assert.equal(c.env?.PATH ?? c.env?.Path, process.env.PATH ?? process.env.Path, "the process environment must be kept");
		}
	});
});

test("parseGoBuildInfo reads the main package path and module version", () => {
	assert.deepEqual(parseGoBuildInfo(`x: go1.26\n\tpath\t${ENGRAM_MODULE}\n\tmod\tgithub.com/Gentleman-Programming/engram/v3\tv3.7.2\t\n`), {
		path: ENGRAM_MODULE,
		module: "github.com/Gentleman-Programming/engram/v3",
		version: "3.7.2",
	});
	assert.equal(parseGoBuildInfo("not a go binary"), null);
});

test("CLI: doctor --json --offline prints every tool; update without a target exits 1", async () => {
	await withTmp((dir) => {
		const env = { ...process.env, IDU_HOME: join(dir, "home") };
		const res = spawnSync(process.execPath, [CLI, "doctor", "--json", "--offline", "--no-compat"], { encoding: "utf8", env, timeout: 30000 });
		assert.equal(res.status, 0, res.stderr);
		const report = JSON.parse(res.stdout).tools;
		assert.deepEqual(report.map((t: { name: string }) => t.name), ["idu-pi", "gentle-ai", "engram", "gentle-pi"]);
		assert.ok(report.every((t: Record<string, unknown>) => "needsRestart" in t && "latest" in t));

		const bare = spawnSync(process.execPath, [CLI, "update"], { encoding: "utf8", env, timeout: 30000 });
		assert.equal(bare.status, 1);
		assert.match(bare.stderr, /--all/);

		const ack = spawnSync(process.execPath, [CLI, "doctor", "--ack", "nope"], { encoding: "utf8", env, timeout: 30000 });
		assert.equal(ack.status, 1);
	});
});

test("update --idupi skips a folder nested inside another repository and refuses untracked files", async () => {
	await withTmp(async (dir) => {
		const { installed } = repoPair(dir, { file: "notes.txt", content: "x", message: "docs: notes" });
		const nested = join(installed, "node_modules", "idu-pi");
		mkdirSync(nested, { recursive: true });
		const builds: string[][] = [];
		const [step] = await runUpdate(["idu-pi"], iduDeps(nested, join(dir, "s.json"), builds), { dryRun: true });
		assert.equal(step.status, "skipped");
		assert.match(step.message, /not the root of a git checkout/);

		rmSync(join(installed, "node_modules"), { recursive: true, force: true });
		writeFileSync(join(installed, "keep.js"), "user work");
		const [untracked] = await runUpdate(["idu-pi"], iduDeps(installed, join(dir, "s.json"), builds));
		assert.equal(untracked.status, "failed");
		assert.match(untracked.message, /untracked/);
		assert.match(untracked.message, /keep\.js/);
		assert.deepEqual(builds, []);
	});
});

test("update fails when the Go tool's --version exits non-zero after the install, and links the release changes on success", async () => {
	await withTmp(async (dir) => {
		const machine = fakeMachine(join(dir, "s.json"));
		const baseRun = machine.deps.run;
		let broken = true;
		machine.deps.run = (command, args, options) => {
			if (command === "go" && args[0] === "install") return ok("");
			if (command === ENGRAM && args[0] === "--version" && broken) return { status: 1, stdout: "engram 3.7.2", stderr: "boom" };
			return baseRun(command, args, options);
		};
		machine.versions[ENGRAM] = "3.7.2";
		const [failed] = await runUpdate(["engram"], machine.deps);
		assert.equal(failed.status, "failed");
		assert.match(failed.message, /exit 1/);

		broken = false;
		const baseRun2 = machine.deps.run;
		machine.deps.run = (command, args, options) => {
			if (command === "go" && args[0] === "install") {
				machine.versions[ENGRAM] = "3.8.0";
				return ok("");
			}
			return baseRun2(command, args, options);
		};
		const [updated] = await runUpdate(["engram"], machine.deps);
		assert.equal(updated.status, "updated", updated.message);
		assert.equal(updated.changesUrl, "https://github.com/Gentleman-Programming/engram/compare/v3.7.2...v3.8.0");
	});
});

test("runCommand runs a Windows .cmd shim whose path contains spaces", { skip: process.platform !== "win32" }, async () => {
	await withTmp((dir) => {
		const folder = join(dir, "with space");
		mkdirSync(folder);
		const shim = join(folder, "tool.cmd");
		writeFileSync(shim, "@echo off\r\necho tool 1.2.3 %1\r\n");
		const res = runCommand(shim, ["--version"]);
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stdout, /tool 1\.2\.3 --version/);
	});
});

/** The 8.3 short form of a path (Windows CI runners report C:\Users\RUNNER~1), or null when the volume has none. */
function shortPath(path: string): string | null {
	const res = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", `for %I in ("${path}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true });
	const out = res.stdout.trim();
	return res.status === 0 && out && out.toLowerCase() !== path.toLowerCase() ? out : null;
}

test("update --idupi accepts a checkout root reached through a Windows 8.3 short path", { skip: process.platform !== "win32" }, async () => {
	await withTmp(async (dir) => {
		const { installed } = repoPair(dir, { file: "notes.txt", content: "x", message: "docs: notes" });
		const longDir = join(installed, "..", "a-folder-name-longer-than-eight");
		const { renameSync } = await import("node:fs");
		renameSync(installed, longDir);
		const short = shortPath(longDir);
		if (!short) return; // short names disabled on this volume: nothing to prove here
		const [step] = await runUpdate(["idu-pi"], iduDeps(short, join(dir, "s.json"), []), { dryRun: true });
		assert.equal(step.status, "dry_run", step.message);
	});
});

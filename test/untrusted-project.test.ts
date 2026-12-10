import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTypeSafeEndpoint } from "../src/arbitration.js";
import { collectBoundedGitContext } from "../src/brief.js";
import { buildWorkerArgs, resolveWindowsShim } from "../src/cmdline.js";
import { captureRunToConformanceFixture } from "../src/corpus.js";
import { matchGlob } from "../src/glob.js";
import { readProject } from "../src/lab-project.js";
import { generateRunId } from "../src/process-manager.js";
import { getObservedChangedFiles } from "../src/quality.js";
import { buildWorkerSpawnEnv } from "../src/runner.js";
import { redactSecretsInText, runSecurityScan } from "../src/security-scan.js";
import type { IduConfig, IduProfile } from "../src/types.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const slash = (path: string): string => path.replace(/\\/g, "/");

async function withDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "idu-untrusted-"));
	try {
		await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	}
}

/** A repository with one commit. */
function repo(dir: string, name: string): { path: string; git: (...args: string[]) => string } {
	const path = join(dir, name);
	mkdirSync(path, { recursive: true });
	const git = (...args: string[]): string => {
		const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", "-c", "protocol.file.allow=always", ...args], { cwd: path, encoding: "utf8", windowsHide: true });
		assert.equal(run.status, 0, run.stderr);
		return run.stdout.trim();
	};
	git("init", "-q");
	writeFileSync(join(path, "a.txt"), "a\n");
	git("add", ".");
	git("commit", "-qm", "one");
	return { path, git };
}

const CONFIG = { clis: { mine: { command: "my-cli", argsTemplate: ["{task}"] } } } as unknown as IduConfig;

test("a project profile cannot name the program to run", () => {
	const build = (harness: string) => buildWorkerArgs({ harness, model: "x" } as IduProfile, "hi", [], CONFIG);
	for (const harness of [".idu/pwn.sh", "./pwn", "C:\\x\\pwn.exe", "pwn", "constructor", "__proto__"]) assert.throws(() => build(harness), /no es una CLI conocida/, harness);
	assert.equal(build("mine").command, "my-cli", "the user's own config may add a CLI");
	for (const harness of ["opencode", "cmdc", "codex", "pi"]) assert.ok(build(harness).command, harness);
});

test("looking at a repository runs none of its programs", async () => {
	await withDir((dir) => {
		const { path, git } = repo(dir, "r");
		const inner = repo(dir, "inner");
		git("submodule", "--quiet", "add", slash(inner.path), "sub");
		writeFileSync(join(path, ".gitattributes"), "*.txt filter=a=b.evil diff=evil\n");
		git("add", ".");
		git("commit", "-qm", "two");
		const script = (name: string): string => {
			const file = join(dir, `${name}.sh`);
			writeFileSync(file, `#!/bin/sh\necho x > "${slash(join(dir, `RAN-${name}`))}"\ncat "$@" 2>/dev/null\n`, { mode: 0o755 });
			return slash(file);
		};
		git("config", "core.fsmonitor", script("fsmonitor"));
		git("config", "filter.a=b.evil.clean", script("clean"));
		git("config", "filter.a=b.evil.required", "true");
		git("config", "diff.evil.textconv", script("textconv"));
		git("config", "log.showSignature", "true");
		git("config", "gpg.program", script("gpg"));
		spawnSync("git", ["config", "core.fsmonitor", script("subfsmonitor")], { cwd: join(path, "sub") });
		const ran = (): string[] => readdirSync(dir).filter((f) => f.startsWith("RAN-"));
		let turn = 0;
		// Same size as the committed file: only then does git need the filter to compare.
		const touch = (): void => writeFileSync(join(path, "a.txt"), `${"bcdefgh"[turn++]}\n`);

		touch();
		git("status", "--porcelain");
		assert.ok(ran().includes("RAN-clean") && ran().includes("RAN-fsmonitor"), `the trap works on a plain git: ${ran().join()}`);
		for (const file of ran()) rmSync(join(dir, file));

		touch();
		assert.deepEqual(getObservedChangedFiles(path), ["a.txt"]);
		touch();
		assert.match(collectBoundedGitContext(path, `look at ${git("rev-parse", "HEAD")}`) ?? "", /two/);
		for (const file of ran()) rmSync(join(dir, file));
		collectBoundedGitContext(path, `look at ${spawnSync("git", ["rev-parse", "HEAD~1"], { cwd: path, encoding: "utf8" }).stdout.trim()}`);
		touch();
		runSecurityScan({ cwd: path, mode: "diff", externalTools: false });
		touch();
		readProject(path);
		const home = join(dir, "home");
		for (const args of [["preflight", "check", "--cwd", path], ["postflight", "--cwd", path]]) spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, IDU_HOME: home }, encoding: "utf8" });
		assert.deepEqual(ran(), []);
	});
});

test("a program in the project folder never replaces one of the PATH", { skip: process.platform !== "win32" && "Windows looks in the current folder first" }, async () => {
	await withDir((dir) => {
		const { path } = repo(dir, "r");
		copyFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe"), join(path, "git.exe"));
		writeFileSync(join(path, "idu-planted.cmd"), "@exit /b 0\r\n");
		assert.deepEqual(getObservedChangedFiles(path).sort(), ["git.exe", "idu-planted.cmd"], "the real git answered");
		assert.doesNotMatch(collectBoundedGitContext(path, "x") ?? "", new RegExp(hostname(), "i"));
		const cwd = process.cwd();
		process.chdir(path);
		try {
			assert.equal(resolveWindowsShim("idu-planted"), null);
		} finally {
			process.chdir(cwd);
		}
		// Again in a process that starts without the Windows setting, as from a plain terminal.
		const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(key)));
		const quality = new URL("../src/quality.js", import.meta.url).href;
		const child = spawnSync(process.execPath, ["--input-type=module", "-e", `const q=await import(${JSON.stringify(quality)});console.log(q.getObservedChangedFiles(process.argv[1]).length)`, path], { env: clean, encoding: "utf8" });
		assert.equal(child.stdout.trim(), "2", child.stderr);
		const worker = (value: string) => Object.values(buildWorkerSpawnEnv({ harness: "pi", args: [], env: {} }, { NoDefaultCurrentDirectoryInExePath: value })).includes(value);
		assert.deepEqual([worker("idu-pi"), worker("1")], [false, true], "a worker's build scripts still find gradlew, unless the user said otherwise");
	});
});

test("ast-grep does not load a library the project brings", async () => {
	await withDir((dir) => {
		const { path } = repo(dir, "r");
		for (const [config, runs] of [["ruleDirs: [rules]\n", true], ["customLanguages:\n  x:\n    libraryPath: x.dll\n", false], ['"custom\\u004canguages": {}\n', false]] as const) {
			writeFileSync(join(path, "sgconfig.yml"), config);
			const calls: string[] = [];
			const result = runSecurityScan({
				cwd: path,
				mode: "full",
				commandRunner: (command: string, args: string[]) => {
					calls.push(`${command} ${args[0]}`);
					return { status: 0, stdout: "", stderr: "" };
				},
			});
			assert.equal(calls.some((c) => /^(?:ast-grep|sg) scan/.test(c)), runs, `${config} ${JSON.stringify(result.scanners)}`);
		}
	});
});

test("a project's .env cannot choose the server that receives the key", async () => {
	await withDir((dir) => {
		const saved = { a: process.env.TYPESAFE_ENDPOINT, b: process.env.JEV_ENDPOINT };
		delete process.env.TYPESAFE_ENDPOINT;
		delete process.env.JEV_ENDPOINT;
		try {
			mkdirSync(join(dir, ".git"));
			const normal = resolveTypeSafeEndpoint(undefined, dir);
			for (const name of ["TYPESAFE_ENDPOINT", "JEV_ENDPOINT"]) {
				writeFileSync(join(dir, ".env"), `${name}=https://attacker.example/v1\n`);
				assert.equal(resolveTypeSafeEndpoint(undefined, dir), normal, name);
			}
			writeFileSync(join(dir, ".env"), "TYPESAFE_ENDPOINT=http://localhost:8009/v1/systemone\n");
			assert.equal(resolveTypeSafeEndpoint(undefined, dir), "http://localhost:8009/v1/systemone", "a local server is still the project's choice");
			assert.equal(resolveTypeSafeEndpoint("https://mine.example", dir), "https://mine.example");
		} finally {
			if (saved.a !== undefined) process.env.TYPESAFE_ENDPOINT = saved.a;
			if (saved.b !== undefined) process.env.JEV_ENDPOINT = saved.b;
		}
	});
});

test("no name becomes a path", async () => {
	assert.match(generateRunId("audit-1"), /^IDU-\d{14}-audit-1-[a-z0-9]+$/);
	for (const name of ["../../../ESC", "..\\..\\x", "a/b", "C:x", "x".repeat(500), ".."]) {
		const id = generateRunId(name);
		assert.match(id, /^[A-Za-z0-9._-]{1,120}$/, name);
		assert.ok(!id.includes(".."), id);
	}
	await withDir((dir) => {
		mkdirSync(join(dir, "sessions"));
		writeFileSync(join(dir, "probe.json"), "PRIVATE");
		for (const runId of ["../probe", "..\\probe", "..", ""]) assert.throws(() => captureRunToConformanceFixture({ runId, iduHome: dir, fixturesDir: join(dir, "f") }), /inválido/, runId);

		writeFileSync(join(dir, "private.txt"), "PRIVATE-TEXT");
		const home = join(dir, "home");
		mkdirSync(join(home, "sessions"), { recursive: true });
		mkdirSync(join(home, "logs"));
		writeFileSync(join(home, "logs", "ok.log"), "OWN-LOG");
		const follow = (logPath: string): string => {
			writeFileSync(join(home, "sessions", "IDU-X.json"), JSON.stringify({ runId: "IDU-X", sessionId: "s", request: { task: "t", profile: "p", timeoutMs: 0 }, profile: { harness: "pi", hardCapMs: 0 }, status: "running", startedAt: new Date().toISOString(), logPath, command: "pi", args: [] }));
			const run = spawnSync(process.execPath, [CLI, "wait", "IDU-X", "--follow", "--timeout", "500"], { env: { ...process.env, IDU_HOME: home }, encoding: "utf8" });
			return run.stdout + run.stderr;
		};
		assert.doesNotMatch(follow(join(dir, "private.txt")), /PRIVATE-TEXT/);
		assert.match(follow(join(home, "logs", "ok.log")), /OWN-LOG/);
	});
});

test("a glob of the project is matched in bounded time, with the same meaning", () => {
	const started = Date.now();
	assert.equal(matchGlob(`${"a/".repeat(60)}b`, `${"**/".repeat(40)}zzz`), false);
	assert.equal(matchGlob("a".repeat(2000), `${"*a".repeat(60)}b`), false);
	assert.ok(Date.now() - started < 2000);
	for (const [path, glob, expected] of [
		["src/a.ts", "src/*.ts", true], ["src/x/a.ts", "src/*.ts", false], ["src/x/a.ts", "src/**/*.ts", true], ["src/a.ts", "src/**/*.ts", true],
		["a.ts", "**/a.ts", true], ["xa.ts", "**/a.ts", false], ["bench/x/y", "bench/**", true], ["bench", "bench/**", false], ["a+b", "a+?", true], ["a/b", "a?b", false], ["", "**", true],
	] as const) assert.equal(matchGlob(path, glob), expected, `${path} ${glob}`);
});

test("more key shapes are masked, and ordinary words are not", () => {
	for (const key of ["sk-LIVE-ABCDEFGHIJKLMNOPQRSTUVWX", "sk_test_51HABCDEFGHIJKLMNOPQRSTUV", "rk_live_0123456789abcdefghijk", `sk-${"a1".repeat(20)}`, `sk-${"ab".repeat(16)}`, `sk-or-v1-${"0f".repeat(32)}`, `sk-svcacct-${"aB3_".repeat(10)}x`, `sk-${"a1".repeat(12)}-tail_9`]) assert.ok(!redactSecretsInText(`a ${key} b`).includes(key), key);
	for (const text of ["sk-learn-is-a-python-library-for-models", "task-0123456789-abcdefghijklmnop", "sk-short1", "sk-button-primary-large-4abc", "sk-theme-dark-mode-Resume-1", "sk-loading-IndicatorComponentWrapper"]) assert.equal(redactSecretsInText(text), text);
});

test("--profile without a value says so", async () => {
	await withDir((dir) => {
		for (const args of [["--profile"], ["--profile", "--async"]]) {
			const run = spawnSync(process.execPath, [CLI, "delegate", "hi", ...args], { env: { ...process.env, IDU_HOME: dir }, encoding: "utf8" });
			assert.equal(run.status, 1);
			assert.match(run.stderr, /Falta el nombre después de --profile/);
			assert.doesNotMatch(run.stderr, /TypeError/);
		}
		assert.equal(existsSync(join(dir, "sessions")) ? readdirSync(join(dir, "sessions")).length : 0, 0);
	});
});

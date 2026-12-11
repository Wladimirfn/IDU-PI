import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { leftoverServers } from "../src/leftover-servers.js";
import { isProcessAlive } from "../src/process-utils.js";
import type { LiveProcessInfo } from "../src/ecosystem/types.js";

test("only a language server of this run whose owner is gone counts as a leftover", () => {
	const at = (ms: number): string => new Date(ms).toISOString();
	const proc = (pid: number, commandLine: string, over: Partial<LiveProcessInfo> = {}): LiveProcessInfo => ({
		pid, ppid: 10, bootId: "b", startTime: at(5_000), exePath: "", name: `p${pid}`, commandLine, rssBytes: 0, cpuPct: null, osUser: null, hasWindow: null, ...over,
	});
	const found = leftoverServers(
		[
			proc(1, "C:\\x\\opengrep.exe lsp --experimental"),
			proc(2, 'node "C:\\x\\cli.mjs" --stdio'),
			proc(3, "C:\\x\\lua-language-server.exe"),
			proc(4, "node server.js --port 3000"),
			proc(5, "node C:\\my-lsp-notes\\app.js"),
			proc(6, "x.exe lsp", { ppid: 11 }),
			proc(11, "editor.exe", { startTime: at(2_000) }),
			proc(12, "x.exe lsp", { ppid: 13 }),
			proc(13, "reused-number.exe", { startTime: at(8_000) }),
			proc(7, "x.exe lsp", { startTime: at(500) }),
			proc(8, "x.exe lsp", { startTime: at(9_500) }),
			proc(9, "x.exe lsp", { startTime: "unknown" }),
		],
		1_000, 9_000,
	);
	assert.deepEqual(found.map((p) => p.pid), [1, 2, 3, 12]);
});

test("a finished worker leaves no language server running, and nothing else is closed", { skip: process.platform !== "win32" && "Windows only" }, () => {
	const home = mkdtempSync(join(tmpdir(), "idu-leftover-"));
	const pids: number[] = [];
	try {
		for (const dir of ["sessions", "logs", "runtime"]) mkdirSync(join(home, dir));
		const path = (dir: string, ext: string): string => join(home, dir, `IDU-LEFT-1.${ext}`);
		// Both ignore the end of their input, like the scanner that got stuck.
		writeFileSync(join(home, "stuck.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(home)} + "/" + process.argv[2] + ".pid", String(process.pid)); setTimeout(() => {}, 60000);`);
		writeFileSync(join(home, "worker.cjs"), `
			const { spawn } = require("node:child_process");
			// Through a launcher (cmd.exe): Node closes the launcher with the worker, never what it opened.
			for (const kind of ["lsp", "serve"]) spawn(\`"\${process.execPath}" ${join(home, "stuck.cjs").replaceAll("\\", "/")} \${kind}\`, [], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, shell: true, cwd: ${JSON.stringify(tmpdir())} });
			console.log("done");
			setTimeout(() => process.exit(0), 1500);`);
		const base = { runId: "IDU-LEFT-1", sessionId: "s", command: process.execPath, args: [join(home, "worker.cjs")], startedAt: new Date().toISOString(), logPath: path("logs", "log") };
		writeFileSync(path("sessions", "json"), JSON.stringify({ ...base, request: { task: "t", profile: "p", workingDir: home }, profile: { harness: "pi" }, status: "running", exitCode: null }));
		writeFileSync(path("runtime", "spec.json"), JSON.stringify({
			...base, harness: "pi", workingDir: home, env: { IDU_HOME: home, IDU_WORKER: "true" }, sessionPath: path("sessions", "json"),
			pidPath: path("runtime", "pid"), runnerPidPath: path("runtime", "runner.pid"), specPath: path("runtime", "spec.json"), timeoutMs: 0, hardCapMs: 0,
		}));
		const run = spawnSync(process.execPath, [resolve("dist", "src", "runner.js"), "--spec", path("runtime", "spec.json")], { env: { ...process.env, IDU_HOME: home }, windowsHide: true, encoding: "utf8" });
		pids.push(...["lsp.pid", "serve.pid"].map((name) => Number(readFileSync(join(home, name), "utf8"))));
		assert.equal(isProcessAlive(pids[0]), false, `the language server is closed ${run.stderr}`);
		assert.equal(isProcessAlive(pids[1]), true, "another program is left alone");
		assert.match(readFileSync(path("logs", "log"), "utf8"), /=== CLOSED LEFTOVER LANGUAGE SERVER: node\.exe ===/);
	} finally {
		for (const pid of pids) if (isProcessAlive(pid)) process.kill(pid);
		rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
});

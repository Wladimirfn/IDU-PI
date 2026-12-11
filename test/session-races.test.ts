import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { aliasToUuid, getSessionKey } from "../src/session-ids.js";

const RACERS = 6;
const url = (name: string): string => JSON.stringify(pathToFileURL(resolve("dist", "src", `${name}.js`)).href);
const SLOT = { harness: "pi", provider: "x", model: "y", permissions: "read-only" };

interface Ctx {
	root: string;
	home: string;
	env: NodeJS.ProcessEnv;
	/** Runs `code` in a new process of this home and returns what it passes to `say`. */
	run: (code: string) => any;
}

/** A home of its own, and no CLI on the PATH: nothing here may start a real worker. */
async function withHome(fn: (ctx: Ctx) => void | Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "idu-races-"));
	const home = join(root, "home");
	for (const dir of ["sessions", "locks", "logs"]) mkdirSync(join(home, dir), { recursive: true });
	writeFileSync(join(home, "profiles.json"), JSON.stringify({ replaceDefaults: true, profiles: { "audit-1": SLOT } }));
	const env: NodeJS.ProcessEnv = { ...process.env, IDU_HOME: home, HOME: root, USERPROFILE: root, IDU_SKIP_VERSION_CANARY: "1" };
	for (const key of Object.keys(env)) if (/^(path|idu_worker|idu_fleet|idupi_.*)$/i.test(key)) delete env[key];
	env.PATH = "";
	const run = (code: string): any => {
		const full = `const say = (v) => process.stdout.write("\\n@@" + JSON.stringify(v));\n${code}`;
		const out = spawnSync(process.execPath, ["--input-type=module", "-e", full], { env, cwd: root, encoding: "utf8", windowsHide: true });
		assert.equal(out.status, 0, out.stderr);
		return JSON.parse(out.stdout.split("@@").at(-1)!);
	};
	try {
		await fn({ root, home, env, run });
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	}
}

/** Starts several processes at the same moment and keeps all of them alive until every one has answered. */
async function race(env: NodeJS.ProcessEnv, imports: string, body: string): Promise<any[]> {
	const start = Date.now() + 2500;
	const racers = Array.from({ length: RACERS }, (_, w) => {
		const code = `${imports}\nconst w=${w};const out=[];while(Date.now()<${start});${body}\nprocess.stdout.write(JSON.stringify(out)+"\\n");process.stdin.resume();`;
		return spawn(process.execPath, ["--input-type=module", "-e", code], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
	});
	const closed = racers.map((child) => new Promise((done) => child.on("close", done)));
	const answers = racers.map(
		(child) =>
			new Promise<any>((done, fail) => {
				let out = "";
				let err = "";
				child.stderr.on("data", (chunk) => (err += chunk));
				child.stdout.on("data", (chunk) => {
					out += chunk;
					if (out.includes("\n")) done(JSON.parse(out));
				});
				child.on("close", () => fail(new Error(err || "ended without an answer")));
			}),
	);
	try {
		return await Promise.all(answers);
	} finally {
		for (const child of racers) child.stdin.end();
		await Promise.all(closed);
	}
}

test("a session never has two owners, whether its lock is free, abandoned or damaged", async () => {
	await withHome(async ({ root, home, env }) => {
		const rounds = 60;
		// Takes every lock once to learn its file name, then leaves each in its starting state.
		const setup = `import { acquireSessionLock } from ${url("session-lock")}; import { writeFileSync } from "node:fs";
			for (let i=0;i<${rounds};i++){ const l=acquireSessionLock("s"+i, ${JSON.stringify(root)}, process.pid);
				if (i%3===0) l.release(); else writeFileSync(l.lockPath, i%3===1 ? JSON.stringify({pid:99999999,token:"dead"}) : ""); }`;
		assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", setup], { env }).status, 0);
		const wins = await race(
			env,
			`import { acquireSessionLock } from ${url("session-lock")};`,
			`for (let i=0;i<${rounds};i++){ try { acquireSessionLock("s"+i, ${JSON.stringify(root)}, process.pid); out.push(i); } catch (e) { if (!/in use/.test(e.message)) throw e; } }`,
		);
		const owners = Array.from({ length: rounds }, (_, i) => wins.filter((won) => won.includes(i)).length);
		assert.deepEqual(owners, owners.map(() => 1));
		assert.deepEqual(readdirSync(join(home, "locks")).filter((name) => /stale|release|tmp/.test(name)), []);
	});
});

test("a free session is taken without waiting, and one with a lock is refused when its turn fails", async () => {
	await withHome(({ home, root, run }) => {
		const setup = `import { acquireSessionLock } from ${url("session-lock")}; import { withHomeLock } from ${url("home-lock")};
			import { mkdirSync, rmSync, writeFileSync } from "node:fs"; import { spawnSync } from "node:child_process";
			const take = (id) => { try { acquireSessionLock(id, ${JSON.stringify(root)}, process.pid); return "taken"; } catch (e) { return e.message; } };`;
		const other = `import { acquireSessionLock } from ${url("session-lock")}; const t = Date.now(); acquireSessionLock("free", ${JSON.stringify(root)}, process.pid); console.log(Date.now() - t);`;
		const waited = run(`${setup} say(withHomeLock(() => Number(spawnSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(other)}], { encoding: "utf8" }).stdout)));`);
		assert.ok(waited < 5000, `waited ${waited} ms for another process to save`);

		const broken = JSON.stringify(join(home, "locks", "saves.sqlite"));
		const [free, abandoned] = run(`${setup} const dead = acquireSessionLock("dead", ${JSON.stringify(root)}, process.pid); writeFileSync(dead.lockPath, JSON.stringify({ pid: 99999999 }));
			rmSync(${broken}, { force: true }); mkdirSync(${broken}); say([take("new"), take("dead")]);`);
		assert.equal(free, "taken");
		assert.match(abandoned, /saves\.sqlite/);
	});
});

test("decisions recorded at the same time all get their own number", async () => {
	await withHome(async ({ home, env }) => {
		await race(
			env,
			`import { recordDecision } from ${url("decision-ledger")};`,
			`for (let i=0;i<20;i++) recordDecision({ projectId: "p", decidedBy: "t", decision: "d-"+w+"-"+i, rationale: "r" });`,
		);
		const ids = readFileSync(join(home, "decisions.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).id);
		assert.deepEqual([...ids].sort((a, b) => a - b), Array.from({ length: RACERS * 20 }, (_, i) => i + 1));
	});
});

test("the usage summary counts the newest runs", async () => {
	await withHome(({ home, root, run }) => {
		const ids = ["IDU-20260101000000-audit-1-aaaa", "IDU-20260301000000-audit-1-bbbb", "IDU-20260301000000-audit-1-dddd", "IDU-20260201000000-audit-1-cccc"];
		const harness = ["january", "march", "march, same second", "february"];
		ids.forEach((runId, i) =>
			writeFileSync(
				join(home, "sessions", `${runId}.json`),
				JSON.stringify({ runId, status: "completed", startedAt: "2026-01-01T00:00:00Z", profile: { harness: harness[i] } }),
			),
		);
		const entry = (runs: string[], lastActiveAt: string) => ({ workingDir: root, harness: "pi", profile: "audit-1", turnCount: 1, runs, lastActiveAt });
		writeFileSync(
			join(home, "sessions", "tree.jsonl"),
			[entry(ids.slice(0, 3), "2026-03-01T00:00:00Z"), entry(ids.slice(3), "2026-02-01T00:00:00Z")]
				.map((e, i) => `${JSON.stringify({ key: `${root}::s${i}`, entry: { ...e, sessionId: `s${i}` } })}\n`)
				.join(""),
		);
		const summary = `import { CrossCliProcessManager as M } from ${url("process-manager")}; const m = M.getInstance();`;
		assert.deepEqual(Object.keys(run(`${summary} say(m.summarizeUsage(1).byHarness)`)), ["march, same second"]);
		assert.deepEqual(Object.keys(run(`${summary} say(m.summarizeUsage(3).byHarness)`)), ["march, same second", "march", "february"]);
		assert.equal(run(`${summary} say(m.summarizeUsage().runs)`), 4);
	});
});

test("a session named by alias is not resumed by another CLI, and each parallel task keeps the agent it names", async () => {
	await withHome(({ home, root, run }) => {
		const sessionId = aliasToUuid("review-1");
		const entry = { sessionId, workingDir: root, harness: "claude", profile: "audit-9", turnCount: 1, runs: [], lastActiveAt: "2026-01-01T00:00:00Z" };
		const own = { ...entry, sessionId: "mine", harness: "pi", profile: "audit-1" };
		writeFileSync(
			join(home, "sessions", "tree.jsonl"),
			`${JSON.stringify({ key: getSessionKey(root, sessionId), entry })}\n${JSON.stringify({ key: getSessionKey(root, "mine"), entry: own })}\n`,
		);
		const refused = run(`import { CrossCliProcessManager as M } from ${url("process-manager")};
			say(await M.getInstance().delegate({ task: "t", profile: "audit-1", profileExplicit: true, workingDir: ${JSON.stringify(root)}, sessionId: "review-1" }, true).then((r) => r.status, (e) => e.message));`);
		assert.match(refused, /"review-1".*harness "claude"/s);
		const parallel = run(`import { handleDelegateParallel } from ${url("mcp-handlers")};
			say(await handleDelegateParallel({ tasks: [{ task: "t", profile: "ghost-1", session_id: "mine", working_dir: ${JSON.stringify(root)} }] }).then((r) => r.content[0].text, (e) => e.message));`);
		assert.match(parallel, /Profile "ghost-1" not found/);
	});
});

test("a worker that cannot start leaves a failed run and a free session, and does not end idu-pi", async () => {
	await withHome(({ home, root, run }) => {
		const missing = JSON.stringify(join(root, "missing"));
		const text = run(`import { CrossCliProcessManager as M } from ${url("process-manager")};
			const go = () => M.getInstance().delegate({ task: "t", profile: "audit-1", profileExplicit: true, workingDir: ${missing}, sessionId: "s" }, true).then((r) => r.status, (e) => e.message);
			const first = await go(); await new Promise((r) => setTimeout(r, 200)); say([first, await go()]);`);
		for (const message of text) assert.match(message, /ENOENT|no existe/);
		const runs = readdirSync(join(home, "sessions")).filter((name) => name.startsWith("IDU-"));
		for (const name of runs) assert.equal(JSON.parse(readFileSync(join(home, "sessions", name), "utf8")).status, "failed");
		assert.deepEqual(readdirSync(join(home, "locks")).filter((name) => name.endsWith(".lock")), []);
	});
});

test("the MCP server answers a line it cannot use", async () => {
	await withHome(async ({ env }) => {
		const server = spawn(process.execPath, [resolve("dist", "src", "mcp-server.js")], { env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
		const closed = new Promise((done) => server.on("close", done));
		let out = "";
		const last = new Promise<void>((done) => server.stdout.on("data", (chunk) => (out += chunk).includes('"id":9') && done()));
		for (const line of [
			"{ not json",
			"null",
			JSON.stringify({ jsonrpc: "2.0", id: 7, params: {} }),
			JSON.stringify({ jsonrpc: "2.0", id: 8, result: {} }), // the client's answer to a request: nothing to say
			JSON.stringify({ jsonrpc: "2.0", id: 9, method: "initialize", params: {} }),
		])
			server.stdin.write(`${line}\n`);
		await last;
		server.stdin.end();
		server.kill();
		await closed;
		const replies = out.trim().split("\n").map((line) => JSON.parse(line));
		const invalid = { code: -32600, message: "Invalid Request" };
		assert.deepEqual(replies.slice(0, 3), [
			{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
			{ jsonrpc: "2.0", id: null, error: invalid },
			{ jsonrpc: "2.0", id: 7, error: invalid },
		]);
		assert.deepEqual(replies.slice(3).map((reply) => reply.id), [9]);
	});
});

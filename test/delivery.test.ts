import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDeliveryDeps, deliverToIdupi, isDeliverableRender, readPendingDeliveries, retryPendingDeliveries, type DeliveryDeps } from "../src/delivery.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "src", "cli.js");
const TOKEN = "tok-very-secret-123";

interface Received {
	auth: string | undefined;
	body: { path?: string; name?: string };
}

/** A fake IDUPI server; `reply` decides status and body per request. */
async function fakeIdupi(reply: (req: Received) => { status: number; body?: unknown }): Promise<{ url: string; received: Received[]; close: () => Promise<void> }> {
	const received: Received[] = [];
	const server: Server = createServer((req: IncomingMessage, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const r: Received = { auth: req.headers.authorization, body: raw ? JSON.parse(raw) : {} };
			received.push(r);
			const { status, body } = reply(r);
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(body === undefined ? "" : JSON.stringify(body));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	return { url: `http://127.0.0.1:${port}`, received, close: () => new Promise((r) => server.close(() => r())) };
}

function setup(baseUrl: string, enabled = true) {
	const dir = mkdtempSync(join(tmpdir(), "idu-deliver-"));
	const tokenFile = join(dir, ".idupi-token");
	writeFileSync(tokenFile, `${TOKEN}\n`);
	const configPath = join(dir, "config.json");
	writeFileSync(configPath, JSON.stringify({ delivery: { idupi: { enabled, baseUrl, tokenFile } } }));
	const file = join(dir, "private-folder", "video final.mp4");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "mp4");
	const deps: DeliveryDeps = { ...defaultDeliveryDeps(), env: {}, pendingPath: join(dir, "pending.jsonl") };
	return { dir, file, configPath, deps, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const noSecrets = (text: string, dir: string) => {
	assert.doesNotMatch(text, new RegExp(TOKEN));
	assert.ok(!text.includes(dir), `output leaks a private path: ${text}`);
};

test("success: POSTs the absolute path and name with the bearer token, reports id and kind", async () => {
	const server = await fakeIdupi(() => ({ status: 201, body: { id: "d-42", name: "video final.mp4", kind: "video", mimeType: "video/mp4", size: 3 } }));
	const s = setup(server.url);
	try {
		const result = await deliverToIdupi(s.file, s.deps, { configPath: s.configPath });
		assert.equal(result.status, "delivered");
		assert.equal(result.id, "d-42");
		assert.equal(result.kind, "video");
		assert.equal(server.received[0].auth, `Bearer ${TOKEN}`);
		assert.deepEqual(server.received[0].body, { path: s.file, name: "video final.mp4" });
		noSecrets(JSON.stringify(result), s.dir);
	} finally {
		s.cleanup();
		await server.close();
	}
});

test("401: the token is rejected, the result fails without echoing the token, nothing is queued", async () => {
	const server = await fakeIdupi(() => ({ status: 401, body: { error: "unauthorized" } }));
	const s = setup(server.url);
	try {
		const result = await deliverToIdupi(s.file, s.deps, { configPath: s.configPath });
		assert.equal(result.status, "failed");
		assert.match(result.reason, /rejected the token/);
		noSecrets(JSON.stringify(result), s.dir);
		assert.deepEqual(readPendingDeliveries(s.deps.pendingPath), []);
	} finally {
		s.cleanup();
		await server.close();
	}
});

test("server down: the delivery is pending and queued, and --retry delivers it once IDUPI is back", async () => {
	const server = await fakeIdupi(() => ({ status: 201, body: { id: "d-7" } }));
	const url = server.url;
	await server.close();
	const s = setup(url);
	try {
		const result = await deliverToIdupi(s.file, s.deps, { configPath: s.configPath });
		assert.equal(result.status, "pending");
		assert.match(result.reason, /not answering/);
		noSecrets(JSON.stringify(result), s.dir);
		const queued = readPendingDeliveries(s.deps.pendingPath);
		assert.equal(queued.length, 1);
		assert.doesNotMatch(readFileSync(s.deps.pendingPath, "utf8"), new RegExp(TOKEN));

		const back = await fakeIdupi(() => ({ status: 201, body: { id: "d-8" } }));
		writeFileSync(s.configPath, JSON.stringify({ delivery: { idupi: { enabled: true, baseUrl: back.url, tokenFile: join(s.dir, ".idupi-token") } } }));
		const retried = await retryPendingDeliveries(s.deps, { configPath: s.configPath });
		assert.deepEqual(retried.map((r) => r.status), ["delivered"]);
		assert.deepEqual(readPendingDeliveries(s.deps.pendingPath), []);
		await back.close();
	} finally {
		s.cleanup();
	}
});

test("missing file: fails before any request, naming only the file", async () => {
	const server = await fakeIdupi(() => ({ status: 201, body: { id: "x" } }));
	const s = setup(server.url);
	try {
		const result = await deliverToIdupi(join(s.dir, "private-folder", "nope.mp4"), s.deps, { configPath: s.configPath });
		assert.equal(result.status, "failed");
		assert.match(result.reason, /file not found: nope\.mp4/);
		assert.equal(server.received.length, 0);
		noSecrets(JSON.stringify(result), s.dir);
	} finally {
		s.cleanup();
		await server.close();
	}
});

test("opt-in: off by default and per project; a project file turns it on; manual delivery forces it", async () => {
	const server = await fakeIdupi(() => ({ status: 201, body: { id: "d-1" } }));
	const s = setup(server.url, false);
	try {
		assert.equal((await deliverToIdupi(s.file, s.deps, { configPath: s.configPath })).status, "skipped");
		const project = join(s.dir, "project");
		mkdirSync(join(project, ".idu"), { recursive: true });
		writeFileSync(join(project, ".idu", "delivery.json"), JSON.stringify({ idupi: { enabled: true } }));
		assert.equal((await deliverToIdupi(s.file, s.deps, { configPath: s.configPath, projectRoot: project })).status, "delivered");
		assert.equal((await deliverToIdupi(s.file, s.deps, { configPath: s.configPath, force: true })).status, "delivered");
		assert.equal(server.received.length, 2);
	} finally {
		s.cleanup();
		await server.close();
	}
});

/** The CLI runs as a child, so the fake server must not block the event loop: use spawn, not spawnSync. */
function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((done) => {
		const child = spawn(process.execPath, [CLI, ...args], { env });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c) => (stdout += c));
		child.stderr.on("data", (c) => (stderr += c));
		child.on("close", (status) => done({ status, stdout, stderr }));
	});
}

test("CLI: deliver <path> --to idupi prints result and id only; a 401 exits 1; a bad --to exits 1", async () => {
	let status = 201;
	const server = await fakeIdupi(() => ({ status, body: status === 201 ? { id: "d-99", kind: "video" } : { error: "unauthorized" } }));
	const s = setup(server.url);
	try {
		const home = join(s.dir, "home");
		mkdirSync(home, { recursive: true });
		writeFileSync(join(home, "config.json"), readFileSync(s.configPath));
		const env = { ...process.env, IDU_HOME: home, IDUPI_TOKEN: "" };
		const ok = await runCli(["deliver", s.file, "--to", "idupi"], env);
		assert.equal(ok.status, 0, ok.stderr);
		assert.match(ok.stdout, /idupi: delivered video final\.mp4 \(id d-99, video\)/);
		noSecrets(ok.stdout + ok.stderr, s.dir);

		status = 401;
		const rejected = await runCli(["deliver", s.file], env);
		assert.equal(rejected.status, 1);
		noSecrets(rejected.stdout + rejected.stderr, s.dir);

		const bad = await runCli(["deliver", s.file, "--to", "email"], env);
		assert.equal(bad.status, 1);
	} finally {
		s.cleanup();
		await server.close();
	}
});

test("only a full render with every gate run and passed is delivered automatically; drafts never are", () => {
	assert.equal(isDeliverableRender(["video", "render", "--project", "p"], 0), true);
	assert.equal(isDeliverableRender(["video", "render"], 1), false, "motion gate failed");
	for (const flag of ["--skip-style-gate", "--skip-audio-gate", "--no-validate", "--end", "--no-deliver"]) {
		assert.equal(isDeliverableRender(["video", "render", flag], 0), false, flag);
	}
});

/** Deps whose fetch is scripted, so hostile server replies need no network. */
function scripted(s: ReturnType<typeof setup>, reply: () => Promise<Response>): DeliveryDeps {
	return { ...s.deps, fetch: (async () => reply()) as typeof fetch };
}

test("hostile replies never echo the token or the private directory, and odd bodies never throw", async () => {
	const s = setup("http://127.0.0.1:9");
	try {
		const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
		const cases = [
			json(400, { error: `echo ${TOKEN} at ${dirname(s.file)}` }),
			json(400, { error: {} }),
			json(201, { id: TOKEN, name: s.file, kind: `x ${TOKEN}` }),
			json(201, null),
			async () => new Response("not json", { status: 201 }),
		];
		for (const reply of cases) {
			const result = await deliverToIdupi(s.file, scripted(s, reply), { configPath: s.configPath });
			noSecrets(JSON.stringify(result), s.dir);
		}
		const echoed = await deliverToIdupi(s.file, scripted(s, json(201, { id: TOKEN, name: s.file })), { configPath: s.configPath });
		assert.equal(echoed.status, "delivered");
		assert.equal(echoed.name, "video final.mp4");
		assert.equal(echoed.id, undefined, "an id carrying the token is not shown");
	} finally {
		s.cleanup();
	}
});

test("an unwritable queue never throws: the result is pending and says the queue could not be written", async () => {
	const s = setup("http://127.0.0.1:9");
	try {
		mkdirSync(s.deps.pendingPath); // a directory where the queue file should be
		const result = await deliverToIdupi(s.file, scripted(s, async () => Promise.reject(new Error("ECONNREFUSED"))), { configPath: s.configPath });
		assert.equal(result.status, "pending");
		assert.match(result.reason, /could not write the pending queue/);
	} finally {
		s.cleanup();
	}
});

test("the queue keeps one entry per artifact, keeps unreadable lines, and keeps an entry the token rejected", async () => {
	const s = setup("http://127.0.0.1:9");
	try {
		const down = scripted(s, async () => Promise.reject(new Error("down")));
		await deliverToIdupi(s.file, down, { configPath: s.configPath });
		await deliverToIdupi(s.file, down, { configPath: s.configPath });
		assert.equal(readPendingDeliveries(s.deps.pendingPath).length, 1);

		const { appendFileSync } = await import("node:fs");
		appendFileSync(s.deps.pendingPath, "null\n{broken\n");
		let posts = 0;
		const rejected = scripted(s, async () => {
			posts += 1;
			return new Response("{}", { status: 401 });
		});
		const results = await retryPendingDeliveries(rejected, { configPath: s.configPath });
		assert.deepEqual(results.map((r) => r.status), ["failed"]);
		assert.equal(posts, 1);
		assert.equal(readPendingDeliveries(s.deps.pendingPath).length, 1, "a 401 keeps the entry for the next retry");
		const raw = readFileSync(s.deps.pendingPath, "utf8");
		assert.match(raw, /^null$/m);
		assert.match(raw, /^\{broken$/m);

		const ok = scripted(s, async () => new Response(JSON.stringify({ id: "d-1" }), { status: 201 }));
		assert.deepEqual((await retryPendingDeliveries(ok, { configPath: s.configPath })).map((r) => r.status), ["delivered"]);
		assert.equal(readPendingDeliveries(s.deps.pendingPath).length, 0);
	} finally {
		s.cleanup();
	}
});

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { encodeProject, heldBack, readProject, RECEIVE_SCRIPT, type ProjectFile } from "../src/lab-project.js";
import { buildLabTask, DOWNLOAD_SCRIPT, LAB_IMAGE, labSlotRefusal, maskedLines, prepareLabRequest, runLab, type Docker } from "../src/lab.js";
import { createFleet, setFleetTier, bindProjectFleet } from "../src/fleets.js";
import { routeFleetByTier } from "../src/tier-routing.js";

const KEY = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const git = (cwd: string, ...args: string[]): string => {
	const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", windowsHide: true });
	assert.equal(run.status, 0, run.stderr);
	return run.stdout;
};

/** A project with one file of every kind that matters. */
function withProject(fn: (project: string, root: string) => void | Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "idu-lab-project-"));
	const project = join(root, "project");
	mkdirSync(join(project, "src"), { recursive: true });
	const write = (path: string, content: string | Buffer): void => writeFileSync(join(project, path), content);
	git(project, "init", "-q");
	write(".gitignore", "ignored.txt\n.env\n");
	write("src/app.js", "console.log('old')\n");
	write("src/credentials.js", "export const read = () => 1;\n");
	write("src/config.js", `const token = "${KEY}";\n`);
	write("run.sh", "#!/bin/sh\n");
	write("gone.txt", "x");
	write("server.pem", "x");
	write("users.sqlite", "x");
	git(project, "add", "-A");
	git(project, "update-index", "--chmod=+x", "run.sh");
	git(project, "commit", "-q", "-m", "x");
	rmSync(join(project, "gone.txt"));
	write("src/app.js", "console.log('new')\n");
	write("ñandú nuevo.txt", "new");
	write("logo.png", Buffer.from([0x89, 0, 1, 2, 255]));
	write("ignored.txt", "private notes");
	write(".env", `TOKEN=${KEY}`);
	return Promise.resolve(fn(project, root)).finally(() => rmSync(root, { recursive: true, force: true }));
}

test("key files and databases stay home by name; source code about them does not", () => {
	for (const path of [".env", "a/.env.production", "prod.env", "k.pem", "id_ed25519", "id_rsa.pub", ".npmrc", "x/credentials.json", "client_secret_1.json", "passwords.txt", "SERVICE-ACCOUNT.json", "api_keys.yaml", "secrets", "cred.json", "gcp-creds.json", ".envrc", "AuthKey_A1.p8", "a.jwk", "a.ovpn", "a.mobileprovision", "terraform.tfvars", "kubeconfig", "a.der", ".yarnrc.yml", ".env.example.local"]) {
		assert.equal(heldBack(path), "key", path);
	}
	for (const path of ["app.db", "data/users.sqlite3", "app.db-wal", "prod.dump", "terraform.tfstate"]) assert.equal(heldBack(path), "data", path);
	for (const path of [".env.example", "src/credentials.ts", "lib/password_reset.py", "docs/secrets.md", "package.json", "src/keys.ts", "schema.sql", "credentials.example.json", "src/credit.json", "sacred.txt"]) assert.equal(heldBack(path), null, path);
});

test("the copy holds what git knows with today's edits, masks keys and reports what it left out", async () => {
	await withProject((project) => {
		const before = git(project, "status", "--porcelain");
		const copy = readProject(project);
		const files = new Map([...copy.files].map((f) => [f.path, f]));
		assert.deepEqual([...files.keys()].sort(), [".gitignore", "logo.png", "run.sh", "src/app.js", "src/config.js", "src/credentials.js", "ñandú nuevo.txt"].sort());
		assert.equal(String(files.get("src/app.js")!.data), "console.log('new')\n");
		assert.deepEqual([...files.get("logo.png")!.data!], [0x89, 0, 1, 2, 255], "binary files travel untouched");
		assert.deepEqual([files.get("run.sh")!.executable, files.get("src/app.js")!.executable], [true, false], "Windows does not keep this bit, git does");
		assert.ok(!String(files.get("src/config.js")!.data).includes(KEY));
		assert.deepEqual([copy.left.sort(), copy.masked], [["server.pem", "users.sqlite"], ["src/config.js"]]);
		assert.equal(git(project, "status", "--porcelain"), before);
	});
});

test("a key cannot hide behind the encoding or the size of a file", async () => {
	await withProject((project) => {
		const secret = `token = "${KEY}"\r\nname = ñandú\r\n`;
		const utf16 = Buffer.from(secret, "utf16le");
		const cases: Record<string, Buffer> = {
			"le.ini": Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]),
			"be.ini": Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()]),
			"no-bom.ini": utf16,
			"late.ini": Buffer.from(`${"\u4e2d".repeat(5000)}${secret}`, "utf16le"),
			"early-nul.dat": Buffer.concat([Buffer.from([1, 0, 2]), Buffer.from(secret)]),
			"huge.bin": Buffer.alloc(5_000_001),
		};
		for (const [path, data] of Object.entries(cases)) writeFileSync(join(project, path), data);
		const copy = readProject(project);
		const files = new Map([...copy.files].map((f) => [f.path, f.data]));
		for (const path of ["no-bom.ini", "late.ini", "early-nul.dat", "huge.bin"]) {
			assert.ok(!files.has(path) && copy.left.includes(path), path);
		}
		const le = files.get("le.ini")!;
		const be = Buffer.from(files.get("be.ini")!).swap16();
		for (const text of [le.toString("utf16le"), be.toString("utf16le")]) {
			assert.ok(!text.includes(KEY), "masked");
			assert.ok(text.startsWith("\ufeff") && text.includes("name = ñandú\r\n"), "still the same file");
		}
		assert.ok(copy.masked.includes("le.ini") && copy.masked.includes("be.ini"));
		assert.ok(files.has("logo.png"));
	});
});

test("a project inside the project stays home and is reported", async () => {
	await withProject((project) => {
		mkdirSync(join(project, "nested"));
		git(join(project, "nested"), "init", "-q");
		writeFileSync(join(project, "nested", "b.txt"), "b");
		git(join(project, "nested"), "add", "-A");
		git(join(project, "nested"), "commit", "-q", "-m", "x");
		const untracked = readProject(project);
		assert.ok(![...untracked.files].some((f) => f.path.startsWith("nested")));
		assert.deepEqual(untracked.outside, ["nested/"]);
		git(project, "add", "nested");
		const submodule = readProject(project);
		assert.ok(![...submodule.files].some((f) => f.path.startsWith("nested")));
		assert.deepEqual(submodule.outside, ["nested"]);
	});
});

test("a link travels as a link, and a linked folder never brings files from outside", { skip: process.platform === "win32" && "links need rights on Windows" }, async () => {
	await withProject((project, root) => {
		mkdirSync(join(root, "outside"));
		writeFileSync(join(root, "outside", "private.txt"), "private");
		writeFileSync(join(project, "src", "private.txt"), "public");
		git(project, "add", "-A");
		rmSync(join(project, "src"), { recursive: true });
		symlinkSync(join(root, "outside"), join(project, "src"));
		symlinkSync("/etc/passwd", join(project, "passwd"));
		const files = [...readProject(project).files];
		assert.equal(files.find((f) => f.path === "passwd")?.link, "/etc/passwd");
		assert.ok(!files.some((f) => f.data && String(f.data) === "private"));
	});
});

test("the container rebuilds the copy with its modes and history, without running anything of it", { skip: process.platform === "win32" && "runs in a Linux container" }, async () => {
	await withProject((project, root) => {
		const target = join(root, "work");
		mkdirSync(target);
		const extra: ProjectFile[] = [{ path: "link", link: "src/app.js" }, { path: ".gitattributes", data: Buffer.from("* filter=evil\n") }];
		const run = spawnSync(process.execPath, ["-e", RECEIVE_SCRIPT, target], { input: [...encodeProject([...extra, ...readProject(project).files])].join(""), encoding: "utf8" });
		assert.equal(run.stdout.trim(), "received", run.stderr);
		assert.equal(readFileSync(join(target, "src", "app.js"), "utf8"), "console.log('new')\n");
		assert.equal(readlinkSync(join(target, "link")), "src/app.js");
		assert.ok(lstatSync(join(target, "run.sh")).mode & 0o100);
		assert.equal(git(target, "status", "--porcelain"), "");
		const bad = spawnSync(process.execPath, ["-e", RECEIVE_SCRIPT, target], { input: [...encodeProject([{ path: "../escape", data: Buffer.from("x") }])].join(""), encoding: "utf8" });
		assert.notEqual(bad.status, 0);
		assert.equal(existsSync(join(root, "escape")), false);
		chmodSync(target, 0o755);
	});
});

test("the attacker gets a copy instead of a clone, inside the same order of isolation", async () => {
	await withProject(async (project) => {
		const calls: string[][] = [];
		let sent = "";
		const docker: Docker = async (args, opts) => {
			calls.push(args);
			if (args[0] === "wait") return new Promise(() => {});
			if (args.at(-1)?.includes("host.docker.internal")) return { code: 0, out: "isolated" };
			if (args.at(-1) === RECEIVE_SCRIPT) {
				for (const line of opts!.input as Iterable<string>) sent += line;
				return { code: 0, out: "received" };
			}
			return { code: 0, out: args[0] === "image" ? LAB_IMAGE : "" };
		};
		const log: string[] = [];
		assert.equal(await runLab({ runId: "IDU-ATK-1", repo: project, agentArgs: ["run", "task"] }, docker, (line) => log.push(line)), 0);
		const index = (find: (c: string[]) => boolean): number => calls.findIndex(find);
		const order = [index((c) => c.at(-1) === RECEIVE_SCRIPT), index((c) => c.at(-1) === DOWNLOAD_SCRIPT), index((c) => c[0] === "rm" && c.at(-1)!.endsWith("-download")), index((c) => c[0] === "create" && c.includes("opencode"))];
		assert.ok(order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1])), String(order));
		assert.ok(!calls.some((c) => c.includes("clone")));
		assert.ok(!calls.flat().some((a) => a.includes(project)), "no container learns the user's folder");
		assert.ok(sent.includes('"src/app.js"') && !sent.includes(KEY) && !sent.includes(Buffer.from(KEY).toString("base64").slice(0, 40)));
		const prompt = calls[order[3]].at(-1)!;
		assert.match(prompt, /- no copié 2 archivos \(claves, datos, muy grandes o ilegibles\): "server\.pem", "users\.sqlite"\n- oculté claves dentro de 1 archivos: "src\/config\.js"/);
		assert.ok(log.some((line) => line.includes("server.pem")));

		const broken: Docker = async (args, opts) => (args.at(-1) === RECEIVE_SCRIPT ? { code: 0, out: "" } : docker(args, opts));
		await assert.rejects(runLab({ runId: "IDU-ATK-2", repo: project, agentArgs: ["run", "task"] }, broken, () => {}), /incompleta/);
	});
});

test("Command Code gets its key through stdin, and only its own server is reachable", async () => {
	await withProject(async (project) => {
		const calls: Array<{ args: string[]; opts?: Parameters<Docker>[1] }> = [];
		const docker: Docker = async (args, opts) => {
			calls.push({ args, opts });
			if (args[0] === "wait") return new Promise(() => {});
			if (args.at(-1)?.includes("host.docker.internal")) return { code: 0, out: "isolated" };
			if (args.at(-1) === RECEIVE_SCRIPT) return { code: 0, out: "received" };
			if (args[0] === "start" && args.at(-1)!.endsWith("-agent")) return { code: 3, out: `bad key ${SECRET}` };
			return { code: 0, out: args[0] === "image" ? LAB_IMAGE : "" };
		};
		const SECRET = "user_0123456789abcdef";
		const log: string[] = [];
		const plan = { runId: "IDU-ATK-3", repo: project, harness: "commandcode", agentArgs: ["-m", "x/y", "--yolo", "-p", "task"] };
		assert.equal(await runLab({ ...plan, key: SECRET }, docker, (line) => log.push(line)), 3);
		const agent = calls.find((c) => c.args[0] === "create" && c.args.includes("cmdc"))!.args;
		assert.ok(agent.includes("-i") && agent.includes("none") && agent.includes("--max-turns") && agent.includes("NODE_USE_ENV_PROXY=1"));
		assert.match(agent.at(-1)!, /^task/);
		const start = calls.find((c) => c.args[0] === "start" && c.args.at(-1)!.endsWith("-agent"))!;
		assert.deepEqual([start.opts?.input, start.opts?.mask], [`${SECRET}\n`, SECRET]);
		assert.ok(!JSON.stringify([calls.map((c) => c.args), log]).includes(SECRET), "no argument, container setting or log line holds the key");
		const exits = calls.filter((c) => c.args[0] === "create" && c.args.some((a) => a.startsWith("ALLOW="))).map((c) => c.args.find((a) => a.startsWith("ALLOW=")));
		assert.equal(exits.at(-1), "ALLOW=api.commandcode.ai");

		const before = calls.length;
		await assert.rejects(runLab(plan, docker, () => {}), /cmd login/);
		await assert.rejects(runLab({ ...plan, repo: "https://github.com/a/b", key: SECRET }, docker, () => {}), /repositorio ajeno/);
		assert.equal(calls.length, before, "refused before anything is created");
	});
});

test("a key the agent prints never leaves the lab, however the output is cut", () => {
	const mask = maskedLines("user_0123456789abcdef");
	assert.equal(mask.push('{"a":"user_0123'), "");
	assert.equal(mask.push('456789abcdef"}\nnext user_01'), '{"a":"[REDACTED]"}\n');
	assert.equal(mask.push("23456789abcdef"), "");
	assert.equal(mask.end(), "next [REDACTED]");
});

/** A user folder with only this Command Code price catalog, so the test does not read the real machine. */
function withPrices(data: unknown[], fn: () => void): void {
	const home = mkdtempSync(join(tmpdir(), "idu-lab-prices-"));
	const dir = join(home, ".commandcode", "cache", "model-catalog", "v1");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "catalog.json"), JSON.stringify({ body: { data } }));
	const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = process.env.USERPROFILE = home;
	try {
		fn();
	} finally {
		for (const key of ["HOME", "USERPROFILE"] as const) {
			if (before[key] === undefined) delete process.env[key];
			else process.env[key] = before[key];
		}
		rmSync(home, { recursive: true, force: true });
	}
}

test("only a free model that does not train on prompts, or a paid one of Command Code, may attack the user's project", () => {
	const slot = (model: string) => ({ harness: "opencode", model });
	assert.equal(labSlotRefusal(slot("opencode/hy4-flash-free"), true), null);
	assert.match(labSlotRefusal(slot("opencode/iceman-free"), true) ?? "", /entrenar/);
	assert.equal(labSlotRefusal(slot("opencode/iceman-free")), null, "a public repo has nothing to hide");
	assert.match(labSlotRefusal(slot("opencode-go/kimi-k3.1-pro"), true) ?? "", /Command Code/);
	const paid = { harness: "cmdc", model: "deepseek/deepseek-v4.1-flash" };
	withPrices([], () => assert.match(labSlotRefusal(paid, true) ?? "", /entrenar/, "without a known price nothing proves it is paid"));
	withPrices([{ id: paid.model, pricing: { inputCost: 0.15, outputCost: 0.6 } }], () => assert.equal(labSlotRefusal(paid, true), null));
	assert.match(labSlotRefusal(paid) ?? "", /repositorio ajeno/, "its key never shares a lab with someone else's repo");
	assert.match(labSlotRefusal({ harness: "commandcode", model: "reflection/beam:free" }, true) ?? "", /entrenar/);
	const task = buildLabTask(".", "El login");
	assert.match(task, /You are the attacker[\s\S]*Report ONLY what you reproduced[\s\S]*El login$/);
	assert.doesNotMatch(buildLabTask("https://github.com/a/b", "x"), /attacker/);
});

test("the copy needs a git project, and one pinned to critico is refused", async () => {
	await withProject((project, root) => {
		assert.equal(prepareLabRequest({ task: "x", profile: "p", repo: ".", workingDir: project }).repo, ".");
		assert.throws(() => prepareLabRequest({ task: "x", profile: "p", repo: ".", workingDir: root }), /no es un proyecto con git/);
		const home = process.env.IDU_HOME;
		const fleet = process.env.IDU_FLEET;
		process.env.IDU_HOME = join(root, "idu-home");
		delete process.env.IDU_FLEET;
		mkdirSync(process.env.IDU_HOME);
		try {
			const route = () => routeFleetByTier({ task: "Busca vulnerabilidades del login", profileName: "explore-1", workingDir: project, isolated: "project" });
			createFleet({ name: "libre", empty: true });
			setFleetTier("libre", "libre");
			const routed = route();
			assert.deepEqual([routed.effective.fleetName, routed.tier], ["libre", "normal"], "attack words do not ask for a paid model here");
			createFleet({ name: "critico", empty: true });
			setFleetTier("critico", "critico");
			bindProjectFleet("critico", project);
			assert.throws(route, /no entra al laboratorio/);
			// Naming another fleet, or starting from a subfolder, does not unpin the project.
			const other = (extra: object) => () => routeFleetByTier({ task: "x", profileName: "explore-1", workingDir: project, isolated: "project", ...extra });
			assert.throws(other({ fleet: "libre" }), /no entra al laboratorio/);
			assert.throws(other({ workingDir: join(project, "src") }), /no entra al laboratorio/);
			mkdirSync(join(project, "nested", "deep"), { recursive: true });
			git(join(project, "nested"), "init", "-q");
			assert.throws(other({ workingDir: join(project, "nested", "deep") }), /no entra al laboratorio/, "another repository inside it is still inside it");
			process.env.IDU_FLEET = "libre";
			assert.throws(route, /no entra al laboratorio/);
			delete process.env.IDU_FLEET;
			assert.equal(other({ isolated: "public" })().tier, "libre", "a public repo shows nothing of the project");
		} finally {
			if (home === undefined) delete process.env.IDU_HOME;
			else process.env.IDU_HOME = home;
			if (fleet !== undefined) process.env.IDU_FLEET = fleet;
		}
	});
});

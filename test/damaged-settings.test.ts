import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SLOT = { harness: "pi", model: "x/y" };
const GOOD = JSON.stringify({ replaceDefaults: true, profiles: { "work-1": SLOT } });
const STACK = /\n\s+at |TypeError|SyntaxError/;

interface Ctx {
	home: string;
	project: string;
	run: (...args: string[]) => { status: number | null; out: string };
	write: (path: string, text: string) => void;
	runs: () => number;
}

function withHome(fn: (ctx: Ctx) => void): void {
	const root = mkdtempSync(join(tmpdir(), "idu-damaged-"));
	const home = join(root, "home");
	const project = join(root, "project");
	mkdirSync(join(home, "fleets"), { recursive: true });
	mkdirSync(join(project, ".idu"), { recursive: true });
	const env: NodeJS.ProcessEnv = { ...process.env, IDU_HOME: home, IDU_SKIP_VERSION_CANARY: "1", HOME: root, USERPROFILE: root };
	for (const key of Object.keys(env)) if (/^(path|idu_worker|idu_fleet)$/i.test(key)) delete env[key];
	const write = (path: string, text: string): void => writeFileSync(join(root, path), text);
	write("home/profiles.json", GOOD);
	try {
		fn({
			home, project, write,
			run: (...args) => {
				const r = spawnSync(process.execPath, [resolve("dist", "src", "cli.js"), ...args], { cwd: project, env, encoding: "utf8", windowsHide: true });
				return { status: r.status, out: `${r.stderr}\n${r.stdout}` };
			},
			runs: () => (existsSync(join(home, "sessions")) ? readdirSync(join(home, "sessions")).filter((f) => f.startsWith("IDU-")).length : 0),
		});
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	}
}

const DAMAGED: Array<[string, RegExp]> = [
	['{"profiles": {\n"secret-key-123', /no es JSON válido en la línea 2, columna \d+/],
	["", /está vacío/],
	["null", /no contiene un objeto/],
	["[]", /no contiene un objeto/],
	['{"profiles":[1]}', /"profiles" debe ser un objeto/],
];

test("nothing is delegated with a damaged fleet file, and one line says which and where", () => {
	withHome(({ run, write, runs }) => {
		for (const [file, ...fleet] of [["home/profiles.json"], ["project/.idu/profiles.json"], ["home/fleets/extra.json", "--fleet", "extra"]]) {
			for (const [text, reason] of DAMAGED) {
				write(file, text);
				const { status, out } = run("delegate", "hola", "--profile", "work-1", ...fleet);
				assert.equal(status, 1, `${file} ${text}`);
				assert.match(out, reason);
				assert.ok(out.includes(`${file.split("/").at(-1)} está dañado`), out);
				assert.doesNotMatch(out, STACK);
				assert.doesNotMatch(out, /secret-key-123/, "the text of the file is never shown");
			}
			write(file, GOOD);
		}
		assert.equal(runs(), 0, "no run was started");
	});
});

test("the commands that only show things still work with a damaged fleet file", () => {
	withHome(({ run, write }) => {
		for (const [text, reason] of [DAMAGED[0], DAMAGED[4]]) {
			write("home/profiles.json", text);
			for (const args of [["status"], ["fleet", "list"]]) {
				const { status, out } = run(...args);
				assert.equal(status, 0, out);
				assert.match(out, reason);
				assert.doesNotMatch(out, STACK);
				assert.equal(out.match(/está dañado/g)?.length, 1, "said once");
			}
		}
	});
});

test("a slot that cannot be used is left out, and never replaced by the default one", () => {
	withHome(({ run, write, runs }) => {
		for (const [slot, reason] of [["null", /no es un objeto/], ['"pi"', /no es un objeto/], ["{}", /le falta "harness"/], ['{"harness":5}', /le falta "harness"/], ['{"harness":"pi","model":7}', /"model" debe ser un texto/]] as const) {
			for (const replace of [true, false]) {
				write("home/profiles.json", `{"replaceDefaults":${replace},"profiles":{"work-1":${slot},"audit-1":${JSON.stringify(SLOT)}}}`);
				const { status, out } = run("delegate", "hola", "--profile", "work-1");
				assert.equal(status, 1, out);
				assert.match(out, reason);
				assert.match(out, /"work-1" not found/);
				assert.doesNotMatch(out, STACK);
			}
			const shown = run("fleet", "list");
			assert.equal(shown.status, 0, shown.out);
			assert.doesNotMatch(shown.out, STACK);
		}
		assert.equal(runs(), 0);
	});
});

test("a damaged fleet registry stops, so a critico pin is neither ignored nor erased", () => {
	withHome(({ home, run, runs }) => {
		assert.equal(run("fleet", "create", "critico", "--empty", "--tier", "critico").status, 0);
		assert.equal(run("fleet", "create", "otra").status, 0);
		assert.equal(run("fleet", "bind", "critico").status, 0);
		const path = join(home, "fleets.json");
		const good = readFileSync(path, "utf8");
		for (const text of [good.slice(0, -4), "null", '{"projectBindings":{"x":5}}', '{"projectBindings":[]}', '{"activeFleet":5}']) {
			writeFileSync(path, text);
			for (const args of [["fleet", "use", "otra"], ["fleet", "unbind"], ["fleet", "rename", "critico", "critico-2"], ["fleet", "delete", "critico", "--yes"], ["delegate", "hola", "--profile", "work-1"]]) {
				const { status, out } = run(...args);
				assert.equal(status, 1, `${args.join(" ")}: ${out}`);
				assert.match(out, /fleets\.json está dañado/);
				assert.doesNotMatch(out, STACK);
			}
			assert.equal(readFileSync(path, "utf8"), text, "the file is left as it was");
			assert.ok(existsSync(join(home, "fleets", "critico.json")), "and so is the pinned fleet");
		}
		assert.equal(runs(), 0);
		writeFileSync(path, `\uFEFF${good}`);
		assert.match(run("status").out, /critico/, "a byte order mark is not damage");
	});
});

test("a pin to a fleet without its file stops, instead of using another fleet", () => {
	withHome(({ home, project, run, runs }) => {
		const refuse = (how: RegExp, ...extra: string[]): void => {
			for (const args of [["delegate", "hola", "--profile", "work-1", ...extra], ["delegate", "ataca", "--profile", "work-1", "--repo", "."]]) {
				const { status, out } = run(...args);
				assert.equal(status, 1, `${args.join(" ")}: ${out}`);
				if (!args.includes("--repo")) assert.match(out, how);
				assert.doesNotMatch(out, STACK);
			}
			assert.equal(run("status").status, 0, "it can still be looked at");
		};
		assert.equal(run("fleet", "create", "critico", "--empty", "--tier", "critico").status, 0);
		assert.equal(run("fleet", "create", "normal", "--tier", "normal").status, 0);
		const marker = join(project, ".idu", "fleet");
		for (const [extra, how, wayOut] of [
			[[], /fijado a la flota "critico", pero falta su archivo.*fleet unbind/, () => run("fleet", "unbind")],
			[["--local"], /fijado a la flota "critico", pero falta su archivo.*cambia o borra .*\.idu.fleet\./, () => rmSync(marker)],
		] as const) {
			writeFileSync(join(home, "fleets", "critico.json"), JSON.stringify({ tier: "critico", replaceDefaults: true, profiles: {} }));
			assert.equal(run("fleet", "bind", "critico", ...extra).status, 0);
			rmSync(join(home, "fleets", "critico.json"));
			refuse(how);
			wayOut();
			assert.doesNotMatch(run("delegate", "hola", "--profile", "no-existe").out, /falta su archivo/, "the way out works");
		}
		// Asked from another folder, the advice must still name the pinned one.
		const other = join(project, "other folder");
		mkdirSync(other);
		const away = ["delegate", "hola", "--profile", "work-1", "--cwd", other];
		writeFileSync(join(home, "fleets", "critico.json"), JSON.stringify({ tier: "critico", replaceDefaults: true, profiles: {} }));
		assert.equal(run("fleet", "bind", "critico", "--cwd", other).status, 0);
		rmSync(join(home, "fleets", "critico.json"));
		const advice = /idu-pi (fleet unbind) (--cwd) "([^"]+)"/.exec(run(...away).out);
		assert.ok(advice, "the advice names the folder");
		assert.equal(run(...advice[1].split(" "), advice[2], advice[3]).status, 0);
		assert.doesNotMatch(run("delegate", "hola", "--profile", "no-existe", "--cwd", other).out, /falta su archivo/, "following it works");
		writeFileSync(join(home, "fleets.json"), '{"activeFleet":"critico"}');
		refuse(/flota activa es "critico", pero falta su archivo.*fleet use/);
		assert.equal(run("fleet", "set-agent", "work-1", "--effort", "high").status, 1);
		assert.equal(existsSync(join(home, "fleets", "critico.json")), false, "a new file without its tier is not made up");
		assert.equal(run("fleet", "use", "default").status, 0, "the way out works");
		assert.equal(runs(), 0);
	});
});

test("a change never overwrites a damaged fleet file", () => {
	withHome(({ home, run, write }) => {
		for (const text of ['{"tier":"critico","profiles":{"work-1":', '{"tier":"critico","profiles":[1]}']) {
			write("home/fleets/extra.json", text);
			const { status, out } = run("fleet", "rename", "extra", "otra");
			assert.equal(status, 1, out);
			assert.match(out, /extra\.json está dañado/);
			assert.equal(readFileSync(join(home, "fleets", "extra.json"), "utf8"), text);
			assert.equal(existsSync(join(home, "fleets", "otra.json")), false);
			for (const args of [["fleet", "list"], ["fleet", "tier"]]) assert.equal(run(...args).status, 0, "the other fleets can still be seen");
		}
		write("home/fleets/extra.json", JSON.stringify({ tier: "normal", profiles: { "work-1": SLOT, "work-2": null } }));
		assert.equal(run("fleet", "rename", "extra", "otra").status, 0);
		const { updatedAt: _, ...renamed } = JSON.parse(readFileSync(join(home, "fleets", "otra.json"), "utf8"));
		assert.deepEqual(renamed, { tier: "normal", profiles: { "work-1": SLOT, "work-2": null }, name: "otra" }, "only the name changes");
		const path = join(home, "profiles.json");
		for (const [text] of DAMAGED) {
			write("home/profiles.json", text);
			for (const args of [["fleet", "set-agent", "work-1", "--effort", "high"], ["fleet", "tier", "default", "normal"], ["fleet", "create", "copia"]]) {
				const { status, out } = run(...args);
				assert.equal(status, 1, `${args.join(" ")}: ${out}`);
				assert.doesNotMatch(out, STACK);
			}
			assert.equal(readFileSync(path, "utf8"), text);
			assert.equal(existsSync(join(home, "fleets", "copia.json")), false, "the default slots are not copied as if they were the user's");
		}
	});
});

test("the model tests refuse a damaged fleet too", () => {
	withHome(({ run, write }) => {
		write("home/profiles.json", "null");
		const { status, out } = run("fleet", "test-model", "--model", "opencode-go/x", "--slot", "work-1");
		assert.equal(status, 1, out);
		assert.match(out, /^Error: .*profiles\.json está dañado/m);
		assert.doesNotMatch(out, STACK);
	});
});

test("a damaged config.json falls back with one line, and a bad CLI entry is left out", () => {
	withHome(({ run, write }) => {
		for (const [text, reason] of [['{"typesafeApiKey":"secret-key-123', /config\.json está dañado/], ["null", /config\.json está dañado/], ['{"clis":"x"}', /"clis" debe ser un objeto/], ['{"clis":{"pi":null}}', /no uso la CLI "pi"/], ['{"clis":{"pi":5}}', /no uso la CLI "pi"/]] as const) {
			write("home/config.json", text);
			const { status, out } = run("status");
			assert.equal(status, 0, out);
			assert.match(out, reason);
			assert.doesNotMatch(out, STACK);
			assert.doesNotMatch(out, /secret-key-123/);
		}
	});
});

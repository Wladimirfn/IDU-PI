import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readChangelog } from "../src/changelog.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "src", "cli.js");
const IDUPI = join(here, "..", "src", "idupi-bin.js");
const PKG_VERSION: string = JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8")).version;

function run(entry: string, args: string[], iduHome: string) {
	return spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env: { ...process.env, IDU_HOME: iduHome }, timeout: 20000 });
}

/** Files (not directories) under `dir`; module load may create IDU_HOME's empty dirs, never files. */
function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir).flatMap((name) => {
		const p = join(dir, name);
		return statSync(p).isDirectory() ? filesUnder(p) : [p];
	});
}

function withTmp(fn: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "idu-version-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("idu-pi --version and -V print one line, exit 0 and write nothing", () => {
	withTmp((dir) => {
		const home = join(dir, "idu-home");
		for (const flag of ["--version", "-V"]) {
			const res = run(CLI, [flag], home);
			assert.equal(res.status, 0, res.stderr);
			assert.equal(res.stdout, `idu-pi ${PKG_VERSION}\n`);
		}
		const json = run(CLI, ["--version", "--json"], home);
		assert.equal(json.status, 0, json.stderr);
		assert.deepEqual(JSON.parse(json.stdout), { name: "idu-pi", version: PKG_VERSION });
		assert.deepEqual(filesUnder(home), [], "--version must not write files");
	});
});

test("idupi --version and -V print one line and exit 0", () => {
	withTmp((dir) => {
		for (const flag of ["--version", "-V"]) {
			const res = run(IDUPI, [flag], join(dir, "idu-home"));
			assert.equal(res.status, 0, res.stderr);
			assert.equal(res.stdout, `idupi ${PKG_VERSION}\n`);
		}
		assert.deepEqual(filesUnder(join(dir, "idu-home")), [], "idupi --version must not write files");
	});
});

test("idu-pi help banner shows the package version", () => {
	withTmp((dir) => {
		const res = run(CLI, ["help"], join(dir, "idu-home"));
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stdout, new RegExp(`IDU Cross-CLI Agent Router v${PKG_VERSION.replace(/\./g, "\.")}`));
	});
});

function git(cwd: string, ...args: string[]) {
	const res = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
	assert.equal(res.status, 0, res.stderr);
	return res.stdout.trim();
}

test("readChangelog lists commits after --since, newest first, and defaults to the latest v* tag", () => {
	withTmp((dir) => {
		git(dir, "init", "-q");
		const commit = (msg: string) => {
			writeFileSync(join(dir, "f.txt"), msg);
			git(dir, "add", "f.txt");
			git(dir, "commit", "-q", "-m", msg);
		};
		commit("feat: one");
		git(dir, "tag", "v1.0.0");
		commit("fix: two");
		commit("docs: three");

		const since = readChangelog({ repoDir: dir, since: "v1.0.0" });
		assert.equal(since.since, "v1.0.0");
		assert.deepEqual(since.entries.map((e) => e.subject), ["docs: three", "fix: two"]);
		assert.match(since.entries[0].hash, /^[0-9a-f]{7,}$/);

		const byTag = readChangelog({ repoDir: dir });
		assert.equal(byTag.since, "v1.0.0");
		assert.equal(byTag.entries.length, 2);

		assert.equal(readChangelog({ repoDir: dir, since: "v1.0.0", limit: 1 }).entries.length, 1);
		assert.throws(() => readChangelog({ repoDir: dir, since: "v9.9.9" }), /v9\.9\.9/);
		assert.equal(git(dir, "status", "--porcelain"), "", "changelog must not touch the repo");
	});
});

test("readChangelog without any v* tag returns the most recent commits", () => {
	withTmp((dir) => {
		git(dir, "init", "-q");
		writeFileSync(join(dir, "f.txt"), "x");
		git(dir, "add", "f.txt");
		git(dir, "commit", "-q", "-m", "chore: only");
		const log = readChangelog({ repoDir: dir });
		assert.equal(log.since, null);
		assert.deepEqual(log.entries.map((e) => e.subject), ["chore: only"]);
	});
});

test("idu-pi changelog rejects an unknown --since ref with exit 1", () => {
	withTmp((dir) => {
		const res = run(CLI, ["changelog", "--since", "no-such-ref-731"], join(dir, "idu-home"));
		assert.equal(res.status, 1);
		assert.match(res.stderr, /no-such-ref-731/);
	});
});

test("idu-pi changelog --json --limit 1 prints at most one entry", () => {
	withTmp((dir) => {
		const res = run(CLI, ["changelog", "--json", "--limit", "1"], join(dir, "idu-home"));
		assert.equal(res.status, 0, res.stderr);
		const parsed = JSON.parse(res.stdout);
		assert.ok(Array.isArray(parsed.entries));
		assert.ok(parsed.entries.length <= 1);
		assert.deepEqual(filesUnder(join(dir, "idu-home")), [], "changelog must not write files");
	});
});

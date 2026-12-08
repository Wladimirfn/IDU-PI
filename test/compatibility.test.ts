import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCompatibility, voiceLaunch, type CompatDeps, type LaunchSpec, type VideoProbeSummary } from "../src/compatibility.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "src", "cli.js");

const HOME = "/home/u";
const VOICEBOX = `${HOME}/voicebox`;
const LOFI = "/work/lofi";
const VOICE_URL = "http://127.0.0.1:17493/health";
const MUSIC_URL = "http://127.0.0.1:5180";

const fullVideo: VideoProbeSummary = {
	ffmpeg: "/usr/bin/ffmpeg",
	ffprobe: "/usr/bin/ffprobe",
	playwright: "/x/playwright/index.js",
	engines: { hyperframes: true, remotion: true, blender: false, manim: false },
};

/** A machine where `up` lists the URLs that answer and `files` the paths that exist. */
function machine(opts: { up?: string[]; files?: string[]; env?: NodeJS.ProcessEnv; video?: VideoProbeSummary; auth?: string | null; platform?: NodeJS.Platform; startsAnswer?: boolean }) {
	const up = new Set(opts.up ?? []);
	const files = new Set(opts.files ?? []);
	const launched: Array<{ spec: LaunchSpec; logPath: string }> = [];
	const deps: CompatDeps = {
		httpOk: async (url) => up.has(url),
		probeVideo: () => opts.video ?? fullVideo,
		env: opts.env ?? {},
		home: HOME,
		platform: opts.platform ?? "linux",
		exists: (p) => files.has(p.replace(/\\/g, "/")),
		readText: (p) => (p.replace(/\\/g, "/") === `${HOME}/.commandcode/auth.json` ? (opts.auth === undefined ? '{"nan":{"key":"k"}}' : opts.auth) : null),
		listDirs: () => [],
		launch: (spec, logPath) => {
			launched.push({ spec, logPath });
			if (opts.startsAnswer !== false) up.add(spec.args.includes("vite") ? MUSIC_URL : VOICE_URL);
		},
		sleep: async () => {},
		logDir: "/logs",
	};
	return { deps, launched };
}

test("--check returns video, music and voice with ready | degraded | missing and a reason, starting nothing", async () => {
	const m = machine({ up: [VOICE_URL, MUSIC_URL], env: { LOFI_ENGINE: LOFI }, files: [`${LOFI}/package.json`, `${LOFI}/node_modules`] });
	const report = await runCompatibility(m.deps);
	assert.deepEqual(Object.keys(report), ["video", "music", "voice"]);
	for (const r of Object.values(report)) {
		assert.ok(r && ["ready", "degraded", "missing"].includes(r.status));
		assert.ok(r && r.reason.length > 0);
	}
	assert.equal(report.video?.status, "ready");
	assert.equal(report.music?.status, "ready");
	assert.equal(report.voice?.status, "ready");
	assert.deepEqual(m.launched, []);
});

test("--check names the concrete blocker for each subsystem that is down", async () => {
	const nothing = machine({ video: { ffmpeg: null, ffprobe: null, playwright: null, engines: {} } });
	const report = await runCompatibility(nothing.deps);
	assert.equal(report.video?.status, "missing");
	assert.match(report.video?.reason ?? "", /ffmpeg/);
	assert.equal(report.music?.status, "missing");
	assert.match(report.music?.reason ?? "", /LOFI_ENGINE is not set/);
	assert.equal(report.voice?.status, "missing");
	assert.match(report.voice?.reason ?? "", /VOICEBOX_DIR/);

	const noPlaywright = machine({ video: { ...fullVideo, playwright: null } });
	assert.equal((await runCompatibility(noPlaywright.deps, { only: ["video"] })).video?.status, "degraded");

	const noKey = machine({ up: [MUSIC_URL], auth: null, env: { LOFI_ENGINE: LOFI }, files: [`${LOFI}/package.json`, `${LOFI}/node_modules`] });
	const music = (await runCompatibility(noKey.deps, { only: ["music"] })).music;
	assert.equal(music?.status, "degraded");
	assert.match(music?.reason ?? "", /procedural core/);
});

test("--check never echoes the composer key", async () => {
	const m = machine({ up: [MUSIC_URL], auth: '{"nan":{"key":"sk-secret-value"}}', env: { LOFI_ENGINE: LOFI }, files: [`${LOFI}/package.json`, `${LOFI}/node_modules`] });
	const report = await runCompatibility(m.deps, { only: ["music"] });
	assert.doesNotMatch(JSON.stringify(report), /sk-secret-value/);
});

test("--full starts the engines it can find, waits for them and reports ready", async () => {
	const m = machine({
		env: { LOFI_ENGINE: LOFI },
		files: [`${LOFI}/package.json`, `${LOFI}/node_modules`, `${VOICEBOX}/backend`, `${VOICEBOX}/.venv/bin/python`],
	});
	const report = await runCompatibility(m.deps, { full: true });
	assert.equal(report.music?.status, "ready");
	assert.equal(report.music?.action, "started");
	assert.equal(report.voice?.status, "ready");
	assert.equal(report.voice?.action, "started");
	assert.deepEqual(m.launched.map((l) => l.spec.cwd.replace(/\\/g, "/")), [LOFI, VOICEBOX]);
	assert.deepEqual(m.launched[0].spec.args, ["vite", "--port", "5180", "--strictPort"]);
	assert.deepEqual(m.launched[1].spec.args, ["-m", "backend.main", "--port", "17493"]);
	assert.equal(m.launched[1].logPath.replace(/\\/g, "/"), "/logs/compat-voice.log");
});

test("--full leaves running engines alone, and names the blocker when a start does not answer", async () => {
	const running = machine({ up: [VOICE_URL], files: [`${VOICEBOX}/backend`, `${VOICEBOX}/.venv/bin/python`] });
	const voice = (await runCompatibility(running.deps, { full: true, only: ["voice"] })).voice;
	assert.equal(voice?.action, "already_running");
	assert.deepEqual(running.launched, []);

	const silent = machine({ startsAnswer: false, files: [`${VOICEBOX}/backend`, `${VOICEBOX}/.venv/bin/python`] });
	const failed = (await runCompatibility(silent.deps, { full: true, only: ["voice"], waitSeconds: { voice: 4 } })).voice;
	assert.equal(failed?.action, "start_failed");
	assert.equal(failed?.status, "degraded");
	assert.match(failed?.reason ?? "", /did not answer within 4s/);

	const blocked = machine({});
	const music = (await runCompatibility(blocked.deps, { full: true, only: ["music"] })).music;
	assert.equal(music?.action, "not_startable");
	assert.match(music?.reason ?? "", /LOFI_ENGINE/);
	assert.deepEqual(blocked.launched, []);
});

test("--full --dry-run plans the start without launching anything", async () => {
	const m = machine({ env: { LOFI_ENGINE: LOFI }, files: [`${LOFI}/package.json`, `${LOFI}/node_modules`] });
	const music = (await runCompatibility(m.deps, { full: true, dryRun: true, only: ["music"] })).music;
	assert.equal(music?.action, "dry_run");
	assert.match(music?.reason ?? "", /npx vite --port 5180 --strictPort/);
	assert.deepEqual(m.launched, []);
});

test("the voicebox checkout's own launcher wins over the generic python command on Windows", () => {
	const m = machine({
		platform: "win32",
		env: { VOICEBOX_DIR: "C:/vb", ComSpec: "cmd.exe" },
		files: ["C:/vb/backend", "C:/vb/arrancar-backend.bat", "C:/vb/.venv/Scripts/python.exe"],
	});
	const { spec } = voiceLaunch(m.deps);
	assert.equal(spec?.command, "cmd.exe");
	assert.match(spec?.args.join(" ") ?? "", /arrancar-backend\.bat$/);
});

test("CLI: setup compatibility --check --json prints the three subsystems; --check with --full exits 1", () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-compat-"));
	try {
		const env = { ...process.env, IDU_HOME: join(dir, "home"), LOFI_ENGINE: "", VOICEBOX_DIR: join(dir, "none") };
		const res = spawnSync(process.execPath, [CLI, "setup", "compatibility", "--check", "--json", "--music", "--voice"], { encoding: "utf8", env, timeout: 60000 });
		assert.equal(res.status, 0, res.stderr);
		const report = JSON.parse(res.stdout);
		assert.deepEqual(Object.keys(report), ["music", "voice"]);
		assert.ok(["ready", "degraded", "missing"].includes(report.music.status));

		const both = spawnSync(process.execPath, [CLI, "setup", "compatibility", "--check", "--full"], { encoding: "utf8", env, timeout: 60000 });
		assert.equal(both.status, 1);
		assert.match(both.stderr, /exclusive/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

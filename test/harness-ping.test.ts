import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	PING_FAIL_TTL_MS,
	PING_OK_TTL_MS,
	pingCacheKey,
	pingCachePath,
	readPingEvidence,
	recordPingResult,
} from "../src/harness-ping-cache.js";
import { formatPingResults, pingHarnessModel, pingHarnessModels, type PingProbeFn } from "../src/harness-ping.js";
import { parseModelSpec } from "../src/fleets.js";
import type { IduConfig } from "../src/types.js";

function tempHome(): string {
	return mkdtempSync(join(tmpdir(), "idu-ping-"));
}

const CONFIG = {
	version: "1",
	clis: {
		opencode: { command: "opencode" },
		pi: { command: "pi" },
		commandcode: { command: "cmdc" },
	},
} as unknown as IduConfig;

const OK_STDOUT = `${JSON.stringify({ type: "text", part: { type: "text", text: "OK" } })}\n`;

test("ping cache keys by canonical harness and provider/model, without the effort suffix", () => {
	assert.equal(
		pingCacheKey("cmdc", parseModelSpec("opencode-go/DeepSeek-V4.1-Flash#max")),
		"commandcode|opencode-go/deepseek-v4.1-flash",
	);
});

test("a passing ping is trusted 24 h and a failing one 15 min", () => {
	const iduHome = tempHome();
	try {
		const spec = parseModelSpec("opencode-go/glm-5.3-flash");
		const t0 = Date.parse("2026-12-09T12:00:00Z");
		recordPingResult("opencode", spec, { ok: true, durationMs: 900 }, { iduHome, now: t0 });
		recordPingResult("pi", spec, { ok: false, reason: "model not found", durationMs: 400 }, { iduHome, now: t0 });

		const okHit = readPingEvidence("opencode", spec, { iduHome, now: t0 + PING_OK_TTL_MS - 1 });
		assert.equal(okHit?.ok, true);
		assert.equal(okHit?.checkedAt, "2026-12-09T12:00:00.000Z");
		assert.equal(readPingEvidence("opencode", spec, { iduHome, now: t0 + PING_OK_TTL_MS }), null);

		const failHit = readPingEvidence("pi", spec, { iduHome, now: t0 + PING_FAIL_TTL_MS - 1 });
		assert.equal(failHit?.ok, false);
		assert.equal(failHit?.reason, "model not found");
		assert.equal(readPingEvidence("pi", spec, { iduHome, now: t0 + PING_FAIL_TTL_MS }), null);

		const stored = JSON.parse(readFileSync(pingCachePath(iduHome), "utf8"));
		assert.equal(stored.version, 1);
		assert.deepEqual(Object.keys(stored.entries).sort(), ["opencode|opencode-go/glm-5.3-flash", "pi|opencode-go/glm-5.3-flash"]);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("a corrupt or foreign cache file is ignored, and the next write replaces it", () => {
	const iduHome = tempHome();
	try {
		const spec = parseModelSpec("opencode-go/glm-5.3-flash");
		mkdirSync(join(iduHome, "cache"), { recursive: true });
		writeFileSync(pingCachePath(iduHome), "{not json", "utf8");
		assert.equal(readPingEvidence("opencode", spec, { iduHome }), null);
		writeFileSync(pingCachePath(iduHome), JSON.stringify({ version: 9, entries: { x: 1 } }), "utf8");
		assert.equal(readPingEvidence("opencode", spec, { iduHome }), null);

		recordPingResult("opencode", spec, { ok: true, durationMs: 1 }, { iduHome });
		assert.equal(readPingEvidence("opencode", spec, { iduHome })?.ok, true);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("pingHarnessModel runs the read-only worker argv with the worker env and passes on a clean OK", async () => {
	const iduHome = tempHome();
	const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; timeoutMs: number }> = [];
	const probe: PingProbeFn = async (call) => {
		calls.push(call);
		return { exitCode: 0, stdout: OK_STDOUT };
	};
	try {
		const result = await pingHarnessModel(
			{ harness: "opencode", modelInput: "opencode-go/glm-5.3-flash" },
			{ probe, config: CONFIG, iduHome, homeDir: iduHome, now: () => Date.parse("2026-12-09T12:00:00Z") },
		);
		assert.equal(result.ok, true);
		assert.equal(result.harness, "opencode");
		assert.equal(result.cached, false);
		assert.equal(calls.length, 1);
		assert.ok(calls[0].args.includes("Reply with OK"), "uses the canary prompt");
		assert.ok(calls[0].args.some((a) => a.includes("opencode-go/glm-5.3-flash")), "passes the model");
		assert.equal(calls[0].env.IDU_WORKER, "true");
		assert.equal(calls[0].env.IDU_ALLOW_DELEGATION, "false");
		assert.equal(calls[0].env.ENGRAM_READ_ONLY, "1");
		assert.equal(calls[0].timeoutMs, 45_000);
		// The result is cached and a second call does not spawn again.
		const again = await pingHarnessModel(
			{ harness: "opencode", modelInput: "opencode-go/glm-5.3-flash" },
			{ probe, config: CONFIG, iduHome, homeDir: iduHome, now: () => Date.parse("2026-12-09T13:00:00Z") },
		);
		assert.equal(again.ok, true);
		assert.equal(again.cached, true);
		assert.equal(calls.length, 1);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("pingHarnessModel records a failure with its reason, and --refresh ignores the cache", async () => {
	const iduHome = tempHome();
	let n = 0;
	const probe: PingProbeFn = async () => {
		n += 1;
		return n === 1
			? { exitCode: 1, stdout: "", stderr: "Error: model opencode-go/nope not found" }
			: { exitCode: null, stdout: "", error: "ping timed out after 45s" };
	};
	try {
		const deps = { probe, config: CONFIG, iduHome, homeDir: iduHome };
		const first = await pingHarnessModel({ harness: "opencode", modelInput: "opencode-go/nope" }, deps);
		assert.equal(first.ok, false);
		assert.match(first.reason ?? "", /not found/);
		assert.equal(readPingEvidence("opencode", parseModelSpec("opencode-go/nope"), { iduHome })?.ok, false);

		const cached = await pingHarnessModel({ harness: "opencode", modelInput: "opencode-go/nope" }, deps);
		assert.equal(cached.cached, true);
		assert.equal(n, 1);

		const refreshed = await pingHarnessModel({ harness: "opencode", modelInput: "opencode-go/nope", refresh: true }, deps);
		assert.equal(refreshed.cached, false);
		assert.equal(n, 2);
		assert.match(refreshed.reason ?? "", /timed out/);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("pingHarnessModel never puts a credential in the cache or the result", async () => {
	const iduHome = tempHome();
	const secret = "sk-test-SECRET-123456";
	const probe: PingProbeFn = async () => ({ exitCode: 1, stdout: "", stderr: `401 invalid api key ${secret}` });
	try {
		const result = await pingHarnessModel(
			{ harness: "opencode", modelInput: "opencode-go/glm-5.3-flash" },
			{ probe, config: CONFIG, iduHome, homeDir: iduHome },
		);
		assert.equal(result.ok, false);
		assert.ok(!JSON.stringify(result).includes(secret));
		assert.ok(!readFileSync(pingCachePath(iduHome), "utf8").includes(secret));
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("pingHarnessModels pings each listed harness once and returns them in order", async () => {
	const iduHome = tempHome();
	const seen: string[] = [];
	const probe: PingProbeFn = async (call) => {
		seen.push(call.command);
		// The pi command resolves to its install path when pi is installed, so match either form.
		const isPi = [call.command, ...call.args].some((a) => /(^|[\\/])pi(\.cmd|\.exe)?$|pi-coding-agent/.test(a));
		return isPi ? { exitCode: 1, stdout: "", stderr: "no provider" } : { exitCode: 0, stdout: OK_STDOUT };
	};
	try {
		const results = await pingHarnessModels("opencode-go/glm-5.3-flash", ["opencode", "pi"], {
			probe,
			config: CONFIG,
			iduHome,
			homeDir: iduHome,
		});
		assert.deepEqual(
			results.map((r) => [r.harness, r.ok]),
			[
				["opencode", true],
				["pi", false],
			],
		);
		assert.equal(seen.length, 2);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("a fresh passing ping makes a pair compatible even when the static rules reject it", async () => {
	const { checkHarnessModelCompatibility } = await import("../src/fleets.js");
	const iduHome = tempHome();
	try {
		const spec = parseModelSpec("deepseek/deepseek-v4.1-flash");
		// No homeDir: the static rules reject opencode for a gateway provider.
		const before = checkHarnessModelCompatibility("opencode", spec, true, { iduHome });
		assert.equal(before.compatible, false);
		assert.equal(before.evidence, "rules");
		assert.equal(before.unverified, true);

		recordPingResult("opencode", spec, { ok: true, durationMs: 1200 }, { iduHome });
		const after = checkHarnessModelCompatibility("opencode", spec, true, { iduHome });
		assert.equal(after.compatible, true);
		assert.equal(after.evidence, "ping");
		assert.ok(after.checkedAt);
		assert.equal(after.unverified, undefined);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("a fresh failing ping makes a pair incompatible with the ping's reason, even when the rules accept it", async () => {
	const { checkHarnessModelCompatibility } = await import("../src/fleets.js");
	const iduHome = tempHome();
	try {
		const spec = parseModelSpec("deepseek/deepseek-v4.1-flash");
		assert.equal(checkHarnessModelCompatibility("commandcode", spec, true, { iduHome }).compatible, true);
		recordPingResult("commandcode", spec, { ok: false, reason: "402 out of credits", durationMs: 800 }, { iduHome });
		const res = checkHarnessModelCompatibility("cmdc", spec, true, { iduHome });
		assert.equal(res.compatible, false);
		assert.equal(res.evidence, "ping");
		assert.match(res.reason ?? "", /402 out of credits/);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("without ping evidence the static rules decide exactly as before", async () => {
	const { checkHarnessModelCompatibility } = await import("../src/fleets.js");
	const iduHome = tempHome();
	try {
		const spec = parseModelSpec("nan/qwen3.6-coder");
		const claude = checkHarnessModelCompatibility("claude", spec, true, { iduHome });
		assert.equal(claude.compatible, false);
		assert.equal(claude.reason, "Claude Code solo habla Anthropic /v1/messages; no soporta Nan.");
		assert.equal(claude.evidence, "rules");
		const pi = checkHarnessModelCompatibility("pi", spec, false, { iduHome });
		assert.equal(pi.compatible, true);
		assert.equal(pi.available, false);
		assert.equal(pi.evidence, "rules");
		assert.equal(pi.unverified, undefined);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("formatPingResults prints one line per terminal with source, age and the failure reason", () => {
	const now = Date.parse("2026-12-09T12:30:00Z");
	const text = formatPingResults(
		[
			{ harness: "opencode", model: "opencode-go/glm-5.3-flash", ok: true, checkedAt: "2026-12-09T12:00:00.000Z", durationMs: 4200, cached: true },
			{ harness: "pi", model: "opencode-go/glm-5.3-flash", ok: false, reason: "no provider", checkedAt: "2026-12-09T12:30:00.000Z", durationMs: 2100, cached: false },
		],
		now,
	);
	assert.equal(
		text,
		[
			"opencode     funciona    opencode-go/glm-5.3-flash (caché, hace 30 min)",
			"pi           no funciona opencode-go/glm-5.3-flash (ping real, 2.1 s) · no provider",
		].join("\n"),
	);
});

test("a failed ping keeps the line that explains the error, not a trailing doc link", async () => {
	const iduHome = tempHome();
	const probe: PingProbeFn = async () => ({
		exitCode: 1,
		stdout: "",
		stderr: [
			'el Gentleman started with profile "current".',
			"No API key found for xiaomi.",
			"Use /login to log into a provider via OAuth or API key. See:",
			"  C:\pi\docs\providers.md",
			"  C:\pi\docs\models.md",
		].join("\n"),
	});
	try {
		const result = await pingHarnessModel(
			{ harness: "pi", modelInput: "xiaomi/mimo-v2.6-pro" },
			{ probe, config: CONFIG, iduHome, homeDir: iduHome },
		);
		assert.equal(result.ok, false);
		assert.equal(result.reason, "No API key found for xiaomi.");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("a failed ping's reason never carries a labeled, short or URL secret, and keeps plain error text", async () => {
	const cases: Array<{ stderr: string; secret: string }> = [
		{ stderr: "401 x-api-key: abcdefghijklmnopqrstuvwxyz123456", secret: "abcdefghijklmnopqrstuvwxyz123456" },
		{ stderr: "invalid api key abc123", secret: "abc123" },
		{ stderr: "GET https://api.example.com/v1/chat?key=abc123&model=x failed", secret: "abc123" },
		{ stderr: 'error: {"apiKey": "zz9-short"} rejected', secret: "zz9-short" },
	];
	for (const { stderr, secret } of cases) {
		const iduHome = tempHome();
		try {
			const result = await pingHarnessModel(
				{ harness: "opencode", modelInput: "opencode-go/glm-5.3-flash" },
				{ probe: async () => ({ exitCode: 1, stdout: "", stderr }), config: CONFIG, iduHome, homeDir: iduHome },
			);
			assert.equal(result.ok, false);
			assert.ok(!JSON.stringify(result).includes(secret), `result leaks ${secret} from: ${stderr}`);
			assert.ok(!readFileSync(pingCachePath(iduHome), "utf8").includes(secret), `cache leaks ${secret}`);
			assert.ok(!formatPingResults([result], Date.now()).includes(secret), `output leaks ${secret}`);
		} finally {
			rmSync(iduHome, { recursive: true, force: true });
		}
	}

	const iduHome = tempHome();
	try {
		const plain = await pingHarnessModel(
			{ harness: "pi", modelInput: "xiaomi/mimo-v2.6-pro" },
			{ probe: async () => ({ exitCode: 1, stdout: "", stderr: "No API key found for xiaomi." }), config: CONFIG, iduHome, homeDir: iduHome },
		);
		assert.equal(plain.reason, "No API key found for xiaomi.");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("a failed ping always carries an error class, like the version canary", async () => {
	const iduHome = tempHome();
	try {
		const deps = { config: CONFIG, iduHome, homeDir: iduHome };
		const nonzero = await pingHarnessModel(
			{ harness: "opencode", modelInput: "opencode-go/a", refresh: true },
			{ ...deps, probe: async () => ({ exitCode: 1, stdout: OK_STDOUT, stderr: "provider failed" }) },
		);
		assert.equal(nonzero.ok, false);
		assert.equal(nonzero.errorClass, "NONZERO_EXIT");
		const timeout = await pingHarnessModel(
			{ harness: "opencode", modelInput: "opencode-go/b", refresh: true },
			{ ...deps, probe: async () => ({ exitCode: null, stdout: "", timedOut: true, error: "ping timed out after 45s" }) },
		);
		assert.equal(timeout.errorClass, "EXECUTION_TIMEOUT");
		const spawnErr = await pingHarnessModel(
			{ harness: "opencode", modelInput: "opencode-go/c", refresh: true },
			{ ...deps, probe: async () => ({ exitCode: null, stdout: "", error: "spawn opencode ENOENT" }) },
		);
		assert.equal(spawnErr.errorClass, "SPAWN_FAILED");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	ACCOUNT_BREAKER_BACKOFF_MS,
	ACCOUNT_BREAKER_MAX_MS,
	estimateCensoredTimeoutMs,
	evaluateRemediationsForDispatch,
	loadRemediations,
	maybeQuarantineVersionByProtocolRate,
	openAccountBreaker,
	openVersionQuarantine,
	releaseHarnessQuarantines,
	resolveAccountKey,
	upsertTimeoutOverride,
} from "../src/remediations.js";
import { checkAndRunVersionCanary } from "../src/cli-canary.js";

test("corrupt remediations.json fails open and --no-rules produces activeRuleSetHash: null bypassing breakers & quarantines", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-killswitch-"));
	try {
		// 1. Corrupt remediations.json must fail-open without throwing
		writeFileSync(join(iduHome, "remediations.json"), "{corrupt-json!!!", "utf8");
		const corruptVerdict = evaluateRemediationsForDispatch({
			profileName: "consult-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			iduHome,
		});
		assert.equal(corruptVerdict.corruptStoreRecovered, true);
		assert.equal(corruptVerdict.blockedBy, null);
		assert.equal(corruptVerdict.activeRuleSetHash, "none");

		// 2. Active account breaker blocks BOTH consult-1 and design-1 (shared accountKey, not profile name)
		const acctKey = resolveAccountKey({ harness: "claude", provider: "anthropic", model: "opus" });
		assert.equal(acctKey, "anthropic:claude-subscription");
		openAccountBreaker({
			accountKey: acctKey,
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 rate limit",
			iduHome,
		});
		openVersionQuarantine({
			harness: "claude",
			cliVersion: "2.1.0",
			errorClass: "HARNESS_ERROR_ENVELOPE",
			reason: "Malformed output",
			iduHome,
		});

		const blockedConsult = evaluateRemediationsForDispatch({
			profileName: "consult-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			iduHome,
		});
		const blockedDesign = evaluateRemediationsForDispatch({
			profileName: "design-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			iduHome,
		});
		assert.equal(blockedConsult.blockedBy?.kind, "account_breaker");
		assert.equal(blockedDesign.blockedBy?.kind, "account_breaker");
		assert.ok(blockedConsult.activeRuleSetHash && blockedConsult.activeRuleSetHash !== "none");

		// 3. --no-rules / IDU_NO_RULES=1 sets activeRuleSetHash: null and ignores breakers + quarantines
		const bypassedFlag = evaluateRemediationsForDispatch({
			profileName: "consult-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			noRules: true,
			iduHome,
		});
		assert.equal(bypassedFlag.noRulesActive, true);
		assert.equal(bypassedFlag.activeRuleSetHash, null);
		assert.equal(bypassedFlag.blockedBy, null);
		assert.deepEqual(bypassedFlag.matchedRuleIds, []);

		const bypassedEnv = evaluateRemediationsForDispatch({
			profileName: "consult-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			env: { IDU_NO_RULES: "1" },
			iduHome,
		});
		assert.equal(bypassedEnv.noRulesActive, true);
		assert.equal(bypassedEnv.activeRuleSetHash, null);
		assert.equal(bypassedEnv.blockedBy, null);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("account breaker uses bounded escalating backoff (15m -> 1h -> 4h, max 6h) and honors retryAfterMs", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-backoff-"));
	try {
		const t0 = Date.parse("2026-12-07T12:00:00.000Z");
		const b1 = openAccountBreaker({
			accountKey: "nan:default",
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 #1",
			iduHome,
			nowMs: t0,
		});
		assert.equal(Date.parse(b1.expiresAt) - t0, ACCOUNT_BREAKER_BACKOFF_MS[0]);

		const b2 = openAccountBreaker({
			accountKey: "nan:default",
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 #2",
			iduHome,
			nowMs: t0 + 1000,
		});
		assert.equal(Date.parse(b2.expiresAt) - (t0 + 1000), ACCOUNT_BREAKER_BACKOFF_MS[1]);

		const b3 = openAccountBreaker({
			accountKey: "nan:default",
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 #3",
			iduHome,
			nowMs: t0 + 2000,
		});
		assert.equal(Date.parse(b3.expiresAt) - (t0 + 2000), ACCOUNT_BREAKER_BACKOFF_MS[2]);

		// Explicit retryAfterMs > 6h must still be capped at 6h (no rigid 24h lock)
		const bCapped = openAccountBreaker({
			accountKey: "openai:default",
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 huge retry-after",
			retryAfterMs: 24 * 60 * 60 * 1000,
			iduHome,
			nowMs: t0,
		});
		assert.equal(Date.parse(bCapped.expiresAt) - t0, ACCOUNT_BREAKER_MAX_MS);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("Kaplan-Meier right-censored timeout estimator raises timeout on 3 censored timeouts instead of lowering it, keeps n<5 unchanged, and respects floorMs", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-km-"));
	try {
		// Small sample (n < 5) must NOT adjust
		const small = estimateCensoredTimeoutMs(
			[
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 60_000, timedOut: false },
			],
			{ currentTimeoutMs: 300_000, floorMs: 300_000, hardMaxMs: 1_800_000 },
		);
		assert.equal(small.action, "keep");
		assert.equal(small.recommendedTimeoutMs, 300_000);

		// 2 fast completions + 3 censored timeouts at 300s -> raw average would be 204s (downward bias!),
		// but Kaplan-Meier sees right-censored upper tail and steps UP to min(300s * 1.5, hardMax) = 450s!
		const censored = upsertTimeoutOverride({
			profile: "work-1",
			samples: [
				{ durationMs: 45_000, timedOut: false },
				{ durationMs: 75_000, timedOut: false },
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 300_000, timedOut: true },
			],
			currentTimeoutMs: 300_000,
			floorMs: 300_000,
			hardMaxMs: 1_800_000,
			iduHome,
		});
		assert.equal(censored.estimate.upperTailCensored, true);
		assert.equal(censored.estimate.action, "increase");
		assert.equal(censored.estimate.recommendedTimeoutMs, 450_000);
		assert.ok(censored.entry && censored.entry.timeoutMs === 450_000);

		// Dispatch applies the 450s override cleanly
		const verdict = evaluateRemediationsForDispatch({
			profileName: "work-1",
			profile: { harness: "opencode", provider: "nan", model: "deepseek-v4-flash" },
			baseTimeoutMs: 300_000,
			floorTimeoutMs: 300_000,
			hardMaxTimeoutMs: 1_800_000,
			iduHome,
		});
		assert.equal(verdict.timeoutOverrideApplied, true);
		assert.equal(verdict.effectiveTimeoutMs, 450_000);

		// Uncensored fast runs must still never drop below compiled floorMs
		const floorCheck = estimateCensoredTimeoutMs(
			[
				{ durationMs: 10_000, timedOut: false },
				{ durationMs: 12_000, timedOut: false },
				{ durationMs: 15_000, timedOut: false },
				{ durationMs: 18_000, timedOut: false },
				{ durationMs: 20_000, timedOut: false },
			],
			{ currentTimeoutMs: 300_000, floorMs: 300_000, hardMaxMs: 1_800_000 },
		);
		assert.ok(floorCheck.recommendedTimeoutMs >= 300_000, "must never drop below compiled floorMs");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("SHA version canary integrates with remediations.json: quarantines on malformed output and auto-releases when fixed SHA passes", async () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-canary-"));
	try {
		// Seed v2.3.0
		await checkAndRunVersionCanary({
			harness: "opencode",
			fingerprint: { cliVersion: "2.3.0", cliBinarySha256: "sha-230" },
			iduHome,
			canaryProbe: async () => ({ exitCode: 0, stdout: "" }),
		});

		// Upgrade to broken v2.4.0 -> triggers 1 canary -> opens quarantine in remediations.json
		let canaryCount = 0;
		const failedCanary = await checkAndRunVersionCanary({
			harness: "opencode",
			fingerprint: { cliVersion: "2.4.0", cliBinarySha256: "sha-240-bad" },
			iduHome,
			canaryProbe: async () => {
				canaryCount += 1;
				return {
					exitCode: 0,
					stdout: JSON.stringify({ type: "error", error: { message: "unknown output format" } }),
				};
			},
			onQuarantineNeeded: (ev) => {
				openVersionQuarantine({
					harness: ev.harness,
					cliVersion: ev.cliVersion,
					cliBinarySha256: ev.cliBinarySha256,
					errorClass: ev.errorClass,
					reason: ev.reason,
					iduHome,
				});
			},
		});
		assert.equal(canaryCount, 1);
		assert.equal(failedCanary.quarantineTriggered, true);
		assert.ok(loadRemediations({ iduHome }).doc.versionQuarantines["opencode@2.4.0"]);

		// Protocol rate threshold requires n >= 3
		const tooFew = maybeQuarantineVersionByProtocolRate({
			harness: "pi",
			cliVersion: "1.0.0",
			protocolFailures: 2,
			totalRuns: 2,
			errorClass: "EMPTY_TERMINAL_RESULT",
			iduHome,
		});
		assert.equal(tooFew, null);

		// Upgrade opencode to fixed v2.4.1 -> passes canary -> instantly releases prior quarantine
		const passedCanary = await checkAndRunVersionCanary({
			harness: "opencode",
			fingerprint: { cliVersion: "2.4.1", cliBinarySha256: "sha-241-ok" },
			iduHome,
			canaryProbe: async () => {
				canaryCount += 1;
				return { exitCode: 0, stdout: JSON.stringify({ type: "text", part: { text: "OK" } }) };
			},
			onCanaryPassed: (ev) => {
				releaseHarnessQuarantines(ev.harness, { iduHome });
			},
		});
		assert.equal(canaryCount, 2);
		assert.equal(passedCanary.passed, true);
		assert.equal(loadRemediations({ iduHome }).doc.versionQuarantines["opencode@2.4.0"], undefined);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

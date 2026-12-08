import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkAndRunVersionCanary, loadFingerprintRegistry } from "../src/cli-canary.js";

test("SHA256 binary change triggers exactly 1 canary and quarantines on malformed output", async () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-canary-home-"));
	try {
		let probeCalls = 0;
		const quarantines: Array<{ harness: string; cliVersion: string; cliBinarySha256: string; errorClass: string }> = [];
		const releases: Array<{ harness: string; cliVersion: string; cliBinarySha256: string }> = [];

		// First observation seeds the verified fingerprint (0 canary probes when probeOnFirstSeen is false)
		const seed = await checkAndRunVersionCanary({
			harness: "opencode",
			fingerprint: { cliVersion: "2.3.0", cliBinarySha256: "sha-v230" },
			iduHome,
			canaryProbe: async () => {
				probeCalls += 1;
				return { exitCode: 0, stdout: JSON.stringify({ type: "text", part: { text: "OK" } }) };
			},
		});
		assert.equal(seed.triggered, false);
		assert.equal(seed.passed, true);
		assert.equal(probeCalls, 0);

		// Same SHA -> 0 canary probes
		const same = await checkAndRunVersionCanary({
			harness: "opencode",
			fingerprint: { cliVersion: "2.3.0", cliBinarySha256: "sha-v230" },
			iduHome,
			canaryProbe: async () => {
				probeCalls += 1;
				return { exitCode: 0, stdout: "" };
			},
		});
		assert.equal(same.triggered, false);
		assert.equal(probeCalls, 0);

		// Binary SHA changes to broken v2.4.0 returning malformed tool_call -> exactly 1 canary + quarantine
		const broken = await checkAndRunVersionCanary({
			harness: "opencode",
			fingerprint: { cliVersion: "2.4.0", cliBinarySha256: "sha-v240-broken" },
			iduHome,
			canaryProbe: async ({ prompt }) => {
				probeCalls += 1;
				assert.equal(prompt, "Reply with OK");
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						type: "text",
						part: { text: "<tool_call><function=broken></function></tool_call>" },
					}),
				};
			},
			onQuarantineNeeded: (ev) => quarantines.push(ev),
		});
		assert.equal(probeCalls, 1);
		assert.equal(broken.triggered, true);
		assert.equal(broken.passed, false);
		assert.equal(broken.quarantineTriggered, true);
		assert.equal(broken.errorClass, "MALFORMED_TOOL_CALL_TEXT");
		assert.equal(quarantines.length, 1);
		assert.equal(quarantines[0].cliVersion, "2.4.0");
		// Registry must NOT have overwritten the good SHA with the broken SHA
		assert.equal(loadFingerprintRegistry(iduHome).harnesses.opencode.cliBinarySha256, "sha-v230");

		// Binary updates to fixed v2.4.1 -> 1 canary passes -> updates SHA & triggers quarantine release hook
		const fixed = await checkAndRunVersionCanary({
			harness: "opencode",
			fingerprint: { cliVersion: "2.4.1", cliBinarySha256: "sha-v241-fixed" },
			iduHome,
			canaryProbe: async () => {
				probeCalls += 1;
				return {
					exitCode: 0,
					stdout: JSON.stringify({ type: "text", part: { text: "OK" } }),
				};
			},
			onCanaryPassed: (ev) => releases.push(ev),
		});
		assert.equal(probeCalls, 2);
		assert.equal(fixed.triggered, true);
		assert.equal(fixed.passed, true);
		assert.equal(fixed.quarantineTriggered, false);
		assert.equal(releases.length, 1);
		assert.equal(releases[0].cliVersion, "2.4.1");
		assert.equal(loadFingerprintRegistry(iduHome).harnesses.opencode.cliBinarySha256, "sha-v241-fixed");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

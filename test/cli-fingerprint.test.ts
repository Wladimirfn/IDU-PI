import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	captureCliFingerprint,
	clearCliFingerprintCache,
	computeBriefHash,
} from "../src/cli-fingerprint.js";

test("computeBriefHash normalizes whitespace and produces stable 16-hex hashes", () => {
	assert.equal(computeBriefHash(undefined), undefined);
	assert.equal(computeBriefHash("   \n\t "), undefined);
	const h1 = computeBriefHash("Audit   src/runner.ts\n  for bugs");
	const h2 = computeBriefHash("Audit src/runner.ts for bugs");
	const h3 = computeBriefHash("Different task");
	assert.ok(h1 && /^[0-9a-f]{16}$/.test(h1));
	assert.equal(h1, h2);
	assert.notEqual(h1, h3);
});

test("captureCliFingerprint hashes JS entrypoint under node, reads package.json version, and detects silent mid-session updates", () => {
	clearCliFingerprintCache();
	const dir = mkdtempSync(join(tmpdir(), "idu-cli-fp-"));
	try {
		const pkgPath = join(dir, "package.json");
		const cliScript = join(dir, "cli.js");
		writeFileSync(pkgPath, JSON.stringify({ name: "fake-cli", version: "2.3.0" }), "utf8");
		writeFileSync(cliScript, "console.log('v2.3.0');\n", "utf8");

		const fp1 = captureCliFingerprint(process.execPath, [cliScript, "--flag"], {
			skipVersionProbe: true,
		});
		assert.equal(fp1.cliVersion, "2.3.0");
		assert.ok(fp1.cliBinarySha256 && fp1.cliBinarySha256.length === 64);
		assert.equal(fp1.cliBinaryPath, cliScript);

		// Cached hit returns identical fingerprint
		const fpCached = captureCliFingerprint(process.execPath, [cliScript, "--flag"], {
			skipVersionProbe: true,
		});
		assert.deepEqual(fpCached, fp1);

		// Simulate a silent auto-update rewriting the CLI binary & package.json
		writeFileSync(pkgPath, JSON.stringify({ name: "fake-cli", version: "2.4.0" }), "utf8");
		writeFileSync(cliScript, "console.log('v2.4.0-updated-payload');\n", "utf8");
		const future = new Date(Date.now() + 5_000);
		utimesSync(cliScript, future, future);

		const fp2 = captureCliFingerprint(process.execPath, [cliScript, "--flag"], {
			skipVersionProbe: true,
		});
		assert.equal(fp2.cliVersion, "2.4.0");
		assert.notEqual(fp2.cliBinarySha256, fp1.cliBinarySha256);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

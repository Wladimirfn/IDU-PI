import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_CONFIG } from "../src/config-defaults.js";
import { handleMcpMethod } from "../src/mcp-server.js";

test("every place that shows idu-pi's version shows the one in package.json", async () => {
	const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
	const init = (await handleMcpMethod("initialize", undefined)) as { serverInfo: { version: string } };
	assert.equal(init.serverInfo.version, version);
	assert.equal(DEFAULT_CONFIG.version, version);
	assert.ok(readFileSync("skills-bundle/idu-pi-parent-protocol/SKILL.md", "utf8").includes(`# idu-pi Parent Protocol (v${version})`), "protocol skill");
	assert.ok(readFileSync("README.md", "utf8").includes(`Novedades v${version}`), "README");
});

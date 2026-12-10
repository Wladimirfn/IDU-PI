#!/usr/bin/env node
/**
 * The process the detached runner starts for a lab run, in place of a model
 * CLI. It prints the agent's own events, so logs, summaries and usage work
 * as in any other run.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runLab } from "./lab.js";

/** Only Command Code's own key: the same file also holds keys of other services. */
function commandCodeKey(): string | undefined {
	try {
		const key = (JSON.parse(readFileSync(join(homedir(), ".commandcode", "auth.json"), "utf8")) as { apiKey?: unknown }).apiKey;
		return typeof key === "string" && /^\S+$/.test(key) ? key : undefined;
	} catch {
		return undefined;
	}
}

const [runId, repo, tools, harness, ...agentArgs] = process.argv.slice(2);
if (!runId || !repo || agentArgs.length === 0) {
	console.error("Usage: lab-runner <runId> <repo> <tools> <harness> <agent args...>");
	process.exit(1);
}
try {
	process.exitCode = await runLab({ runId, repo, tools: tools.split(",").filter(Boolean), harness, key: harness === "commandcode" ? commandCodeKey() : undefined, agentArgs });
} catch (err) {
	const message = err instanceof Error ? err.message : String(err);
	console.log(JSON.stringify({ type: "error", error: { name: "LabError", data: { message: `Laboratorio: ${message}` } } }));
	process.exitCode = 1;
}

#!/usr/bin/env node
/**
 * The process the detached runner starts for a lab run, in place of a model
 * CLI. It prints the agent's OpenCode events, so logs, summaries and usage work
 * as in any other run.
 */
import { runLab } from "./lab.js";

const [runId, repo, tools, ...agentArgs] = process.argv.slice(2);
if (!runId || !repo || agentArgs.length === 0) {
	console.error("Usage: lab-runner <runId> <repo> <tools> <opencode args...>");
	process.exit(1);
}
try {
	process.exitCode = await runLab({ runId, repo, tools: tools.split(",").filter(Boolean), agentArgs });
} catch (err) {
	const message = err instanceof Error ? err.message : String(err);
	console.log(JSON.stringify({ type: "error", error: { name: "LabError", data: { message: `Laboratorio: ${message}` } } }));
	process.exitCode = 1;
}

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { describeOutcome, extractSummaryOutcome, classifyStructuredEnvelopeError } from "../src/summary.js";
import { classifySpawnError } from "../src/runner.js";
import { shouldCountTurn } from "../src/session-policy.js";
import { isTcbProtectedPath, matchesExpectedFile, runPostflight, runPreflight } from "../src/quality.js";

test("extractSummaryOutcome detects Claude/Qwen is_error=true envelope on exit 0", () => {
	const raw = JSON.stringify({
		type: "result",
		is_error: true,
		result: "Invalid API key",
	});
	const out = extractSummaryOutcome(raw, "claude");
	assert.equal(out.anomalyCode, "HARNESS_ERROR_ENVELOPE");
	assert.ok(out.protocolError?.includes("Invalid API key"));
});

test("extractSummaryOutcome detects leaked <tool_call> XML in cmdc text_delta unless prompt asks about it", () => {
	const cmdcLeak = [
		JSON.stringify({
			type: "event",
			event: {
				type: "text_delta",
				delta: 'Voy a investigar.<tool_call><function=web_fetch><parameter=url>https://example.com</parameter></function></tool_call>',
			},
		}),
	].join("\n");

	const leakOutcome = extractSummaryOutcome(cmdcLeak, "commandcode", {
		task: "Investigate five URLs on self-healing harnesses",
	});
	assert.equal(leakOutcome.anomalyCode, "MALFORMED_TOOL_CALL_TEXT");
	assert.ok(leakOutcome.protocolError?.includes("tool-call"));

	// Meta-query explicitly asking about <tool_call> must not false-positive
	const metaOutcome = extractSummaryOutcome(cmdcLeak, "commandcode", {
		task: "Explain why <tool_call> leaked in cmdc yesterday",
	});
	assert.equal(metaOutcome.anomalyCode, undefined);
	assert.equal(metaOutcome.protocolError, undefined);

	// Quoted inside fenced code block must not false-positive
	const fenced = JSON.stringify({
		type: "result",
		finalText: "Example bug:\n```xml\n<tool_call><function=web_fetch></function></tool_call>\n```\nFixed.",
	});
	const fencedOutcome = extractSummaryOutcome(fenced, "commandcode", {
		task: "Review parser",
	});
	assert.equal(fencedOutcome.anomalyCode, undefined);

	// Regression: TypeScript code fence containing a string literal with embedded triple backticks
	// and <tool_call> must NOT close the outer fence prematurely (live work-1 false positive).
	const nestedStringFence = JSON.stringify({
		type: "result",
		finalText: [
			"Inspection of parser test:",
			"```ts",
			'const sample = "Example:\\n```xml\\n<tool_call><function=web_fetch></function></tool_call>\\n```";',
			"assert.ok(sample.length > 0);",
			"```",
			"Everything verified.",
		].join("\n"),
	});
	const nestedOutcome = extractSummaryOutcome(nestedStringFence, "opencode", {
		task: "Audit src/summary.ts implementation",
	});
	assert.equal(nestedOutcome.anomalyCode, undefined);
	assert.equal(nestedOutcome.protocolError, undefined);

	// Regression: 4-backtick outer fence wrapping a 3-backtick markdown block with <tool_call>
	const fourTickFence = JSON.stringify({
		type: "result",
		finalText: [
			"````markdown",
			"```xml",
			"<tool_call><function=web_fetch></function></tool_call>",
			"```",
			"````",
			"Done.",
		].join("\n"),
	});
	const fourTickOutcome = extractSummaryOutcome(fourTickFence, "opencode", {
		task: "Review docs",
	});
	assert.equal(fourTickOutcome.anomalyCode, undefined);
});

test("extractSummaryOutcome flags empty cmdc output and scopes parsed.response to antigravity", () => {
	const emptyCmdc = JSON.stringify({ type: "result", finalText: "" });
	const out = extractSummaryOutcome(emptyCmdc, "commandcode");
	assert.equal(out.emptyOutput, true);
	assert.equal(out.anomalyCode, "EMPTY_TERMINAL_RESULT");

	const nonAgyJson = JSON.stringify({ response: "should not be parsed as agy" });
	const piOut = extractSummaryOutcome(nonAgyJson, "pi");
	assert.equal(piOut.summary, nonAgyJson);

	const agyOut = extractSummaryOutcome(nonAgyJson, "antigravity");
	assert.equal(agyOut.summary, "should not be parsed as agy");
});

test("shouldCountTurn rejects exitCode 0 when status is failed (protocol error or empty output)", () => {
	assert.equal(shouldCountTurn(0, "completed"), true);
	assert.equal(shouldCountTurn(0, "failed"), false);
	assert.equal(shouldCountTurn(0, "timeout"), false);
	assert.equal(shouldCountTurn(1, "failed"), false);
});

test("quality.ts fails closed on non-git directories and escalates protected TCB paths", () => {
	const nonGitDir = mkdtempSync(join(tmpdir(), "idu-non-git-"));
	const isolatedIduHome = mkdtempSync(join(tmpdir(), "idu-gate-home-"));
	try {
		const pre = runPreflight({ request: "Edit foo", expectedFiles: ["foo.ts"], cwd: nonGitDir, iduHome: isolatedIduHome });
		assert.equal(pre.gitAvailable, false);
		assert.equal(pre.okToProceed, false);
		assert.equal(pre.risk, "high");

		const post = runPostflight({ taskId: "non-git-test", expectedFiles: ["foo.ts"], cwd: nonGitDir, iduHome: isolatedIduHome });
		assert.equal(post.gitAvailable, false);
		assert.equal(post.matchesIntent, false);
		assert.equal(post.blastRadiusSafe, false);
	} finally {
		rmSync(nonGitDir, { recursive: true, force: true });
	}

	const gitDir = mkdtempSync(join(tmpdir(), "idu-tcb-git-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: gitDir });
		const preTcb = runPreflight({
			request: "Edit MCP server",
			expectedFiles: ["src/mcp-server.ts"],
			cwd: gitDir,
			iduHome: isolatedIduHome,
		});
		assert.equal(preTcb.gitAvailable, true);
		assert.equal(preTcb.tcbTouched, true);
		assert.equal(preTcb.risk, "high");
		assert.equal(preTcb.okToProceed, false);
		assert.deepEqual(preTcb.tcbTouchedFiles, ["src/mcp-server.ts"]);

		mkdirSync(join(gitDir, "src"), { recursive: true });
		writeFileSync(join(gitDir, "src", "mcp-server.ts"), "// test\n", "utf8");
		const postTcb = runPostflight({
			taskId: "tcb-test",
			expectedFiles: ["src/mcp-server.ts"],
			cwd: gitDir,
			iduHome: isolatedIduHome,
		});
		assert.equal(postTcb.gitAvailable, true);
		assert.equal(postTcb.matchesIntent, true);
		assert.equal(postTcb.tcbTouched, true);
		assert.deepEqual(postTcb.tcbTouchedFiles, ["src/mcp-server.ts"]);
	} finally {
		rmSync(gitDir, { recursive: true, force: true });
		rmSync(isolatedIduHome, { recursive: true, force: true });
	}

	assert.equal(isTcbProtectedPath("src/mcp-server.ts"), true);
	assert.equal(isTcbProtectedPath("src/quality.ts"), true);
	assert.equal(isTcbProtectedPath("src/failure-miner.ts"), true);
	assert.equal(isTcbProtectedPath("bench/tasks/registry.ts"), true);
	assert.equal(isTcbProtectedPath("scripts/check-tool-handlers.mjs"), true);
	assert.equal(isTcbProtectedPath("src/brief.ts"), false);

	assert.equal(matchesExpectedFile("src/optimizer/runner.ts", "runner.ts"), false);
	assert.equal(matchesExpectedFile("src/optimizer/runner.ts", "src/optimizer/*.ts"), true);
});

test("extractSummaryOutcome derives closed errorClass subtypes and reportedModel from structured envelopes", () => {
	const quotaStream = [
		JSON.stringify({ type: "assistant", message: { model: "claude-opus-4-6", content: [] } }),
		JSON.stringify({
			type: "error",
			error: { status: 429, code: "rate_limit_error", message: "Weekly limit reached" },
		}),
	].join("\n");
	const qOut = extractSummaryOutcome(quotaStream, "claude");
	assert.equal(qOut.anomalyCode, "HARNESS_ERROR_ENVELOPE");
	assert.equal(qOut.errorClass, "QUOTA_EXHAUSTED");
	assert.equal(qOut.failureOrigin, "provider_or_account");
	assert.equal(qOut.reportedModel, "claude-opus-4-6");

	const authStream = JSON.stringify({
		type: "error",
		error: { status: 401, code: "token_expired", message: "OAuth session expired" },
	});
	const aOut = extractSummaryOutcome(authStream, "opencode");
	assert.equal(aOut.errorClass, "AUTH_EXPIRED");
	assert.equal(aOut.failureOrigin, "provider_or_account");

	const planStream = JSON.stringify({
		type: "error",
		error: { status: 403, code: "model_not_in_plan", message: "Model not in plan" },
	});
	const pOut = extractSummaryOutcome(planStream, "opencode");
	assert.equal(pOut.errorClass, "MODEL_NOT_IN_PLAN");
	assert.equal(pOut.failureOrigin, "provider_or_account");

	assert.equal(classifyStructuredEnvelopeError({ status: 503 }).errorClass, "PROVIDER_UNAVAILABLE");
	assert.equal(classifySpawnError({ code: "ENOENT" }).errorClass, "SPAWN_BINARY_NOT_FOUND");
	assert.equal(classifySpawnError({ code: "EPERM" }).errorClass, "HOST_WINDOWS_FS_OR_DEFENDER");
	assert.equal(classifySpawnError({ code: "EPERM" }).failureOrigin, "host_os");
});

test("a short final answer is the result; only a bare acknowledgement yields to the message before it", () => {
	const run = (...texts: string[]) =>
		extractSummaryOutcome(texts.map((text) => JSON.stringify({ type: "text", part: { type: "text", text } })).join("\n"), "opencode").summary;
	const preamble = "Running the test suite on the lab machine, will report the counts.";
	for (const answer of ["31 passed, 0 failed", "No.", "42", "FIXED", "Sí", "src/lab.ts:12"]) assert.equal(run(preamble, answer), answer);
	const report = "The parser fails on empty input because the buffer is never read.";
	for (const ack of ["Done.", "done", "OK", "Listo!", "¡Listo!", "Hecho.", "Task complete.", "All done!"]) assert.equal(run(report, ack), report, ack);
	assert.equal(run("OK"), "OK");
	assert.equal(run("Done.", "OK"), "OK");
});

// A free model answered nothing and the run was reported as completed, with its own prompt as the result.
test("an answer with no text is empty however long the prompt in the log header is", () => {
	const log = (task: string, ...body: string[]): string =>
		[
			"=== IDU RUN START: IDU-1 ===", "Time: now", "Session: s (Parent: none)", "Harness: opencode", `Command: opencode run ${task}`,
			"WorkingDir: C:\\p", "Runner PID: 1", "===========================================", "", ...body, "", "=== PROCESS CLOSED WITH CODE 0 ===", "",
		].join("\n");
	const events = ['{"type":"step_start","part":{}}', '{"type":"step_finish","part":{"reason":"stop","tokens":{"output":0}}}'];
	const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
	for (const raw of [log("short", ...events), log(long, ...events), log(`${long}\n${"=".repeat(40)}\nmore`, ...events), log(long, "[lab] copia aislada", ...events), log(long)]) {
		const out = extractSummaryOutcome(raw, "opencode");
		assert.deepEqual([out.emptyOutput, out.summary, out.anomalyCode], [true, "", "EMPTY_TERMINAL_RESULT"]);
	}
	assert.equal(extractSummaryOutcome(log(long, "Plain answer"), "opencode").summary, "Plain answer");
	// Why the lab could not start is the only explanation the user gets.
	assert.match(extractSummaryOutcome(log(long, "[lab] No pude copiar el proyecto"), "opencode").summary, /No pude copiar/);
});

// Seven past runs were reported as completed with a note such as "Let me implement" as their answer.
test("a run that stopped without a final message, or was cut by the length limit, says so", () => {
	const lines = (...events: object[]): string => events.map((e) => JSON.stringify(e)).join("\n");
	const text = { type: "text", part: { text: "Let me implement, starting with a.ts" } };
	const tool = { type: "tool_use", part: { tool: "shell" } };
	const finish = (reason: string) => ({ type: "step_finish", part: { reason } });
	const pi = (stopReason: string, ...content: object[]) => ({ type: "message_end", message: { role: "assistant", stopReason, content } });
	const said = { type: "text", text: "Reading the code" };
	const claude = (stop_reason: string) => ({ type: "result", subtype: "success", result: "Half an answ", stop_reason });
	const cases: Array<[string, string, RegExp | undefined]> = [
		["opencode", lines(text, finish("tool-calls"), tool, finish("tool-calls")), /without a final message/],
		["opencode", lines(text, tool, finish("stop")), /without a final message/],
		["opencode", lines(text, finish("length")), /length limit/],
		["opencode", lines(tool, finish("tool-calls"), text, finish("stop")), undefined],
		["pi", lines(pi("toolUse", said, { type: "toolCall" })), /without a final message/],
		["pi", lines(pi("length", said)), /length limit/],
		["pi", lines(pi("toolUse", { type: "toolCall" }), pi("stop", said)), undefined],
		["claude", lines(claude("max_tokens")), /length limit/],
		["claude", lines(claude("end_turn")), undefined],
		["antigravity", "Plain answer", undefined],
	];
	for (const [harness, raw, expected] of cases) {
		const out = extractSummaryOutcome(raw, harness);
		if (expected) {
			assert.match(out.incomplete ?? "", expected, raw);
			assert.equal(describeOutcome(out), `[INCOMPLETE: ${out.incomplete}]\n\n${out.summary}`);
		} else {
			assert.equal(out.incomplete, undefined, raw);
			assert.equal(describeOutcome(out), out.summary);
		}
	}
});

test("events quoted in the task are not the worker's events", () => {
	const quoted = ['{"type":"result","subtype":"success","result":"QUOTED","stop_reason":"max_tokens"}', '{"type":"tool_use","part":{"tool":"shell"}}', '{"type":"error","error":{"message":"QUOTED"}}'].join("\n");
	const log = (body: string): string =>
		["=== IDU RUN START: IDU-1 ===", "Time: now", "Session: s (Parent: none)", "Harness: x", `Command: agy run Explain this log:\n${quoted}\nThanks`, "WorkingDir: C:\\p", "Runner PID: 1", "===========================================", "", "", body, "", "=== PROCESS CLOSED WITH CODE 0 ==="].join("\n");
	const answers: Array<[string, string]> = [
		["antigravity", "All done."],
		["opencode", '{"type":"text","part":{"text":"All done."}}\n{"type":"step_finish","part":{"reason":"stop"}}'],
		["codex", "All done."],
	];
	for (const [harness, body] of answers) assert.deepEqual(extractSummaryOutcome(log(body), harness), { summary: "All done.", emptyOutput: false }, harness);
	assert.equal(extractSummaryOutcome(log(""), "opencode").emptyOutput, true);
});

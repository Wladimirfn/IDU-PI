import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { compareConformanceOutcome, loadConformanceFixtures } from "../src/corpus.js";
import { extractSummaryOutcome } from "../src/summary.js";

/** Fixed-seed deterministic PRNG (Mulberry32) so mutations are 100% reproducible. */
function createSeededRng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function injectUnknownJsonKeys(raw: string, rng: () => number): string {
	return raw
		.split(/\r?\n/)
		.map((line, idx) => {
			const trimmed = line.trim();
			if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return line;
			try {
				const parsed = JSON.parse(trimmed) as Record<string, unknown>;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					parsed.__idu_mut_extra = `v${Math.floor(rng() * 10000)}`;
					parsed._trace_seq = idx + 1;
					return JSON.stringify(parsed);
				}
			} catch {
				// leave non-JSON line untouched
			}
			return line;
		})
		.join("\n");
}

function wrapBenignAnsi(raw: string): string {
	return raw
		.split(/\r?\n/)
		.map((line) => (line.trim() ? `\x1b[32m${line}\x1b[0m` : line))
		.join("\n");
}

function interleaveBlankLines(raw: string): string {
	return raw
		.split(/\r?\n/)
		.flatMap((line) => [line, ""])
		.join("\n");
}

function addTrailingSpaces(raw: string): string {
	return raw
		.split(/\r?\n/)
		.map((line) => (line ? `${line}   \t ` : line))
		.join("\n");
}

test("Class 1 (Invariant-Preserving): deterministic syntactic mutations preserve exact extractSummaryOutcome verdicts across entire corpus", () => {
	const fixturesDir = resolve("test", "fixtures", "summary-conformance");
	const fixtures = loadConformanceFixtures(fixturesDir);
	assert.ok(fixtures.length >= 12);

	const rng = createSeededRng(0x1d02026);
	let totalMutantsEvaluated = 0;

	for (const fixture of fixtures) {
		const mutations: Array<{ name: string; input: string }> = [
			{ name: "crlf", input: fixture.rawLog.replace(/\r?\n/g, "\r\n") },
			{ name: "utf8-bom", input: `\uFEFF${fixture.rawLog}` },
			{ name: "trailing-spaces", input: addTrailingSpaces(fixture.rawLog) },
			{ name: "extra-unknown-json-keys", input: injectUnknownJsonKeys(fixture.rawLog, rng) },
			{ name: "benign-ansi", input: wrapBenignAnsi(fixture.rawLog) },
			{ name: "interleaved-blank-lines", input: interleaveBlankLines(fixture.rawLog) },
			{
				name: "combined-windows-ansi-bom-extra",
				input: `\uFEFF${wrapBenignAnsi(addTrailingSpaces(injectUnknownJsonKeys(fixture.rawLog, rng))).replace(/\r?\n/g, "\r\n")}`,
			},
		];

		for (const mut of mutations) {
			totalMutantsEvaluated += 1;
			const outcome = extractSummaryOutcome(mut.input, fixture.expected.harness, {
				task: fixture.expected.task,
			});
			const cmp = compareConformanceOutcome(outcome, fixture.expected);
			assert.equal(
				cmp.ok,
				true,
				`Invariant mutation "${mut.name}" broke ${fixture.id}: ${cmp.mismatches.join("; ")}`,
			);
		}
	}

	assert.ok(totalMutantsEvaluated >= 80, `expected >= 80 invariant mutants evaluated, got ${totalMutantsEvaluated}`);
});

test("Class 2 (Boundary / Degradation): truncation, malformed tool_call variants, nested fences, and empty streams fail safely without throwing", () => {
	// 1. Truncated last NDJSON line mid-object must never throw and must fail closed if nothing valid remains
	const truncatedOnly = '{"type":"result","is_error":false,"result":"half-cut';
	const truncOut = extractSummaryOutcome(truncatedOnly, "commandcode");
	assert.equal(truncOut.emptyOutput, true);
	assert.equal(truncOut.anomalyCode, "EMPTY_TERMINAL_RESULT");

	// Truncated trailing line after a valid earlier event must not crash
	const validThenTruncated =
		JSON.stringify({ type: "result", is_error: false, result: "Valid earlier payload" }) +
		'\n{"type":"assistant","message":{"content":[{"type":"text","tex';
	const partialOut = extractSummaryOutcome(validThenTruncated, "claude");
	assert.equal(partialOut.emptyOutput, false);
	assert.equal(partialOut.summary, "Valid earlier payload");

	// 2. Real <tool_call> leak with mixed casing, attributes, indentation, and whitespace must NEVER slip through
	const leakVariants = [
		'  <TOOL_CALL id="1">\n    <function=run_cmd>whoami</function>\n  </TOOL_CALL>',
		'Sure, running now:\n\t<tool_call   name="fetch"><function=web_fetch><parameter=url>x</parameter></function></tool_call>',
		'<minimax:tool_call name="shell">ls</minimax:tool_call>',
	];
	for (const leak of leakVariants) {
		const ndjson = JSON.stringify({
			type: "event",
			event: { type: "text_delta", delta: leak },
		});
		const out = extractSummaryOutcome(ndjson, "commandcode");
		assert.equal(out.anomalyCode, "MALFORMED_TOOL_CALL_TEXT", `missed leak variant: ${leak}`);
		assert.equal(out.errorClass, "MALFORMED_TOOL_CALL_TEXT");
	}

	// 3. Nested Markdown fences (4-backtick wrapping 3-backtick + <tool_call>) must stay clean (no false positive)
	const nestedFencePayload = JSON.stringify({
		type: "result",
		is_error: false,
		result:
			"Example:\n\n````markdown\n```xml\n<tool_call><function=bash>echo hi</function></tool_call>\n```\n````\n\nAll good.",
	});
	const nestedOut = extractSummaryOutcome(nestedFencePayload, "claude");
	assert.equal(nestedOut.anomalyCode, undefined);
	assert.equal(nestedOut.protocolError, undefined);
	assert.equal(nestedOut.emptyOutput, false);

	// 4. Empty, whitespace-only, BOM-only, and ANSI-only streams must classify EMPTY_TERMINAL_RESULT
	for (const emptyInput of ["", "   \r\n\t  ", "\uFEFF   \n", "\uFEFF\x1b[32m   \x1b[0m\r\n"]) {
		const out = extractSummaryOutcome(emptyInput, "opencode");
		assert.equal(out.emptyOutput, true);
		assert.equal(out.anomalyCode, "EMPTY_TERMINAL_RESULT");
		assert.equal(out.errorClass, "EMPTY_TERMINAL_RESULT");
	}
});

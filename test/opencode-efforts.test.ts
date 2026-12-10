import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fitOpenCodeEffort, openCodeEfforts, parseOpenCodeModels, type OpenCodeCall } from "../src/opencode-efforts.js";

const model = (providerID: string, id: string, ...variants: string[]) => ({ providerID, id, variants: variants.map((v) => ({ id: v })), headers: { "x-org": "private-org" } });
const ANSWER = JSON.stringify({ data: [model("opencode", "ds-free", "low", "high", "max"), model("opencode", "hy-free", "none", "high"), model("nan", "kimi"), model("openrouter", "a/b:free", "none", "thinking"), model("opencode", "all", "minimal", "low", "max")] });

async function withHome(fn: (home: string) => Promise<void>): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "idu-efforts-"));
	try {
		await fn(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

test("the model list keeps only the levels idu-pi can ask for, and nothing else of the answer", async () => {
	assert.deepEqual(parseOpenCodeModels(ANSWER), { "opencode/ds-free": ["low", "high", "max"], "opencode/hy-free": ["off", "high"], "nan/kimi": [], "openrouter/a/b:free": ["off"], "opencode/all": ["minimal", "low", "max"] });
	for (const raw of ["", "<html>", "{}", '{"data":[]}', '{"data":"x"}', "null"]) assert.equal(parseOpenCodeModels(raw), null, raw);
	await withHome(async (home) => {
		await openCodeEfforts("opencode/ds-free", { command: "opencode", iduHome: home, call: server([ANSWER]).call });
		assert.doesNotMatch(readFileSync(join(home, "cache", "opencode-efforts.json"), "utf8"), /private-org/);
	});
});

/** An OpenCode server that answers its list in the given order and remembers what it was asked. */
function server(answers: string[], status = "http://127.0.0.1:1 running"): { call: OpenCodeCall; asked: string[] } {
	const asked: string[] = [];
	let lists = 0;
	return {
		asked,
		call: async (args) => {
			asked.push(args.slice(0, 2).join(" "));
			if (args[0] === "service") return { ok: status !== "", out: status };
			return { ok: true, out: args[1] === "GET" ? answers[Math.min(lists++, answers.length - 1)] : "" };
		},
	};
}

test("OpenCode is asked once a day, again when a model is new, and until its list stops growing", async () => {
	await withHome(async (home) => {
		const half = JSON.stringify({ data: JSON.parse(ANSWER).data.slice(1) });
		const open = server(['{"data":[]}', half, ANSWER]);
		const options = { command: "opencode", iduHome: home, now: 1_000_000_000_000, call: open.call };
		assert.deepEqual(await openCodeEfforts("OpenCode/DS-free", options), ["low", "high", "max"]);
		assert.deepEqual(open.asked, ["service status", "api GET", "api GET", "api GET", "api GET", "api DELETE"], "its folder is closed again");
		assert.equal(await openCodeEfforts("opencode/new", options), null);
		assert.equal(open.asked.length, 6, "the list is minutes old, so the model is not in OpenCode");
		assert.equal(await openCodeEfforts("opencode/new", { ...options, now: options.now + 11 * 60_000 }), null);
		assert.ok(open.asked.length > 6);
		const off = server([ANSWER], "");
		const later = { ...options, now: options.now + 3 * 24 * 3_600_000, call: off.call };
		assert.deepEqual(await openCodeEfforts("opencode/ds-free", later), ["low", "high", "max"], "an old answer beats none");
		assert.deepEqual(off.asked, ["service status"], "a server that is off stays off");
	});
});

test("the folder named to OpenCode is never the user's, and is closed when the question fails", async () => {
	await withHome(async (home) => {
		const calls: string[][] = [];
		const call: OpenCodeCall = async (args) => {
			calls.push(args);
			if (args[0] === "service") return { ok: true, out: "running" };
			if (args[1] === "GET") throw new Error("x");
			return { ok: true, out: "" };
		};
		assert.equal(await openCodeEfforts("opencode/ds-free", { command: "opencode", iduHome: home, call }), null);
		const own = encodeURIComponent(join(home, "cache", "opencode-models"));
		assert.deepEqual(calls.slice(1), [["api", "GET", `/api/model?location%5Bdirectory%5D=${own}`], ["api", "DELETE", `/api/debug/location?location%5Bdirectory%5D=${own}`]]);
	});
});

test("an effort the model lacks becomes the nearest one it has, and the note says so", async () => {
	await withHome(async (home) => {
		const options = { command: "opencode", iduHome: home, call: server([ANSWER]).call };
		const fit = (fields: object) => fitOpenCodeEffort({ harness: "opencode", ...fields } as never, options);
		const ds = await fit({ model: "opencode/ds-free", effort: "xhigh", permissions: "read-only" });
		assert.deepEqual(ds.profile, { harness: "opencode", model: "opencode/ds-free", effort: "high", permissions: "read-only" });
		assert.equal(ds.note, 'opencode/ds-free no admite el esfuerzo "xhigh" (admite low, high, max): se usa "high"');
		const kimi = await fit({ provider: "nan", model: "kimi", effort: "high" });
		assert.ok(!("effort" in kimi.profile));
		assert.match(kimi.note ?? "", /nan\/kimi .*no tiene niveles.*el del modelo/);
		// OpenCode spells "off" as `none`; asking for no thinking must never turn it on.
		assert.deepEqual(await fit({ model: "opencode/hy-free", effort: "off" }), { profile: { harness: "opencode", model: "opencode/hy-free#none" } });
		assert.deepEqual(await fit({ model: "opencode/all", effort: "minimal" }), { profile: { harness: "opencode", model: "opencode/all", effort: "minimal" } });
		assert.match((await fit({ model: "opencode/ds-free", effort: "off" })).note ?? "", /no admite el esfuerzo "off".*se usa "low"/);
		assert.match((await fit({ model: "openrouter/a/b:free", effort: "high" })).note ?? "", /se usa el del modelo/);
		const suffix = await fit({ model: "opencode/ds-free#xhigh" });
		assert.deepEqual([suffix.profile.model, suffix.profile.effort], ["opencode/ds-free", "high"]);
		for (const fields of [{ model: "opencode/ds-free", effort: "max" }, { model: "opencode/ds-free" }, { model: "opencode/unknown", effort: "xhigh" }, { harness: "pi", model: "opencode/ds-free", effort: "xhigh" }, { effort: "xhigh" }]) {
			const same = await fit(fields);
			assert.deepEqual(same, { profile: { harness: "opencode", ...fields } }, JSON.stringify(fields));
		}
	});
});

test("a lookup that fails or a damaged cache never stops a run", async () => {
	await withHome(async (home) => {
		mkdirSync(join(home, "cache"));
		const profile = { harness: "opencode", model: "opencode/ds-free", effort: "xhigh" } as never;
		for (const content of ["{", "null", '{"checkedAt":"x","models":[]}', '{"checkedAt":"2999-01-01","models":{"opencode/ds-free":"high"}}']) {
			writeFileSync(join(home, "cache", "opencode-efforts.json"), content);
			for (const call of [server([""]).call, async () => Promise.reject(new Error("x"))]) {
				assert.deepEqual(await fitOpenCodeEffort(profile, { command: "opencode", iduHome: home, call }), { profile }, content);
			}
		}
	});
});

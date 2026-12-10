import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fitOpenCodeEffort, openCodeEfforts, parseOpenCodeModels } from "../src/opencode-efforts.js";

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
		await openCodeEfforts("opencode/ds-free", { command: "opencode", cwd: home, iduHome: home, ask: async () => ANSWER });
		assert.doesNotMatch(readFileSync(join(home, "cache", "opencode-efforts.json"), "utf8"), /private-org/);
	});
});

test("OpenCode is asked once a day, again when a model is new, and twice when it has just started", async () => {
	await withHome(async (home) => {
		let asked = 0;
		const answers = ['{"data":[]}', ANSWER];
		const options = { command: "opencode", cwd: home, iduHome: home, now: 1_000_000_000_000, ask: async () => answers[Math.min(asked++, 1)] };
		assert.deepEqual(await openCodeEfforts("OpenCode/DS-free", options), ["low", "high", "max"]);
		assert.equal(asked, 2);
		assert.equal(await openCodeEfforts("opencode/new", options), null);
		assert.equal(asked, 2, "the list is minutes old, so the model is not in OpenCode");
		assert.equal(await openCodeEfforts("opencode/new", { ...options, now: options.now + 11 * 60_000 }), null);
		assert.equal(asked, 3);
		const later = { ...options, now: options.now + 3 * 24 * 3_600_000, ask: async () => "offline" };
		assert.deepEqual(await openCodeEfforts("opencode/ds-free", later), ["low", "high", "max"], "an old answer beats none");
	});
});

test("an effort the model lacks becomes the nearest one it has, and the note says so", async () => {
	await withHome(async (home) => {
		const options = { command: "opencode", cwd: home, iduHome: home, ask: async () => ANSWER };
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
			for (const ask of [async () => "", async () => Promise.reject(new Error("x"))]) {
				assert.deepEqual(await fitOpenCodeEffort(profile, { command: "opencode", cwd: home, iduHome: home, ask }), { profile }, content);
			}
		}
	});
});

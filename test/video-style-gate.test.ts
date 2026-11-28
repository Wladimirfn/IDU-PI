import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectAuditInputs } from "../src/video-audit.js";
import { collectAudioQaInputs } from "../src/video-audio.js";

// The style gate used to be prose: a full render could ship without a lane,
// without an art-direction contract and without an approved e00. These cases
// drive the shipped binary and assert the refusal happens before anything is
// rendered.
const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

function project(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "idu-style-gate-"));
	writeFileSync(
		join(dir, "index.html"),
		'<div data-composition-id="t" data-width="640" data-height="360" data-duration="5"></div>',
		"utf8",
	);
	for (const [name, content] of Object.entries(files)) {
		const path = join(dir, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content, "utf8");
	}
	return dir;
}

function render(dir: string) {
	return spawnSync(process.execPath, [CLI, "video", "render", "--project", dir], {
		encoding: "utf8",
	});
}

function assertRefused(dir: string, pattern: RegExp) {
	try {
		const res = render(dir);
		assert.notEqual(res.status, 0, "a full render without the style gate must fail");
		assert.match(`${res.stdout ?? ""}${res.stderr ?? ""}`, pattern);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("video render refuses a full render with no style-brief.md", () => {
	assertRefused(project({}), /falta style-brief\.md/);
});

test("video render refuses a brief that never declares the intent", () => {
	// The lane names a technique. Without the intent every piece is produced and
	// judged as a narrated explainer, so a complete brief minus `Intent:` fails.
	assertRefused(
		project({
			"style-brief.md": "# Style Brief\n- Lane: vector-explainer\n- Approved e00: yes\n",
			"art-direction.md": "# Art Direction\n- Approved: yes\n",
			"keyframes/e00-styleboard.png": "not inspected: the intent check fails first",
		}),
		/no declara `Intent:`/,
	);
});

test("video render refuses an intent that is not in video-lanes.json", () => {
	assertRefused(
		project({
			"style-brief.md":
				"# Style Brief\n- Intent: explainer\n- Lane: vector-explainer\n- Approved e00: yes\n",
			"art-direction.md": "# Art Direction\n- Approved: yes\n",
			"keyframes/e00-styleboard.png": "not inspected: the intent check fails first",
		}),
		/intent desconocido "explainer".*presentation, story, experience/,
	);
});

test("video render does not read an empty intent from the next line", () => {
	// "- Intent:" with nothing after it is a missing decision. The value must
	// come from the same line, never from whatever the next line starts with.
	assertRefused(
		project({
			"style-brief.md":
				"# Style Brief\n- Intent:\nstory notes go here\n- Lane: vector-explainer\n- Approved e00: yes\n",
			"art-direction.md": "# Art Direction\n- Approved: yes\n",
			"keyframes/e00-styleboard.png": "not inspected: the intent check fails first",
		}),
		/no declara `Intent:`/,
	);
});

test("video render does not read the intent from a fenced template", () => {
	assertRefused(
		project({
			"style-brief.md":
				"# Style Brief\n- Lane: vector-explainer\n- Approved e00: yes\n\n```markdown\n- Intent: presentation\n```\n",
			"art-direction.md": "# Art Direction\n- Approved: yes\n",
			"keyframes/e00-styleboard.png": "not inspected: the intent check fails first",
		}),
		/no declara `Intent:`/,
	);
});

test("video render reports an unfilled or non-ASCII intent whole", () => {
	// The refusal must name what was written, not a truncated prefix of it.
	assertRefused(
		project({
			"style-brief.md":
				"# Style Brief\n- Intent: presentación\n- Lane: vector-explainer\n- Approved e00: yes\n",
			"art-direction.md": "# Art Direction\n- Approved: yes\n",
			"keyframes/e00-styleboard.png": "not inspected: the intent check fails first",
		}),
		/intent desconocido "presentación"/,
	);
});

test("video render refuses a lane that is not in video-lanes.json", () => {
	assertRefused(
		project({
			"style-brief.md":
				"# Style Brief\n- Intent: presentation\n- Lane: not-a-lane\n- Approved e00: yes\n",
			"art-direction.md": "# Art Direction\n- Approved: yes\n",
			"keyframes/e00-styleboard.png": "not inspected: the lane check fails first",
		}),
		/lane desconocida "not-a-lane"/,
	);
});

test("video render refuses an unapproved e00", () => {
	assertRefused(
		project({
			"style-brief.md":
				"# Style Brief\n- Intent: story\n- Lane: vector-explainer\n- Approved e00: no\n",
			"art-direction.md": "# Art Direction\n- Approved: yes\n",
			"keyframes/e00-styleboard.png": "not inspected: the approval check fails first",
		}),
		/e00 no aprobado/,
	);
});

test("video render refuses a missing art-direction contract", () => {
	assertRefused(
		project({
			"style-brief.md":
				"# Style Brief\n- Intent: experience\n- Lane: vector-explainer\n- Approved e00: yes\n",
			"keyframes/e00-styleboard.png": "not inspected: the art-direction check fails first",
		}),
		/falta art-direction\.md/,
	);
});

// A project that satisfies the whole style gate. What is left to refuse it is
// the audit gate: nobody but the author has looked at the scenes.
const STYLE_OK = {
	"style-brief.md":
		"# Style Brief\n- Intent: presentation\n- Author: claude-code/fable\n- Lane: vector-explainer\n- Approved e00: yes\n",
	"art-direction.md": "# Art Direction\n- Approved: yes\n",
	"keyframes/e00-styleboard.png": "styleboard",
	"keyframes/e01.png": "frame one",
};

test("video render refuses a piece nobody but the author audited", () => {
	assertRefused(project(STYLE_OK), /audit gate: falta audit\/visual-qa\.json/);
});

test("video render refuses an audit that predates the current keyframe", () => {
	const audit = {
		version: 1,
		createdAt: "2026-11-10T00:00:00.000Z",
		intent: "presentation",
		author: "claude-code/fable",
		auditor: { profile: "consult-gemini38", harness: "antigravity", model: "gemini", runId: "IDU-test" },
		inputs: { keyframes: { e01: "hash of an earlier frame" }, artDirection: "hash of an earlier contract" },
		piece: { intent: "delivered", became: "", variety: "pass", rhythm: "", capabilityGaps: [] },
		scenes: [{ id: "e01", verdict: "pass", failed: [], evidence: "a terminal", fix: "" }],
	};
	assertRefused(
		project({ ...STYLE_OK, "audit/visual-qa.json": JSON.stringify(audit) }),
		/audit gate: auditoría vencida: e01/,
	);
});

test("video audit refuses a brief that does not name its author", () => {
	// Independence cannot be checked against an unknown author, so the audit is
	// refused before any worker is spawned.
	const dir = project({
		...STYLE_OK,
		"style-brief.md": "# Style Brief\n- Intent: presentation\n- Lane: vector-explainer\n- Approved e00: yes\n",
	});
	try {
		const res = spawnSync(process.execPath, [CLI, "video", "audit", "--project", dir], { encoding: "utf8" });
		assert.notEqual(res.status, 0);
		assert.match(`${res.stdout ?? ""}${res.stderr ?? ""}`, /no declara `Author:`/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("video audit refuses an unknown intent before spending a model call", () => {
	const dir = project({
		...STYLE_OK,
		"style-brief.md":
			"# Style Brief\n- Intent: explainer\n- Author: claude-code/fable\n- Lane: vector-explainer\n- Approved e00: yes\n",
	});
	try {
		const res = spawnSync(process.execPath, [CLI, "video", "audit", "--project", dir], { encoding: "utf8" });
		assert.notEqual(res.status, 0);
		assert.match(`${res.stdout ?? ""}${res.stderr ?? ""}`, /video audit: intent desconocido "explainer"/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("video audit refuses a profile on the author's own harness", () => {
	// audit-1 is a built-in profile on the antigravity harness; match the brief
	// author to antigravity so independence fails before any worker starts.
	const dir = project({
		...STYLE_OK,
		"style-brief.md":
			"# Style Brief\n- Intent: presentation\n- Author: antigravity/gemini-4-argon-high\n- Lane: vector-explainer\n- Approved e00: yes\n",
	});
	try {
		const res = spawnSync(
			process.execPath,
			[CLI, "video", "audit", "--project", dir, "--profile", "audit-1"],
			{ encoding: "utf8" },
		);
		assert.notEqual(res.status, 0);
		assert.match(`${res.stdout ?? ""}${res.stderr ?? ""}`, /mismo harness que el autor|no existe en/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("video render reads a markdown-formatted brief", () => {
	// "- **Intent:** ...", "- **Lane:** ..." and "- **Approved e00:** yes" must
	// parse; the refusal has to be the missing contract, not a formatting false
	// negative.
	assertRefused(
		project({
			"style-brief.md":
				"# Style Brief\n- **Intent:** `Presentation`; the viewer must be able to restate it.\n- **Lane:** vector-explainer with a 2.5D finish.\n- **Approved e00:** yes (2026-11-09).\n",
			"keyframes/e00-styleboard.png": "not inspected: the art-direction check fails first",
		}),
		/falta art-direction\.md/,
	);
});

test("video render refuses a piece whose audit/audio-qa.json blocks a voice scene", () => {
	const dir = project({
		...STYLE_OK,
		"index.html":
			'<div data-composition-id="t" data-width="640" data-height="360" data-duration="5"></div>\n' +
			'<audio id="vo1" src="e01.wav" data-start="0.5" data-duration="2.0"></audio>',
		"e01.wav": "dummy-wav-content",
		"guion.md": "### e01 · Demo\nHola mundo.\n",
	});
	mkdirSync(join(dir, "audit"), { recursive: true });
	writeFileSync(
		join(dir, "audit", "audio-qa.json"),
		JSON.stringify({
			version: 1,
			createdAt: "2026-11-17T00:00:00.000Z",
			sttEngine: "whisper:openai/whisper-base",
			inputs: collectAudioQaInputs(dir),
			scenes: [
				{
					id: "e01",
					clipId: "vo1",
					src: "e01.wav",
					verdict: "block",
					errors: ['hallucinated tail words after script ended: "erecion delotigue"'],
					warnings: [],
				},
			],
		}),
		"utf8",
	);
	writeFileSync(
		join(dir, "audit", "visual-qa.json"),
		JSON.stringify({
			version: 1,
			createdAt: "2026-11-17T00:00:00.000Z",
			intent: "presentation",
			author: "claude-code/fable",
			auditor: { profile: "consult-gemini38", harness: "antigravity", model: "gemini", runId: "IDU-test" },
			inputs: collectAuditInputs(dir, ["e01"]),
			piece: { intent: "delivered", became: "", variety: "pass", rhythm: "", capabilityGaps: [] },
			scenes: [{ id: "e01", verdict: "pass", failed: [], evidence: "real terminal", fix: "" }],
		}),
		"utf8",
	);
	assertRefused(dir, /audio gate: voz e01: hallucinated tail words/);
});

test("video render refuses an unknown Engine in style-brief.md", () => {
	assertRefused(
		project({
			...STYLE_OK,
			"style-brief.md":
				"# Style Brief\n- Intent: presentation\n- Author: claude-code/fable\n- Lane: custom\n- Engine: aftereffects\n- Approved e00: yes\n",
		}),
		/engine desconocido "aftereffects"/,
	);
});

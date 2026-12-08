# Creative subsystems: compatibility and invocation

Self-contained instructions for an orchestrator that must produce video, music or
voice with idu-pi. Follow them in order; you do not need any other file to get a
first artifact (sections 1-3). Load the named skill afterwards for production
craft; a delivery needs it.

## 1. Check before you promise

```bash
idu-pi setup compatibility --check --json
```

Read-only. It returns one entry per subsystem:

```json
{ "video": { "status": "ready", "reason": "...", "checks": [...], "start": null },
  "music": { "status": "degraded", "reason": "...", "checks": [...], "start": "cd \"...\" && npx vite --port 5180 --strictPort" },
  "voice": { "status": "missing", "reason": "...", "checks": [...], "start": null } }
```

| status | Meaning | What you do |
| --- | --- | --- |
| `ready` | The subsystem can produce an artifact now. | Invoke it (section 3). |
| `degraded` | It is installed but not running, or a prerequisite is missing (named in `reason`). | Run the start command (section 2), then check again. |
| `missing` | It cannot run on this machine; `reason` names the blocker. | Tell the user the exact blocker. Do not substitute another engine silently. |

## 2. Start what can be started

```bash
idu-pi setup compatibility --full            # all three
idu-pi setup compatibility --voice --full    # only voicebox (127.0.0.1:17493)
idu-pi setup compatibility --music --full    # only Lofi Live AI (127.0.0.1:5180)
idu-pi setup compatibility --full --dry-run  # print what would start, start nothing
```

`--full` starts the local engines it finds, detached, waits until they answer and
re-checks. Each start logs to `~/.idu/logs/compat-<voice|music>.log`. It exits 1
when a subsystem is still not `ready`, with the reason. It installs nothing.

Where it looks:

- **voice:** a voicebox checkout with `backend/`. It checks `VOICEBOX_DIR` first, then
  `~/voicebox`, `~/Desktop/voicebox`, `~/Escritorio/voicebox` and
  `~/OneDrive*/<desktop>/(*proyectos/)voicebox`. The checkout's own launcher
  (`arrancar-backend.bat`, `start-backend.bat` or `start-backend.sh`) is preferred.
  Otherwise it runs `.venv` Python with `-m backend.main --port 17493`, adding
  `--data-dir $VOICEBOX_DATA` when that variable is set.
- **music:** `LOFI_ENGINE` must point to the Lofi Live AI checkout, with `node_modules`
  installed.
- **video:** nothing to start. It needs ffmpeg, ffprobe and Playwright.
  HyperFrames, Remotion, Blender and Manim are optional engines.

## 3. Role and skill per subsystem

| Subsystem | idu-pi role | Skills to load |
| --- | --- | --- |
| video | `design-2` | `video-production` (always), plus `remotion-engine` or `higgsfield-scene` when the lane needs it |
| voice | `voice-1` | `voice-narration` |
| music | `music-1` | `music-composition` |

Delegate with the role when the work is long:

```bash
idu-pi delegate "<task>" --profile design-2
idu-pi delegate "<task>" --profile voice-1
idu-pi delegate "<task>" --profile music-1
```

Minimal direct invocation, to prove each subsystem works (a smoke test, not a
deliverable):

**Voice** (voicebox on `127.0.0.1:17493`):

```bash
# 1. A Spanish profile. Reuse one from GET /profiles if it exists; otherwise create it:
curl -s -X POST http://127.0.0.1:17493/profiles -H "Content-Type: application/json" \
  -d '{"name":"Narrador ES","language":"es","voice_type":"preset","preset_engine":"kokoro","preset_voice_id":"em_alex","default_engine":"kokoro"}'
# -> {"id":"<profile_id>", ...}
# 2. Generate (kokoro goes with preset profiles; chatterbox only with cloned ones):
curl -s -X POST http://127.0.0.1:17493/generate -H "Content-Type: application/json" \
  -d '{"profile_id":"<profile_id>","text":"Hola, esto es una prueba.","language":"es","engine":"kokoro"}'
# -> {"id":"<generation_id>","status":"generating"}
# 3. Poll; the body is SSE-shaped: parse the line that starts with "data: ".
curl -s http://127.0.0.1:17493/generate/<generation_id>/status
```

When `status` is `completed`, the WAV is `<data dir>/generations/<generation_id>.wav`.
The data dir is the `--data-dir` voicebox was started with.

**Music** (Lofi Live AI on `127.0.0.1:5180`). Run with Node and Playwright:

```js
const { chromium } = require("playwright");
const fs = require("fs");
const os = require("os");
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext()).newPage();
await page.goto("http://127.0.0.1:5180", { waitUntil: "load" });
await page.waitForTimeout(4000);
// Read the key at runtime; never write it into a file.
const apiKey = JSON.parse(fs.readFileSync(os.homedir() + "/.commandcode/auth.json", "utf8")).nan.key;
await page.evaluate((o) => window.__configurarIA(o), { providerId: "nan", model: "glm5.3-flash", apiKey });
if ((await page.evaluate(() => window.__estadoIA()))?.configurado !== true) throw new Error("AI not configured");
const partitura = await page.evaluate((p) => window.__componerCancionIA(p), "Warm ambient, 80 BPM, no drums, room for a voiceover");
const b64 = await page.evaluate(async (p) => {
  const bytes = new Uint8Array(await window.__renderHeadless({ partitura: p }));
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}, partitura);
fs.writeFileSync("soundtrack.wav", Buffer.from(b64, "base64"));
fs.writeFileSync("partitura.json", JSON.stringify(partitura, null, 2));
await browser.close();
```

Without the `__estadoIA()` check, the engine silently renders a procedural loop,
which is not a song.

**Video** (ffmpeg + Playwright). Create a folder with this `index.html`, then render
two seconds:

```html
<!doctype html><html><body style="margin:0;background:#111">
<div id="root" data-width="640" data-height="360" data-duration="2"
     style="width:640px;height:360px;display:grid;place-items:center;color:#fff;font:48px sans-serif">
  <span id="t">0.0</span></div>
<script>window.seek = (t) => { document.getElementById("t").textContent = t.toFixed(1); };</script>
</body></html>
```

```bash
idu-pi video render --project <folder> --out smoke.mp4 --no-validate
```

It prints `render listo: <folder>/smoke.mp4`. `--no-validate` makes this a smoke
test only. A delivery runs every gate in section 4 and needs the `video-production`
project files: `style-brief.md`, `art-direction.md`, `keyframes/`, `timeline.json`.

## 4. Verify the artifact

| Artifact | Command | Pass means |
| --- | --- | --- |
| Narration and music in a project | `idu-pi video validate-audio --project <dir>` | exit 0, `audit/audio-qa.json` written |
| Keyframes, judged by another model | `idu-pi video audit --project <dir>` | no `block` verdict in `audit/visual-qa.json` |
| Delivery video | `idu-pi video render --project <dir>` | exit 0; the style, audit, audio and motion gates all passed |
| Existing MP4 | `idu-pi video validate --project <dir> --video <mp4>` | exit 0 |

## 5. When an engine is down

- Report the `reason` from `--check` verbatim, plus the `start_failed` log path if
  `--full` was run. Do not invent a different failure.
- Never mark a gate as passed that did not run. A skipped gate is reported as
  skipped, with its reason.
- Never edit `audit/visual-qa.json` or `audit/audio-qa.json` by hand, and never pass
  `--skip-style-gate` to deliver.
- Do not replace a missing engine with a different one, for example cards instead of
  a 3D shot or a procedural loop instead of a composed score, without the user's
  approval.
- If `--full` cannot start an engine, the blocker is the answer: tell the user what to
  install or set (`VOICEBOX_DIR`, `LOFI_ENGINE`, `npm install`, a `.venv`) and stop
  that subsystem.

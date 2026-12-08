# Creative subsystems: compatibility and invocation

Self-contained instructions for an orchestrator that must produce video, music or
voice with idu-pi. Follow them in order; you do not need any other file to get a
first artifact. Load the named skill afterwards for production craft.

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

Minimal direct invocation, to prove the subsystem works:

- **Voice:** this returns a generation `id`.

  ```bash
  curl -s -X POST http://127.0.0.1:17493/generate -H "Content-Type: application/json" -d '{"profile_id":"<id from GET /profiles>","text":"Hola.","language":"es","engine":"kokoro"}'
  ```

  Poll `GET /generate/<id>/status` until `completed`. The WAV is at
  `<data dir>/generations/<id>.wav`.
- **Music:** open `http://127.0.0.1:5180` in Playwright.
  1. Call `window.__configurarIA({providerId, model, apiKey})` with the key read at
     runtime, never written into a script.
  2. Check that `window.__estadoIA().configurado === true`.
  3. Call `partitura = window.__componerCancionIA(prompt)`, then
     `window.__renderHeadless({ partitura })` to get the WAV bytes.
  4. Save `partitura.json` beside the WAV.

  Without step 2, the render is a procedural loop, not a song.
- **Video:** run `idu-pi video probe --project <dir>`, then build the project with the
  `video-production` skill.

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

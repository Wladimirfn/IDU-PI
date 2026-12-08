# compatibility-733 — one-command video/music/voice compatibility and agent instructions (#733)

Objective: one read-only check and one start command for the creative subsystems, plus an agent-readable instructions artifact.
Branch: `feat/compatibility-733`. Delivery: single PR closing #733. Test runner: `node scripts/run-tests-isolated.mjs`.

## Specs

- S1: "`idu-pi setup compatibility --check --json` devuelve `video`, `music` y `voice` con `ready | degraded | missing` y la razón."
- S2: "Tras `setup compatibility --full`, los puertos 17493 y 5180 responden en una instalación Windows limpia, o el comando nombra el bloqueo concreto." Flags: `[--check | --full | --video | --music | --voice] [--dry-run]`; "`--check` es read-only y apto para un agente".
- S3: "Un agente que siga sólo las instrucciones del artefacto puede invocar los tres subsistemas sin leer otros archivos." Content: exact verification and start commands; role → skill map (`design-2` → `video-production`/`remotion-engine`/`higgsfield-scene`, `voice-1` → `voice-narration`, `music-1` → `music-composition`); artifact verification gates; "qué hacer cuando un motor está caído, sin inventar fallos ni marcar PASS".
- S4: "`install`/`update` ejecutan `--check` al terminar y reportan el estado sin mutar nada."
- S5: "Que `idu-pi doctor` muestre el estado de compatibilidad como una sección más."

Assumptions: voicebox checkout located like `voz_validator.discover_stt_python` (`VOICEBOX_DIR`, then home/Desktop/Escritorio/OneDrive candidates); a launcher script in the checkout (`arrancar-backend.bat`) wins over the generic `python -m backend.main`, because it carries the model cache env. Music engine from `LOFI_ENGINE`. Video readiness = ffmpeg + ffprobe + Playwright (the delivery render path); other engines are reported, not required. Higgsfield needs no credential (paste-ready prompts).

## Tasks

| ID | Specs | Route | Status | Evidence |
| --- | --- | --- | --- | --- |
| T1 | S1, S2 | inline | pending | |
| T2 | S3 | inline | pending | |
| T3 | S4, S5 | inline | pending | |

## Log

- L1 (2026-12-08): issue #733 body (GitHub) is the verbatim request.
- L2 (2026-12-08, user): "si vamos y cerramos cada pr" / "si" to labeling and merging each PR.
- L3: independent audit (audit-5) verdict FAIL: music ready on any provider key (skill needs nan.key), --check probe could write __pycache__, async spawn error escaped, no start lock / orphan after timeout, artifact not self-contained (voice profile creation, music provider/model, video smoke). All fixed; regression tests 10/10; real launch ENOENT caught; lock exclusive; video smoke render verified with --no-validate.

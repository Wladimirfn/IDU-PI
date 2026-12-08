---
name: conversational-explainer
description: "Trigger: conversational video, 3-person dialogue, video conversacional, personajes dialogando, explicar sin tecnicismos. Build multi-voice didactic Remotion explainers with 2D characters, varied layouts, and idu-pi gates."
license: MIT
metadata:
  author: Wladimirfn / cross-cli skills-bundle
  version: "1.0.0"
---

# Conversational Explainer

Production contract for warm, plain-language multi-speaker explainers built on Remotion 4.x with articulated 2D SVG characters, local multi-voice TTS, bespoke per-scene layouts, and full `idu-pi` audio, independent visual, and motion gates. Complements `video-production`, `remotion-engine`, `story-continuity`, and `voice-narration`.

## Activation Contract

Load when the user requests a didactic dialogue video, 2–3 animated speakers debating or explaining a technical product without dry jargon, recurring custom characters reacting to live diagrams/code/captures, or explicitly asks for "el mismo estilo conversacional con personajes". Skip for solo monologues, pure 3D/Blender films, or AI-generated live-action footage.

## Hard Rules

- **Dialogue before jargon.** Translate raw IPs, ports, and acronyms into everyday analogies in spoken audio; keep technical depth visual-only for curious developers.
- **TTS text purity.** Spoken scripts contain zero raw digits, zero decimal dots, zero abbreviations, and follow user vocabulary locks (e.g., always `computador`, never `PC`).
- **Semantic audio audit, not just WER.** Even when `idu-pi video validate-audio` passes with low WER, read every Whisper transcript word-for-word to catch polarity flips (`sin` → `para`), dropped qualifiers (`solo`, `menos`), and tail echoes.
- **Articulated 2D rig contract.** Characters use neutral wardrobes with adaptive lapel pins that obey the scene's strict max-2-accent budget (1 accent on spotlight scenes), compute listener eye-lines from real canvas coordinates, and freeze deterministically at `freezeAt = durationInFrames - 75`.
- **Zero repeated skeletons (Check 4).** Never repeat a bottom `dock` bar or vertical 3-card `rail` across three or more scenes. Use free-placement `CastChoreography` so each middle scene inhabits its own spatial geometry (bookends, cinema split, radial anatomy, top ticker, inhabited floorplan, centerline horizon, magazine spread, code+test split, vertical ladder).
- **Real proof only (Check 10).** Never draw an invented UI mockup or fake device screen to prove real software behavior. Show redacted real captures, verbatim production source code with line numbers, or real executed test/command output. Explicitly badge future/unbuilt concepts (`HORIZONTE FUTURO · AÚN NO IMPLEMENTADO`).
- **Beat-synced motion.** Sync visual reveals across long turns (`> 8 s`) and run a subtle turn progress rule that fades to opacity `0` at `freezeAt`, keeping max frozen runs `< 8.0 s` while preserving `0 px` keyframe shift and `0.0` flicker.
- **Gate integrity.** Never hand-edit `audit/audio-qa.json` or `audit/visual-qa.json`, and never pass `--skip-style-gate` or `--skip-audio-gate` for a delivery render.

## Decision Gates

| Situation | Action |
| --- | --- |
| Cast & art direction not yet approved | Build `continuity-bible.md`, `performance-sheet.md`, `keyframes/e00-styleboard.png`, and a 3-voice preview; stop for owner approval |
| Real device/head-unit capture unavailable | Replace with verbatim production code + real executed test/CLI output; record capability gap in `art-direction.md` |
| Scene turn exceeds 8 s without element motion | Stagger content reveals to spoken timestamps (settling ≥ 5 s before `freezeAt`) + enable `live`-gated progress rule |
| Independent audit flags Check 2/4/10 | Fix the real spoken wording, layout geometry, or artifact proof; recapture keyframes and re-audit on another harness |
| Owner asks to receive finished MP4 on phone | Deliver verified MP4 via `idu-pi deliver <mp4> --to idupi` (or `idupi-push`) after all 4 gates exit `0` |

## Execution Steps

1. **Contract & `e00` gate.** Write `style-brief.md` (`Intent: presentation`, `Engine: remotion`), `art-direction.md`, `continuity-bible.md`, and `performance-sheet.md`. Render `keyframes/e00-styleboard.png` + 3-voice sample and stop for approval.
2. **Script & 3-voice TTS.** Author `guion-dialogo.json` (speaker roles, `cardText`, `badge`, `expr`, `pose`, plain-word `text`), synthesize with Kokoro + Chatterbox CUDA (12–19 word sentence chunks), clean tails, sync `timeline.json` / `src/dialogueData.ts` / `guion.md`, and mix `-16 LUFS` over a ducked original score.
3. **Audio gate + transcript check.** Run `idu-pi video validate-audio --project <dir>`, inspect every Whisper transcript in `audit/audio-qa.json` for semantic fidelity, and regenerate any glitched scene.
4. **Bespoke scenes & visual self-check.** Implement `Characters.tsx` + `CastChoreography.tsx` + unique scene layouts (`e01`–`eNN`), capture all `keyframes/eNN.png`, and visually inspect every PNG for clipping, overlaps, and redacted privacy.
5. **Independent visual audit.** Run `idu-pi video audit --project <dir> --profile <non-author-harness>` until all scenes pass with `intent: delivered` and `variety: pass`.
6. **Delivery render & motion gate.** Run `idu-pi video render --project <dir> --audio audio/master-hq.mp4 --out render/<name>.mp4` and confirm `idu-pi video validate` exits `0` (`0 px` shift, `0.0` flicker, `< 8.0 s` max stillness). Generate `publicacion-youtube.md` with exact synced chapters.

## Output Contract

Return:
- Delivery MP4 path, resolution, FPS, duration, and file size.
- Verdicts from all 4 gates (`style`, `audit/audio-qa.json`, `audit/visual-qa.json`, `idu-pi video validate`).
- Synced `publicacion-youtube.md` path and `idupi-push` delivery ID when pushed to phone.

## References

- `references/architecture-patterns.md` — 10 non-repeated layout archetypes, `CastChoreography` contract, Kokoro/Chatterbox Spanish TTS tuning, and Remotion Windows pitfalls.

## Optional final step: deliver to the phone (IDUPI)

After a full `idu-pi video render` whose style, audit, audio and motion gates all
passed, the MP4 is delivered to IDUPI Entregas automatically when the `idupi`
destination is on (`--no-deliver` skips it). To send a finished artifact manually:
`idu-pi deliver <path> --to idupi [--name "<visible name>"]`. The destination is
opt-in: `delivery.idupi` (`enabled`, `baseUrl`, `tokenFile`) in `~/.idu/config.json`,
or `{ "idupi": { "enabled": true } }` in `<project>/.idu/delivery.json`. When IDUPI
does not answer, the delivery stays pending and the flow still finishes
(`idu-pi deliver --pending`, then `idu-pi deliver --retry`). Never deliver a draft:
no partial render, no skipped gate, no `block` or `fell-back` verdict.

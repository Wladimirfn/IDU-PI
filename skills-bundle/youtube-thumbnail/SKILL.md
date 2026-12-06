---
name: youtube-thumbnail
description: "Trigger: youtube thumbnail, portada de youtube, miniatura, thumbnail A/B, CTR cover. Design, render, safe-zone check, and export high-CTR 1280x720 YouTube thumbnails with honesty guardrails and mobile inspection."
license: MIT
metadata:
  author: Wladimirfn / cross-cli skills-bundle
  version: "1.0.0"
  sources: "novoads/agent-skills, charlie947/social-media-skills, hassancs91/claude-youtube-editor, yoanbernabeu/NanoThumbnail"
---

# YouTube Thumbnail

Design, render, verify, and export click-worthy `1280×720` YouTube thumbnails (including A/B/C Test & Compare sets) tailored to the video's real promise, without vendor lock-in.

## Activation Contract

Load when the user asks for a YouTube cover, thumbnail, miniatura, A/B/C thumbnail test variants, or a thumbnail polish/critique for an existing or planned video. Skip for in-video slides, social carousels, or full video renders.

## Hard Rules

- **Honesty guardrail.** Promise only what the video genuinely delivers; never fabricate results, fake product UIs, or unprovided creator likenesses.
- **Loud-vs-calm contrast.** Thumbnails must hit harder and cleaner than in-video slides: high contrast, vivid hierarchy, instant visual read in under 1 second.
- **Minimal complementary text.** Target **0–4 words** (hard max **6 words**). Never repeat the YouTube title; thumbnail text + title combine into one curiosity gap.
- **Three-step focal hierarchy max.** Dominant hook text → hero visual/object → face or character (face/cast fills `30–50%` of frame when present).
- **Safe zones & YouTube spec.** Export `1280×720` (16:9) JPEG strictly `< 2 MB`. Keep the bottom-right corner (`x > 1020, y > 610`) free of text and logos (YouTube duration pill covers it).
- **Real assets over AI guesses.** Use real logo PNGs, real redacted app captures, real creator face kits (`5+` multi-angle refs for photoreal likeness), or the video's exact 2D SVG cast. Describe hardware as generic plain bezels with no brand marks.
- **Mandatory dual-scale inspection.** Before showing candidates to the user, visually inspect every image at **both** full `1280×720` and mobile browse size (`320×180` + `168×94` glance) via a labeled contact sheet `_ABC-set.jpg` with safe-zone overlay. Fix spelling, clipping, or weak contrast first.

## Decision Gates

| Need / Aesthetic | Render Path | Why |
| --- | --- | --- |
| Illustrated cast (`Characters.tsx`), real UI/code, razor-sharp Spanish text, zero API cost | **Code-rendered** (Remotion `still` / Playwright `1280×720` → JPEG `< 2 MB`) | Pixel-perfect typography, exact character & brand fidelity, deterministic A/B/C iteration |
| Photorealistic creator face (`media/library/faces/` with 5+ angles) or cinematic 3D scene | **AI image** (`image-generator` or NanoThumbnail MCP) + optional code text overlay | High photographic energy while preventing AI text garbles |
| Single concept vs YouTube Test & Compare | Letters = distinct conceptual bets (`A`, `B`, `C`); numbers = visual dressings (`A2`, `B2`) | Keeps A/B/C tests testing genuinely different CTR angles |
| Missing face photo or unclear direction | Ask **one** grouped question (direction/engine + face/cast choice) and stop | Never invent a creator's face or guess an unapproved style |

## Execution Steps

1. **Gather video context.** Read the project's `publicacion-youtube.md`, `guion.md`, `art-direction.md`, and available brand/asset files (`public/assets/`, `media/library/faces/`). Extract the locked title and core emotional hook.
2. **Propose 3 distinct conceptual bets (`A`, `B`, `C`).** Select 3 different CTR formulas from `references/ctr-formulas-and-craft.md` (e.g., Dilemma/Split, Cast Reaction + Hero Proof, Terminal/Code Process). Confirm the hook text (0–4 words, zero title repetition) and engine choice in one brief question if unset.
3. **Render candidates (`1280×720`).**
   - *Code path:* Render each variant cleanly at `1280×720` with Remotion/Playwright and convert to JPEG `< 2 MB` (`thumbs/A.jpg`, `B.jpg`, `C.jpg`).
   - *AI / Hybrid path:* Build structured prompts with explicit reference roles, letter-by-letter spelling (or leave clean negative space and composite typography in code), and `"no hands visible"` unless a hand gesture has a clear job.
4. **Build verification contact sheet.** Generate `thumbs/_ABC-set.jpg` displaying each candidate at browse-wall scale (`320×180` and `168×94`) alongside YouTube's dark/light feed context and bottom-right duration badge overlay.
5. **Inspect & fix before surfacing.** Open every candidate and `_ABC-set.jpg` with `read_file`. Check spelling, contrast, 168px legibility, face/cast clarity, safe zone, honesty, and file size `< 2 MB`. Re-render any defect before presenting.
6. **Iterate or deliver.** Preserve previous versions (`A-v1.jpg`) before overwriting; iterate one variable at a time. Deliver final `1280×720` JPEG(s) `< 2 MB` (and push via `idupi-push` if requested).

## Output Contract

Return:
- Final `1280×720` JPEG file path(s) and exact byte/KB sizes (`< 2 MB`).
- Contact sheet path (`thumbs/_ABC-set.jpg`) verified at full and mobile sizes.
- Per-variant verdict: CTR angle, hook text vs YouTube title pairing, safe-zone status, and top recommendation.

## References

- `references/ctr-formulas-and-craft.md` — Proven CTR formulas, 14 visual style presets, expression ranking, safe-zone coordinates, failure-mode fixes, and upstream source attributions.

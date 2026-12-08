# Conversational Explainer — Architecture Patterns & Field Pitfalls

Distilled from verified production runs (`idupi-v2`, 11:13 / 20,190 frames / 12/12 pass across audio, independent visual audit, and motion gates).

## 1. Cast & Visual Lock Rules

- **Three complementary roles:**
  - `CHAR-01` (Expert, cloned voice via Chatterbox Multilingual CUDA): calm, direct analogies, owns `LA RESPUESTA`.
  - `CHAR-02` (Moderator, Kokoro `ef_dora`, speed `1.10`): empathetic bridge translating questions into clarity, owns `EL PUENTE`.
  - `CHAR-03` (Curious user, Kokoro `em_alex`, speed `1.08`): honest skepticism and everyday doubts, owns `LA DUDA` and `EL CLIC` (realization turns).
- **Light-editorial palette (default when light theme is requested):**
  - Warm paper canvas `#F7F6F2`, elevated pure card `#FFFFFF`, hairline border `#DCE2EC`, carbon ink `#111827`, slate secondary `#475569`.
  - Strict **max 2 accents per frame** (1 accent on surgical focus scenes). Neutral character wardrobes (`charcoal`, `oatmeal`, `warm stone`) with adaptive lapel pins that snap to slate if their default accent is outside the scene's budget.
- **Quiet-window freeze lock:**
  - Every `CharacterRig`, `CastEnsemble`, `ActiveSpeechCallout`, and scene animation clamps time to `f = Math.min(frame, durationInFrames - 75)`.
  - `live = interpolate(frame, [freezeAt - 14, freezeAt], [1, 0], clamped)` cleanly stops speaking waves and hides turn-progress rules before `reviewAt`, yielding `0 px` shift and `0.0` flicker on `validar_motion.py`.

## 2. Ten Non-Repeated Spatial Layout Archetypes

Use `CastChoreography` (`CastEnsemble` + `ActiveSpeechCallout`) instead of repeating `dock`/`rail` templates across the middle of a film:

| Archetype | Spatial Geometry | Best For |
| --- | --- | --- |
| **Roundtable bookend** | Hero concept card top + half-body cast behind curved table bottom (reserve for opener + synthesis only — max 2 scenes) | Opening hook & closing synthesis |
| **Tunnel / Flow bookends** | Questioner left half-body, Expert right half-body, Moderator top-right medallion, full-bleed vector flow between them + borderless editorial quote below | Point-to-point network / data flows |
| **Asymmetric cinema split** | Magnified real capture left 45% + 2-tier serpentine pipeline top-right + compact callout & open trio bottom-right | Live terminal / interactive product demos |
| **Surgical radial anatomy** | Centered full-height real screenshot loupe + exact pixel-mapped orthogonal SVG leaders radiating left/right + orbiting cast medallions in outer corners | Multi-source dashboards & sensor maps |
| **Top ticker + full-bleed fortress** | Compact header medallions + inline ticker top-right over edge-to-edge architectural diagram + 3-column proof triptych below | Security barriers, trees, error guards |
| **Inhabited floorplan** | Full-height architectural blueprint with characters standing inside specific rooms + real captures gallery on right | Smart home, physical-world, LAN/IoT |
| **Horizon centerline timeline** | Full-width future banner top + 2 panoramic vignettes above a full-bleed centerline time axis + face-to-face cast debate below | Roadmaps, schedules, unbuilt visions |
| **Magazine spread + code corner** | Borderless monumental typographic stats + serif pull-quote left 42% + verbatim code sheets top-right + asymmetric corner debate bottom-right | Peer-reviewed science paired with real code |
| **Code + live test split** | Verbatim source top-left + real executed test runner output top-right + integrated cast bottom-left + conceptual signal diagram bottom-right | Proving behavior when physical UI capture is unavailable |
| **Biology split + vertical ladder** | Scaled science charts + uncut real captures + thesis pillar left + vertical 3-step loop right with one character anchored beside each step | Closed-loop workflows, health, JITAI |

## 3. Multi-Voice Spanish TTS Field Pitfalls

- **Chatterbox Multilingual CUDA (cloned voice):**
  - Split turns strictly into **12–19 word sentences/clauses**; merge fragments `< 7 words` with neighbors (prevents short-chunk gasps and long-tail hiss/repetition loops).
  - Recommended energetic params: `exaggeration=0.82`, `cfg_weight=0.32`, `temperature=0.72`, `repetition_penalty=2.0`, post-master `atempo=1.14` + `3.2 kHz +3.6 dB` presence + a measured static gain to `-15 LUFS` plus a peak limiter, with a `0.6 s` tail pad before ffmpeg. Never single-pass `loudnorm`: it lifts the pause floor and the TTS hiss.
  - Always trim soft leading/trailing inhales (`abs > 0.022`, `15–22 ms` fades) and run tail-click verification.
- **Kokoro-82M Spanish (`ef_dora`, `em_alex`):**
  - Avoid starting a new sentence right after a period with an accented initial vowel (e.g., `". Únicamente..."` clipped to `"te"`) or ultra-short two-word fragments (`". Menos ruido"` clipped `"Menos"`). Fold into a natural clause (`", porque solo pasan..."`, `"Así tienes menos ruido..."`).
  - Use explicit Spanish phonetic hints for English brand/tech names (`IDUPI -> I dúpi`, `Windows -> Uíndous`, `Qwen -> Cuén`, `Gemma -> Géma`, `Xiaomi -> Shiaómi`).
- **Whisper semantic check:** Inspect `audit/audio-qa.json` transcripts manually for polarity flips (`sin` vs `para`), dropped restrictors (`solo`), and duplicated tail words before running visual audit.

## 4. Remotion & Windows Execution Notes

- Export `NODE_PATH=~/.idu/tools/remotion/node_modules` and pin `chrome-headless-shell.exe` in `remotion.config.ts` for offline determinism.
- Remotion's bundled `ffmpeg.exe` can fail with `write EPIPE` inside restrictive Windows sandboxes; run full delivery renders with elevated execution when blocked.
- Windows Defender can briefly lock `.remotion-in-progress` during `rename` after `Encoded N/N`; verify `nb_frames` and duration with `ffprobe` before muxing or retrying.
- Always run `idu-pi video validate --project <dir> --video <mp4>` and confirm `tramo congelado max < 8.0 s` and `0 px` alignment shift on every scene.

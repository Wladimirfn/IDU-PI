# YouTube Thumbnail — CTR Formulas, Styles, Safe Zones & Pitfalls

Distilled and adapted for local/hybrid agent workflows from four open-source references:
- `novoads/agent-skills` (`generate-youtube-thumbnail`: 5 CTR formulas, 5-photo likeness rule, expression ranking)
- `charlie947/social-media-skills` (`youtube-thumbnail`: 3–5 word discipline, 320px feed check, 2-color rule)
- `hassancs91/claude-youtube-editor` (`thumbnail`: honesty guardrail, loud-vs-calm rule, minimal-text calibration, A/B/C letter bets + `_ABC-set.jpg`)
- `yoanbernabeu/NanoThumbnail` (14 visual presets, 168×94 glance check, safe zones, edit-not-reroll iteration, optional `nanothumbnail-mcp` studio)

## 1. Proven CTR Formulas (Pick 3 Different Bets for A/B/C)

| Formula | Core Layout | Best Video Framing |
| --- | --- | --- |
| **F1 · Reaction + Hero Object** | Face/character on one third (`35–50%` frame) with sharp clear emotion; one huge hero object/proof on the opposite side; 1–3 word hook top-left | Reveals, demos, "how X actually works" |
| **F2 · Split / Versus / Before-After** | High-contrast vertical or diagonal split (e.g., muted/broken vs vivid/working, cloud vs local) with crisp central divider or arrow; 2–3 word hook | Comparisons, anti-cloud theses, transformations |
| **F3 · Code / Terminal / Real Proof** | Bold real terminal/code/dashboard artifact taking 55–65% of frame with one glowing highlight + cast/creator reacting at edge; short power hook top | Engineering deep-dives, open-source builds |
| **F4 · Cast Debate / Podcast Tension** | 2–3 distinct characters facing a central question/object (e.g., fractured chip, bold `?`, crossed cloud); high-contrast editorial background | Multi-voice explainers, philosophical dilemmas |
| **F5 · Minimal Bold Poster** | Single saturated ground, one unmistakable iconic symbol (fractured motherboard, padlock tunnel) + giant condensed 2-word hook; huge negative space | Essay/thesis videos, strong open questions |

## 2. Style Presets & Loud-vs-Calm Calibration

- **Never flatten thumbnails to match soft slide decks.** Even for a warm light-editorial video (`#F7F6F2`), thumbnails need deeper contrast anchors (ink `#0F172A`, vivid cobalt `#2563EB`, electric emerald `#059669`, signal crimson `#DC2626`, or warm amber `#F59E0B`), bold typography (`96–160 px` at `1280×720`), and tight framing.
- **Minimal text wins:** Real creator A/B calibration (`hassancs91`, 2026) showed `single-hook` (1 giant phrase) or `tiered-headline` (short setup line + huge power line) significantly outperforms stacked stickers + checkstrips.
- **Complement, never echo, the title:** If the YouTube title says *"IDUPI por dentro: redes de malla, IA sin internet..."*, the thumbnail should say **"CERO NUBE"** or **"¿Y SI MUERE?"**, NOT repeat "IDUPI por dentro".

## 3. Safe Zones (`1280 × 720` Coordinates)

| Overlay | Pixel Region to Keep Clear | Why |
| --- | --- | --- |
| **Duration badge (`11:13`)** | `x: 1030..1265, y: 615..705` | YouTube always stamps duration pill bottom-right |
| **Watch progress bar** | `x: 0..1280, y: 702..720` | Red bar on watched/resumed cards |
| **Hover icons (Desktop)** | `x: 1170..1268, y: 14..135` | Watch Later / Add to Queue buttons on hover |
| **Mobile corner rounding** | `24 px` outer margin all 4 edges | Prevents text touching rounded card corners |

## 4. Photorealistic AI Prompting & Failure-Mode Fixes

Use only when rendering with `image-generator` / Nano Banana / `nanothumbnail-mcp`:

| Symptom | Fix |
| --- | --- |
| Generic/drifted creator face | Provide **5+ multi-angle face refs** (`front`, `3/4`, `close-up`, `smile`, `neutral`) + explicit feature lock paragraph naming hair, glasses, beard, skin tone, age |
| Extra fingers / weird hands | Specify `"NO HANDS VISIBLE — tight head-and-shoulders crop"` unless a gesture has an essential job |
| Garbled Spanish text / accents (`¿`, `ñ`, `ó`) | Switch to **Hybrid**: generate clean visual with negative space, then composite razor-sharp typography in Remotion/Playwright |
| Random Apple/MacBook logo on laptop | Always specify `"generic slim laptop, plain dark matte bezel, no logos or lettering"` |
| Flat/pasted look on light background | Add directional drop shadow, subtle rim separation, and crisp edge contrast; verify at `168×94 px` |
| Busy cluttered frame | Cut to max 3 visual elements total (text + 1 hero + cast/face) |

## 5. Ranked Expressions (Highest-to-Lowest Typical CTR)

1. **Wide excited open-mouth smile** — reveals, "look what this does"
2. **Shocked / raised-eyebrow disbelief** — dilemmas, curiosity gaps
3. **Confident knowing smirk** — engineering secrets, open-source counter-narrative
4. **Focused direct eye contact** — technical authority, serious thesis
5. **Curious skeptical brow** — relatable viewer doubts (great paired with an expert's calm look)

## 6. Optional Local MCP Studio (`NanoThumbnail`)

If the creator wants interactive browser brush-mask editing with their own Gemini / OpenRouter / Replicate API key, `yoanbernabeu/NanoThumbnail` provides a local-first PWA + MCP bridge (`npx -y nanothumbnail-mcp`). Never require it when code-rendered or built-in `image-generator` paths already fulfill the brief.

---
name: voice-narration
description: Generate Spanish narration audio from a script using the local voicebox server (Kokoro / Chatterbox). Use when a presentation, video, or demo needs voiceover tracks — one WAV per scene, timed for a HyperFrames composition.
---

# Voice narration (voicebox)

Turns a written script into narration WAVs, locally, without cloud APIs.

## Prerequisites

The backend must be listening on `127.0.0.1:17493`. Start it from the voicebox
checkout (see the `voice-narration` setup notes, or run `arrancar-backend.bat`
if you already have one):

```bash
python -m backend.main --port 17493 --data-dir "$VOICEBOX_DATA"
```

Health check: `GET http://127.0.0.1:17493/health` → `{"status":"healthy", ...}`

If it answers `model_loaded: false`, that is normal: models load on first generation.

Path conventions used in this skill. Set them in your environment; never hardcode
one person's absolute path into a committed file:

| Variable | Points to |
| -------- | --------- |
| `$IDU_VOICE` | the folder with the script helper `generar_guion.py` (not shipped in this repo) |
| `$VOICEBOX_DATA` | the voicebox data dir passed as `--data-dir` |

If a variable is unset, stop and ask for the path instead of guessing one.

## Voices available in Spanish

| voice_id   | Name  | Gender |
| ---------- | ----- | ------ |
| `em_alex`  | Alex  | male   |
| `ef_dora`  | Dora  | female |
| `em_santa` | Santa | male   |

`GET /profiles/presets/kokoro` lists all 50 presets across 8 languages.

**Engine ↔ profile type is a hard constraint:**

| Profile `voice_type` | Allowed `engine` | Precondition before `/generate` |
| -------------------- | ---------------- | ------------------------------- |
| `preset`             | `kokoro` only    | `preset_voice_id` set           |
| `cloned`             | `chatterbox`     | at least one sample uploaded    |

Chatterbox supports 23 languages, including `es`.

## Workflow

### 1. Ensure a profile exists

```bash
curl -X POST http://127.0.0.1:17493/profiles \
  -H "Content-Type: application/json" \
  -d '{"name":"Narrador ES","language":"es","voice_type":"preset","preset_engine":"kokoro","preset_voice_id":"em_alex","default_engine":"kokoro"}'
```

Save the returned `id`. `GET /profiles` lists existing ones — reuse instead of duplicating.

#### 1b. Chatterbox requires a cloned profile

- Never send `"engine":"chatterbox"` with a preset profile. It is rejected with
  `only supports engine 'kokoro'`.
- Create a separate profile with `"voice_type":"cloned"`.
- Upload a reference sample before the first generation:
  `POST /profiles/{id}/samples`.
- Do not call `/generate` until the upload has succeeded. A cloned profile
  without samples fails with `No samples found`.
- If you cannot upload a sample, call the model directly from Python. Do not
  retry `/generate` on a profile that has no samples.

### 2. Generate one clip per scene (sentence-chunked + phonetic + STT validated)

Long multi-sentence paragraphs (>15 s) frequently cause Chatterbox to invent trailing gibberish loops, and uppercase acronyms (`JSON`) or English slugs (`GLM`, `gpt-oss`, `OpenAI`, `Claude`) break Spanish G2P pronunciation.

Use [`tts_es.py`](tts_es.py) when synthesizing in Python/Voicebox:
- `prepare_spanish_tts_text(text, glossary)` rewrites technical acronyms and model names into speakable Spanish phonetics (`JSON` → `jota son`, `GLM` → `ge ele eme`, `Claude` → `Clod`) without changing `guion.md`.
- `split_sentences_for_tts(text, max_words=22)` splits long narration into short sentence chunks.
- `synthesize_validated_clip(...)` synthesizes chunk by chunk, validates every take immediately against [`voz_validator.py`](voz_validator.py) (acoustic tail anomaly + local Whisper `openai/whisper-base`), and retries failed takes automatically before assembling the scene WAV.

Or generate via Voicebox HTTP directly for short chunks:

```bash
curl -X POST http://127.0.0.1:17493/generate \
  -H "Content-Type: application/json" \
  -d '{"profile_id":"<id>","text":"...","language":"es","engine":"chatterbox"}'
```

Returns immediately with a generation `id` and `status: "generating"`.

### 3. Poll until done

```bash
curl http://127.0.0.1:17493/generate/<generation_id>/status
```

Responses are SSE-shaped: read the line starting with `data: ` and parse it.
`status` goes `generating` → `completed` (or `failed` with an `error`).
A short sentence takes 5-45 s on CPU, ~10 s per scene on a GPU.

### 4. Collect the file

The WAV lands at `$VOICEBOX_DATA/generations/<generation_id>.wav` (the `--data-dir` you
started the backend with).
Copy it next to the video project, one file per scene.

### 5. Clean tail clicks (only this method)

Clips may end with a noise tail and a closing click. Naive trimming deletes
real speech — one attempt cost **2.38 s of voice across 12 of 13 clips**.

1. **Back up first.** Copy every WAV to a `voice-*-prefade/` sibling folder.
   No backup, no processing.
2. **Detect by temporal signature, never by voicing.** Measure the RMS
   envelope in **10 ms frames**. A frame is a click only if both hold:
   - it rises and falls within **< 40 ms**, and
   - its peak RMS is **≥ 5×** the median RMS of neighbouring frames,
     excluding a **±2 frame** band around the peak itself.
3. **Silence from click onset to EOF** with a **30 ms fade**. Touch nothing
   before that point.
4. **Never change the file duration.** Frame count after processing must equal
   the frame count before.

Periodicity is not a valid criterion. A real click measured RMS **0.31** in the
last 20 ms with periodicity **~0.37** — high enough to look like speech, which
is why a periodicity threshold deleted real voice.

## Validation gate (before mixing & delivery)

Do not hand-check. Run the gate (directly or via `idu-pi video validate-audio`):

`validar_video_audio.py` and `voz_validator.py` ship next to this SKILL.md (requires `numpy`, plus local `transformers`/`torch`/`librosa` or `IDU_STT_PYTHON` / running Voicebox for Whisper STT). From the repo root:

```bash
idu-pi video validate-audio --project "/path/to/video-project"
# or directly in Python:
python skills-bundle/voice-narration/validar_video_audio.py --proyecto "/path/to/video-project"
```

Exit code 1 means **do not render** (`idu-pi video render` enforces this audio gate automatically whenever `<audio>` clips exist, unless `--skip-audio-gate` is passed). It reads the project's `index.html`: each
narration clip as a tag with `id="voN"`, `src`, `data-start` and `data-duration`
(in any order, among any other attributes, as HyperFrames writes them) and the
music as `id="bgm"` with the same three attributes. It checks, per clip: declared vs real duration, overlap with the next
clip, closing clicks (temporal signature, not voicing), post-pause trailing hallucination/noise islands (`tail_gap_burst`), tail audibility, and offline Whisper STT parity (`openai/whisper-base`) against `guion.md`, writing `audit/audio-qa.json`. It
also verifies the music lasts its `data-duration` and that a `partitura.json`
beside it proves the AI composed it. It also checks the `bgm` gain against the
measured default (error above `0.20`, warning above `0.14`) and warns when the
score writes drums or percussion under the voice. Its tests:
`cd skills-bundle/voice-narration && python -m unittest test_validar_video_audio test_tts_cleanup`.

Every clip must pass every check:

| Check              | Pass criterion                                                          | Checked by |
| ------------------ | ----------------------------------------------------------------------- | ---------- |
| Duration preserved | `frames(processed) == frames(.orig.wav)`                                | the cleaning step, against its backup |
| Speech preserved   | samples before click onset are identical to the backup                  | the cleaning step, against its backup |
| Tail clean         | 0 clicks (<40 ms ≥5× neighbours) AND 0 post-pause tail hallucination bursts (`tail_gap_burst`) | the gate (error) |
| No invented hiss   | ≤150 ms of >3.8 kHz energy after the last word (`tail_hiss`)            | the gate (error) |
| Tail RMS           | last 20 ms silent (never mask >1 s noise tails behind a 30 ms fade)     | the gate (warning + pre-fade check) |
| Transcript parity  | 0 hallucinated tail words vs `guion.md`, critical technical anchors preserved, WER below threshold (writes `audit/audio-qa.json`) | the gate via `voz_validator.py` |
| Declared ≤ real    | `data-duration ≤ frames / sample_rate` of the final file                | the gate (error) |
| No overlap         | `data-start + real duration < next clip's data-start`                   | the gate (error) |

Measure the real duration from the final file, never from the script or from
the generation response. A long-form script with no overlap check is how a
video ends up with two voices talking at once.

## Chatterbox hiss tails (known defect)

Chatterbox multilingual (`chatterbox-tts` 0.1.7, the latest on PyPI) often
invents a 4-6 kHz hiss after the last word of a sentence: up to ~2 s, nearly as
loud as speech. Measured on one project: 3 of 8 phrases, tails of 1.3-1.9 s.

Nothing energy-based catches it. `trim_trailing_silence`, `top_db` trims and
noise gates keep it because it is almost as loud as the voice; Whisper still
hears the right words, so STT parity passes; and single-pass `loudnorm` lifts
the pause floor ~15 dB and makes it worse.

The fix cuts by **words**, not by loudness (`tts_cleanup.py`):

1. `synthesize_validated_clip` force-aligns every take against the text it was
   asked to read (torchaudio `MMS_FA`, ~20 ms, a star token at each edge and
   between sentences to absorb invented audio). Audio outside
   [word start - 40 ms, word end + 70 ms] fades to silence over 15 ms and the
   clip is trimmed to its first and last word. The voice is never filtered.
   Each chunk report records the result under `word_cleanup`.
2. Finish the assembled narration with `tts_cleanup.gate_downward` (40 dB range,
   threshold = speech p95 - 30 dB), then a measured static gain to -16 LUFS and a
   peak limiter. No dynamic loudness normalisation.

The gate's `tail_hiss` check (`voz_validator.find_tail_hiss`) blocks any clip
that still has more than 150 ms of hiss after its last word, so a render is
refused even when the cleanup did not run.

The aligner needs `torch` and `torchaudio` in the Python that runs the
synthesis. The MMS_FA model (~1.2 GB) downloads on first use into `$TORCH_HOME`
(default `~/.cache/torch`); point it at a disk with room before the first run.
Without torchaudio the cleanup reports `unavailable` and the gate still blocks
hissy takes. A custom aligner can be passed as `align_fn(wave, sr, text)`,
returning `[(start_s, end_s), ...]` per word.

## Timing rules for video

- Speech runs ~2.5-3 words/second in Spanish at speed 1.0.
- Give every clip **at least 1.2 s of air** before the next scene starts.
- Never let two narration clips overlap: compute `start + duration` per clip and
  assert it is `<` the next clip's start. This is the single most common defect.
- `data-duration` MUST be ≤ the real file duration (`frames / sample_rate`),
  measured after post-processing. A declared duration longer than the file
  desyncs the video.

## Anti-patterns

- Do **not** send `engine: chatterbox` with a preset profile.
  Symptom: `only supports engine 'kokoro'`.
- Do **not** generate with a cloned profile that has no samples.
  Symptom: `No samples found`.
- Do **not** trim endings by periodicity (`>= 0.50`) with a minimum region of
  150 ms. Symptom: up to **2.38 s of real speech deleted in 12 of 13 clips**.
- Do **not** change file duration while cleaning. Symptom: declared timings no
  longer match the audio and the video desyncs.
- Do **not** declare `data-duration` longer than the real file.
  Symptom: the video desyncs.
- Do **not** post-process without backups. Symptom: the loss cannot be undone.
  The 2.38 s regression was only recovered because a backup existed.
- Do **not** install `kokoro-onnx` and call it Kokoro. Voicebox uses the PyPI
  `kokoro` package; they are different and only the latter is used by the backend.
- Do **not** edit `transformers` to 5.x: Kokoro breaks with
  `module 'transformers.utils.hub' has no attribute '_is_offline_mode'`.
- Do **not** try the official MSI without an elevated shell: it fails with 1925 → 1603.

"""Cut TTS artefacts by words, not by loudness (#734).

Chatterbox multilingual often invents a 4-6 kHz hiss tail (up to ~2 s, around
-30 dBFS) after the last word of a sentence. It is nearly as loud as speech, so
energy trims, `top_db` and noise gates keep it, and Whisper still transcribes
the right words. The fix is to force-align each take against the exact text it
was asked to read and silence everything that is not one of those words.

- `mms_fa_word_spans`: word spans from torchaudio's MMS_FA aligner (~20 ms).
  A star token at each edge and between sentences absorbs invented audio.
  Needs `torch` + `torchaudio`; the model (~1.2 GB) downloads on first use into
  `$TORCH_HOME` (default `~/.cache/torch`).
- `mask_outside_words`: fades audio outside [word start - 40 ms, word end + 70 ms]
  to silence with 15 ms ramps and trims the clip to its first and last word.
  The voice itself is never filtered, so there is no FFT-denoise artefact.
- `gate_downward`: smooth downward gate for the assembled narration
  (40 dB range, threshold = speech p95 - 30 dB). Sample count is unchanged.

Finish the narration with a measured static gain to -16 LUFS and a peak
limiter, never with single-pass dynamic `loudnorm`: it lifts the pause floor
by ~15 dB and makes any remaining hiss louder.
"""
from __future__ import annotations

import importlib.util
import re
import unicodedata

import numpy as np

PRE, POST, RAMP = 0.04, 0.07, 0.015

_MMS: dict = {}


def mms_fa_available() -> bool:
    """True when torch and torchaudio can be imported for MMS_FA alignment."""
    return importlib.util.find_spec("torch") is not None and importlib.util.find_spec("torchaudio") is not None


def romanize(word: str) -> str:
    word = unicodedata.normalize("NFD", word.lower())
    word = "".join(c for c in word if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z']", "", word)


def mms_fa_word_spans(y: np.ndarray, sr: int, text: str) -> list[tuple[float, float]]:
    """(start_s, end_s) for each word of `text` in `y`, aligned with MMS_FA."""
    import torch
    import torchaudio
    from torchaudio.pipelines import MMS_FA

    if "model" not in _MMS:
        device = "cuda" if torch.cuda.is_available() else "cpu"
        _MMS["device"] = device
        _MMS["model"] = MMS_FA.get_model(with_star=True).to(device).eval()
        _MMS["tokenizer"] = MMS_FA.get_tokenizer()
        _MMS["aligner"] = MMS_FA.get_aligner()
    device = _MMS["device"]
    mono = y.mean(axis=1) if y.ndim > 1 else y
    x = torchaudio.functional.resample(torch.from_numpy(np.ascontiguousarray(mono, dtype=np.float32))[None], sr, MMS_FA.sample_rate).to(device)
    transcript = ["*"]
    for sentence in re.split(r"(?<=[.!?…])\s+", text.strip()):
        transcript += [w for w in (romanize(t) for t in sentence.split()) if w] + ["*"]
    if len(transcript) <= 1:
        return []
    with torch.inference_mode():
        emission, _ = _MMS["model"](x)
    spans = _MMS["aligner"](emission[0], _MMS["tokenizer"](transcript))
    ratio = x.size(1) / emission.size(1) / MMS_FA.sample_rate
    return [(sp[0].start * ratio, sp[-1].end * ratio) for token, sp in zip(transcript, spans) if token != "*"]


def mask_outside_words(
    y: np.ndarray,
    sr: int,
    words: list[tuple[float, float]],
    pre: float = PRE,
    post: float = POST,
    ramp: float = RAMP,
) -> tuple[np.ndarray, dict]:
    """Silence everything outside the word spans and trim to the first/last word.

    With no spans the clip is returned unchanged. Returns (clip, meta) where meta
    has `words`, `trimmed_s` (cut at the edges) and `silenced_s` (faded inside).
    """
    y = np.asarray(y, dtype=np.float32)
    if not words:
        return y, {"words": 0, "trimmed_s": 0.0, "silenced_s": 0.0}
    n = len(y)
    mask = np.zeros(n, dtype=np.float32)
    for ws, we in words:
        mask[max(0, int((ws - pre) * sr)):min(n, int((we + post) * sr))] = 1.0
    k = max(1, int(ramp * sr))
    smooth = np.clip(np.convolve(mask, np.ones(k) / k, mode="same"), 0.0, 1.0)
    shape = smooth[:, None] if y.ndim > 1 else smooth
    out = y * shape
    a0 = max(0, int((words[0][0] - pre) * sr))
    b0 = min(n, int((words[-1][1] + post + ramp) * sr))
    out = out[a0:b0].astype(np.float32)
    return out, {
        "words": len(words),
        "trimmed_s": round((n - (b0 - a0)) / sr, 3),
        "silenced_s": round(float((1.0 - mask[a0:b0]).sum() / sr), 3),
    }


def gate_downward(y: np.ndarray, sr: int, range_db: float = 40.0, below: float = 30.0) -> tuple[np.ndarray, float]:
    """Attenuate by `range_db` whatever sits `below` dB under the speech p95 level.

    10 ms RMS envelope; opens in ~4 ms, holds 60 ms, closes over ~90 ms so word
    tails and breaths fade instead of being chopped. Returns (clip, threshold_dbfs).
    """
    y = np.asarray(y, dtype=np.float32)
    mono = y.mean(axis=1) if y.ndim > 1 else y
    h = max(1, int(0.010 * sr))
    n = int(np.ceil(len(mono) / h))
    pad = np.pad(mono, (0, n * h - len(mono)))
    e = 20 * np.log10(np.sqrt((pad.reshape(n, h) ** 2).mean(1)) + 1e-9)
    thr = float(np.percentile(e, 95) - below)
    open_ = e > thr
    held = open_.copy()
    for k in range(1, 7):
        held[k:] |= open_[:-k]
    for k in range(1, 3):
        held[:-k] |= open_[k:]
    floor = 10 ** (-range_db / 20)
    target = np.where(held, 1.0, floor)
    g = np.empty(n)
    cur = floor
    a_open, a_close = 1 - np.exp(-1 / 0.4), 1 - np.exp(-1 / 9.0)
    for i in range(n):
        cur += (target[i] - cur) * (a_open if target[i] > cur else a_close)
        g[i] = cur
    gs = np.interp(np.arange(n * h), np.arange(n) * h + h / 2, g)[: len(mono)]
    shape = gs[:, None] if y.ndim > 1 else gs
    return (y * shape).astype(np.float32), thr

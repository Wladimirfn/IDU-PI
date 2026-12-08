"""Tests for the Chatterbox hiss-tail check and the word-aligned cleanup (#734).

Usage (requires numpy), from this folder:
    python -m unittest test_tts_cleanup
"""

import importlib.util
import sys
import unittest
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import voz_validator as vv  # noqa: E402
import tts_cleanup  # noqa: E402

SR = 24000


def voiced(seconds, amp=0.3, f0=180.0):
    """Speech-like signal: a harmonic stack under 1.5 kHz with a slow syllable envelope."""
    t = np.arange(int(seconds * SR)) / SR
    y = sum(np.sin(2 * np.pi * f0 * k * t) / k for k in range(1, 7))
    env = 0.6 + 0.4 * np.sin(2 * np.pi * 4.0 * t) ** 2
    return (amp * y / np.max(np.abs(y)) * env).astype(np.float32)


def hiss(seconds, amp=0.03, seed=7):
    """A 4-6 kHz noise band around -30 dBFS, like the invented Chatterbox tail."""
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    spec = np.fft.rfft(rng.standard_normal(n))
    freqs = np.fft.rfftfreq(n, 1 / SR)
    spec[(freqs < 4000) | (freqs > 6000)] = 0
    y = np.fft.irfft(spec, n)
    return (amp * y / np.sqrt(np.mean(y ** 2))).astype(np.float32)


def silence(seconds):
    return np.zeros(int(seconds * SR), dtype=np.float32)


REF = "Esto es una prueba corta."


class TailHissTest(unittest.TestCase):
    def test_clean_speech_has_no_hiss(self):
        clip = np.concatenate([silence(0.1), voiced(1.6), silence(0.3)])
        self.assertFalse(vv.find_tail_hiss(clip, SR)["has_hiss"])
        self.assertFalse(vv.find_tail_anomaly(clip, SR).get("tail_hiss"))

    def test_short_fricative_at_the_end_is_not_hiss(self):
        clip = np.concatenate([voiced(1.6), hiss(0.1, amp=0.05), silence(0.2)])
        self.assertFalse(vv.find_tail_hiss(clip, SR)["has_hiss"])

    def test_hiss_tail_fails_before_cleanup_and_passes_after(self):
        speech = voiced(1.6)
        clip = np.concatenate([silence(0.1), speech, hiss(1.2), silence(0.1)])

        found = vv.find_tail_hiss(clip, SR)
        self.assertTrue(found["has_hiss"])
        self.assertEqual(found["kind"], "tail_hiss")
        self.assertGreaterEqual(found["duration_ms"], 800)
        self.assertGreater(found["centroid_hz"], 3800)
        before = vv.evaluate_clip_speech(REF, REF, vv.find_tail_anomaly(clip, SR))
        self.assertEqual(before["verdict"], "block")
        self.assertTrue(any("hiss" in e for e in before["errors"]))

        cleaned, meta = tts_cleanup.mask_outside_words(clip, SR, [(0.1, 1.7)])
        self.assertFalse(vv.find_tail_hiss(cleaned, SR)["has_hiss"])
        after = vv.evaluate_clip_speech(REF, REF, vv.find_tail_anomaly(cleaned, SR))
        self.assertEqual(after["verdict"], "pass", after["errors"] + after["warnings"])
        self.assertGreater(meta["trimmed_s"], 1.0)

    def test_aligned_words_flag_hiss_in_a_pause(self):
        clip = np.concatenate([voiced(0.8), hiss(0.5), silence(0.1), voiced(0.8)])
        words = [(0.0, 0.8), (1.4, 2.2)]
        found = vv.find_tail_hiss(clip, SR, words=words)
        self.assertTrue(found["has_hiss"])
        self.assertEqual(found["kind"], "pause_hiss")
        self.assertFalse(vv.find_tail_hiss(clip, SR)["has_hiss"], "without alignment only the tail is checked")


class MaskOutsideWordsTest(unittest.TestCase):
    def test_keeps_the_words_untouched_and_trims_to_them(self):
        speech = voiced(1.0)
        clip = np.concatenate([hiss(0.4), speech, hiss(0.6)])
        out, meta = tts_cleanup.mask_outside_words(clip, SR, [(0.4, 1.4)])
        start = int((0.4 - tts_cleanup.PRE) * SR)
        # The trimmed clip starts PRE seconds before the first word; the word itself is bit-identical.
        word_in_out = out[int(tts_cleanup.PRE * SR) + int(tts_cleanup.RAMP * SR):int(tts_cleanup.PRE * SR) + int(0.9 * SR)]
        np.testing.assert_array_equal(word_in_out, clip[start + int(tts_cleanup.PRE * SR) + int(tts_cleanup.RAMP * SR):start + int(tts_cleanup.PRE * SR) + int(0.9 * SR)])
        self.assertLess(len(out), len(clip))
        self.assertEqual(meta["words"], 1)

    def test_no_words_leaves_the_clip_alone(self):
        clip = voiced(1.0)
        out, meta = tts_cleanup.mask_outside_words(clip, SR, [])
        np.testing.assert_array_equal(out, clip)
        self.assertEqual(meta["words"], 0)


class GateTest(unittest.TestCase):
    def test_gate_keeps_length_and_attenuates_the_floor(self):
        clip = np.concatenate([voiced(1.0), hiss(0.5, amp=0.002), voiced(1.0)])
        out, thr = tts_cleanup.gate_downward(clip, SR)
        self.assertEqual(len(out), len(clip))
        mid = slice(int(1.2 * SR), int(1.4 * SR))
        self.assertLess(np.sqrt(np.mean(out[mid] ** 2)), np.sqrt(np.mean(clip[mid] ** 2)) * 0.1)


class SynthesizeCleanupTest(unittest.TestCase):
    def test_synthesize_validated_clip_runs_word_cleanup_on_every_take(self):
        spec = importlib.util.spec_from_file_location("tts_es", HERE / "tts_es.py")
        tts_es = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tts_es)
        take = np.concatenate([silence(0.1), voiced(1.6), hiss(1.2), silence(0.1)])
        calls = []

        def align(y, sr, text):
            calls.append(text)
            return [(0.1, 1.7)]

        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "e01.wav"
            report = tts_es.synthesize_validated_clip(
                "e01", REF, out_wav, lambda text, attempt: (take, SR),
                require_stt=False, transcribe_fn=lambda p: REF, align_fn=align, max_retries=1,
            )
            self.assertTrue(report["passed"], report)
            self.assertEqual(len(calls), 1)
            self.assertEqual(report["chunks"][0]["word_cleanup"]["words"], 1)
            import soundfile as sf
            y, sr = sf.read(out_wav, dtype="float32")
            self.assertFalse(vv.find_tail_hiss(y, sr)["has_hiss"])


if __name__ == "__main__":
    unittest.main()

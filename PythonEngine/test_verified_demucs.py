import hashlib
import io
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from verified_demucs import CHECKPOINTS, Checkpoint, ModelVerificationError, copy_verified_checkpoint, get_model_from_args, load_track, save_pcm


class VerifiedCheckpointTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.file = Path(self.temp.name) / "fixture.th"
        self.data = b"synthetic checkpoint bytes"
        self.expected = Checkpoint(self.file.name, len(self.data), hashlib.sha256(self.data).hexdigest())

    def test_exact_bytes_are_copied_and_rewound(self):
        self.file.write_bytes(self.data)
        output = io.BytesIO()
        copy_verified_checkpoint(self.file, self.expected, output)
        self.assertEqual(output.tell(), 0)
        self.assertEqual(output.read(), self.data)

    def test_different_length_or_same_length_tampering_is_rejected(self):
        for invalid in (self.data[:-1], self.data + b"!", b"x" * len(self.data)):
            with self.subTest(length=len(invalid)):
                self.file.write_bytes(invalid)
                with self.assertRaises(ModelVerificationError):
                    copy_verified_checkpoint(self.file, self.expected, io.BytesIO())

    def test_missing_checkpoint_does_not_download(self):
        with self.assertRaises(ModelVerificationError):
            copy_verified_checkpoint(self.file, self.expected, io.BytesIO())

    def test_unapproved_models_and_repo_are_rejected_before_torch_import(self):
        for args in (
            SimpleNamespace(name="another", repo=None, sig=None),
            SimpleNamespace(name="htdemucs", repo=self.file.parent, sig=None),
            SimpleNamespace(name="htdemucs", repo=None, sig="arbitrary"),
        ):
            with self.subTest(args=args), self.assertRaises(ModelVerificationError):
                get_model_from_args(args)

    def test_tampered_cache_never_reaches_torch_load(self):
        cache_file = Path(self.temp.name) / CHECKPOINTS["htdemucs"].filename
        cache_file.write_bytes(self.data)
        args = SimpleNamespace(name="htdemucs", repo=None, sig=None)
        with patch.dict(os.environ, {"AMW_DEMUCS_MODEL_DIR": self.temp.name}), patch("torch.load") as loader:
            with self.assertRaises(ModelVerificationError):
                get_model_from_args(args)
            loader.assert_not_called()

    def test_existing_pcm_backend_preserves_shape_and_clipping(self):
        import soundfile
        import torch

        wav = torch.tensor([[0.5, 2.0, -0.5], [-2.0, 0.0, 0.25]], dtype=torch.float32)
        target = Path(self.temp.name) / "stereo.wav"
        save_pcm(wav, target, 44100)
        data, rate = soundfile.read(target, dtype="float32", always_2d=True)
        self.assertEqual(rate, 44100)
        self.assertEqual(data.shape, (3, 2))
        self.assertEqual(soundfile.info(target).subtype, "PCM_16")
        self.assertLess(float(abs(data).max()), 1)
        self.assertAlmostEqual(float(data[0, 0]), 0.5 / 2.02, places=4)

    def test_local_decode_fallback_does_not_require_torchcodec(self):
        import soundfile
        import numpy as np

        target = Path(self.temp.name) / "mono.wav"
        soundfile.write(target, np.zeros(441, dtype=np.float32), 44100)
        with patch("demucs.audio.AudioFile.read", side_effect=FileNotFoundError):
            data = load_track(target, audio_channels=2, samplerate=44100)
        self.assertEqual(tuple(data.shape), (2, 441))

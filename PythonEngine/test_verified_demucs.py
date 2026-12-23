import hashlib
import io
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from verified_demucs import CHECKPOINTS, Checkpoint, ModelVerificationError, copy_verified_checkpoint, get_model_from_args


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

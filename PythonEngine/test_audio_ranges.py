import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import main


class AudioRangeTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.original_upload_dir = main.UPLOAD_DIR
        self.original_out_dir = main.OUT_DIR
        main.UPLOAD_DIR = self.temp_dir.name
        main.OUT_DIR = str(Path(self.temp_dir.name) / "separated")
        Path(main.UPLOAD_DIR, "track.mp3").write_bytes(bytes(range(10)))
        self.client = TestClient(main.app)

    def tearDown(self):
        self.client.close()
        main.UPLOAD_DIR = self.original_upload_dir
        main.OUT_DIR = self.original_out_dir
        self.temp_dir.cleanup()

    def test_valid_range_returns_partial_content_and_requested_slice(self):
        response = self.client.get("/audio/track.mp3", headers={"Range": "bytes=2-5"})

        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.headers["content-range"], "bytes 2-5/10")
        self.assertEqual(response.headers["accept-ranges"], "bytes")
        self.assertEqual(response.headers["content-length"], "4")
        self.assertEqual(response.headers["content-type"], "audio/mpeg")
        self.assertEqual(response.content, bytes([2, 3, 4, 5]))

    def test_original_range_uses_source_type(self):
        for suffix, mime in (("WAV", "audio/wav"), ("m4a", "audio/mp4"), ("flac", "audio/flac")):
            with self.subTest(suffix=suffix):
                Path(main.UPLOAD_DIR, "track." + suffix).write_bytes(bytes(range(10)))
                response = self.client.get("/audio/track." + suffix, headers={"Range": "bytes=0-3"})
                self.assertEqual(response.status_code, 206)
                self.assertEqual(response.headers["content-type"], mime)
                self.assertEqual(response.content, bytes(range(4)))

    def test_non_audio_uploads_are_never_served(self):
        Path(main.UPLOAD_DIR, "config.json").write_text("{}")
        self.assertEqual(self.client.get("/audio/config.json").status_code, 404)

    def test_out_of_range_request_returns_416(self):
        response = self.client.get("/audio/track.mp3", headers={"Range": "bytes=10-"})

        self.assertEqual(response.status_code, 416)
        self.assertEqual(response.headers["content-range"], "bytes */10")

    def test_full_request_returns_all_bytes(self):
        response = self.client.get("/audio/track.mp3")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["accept-ranges"], "bytes")
        self.assertEqual(response.headers["content-length"], "10")
        self.assertEqual(response.headers["content-type"], "audio/mpeg")
        self.assertEqual(response.content, bytes(range(10)))

    def test_only_exact_generated_stems_support_ranges(self):
        folder = Path(main.OUT_DIR, "htdemucs", "fixture")
        folder.mkdir(parents=True)
        (folder / "vocals.mp3").write_bytes(bytes(range(10)))
        (folder / "analysis.json").write_text("{}")
        (folder / "piano.mp3").write_bytes(bytes(range(10)))
        part = self.client.get("/audio/htdemucs/fixture/vocals.mp3", headers={"Range":"bytes=2-5"})
        self.assertEqual(part.status_code, 206)
        self.assertEqual(part.content, bytes(range(2, 6)))
        head = self.client.head("/audio/htdemucs/fixture/vocals.mp3")
        self.assertEqual(head.status_code, 200)
        self.assertEqual(head.headers["content-length"], "10")
        self.assertEqual(head.content, b"")
        for name in ("analysis.json", "piano.mp3", "vocals.wav", "missing.mp3"):
            with self.subTest(name=name):
                self.assertEqual(self.client.get("/audio/htdemucs/fixture/" + name).status_code, 404)

    def test_rejects_unc_and_path_components_before_resolving(self):
        for folder in (r"\\untrusted.invalid\share", r"C:\temp", "../other", ".", "..", "foo.", "NUL", "fixture/extra"):
            with self.subTest(folder=folder), patch.object(Path, "resolve", side_effect=AssertionError("Filesystem was reached")):
                self.assertIsNone(main.resolve_stem_audio_path("htdemucs", folder, "vocals.mp3"))

    def test_six_stem_range(self):
        folder = Path(main.OUT_DIR, "htdemucs_6s", "fixture")
        folder.mkdir(parents=True)
        (folder / "guitar.mp3").write_bytes(bytes(range(10)))
        part = self.client.get("/audio/htdemucs_6s/fixture/guitar.mp3", headers={"Range":"bytes=0-2"})
        self.assertEqual(part.status_code, 206)
        self.assertEqual(part.content, bytes(range(3)))

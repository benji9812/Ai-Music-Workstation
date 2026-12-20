import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import main


class DemucsRunnerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.out = self.root / "separated"
        self.audio = self.root / "test input.wav"
        self.audio.touch()
        self.enterContext(patch.object(main, "OUT_DIR", str(self.out)))
        self.enterContext(patch.object(main, "UPLOAD_DIR", str(self.root / "uploads")))
        self.enterContext(patch.dict(os.environ))
        for name in ("AMW_DEMUCS_DEVICE", "AMW_DEMUCS_SEGMENT", "AMW_DEMUCS_SHIFTS"):
            os.environ.pop(name, None)
        self.resample = self.enterContext(
            patch.object(main, "resample_mp3_to_target_sr")
        )

    def fake_demucs(self, cmd, **kwargs):
        self.assertEqual(kwargs["timeout"], main.DEMUCS_TIMEOUT_SECONDS)
        for key in ("stdin", "stdout", "stderr"):
            self.assertEqual(kwargs[key], subprocess.DEVNULL)
        self.assertEqual(cmd[-2:], ["--", str(self.audio)])
        folder = Path(
            cmd[cmd.index("-o") + 1], cmd[cmd.index("-n") + 1], self.audio.stem
        )
        self.assertEqual(folder.parent.parent.parent, self.out.parent)
        folder.mkdir(parents=True)
        for stem in main.DEMUCS_ALL_STEMS:
            (folder / f"{stem}.mp3").write_bytes(stem.encode())
        self.last_command = cmd
        return subprocess.CompletedProcess(cmd, 0)

    def test_explicit_core_selection_uses_four_stem_model_and_preserves_old_files(self):
        existing = self.out / "htdemucs" / self.audio.stem
        existing.mkdir(parents=True)
        (existing / "bass.mp3").write_bytes(b"old bass")
        (existing / "analysis.json").write_text("{}", encoding="utf-8")
        with patch.object(main.subprocess, "run", side_effect=self.fake_demucs):
            result = main.run_demucs(str(self.audio), ["drums", "vocals", "vocals"])

        self.assertEqual(list(result), ["drums", "vocals"])
        self.assertEqual(Path(result["drums"]).read_bytes(), b"drums")
        self.assertEqual((existing / "bass.mp3").read_bytes(), b"old bass")
        self.assertTrue((existing / "analysis.json").is_file())
        self.assertFalse((existing / "other.mp3").exists())
        self.assertEqual(
            main.stem_audio_url(result["vocals"]),
            "/audio/htdemucs/test input/vocals.mp3",
        )
        self.assertEqual(self.resample.call_count, 2)
        self.assertNotIn("--device", self.last_command)
        self.assertNotIn("--segment", self.last_command)
        self.assertNotIn("--shifts", self.last_command)
        self.assertEqual(list(self.root.glob("amw-demucs-*")), [])

    def test_piano_or_guitar_uses_six_stem_model(self):
        with patch.object(main.subprocess, "run", side_effect=self.fake_demucs):
            result = main.run_demucs(str(self.audio), ["piano", "guitar"])
        self.assertEqual(list(result), ["piano", "guitar"])
        self.assertEqual(Path(result["piano"]).parent.parent.name, "htdemucs_6s")

    def test_legacy_call_still_publishes_all_six(self):
        with patch.object(main.subprocess, "run", side_effect=self.fake_demucs):
            result = main.run_demucs(str(self.audio))
        self.assertEqual(tuple(result), main.DEMUCS_ALL_STEMS)
        self.assertIn("htdemucs_6s", self.last_command)
        self.assertEqual(self.resample.call_count, 6)

    def test_opt_in_settings_and_invalid_stem_rejected_before_runner(self):
        with patch.dict(
            os.environ,
            {
                "AMW_DEMUCS_DEVICE": "cuda",
                "AMW_DEMUCS_SEGMENT": "3",
                "AMW_DEMUCS_SHIFTS": "0",
            },
        ):
            with patch.object(
                main.subprocess, "run", side_effect=self.fake_demucs
            ) as proc:
                main.run_demucs(str(self.audio), ["bass"])
                self.assertEqual(
                    self.last_command[-8:-2],
                    ["--device", "cuda", "--segment", "3", "--shifts", "0"],
                )
                with self.assertRaisesRegex(ValueError, "Unsupported stem"):
                    main.run_demucs(str(self.audio), ["unknown"])
                self.assertEqual(proc.call_count, 1)

    def test_invalid_opt_in_values_never_launch_demucs(self):
        cases = [
            ("AMW_DEMUCS_DEVICE", "cuda:12"),
            ("AMW_DEMUCS_SEGMENT", "2.5"),
            ("AMW_DEMUCS_SEGMENT", "8"),
            ("AMW_DEMUCS_SHIFTS", "-1"),
        ]
        for option, value in cases:
            with self.subTest(option=option, value=value):
                with (
                    patch.dict(os.environ, {option: value}),
                    patch.object(main.subprocess, "run") as proc,
                ):
                    with self.assertRaisesRegex(ValueError, option):
                        main.run_demucs(str(self.audio))
                    proc.assert_not_called()

    def test_child_time_limit_covers_output_and_keeps_staging_private(self):
        run_proc = subprocess.run

        def run_hanging_child(_cmd, **kwargs):
            return run_proc(
                [
                    sys.executable,
                    "-c",
                    "import time; print('x' * 2000000); time.sleep(20)",
                ],
                **kwargs,
            )

        with patch.object(main, "DEMUCS_TIMEOUT_SECONDS", 0.3):
            with patch.object(main.subprocess, "run", side_effect=run_hanging_child):
                started = time.monotonic()
                with self.assertRaisesRegex(RuntimeError, "timed out"):
                    main.run_demucs(str(self.audio), ["drums"])
                self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(list(self.out.iterdir()), [])
        self.assertEqual(list(self.root.glob("amw-demucs-*")), [])
        self.assertFalse(main.DEMUCS_LOCK.locked())

    def test_busy_runner_does_not_start_second_child(self):
        with main.DEMUCS_LOCK:
            with patch.object(main, "DEMUCS_TIMEOUT_SECONDS", 0.01):
                with patch.object(main.subprocess, "run") as proc:
                    with self.assertRaisesRegex(RuntimeError, "busy"):
                        main.run_demucs(str(self.audio), ["vocals"])
                    proc.assert_not_called()

    def test_incomplete_child_output_keeps_existing_files(self):
        existing = self.out / "htdemucs" / self.audio.stem
        existing.mkdir(parents=True)
        (existing / "bass.mp3").write_bytes(b"old bass")

        def incomplete_demucs(cmd, **kwargs):
            result = self.fake_demucs(cmd, **kwargs)
            staged = Path(cmd[cmd.index("-o") + 1], "htdemucs", self.audio.stem)
            (staged / "drums.mp3").unlink()
            return result

        with patch.object(main.subprocess, "run", side_effect=incomplete_demucs):
            with self.assertRaisesRegex(RuntimeError, "all requested stems"):
                main.run_demucs(str(self.audio), ["bass", "drums"])
        self.assertEqual((existing / "bass.mp3").read_bytes(), b"old bass")
        self.resample.assert_not_called()

    def test_rescan_lists_both_models_without_duplicate_legacy_project(self):
        for model, folder_name, stems in (
            ("htdemucs", "new", main.DEMUCS_CORE_STEMS),
            ("htdemucs", "shared", main.DEMUCS_CORE_STEMS),
            ("htdemucs_6s", "shared", main.DEMUCS_ALL_STEMS),
            ("htdemucs", "partial", ["piano"]),
        ):
            folder = self.out / model / folder_name
            folder.mkdir(parents=True)
            for stem in stems:
                (folder / f"{stem}.mp3").write_bytes(b"test")

        client = TestClient(main.app)
        self.addCleanup(client.close)
        response = client.get("/rescan-stems")

        self.assertEqual(response.status_code, 200)
        found = {
            row["folder_name"]: Path(row["stems_path"]).parent.name
            for row in response.json()["stems"]
        }
        self.assertEqual(found, {"shared": "htdemucs_6s", "new": "htdemucs"})

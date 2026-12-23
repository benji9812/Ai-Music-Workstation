import io
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

import main


class QuickAnalysisTests(unittest.TestCase):
    def test_duration_is_media_length_even_with_short_analysis_window(self):
        audio = io.BytesIO()
        sf.write(audio, np.zeros(48000), 16000, format="WAV")
        with (
            tempfile.TemporaryDirectory() as local,
            patch.object(main, "UPLOAD_DIR", local),
            patch.object(main, "OUT_DIR", local),
            patch.object(main, "AUDIO_ANALYZE_DURATION", 1),
            patch.object(main, "detect_bpm_robust", return_value=120),
            patch.object(main, "detect_time_signature", return_value=4),
            patch.object(main, "detect_key", return_value="C major"),
            patch.object(main, "get_chords", return_value=[]),
            TestClient(main.app) as client,
        ):
            response = client.post(
                "/analyze-quick",
                files={"file": ("demo.wav", audio.getvalue(), "audio/wav")},
            )

        self.assertEqual(response.status_code, 200)
        result = response.json()
        self.assertEqual(result["duration_seconds"], 3.0)
        self.assertIn("analysis_time_seconds", result)

    def test_shares_same_chroma_between_key_and_chords(self):
        audio = io.BytesIO()
        sf.write(audio, np.zeros(48000), 16000, format="WAV")
        with (
            tempfile.TemporaryDirectory() as local,
            patch.object(main, "UPLOAD_DIR", local),
            patch.object(main, "OUT_DIR", local),
            patch.object(main, "ESSENTIA_AVAILABLE", False),
            patch.object(main, "detect_bpm_robust", return_value=120),
            patch.object(main, "detect_time_signature", return_value=4),
            patch.object(
                main,
                "compute_librosa_chroma",
                return_value=np.arange(36).reshape(12, 3),
            ) as chroma,
            patch.object(main, "log_step") as log,
            TestClient(main.app) as client,
        ):
            response = client.post(
                "/analyze-quick",
                files={"file": ("PRIVATE-TITLE.wav", audio.getvalue(), "audio/wav")},
                headers={"X-Correlation-ID": "b" * 32},
            )

        self.assertEqual(response.status_code, 200)
        chroma.assert_called_once()
        self.assertNotIn("PRIVATE-TITLE", response.json()["original_path"])
        self.assertIn("correlation_id=" + "b" * 32, log.call_args.args[0])
        self.assertNotIn("PRIVATE-TITLE", log.call_args.args[0])

    def test_unknown_bpm_is_not_a_loop_or_fake_time_signature(self):
        samples = np.zeros(16000)
        with patch.object(main.librosa.beat, "beat_track", return_value=(0.0, [])):
            self.assertIsNone(main.detect_bpm_robust(samples, 16000))
        self.assertIsNone(main.detect_time_signature(samples, 16000, None))

    def test_selective_analysis_never_calls_unrequested_models(self):
        audio = io.BytesIO()
        sf.write(audio, np.zeros(48000), 16000, format="WAV")
        with (
            tempfile.TemporaryDirectory() as local,
            patch.object(main, "UPLOAD_DIR", local),
            patch.object(main, "detect_bpm_robust", return_value=None) as bpm,
            patch.object(main, "detect_key") as key,
            patch.object(main, "get_chords") as chords,
            patch.object(main, "run_demucs") as demucs,
            TestClient(main.app) as client,
        ):
            for tempo in (False, True):
                response = client.post(
                    "/analyze-quick",
                    data={"tempo": str(tempo), "tonality": "false", "harmony": "false"},
                    files={"file": ("demo.wav", audio.getvalue(), "audio/wav")},
                )
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["analysis_status"], {
                    "bpm": "unavailable" if tempo else "skipped",
                    "key": "skipped", "chords": "skipped",
                })
            bpm.assert_called_once()
            key.assert_not_called()
            chords.assert_not_called()
            demucs.assert_not_called()

    def test_failed_time_signature_is_unknown(self):
        with patch.object(main.librosa.onset, "onset_strength", side_effect=ValueError):
            self.assertIsNone(main.detect_time_signature(np.zeros(50), 22050, 100))

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import main


class ImportPolicyTests(unittest.TestCase):
    def test_legacy_links_never_download_or_enqueue(self):
        with (
            patch.object(main, "jobs", {}),
            patch.object(main.subprocess, "run") as process,
            patch.object(main, "run_demucs") as demucs,
            TestClient(main.app) as client,
        ):
            for path in ("/import-url", "/import-url-async", "/start-analyze-quick-job"):
                for url in (
                    "https://open.spotify.com/track/1o4Pf2GIMDCD7ifIM2yI77",
                    "https://open.spotify.com/track/1ku1Igf3nHvGkYmROV0rfH",
                    "http://127.0.0.1/private",
                ):
                    with self.subTest(path=path, url=url):
                        response = client.post(path, json={"url": url})
                        self.assertEqual(response.status_code, 422)
                        self.assertEqual(response.json(), {"detail": "exact_version_unverified"})
            self.assertEqual(main.jobs, {})
            process.assert_not_called()
            demucs.assert_not_called()

    def test_unsafe_references_and_disabled_providers_never_enqueue(self):
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(main, "jobs", {}),
            patch.object(main, "UPLOAD_DIR", folder),
            patch.object(main, "ALLIN1_AVAILABLE", False),
            patch.dict(main.os.environ, {"AMW_ENABLE_GOOGLE": "0", "AMW_ENABLE_GROQ": "0"}),
            patch.object(main, "get_gemini_client") as gemini,
            patch.object(main, "get_groq_client") as groq,
            TestClient(main.app) as client,
        ):
            track = Path(folder, "sample.wav")
            track.touch()
            for route in ("/structure", "/start-structure-job", "/start-lyrics-job"):
                for ref, status in [(str(track), 404), ("../sample.wav", 404), (track.name, 503)]:
                    payload = {"file_path": ref, "title": "test", "artist": "test", "duration": 30}
                    response = client.post(route, json=payload)
                    self.assertEqual(response.status_code, status)
                    self.assertNotIn("sections", response.json())
            self.assertEqual(main.jobs, {})
            gemini.assert_not_called()
            groq.assert_not_called()
            self.assertEqual(client.get("/audio/..%5Csample.wav").status_code, 404)
            self.assertEqual(client.get("/analysis-data/htdemucs/..%5Cprivate").status_code, 404)

import unittest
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

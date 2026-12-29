"""Run the Preview acceptance driver using only local HTTP test doubles."""

import hashlib
import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import httpx
import e2e_split as smoke


JOB = "11111111-1111-1111-1111-111111111111"
CHILD = "22222222-2222-2222-2222-222222222222"
LEASE = "33333333-3333-3333-3333-333333333333"
ORIGINAL = bytes(range(256)) * 16


def grant(name):
    key = JOB + "/input.wav" if name == "original" else CHILD + "/" + LEASE + "/" + name + ".mp3"
    return smoke.API + smoke.BUCKET_PATH + key + "?token=local.test"


class PreviewDriverTests(unittest.TestCase):
    def setUp(self):
        self.selected = []
        self.saved = set()
        self.new_jobs = 0
        self.leak = False
        self.pending_original = False
        self.early_observed = False
        self.env = {
            "AIMW_WORKSPACE_TEST_WEB": "https://ai-music-workstation-preview-probe-local-aimusicworkstation.vercel.app",
            "AIMW_WORKSPACE_PUBLISHABLE": "sb_publishable_fixture",
            "AIMW_WORKSPACE_TEST_ACCOUNTS": json.dumps([
                {"email": "aimw-preview-a@example.com", "password": "inert-a"},
                {"email": "aimw-preview-b@example.com", "password": "inert-b"},
            ]),
        }

    def handler(self, request):
        self.assertEqual(request.url.host, "oogttovmbltsdoysfqun.supabase.co")
        path = request.url.path
        body = json.loads(request.content) if request.content else {}
        other = request.headers.get("authorization") == "Bearer fixture-b"
        if path == "/auth/v1/token":
            suffix = "a" if body["email"] == "aimw-preview-a@example.com" else "b"
            return httpx.Response(200, json={"user": {"id": suffix}, "access_token": "fixture-" + suffix})
        if path.endswith("/catalog-import"):
            if request.headers["origin"] != self.env["AIMW_WORKSPACE_TEST_WEB"]:
                return httpx.Response(403)
            if body["url"] != smoke.SAMPLE:
                return httpx.Response(422, json={"error": "exact_version_unverified"})
            return httpx.Response(200, json={"jobId": JOB})
        if path.endswith("/split-status"):
            if other:
                return httpx.Response(404)
            if self.pending_original and not self.early_observed:
                self.early_observed = True
                return httpx.Response(200, json={"status": "running", "analysis": None,
                    "originalUrl": grant("original"), "selected": [], "stems": {}, "selectionStatus": None})
            return httpx.Response(200, json={"status": "succeeded", "analysis": {"durationSeconds": 36.5},
                "originalUrl": grant("original"), "selected": self.selected,
                "stems": {name: grant(name) for name in self.selected},
                "selectionStatus": "succeeded" if self.saved else None})
        if path.endswith("/select-stems"):
            if other:
                return httpx.Response(404)
            names = body["stems"]
            if len(set(names)) != len(names) or "guitar" in names:
                return httpx.Response(400)
            queued = not set(names).issubset(self.saved)
            self.new_jobs += int(queued)
            self.saved.update(names)
            self.selected = names
            return httpx.Response(200, json={"pending": queued})
        if "/object/authenticated/" in path:
            self.assertTrue(other)
            return httpx.Response(206 if self.leak else 403)
        if path.startswith(smoke.BUCKET_PATH):
            self.assertIsNone(request.headers.get("authorization"))
            if request.headers.get("range"):
                return httpx.Response(206, content=ORIGINAL[:2048], headers={"content-range": "bytes 0-2047/4096"})
            return httpx.Response(200, content=ORIGINAL)
        self.fail("Unexpected test route")

    def invoke(self, require_fresh=False):
        client = httpx.Client(transport=httpx.MockTransport(self.handler))
        with patch.dict("os.environ", self.env), patch.object(smoke.httpx, "Client", return_value=client), \
                patch.object(smoke, "SHA256", hashlib.sha256(ORIGINAL).hexdigest()), \
                patch.object(smoke, "BYTES", len(ORIGINAL)), redirect_stdout(io.StringIO()):
            smoke.run(require_fresh)

    def test_fresh_then_repeated_fixture(self):
        self.pending_original = True
        with patch.object(smoke.time, "sleep"):
            self.invoke(require_fresh=True)
        self.assertTrue(self.early_observed)
        self.assertEqual(self.new_jobs, 2)
        self.assertEqual(self.selected, ["vocals"])
        self.invoke()
        self.assertEqual(self.new_jobs, 2)
        self.assertEqual(self.selected, ["vocals"])

    def test_detects_unauthorized_direct_audio_access(self):
        self.leak = True
        with self.assertRaises(AssertionError):
            self.invoke()

    def test_rejects_misdirected_grant(self):
        for url in (grant("original").replace(JOB, CHILD), grant("original").replace(smoke.API, "https://example.test"),
                    grant("original") + "&token=other", grant("original").replace("input.wav", "input.mp3")):
            with self.subTest(kind="invalid original"), self.assertRaises(AssertionError):
                smoke.unsigned_private_object(url, JOB)

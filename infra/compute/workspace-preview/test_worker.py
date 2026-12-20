"""Run with the engine venv: python -m unittest discover -s infra/compute/workspace-preview -p 'test_worker.py'."""

import json
import tempfile
import unittest
from pathlib import Path

import httpx

import worker

JOB = "14bc9393-7d59-42ba-8af1-f1795c1f66a6"
LEASE = "61f6f906-aea2-42de-9078-46733e605754"
TOKEN = "a" * 64
SIGNATURE = "mock.signed.token"
AUTH = f"Bearer {TOKEN}"
ENGINE = "http://127.0.0.1:8000"
ORIGINAL = "upload_" + "f" * 32 + ".wav"
INPUT = f"/storage/v1/object/sign/aimw-workspace-preview/{JOB}/input.wav"
UPLOAD = f"/storage/v1/object/upload/sign/aimw-workspace-preview/{JOB}/{LEASE}/"
STEM_PATH = f"/audio/htdemucs/{Path(ORIGINAL).stem}/"
WAV = b"RIFF\x00\x00\x00\x00WAVE"
MP3 = b"ID3\x04TEST"


class Stream(httpx.AsyncByteStream):
    def __init__(self, chunks):
        self.chunks = chunks

    async def __aiter__(self):
        for chunk in self.chunks:
            yield chunk


def response(payload=None, status=200, kind="application/json", headers=None):
    if not isinstance(payload, bytes):
        payload = b"" if payload is None else json.dumps(payload).encode()
    return httpx.Response(
        status,
        headers={"content-type": kind, **(headers or {})},
        stream=Stream([payload]),
    )


def claim(mode="quick", url=None):
    return {
        "jobId": JOB,
        "leaseId": LEASE,
        "mode": mode,
        "inputUrl": url or f"https://{worker.STORAGE_HOST}{INPUT}?token={SIGNATURE}",
        "name": "Private Name.wav",
    }


def analysis():
    return {
        "status": "success",
        "original_path": ORIGINAL,
        "duration_seconds": 4.875,
        "bpm": 120,
        "key": "C major",
        "time_signature": 4,
        "chords": [
            {"time": 0.06, "chord": "C", "irrelevant": "ignore"},
            {"time": 0.4, "chord": "https://secret.example"},
            {"time": 99, "chord": "Cm"},
        ],
        "artist": "Private Artist",
        "title": "Private Title",
    }


class WorkerTests(unittest.IsolatedAsyncioTestCase):
    async def invoke(self, handler, runtime=None):
        config = worker.Config(TOKEN, ENGINE, runtime)
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler), trust_env=False
        ) as client:
            return await worker.run_once(client, config)

    def verify_boundary(self, req):
        if str(req.url).startswith(worker.EDGE + "/"):
            self.assertEqual(req.headers.get("authorization"), AUTH)
        else:
            self.assertNotIn("authorization", req.headers)
            self.assertNotIn("apikey", req.headers)
        self.assertNotIn("Private Name", req.content.decode(errors="replace"))

    async def test_no_claim(self):
        def handler(req):
            self.verify_boundary(req)
            self.assertEqual(str(req.url), worker.EDGE + "/claim")
            return response(status=204)

        self.assertEqual(await self.invoke(handler), "idle")

    async def test_quick_only_and_analysis_minimization(self):
        seen = []

        def handler(req):
            self.verify_boundary(req)
            path = req.url.path
            seen.append(path)
            if path.endswith("/claim"):
                return response(claim())
            if path == INPUT:
                return response(WAV, kind="audio/wav")
            if path == "/analyze-quick":
                self.assertIn(b'name="file"; filename="input.wav"', req.content)
                self.assertIn(WAV, req.content)
                return response(analysis())
            if path.endswith("/finish"):
                self.assertEqual(
                    json.loads(req.content),
                    {
                        "jobId": JOB,
                        "leaseId": LEASE,
                        "analysis": {
                            "durationSeconds": 4.875,
                            "bpm": 120,
                            "key": "C major",
                            "timeSignature": 4,
                            "chords": [{"time": 0.06, "chord": "C"}],
                        },
                    },
                )
                return response(status=204)
            self.fail(f"unexpected step {path}")

        self.assertEqual(await self.invoke(handler), "completed")
        self.assertEqual(len(seen), 4)

    async def test_stems_use_only_exact_local_files_and_signed_put(self):
        uploaded = []

        def handler(req):
            self.verify_boundary(req)
            path = req.url.path
            if path.endswith("/claim"):
                return response(claim("stems"))
            if path == INPUT:
                return response(WAV, kind="audio/wav")
            if path == "/analyze-quick":
                return response(analysis())
            if path == "/separate-stems":
                self.assertEqual(
                    json.loads(req.content),
                    {"file_path": ORIGINAL, "stems": list(worker.STEMS)},
                )
                return response(
                    {
                        "status": "success",
                        "extracted_stems": {
                            stem: f"{STEM_PATH}{stem}.mp3" for stem in worker.STEMS
                        },
                    }
                )
            if path.endswith("/upload-stems"):
                self.assertEqual(
                    json.loads(req.content), {"jobId": JOB, "leaseId": LEASE}
                )
                return response(
                    {
                        "uploads": {
                            stem: {
                                "uploadUrl": f"https://{worker.STORAGE_HOST}{UPLOAD}{stem}.mp3?token={SIGNATURE}"
                            }
                            for stem in worker.STEMS
                        }
                    }
                )
            if path.startswith(STEM_PATH):
                return response(MP3, kind="audio/mpeg")
            if path.startswith(UPLOAD):
                stem = path[len(UPLOAD) :]
                self.assertEqual(req.method, "PUT")
                self.assertIn(f'name=""; filename="{stem}"'.encode(), req.content)
                self.assertIn(b'name="cacheControl"', req.content)
                self.assertIn(MP3, req.content)
                uploaded.append(stem)
                return response({"path": stem}, status=201)
            if path.endswith("/finish"):
                self.assertIn("analysis", json.loads(req.content))
                return response(status=200)
            self.fail(f"unexpected step {path}")

        with tempfile.TemporaryDirectory() as root:
            p = Path(root)
            keep = p / "temp_uploads" / "unrelated.mp3"
            keep.parent.mkdir()
            keep.touch()
            original = keep.parent / ORIGINAL
            original.touch()
            stems_dir = p / "separated" / "htdemucs" / Path(ORIGINAL).stem
            stems_dir.mkdir(parents=True)
            for name in worker.STEMS:
                (stems_dir / f"{name}.mp3").touch()
            self.assertEqual(await self.invoke(handler, p), "completed")
            self.assertTrue(keep.exists())
            self.assertFalse(original.exists())
            self.assertFalse(stems_dir.exists())
        self.assertEqual(uploaded, [f"{stem}.mp3" for stem in worker.STEMS])

    async def test_download_redirect_is_not_followed(self):
        seen = []

        def handler(req):
            self.verify_boundary(req)
            seen.append(req.url.path)
            if req.url.path.endswith("/claim"):
                return response(claim())
            if req.url.path == INPUT:
                return response(
                    status=302, headers={"location": "https://wrong.example/payload"}
                )
            if req.url.path.endswith("/finish"):
                self.assertEqual(
                    json.loads(req.content),
                    {"jobId": JOB, "leaseId": LEASE, "failed": True},
                )
                return response(status=204)
            self.fail("unexpected request")

        self.assertEqual(await self.invoke(handler), "failed")
        self.assertEqual(len(seen), 3)

    async def test_streaming_cap_even_without_content_length(self):
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda _req: httpx.Response(200, stream=Stream([b"abc", b"def"]))
            )
        ) as client:
            with self.assertRaises(worker.WorkerError):
                await worker.request(
                    client,
                    "GET",
                    "http://127.0.0.1:8000/test",
                    expected=(200,),
                    limit=5,
                    timeout=1,
                )

    def test_signed_url_rejects_other_hosts_ports_paths_and_queries(self):
        base = f"https://{worker.STORAGE_HOST}"
        for url in [
            "https://wrong.example" + INPUT + f"?token={SIGNATURE}",
            base + ":443" + INPUT + f"?token={SIGNATURE}",
            base + INPUT.replace("/sign/", "/public/") + f"?token={SIGNATURE}",
            base
            + INPUT.replace("/input.wav", "/%2E%2E/input.wav")
            + f"?token={SIGNATURE}",
            base + INPUT + f"?token={SIGNATURE}&token=more",
            base + INPUT + f"?token={SIGNATURE}#fragment",
            base + INPUT.replace(JOB, LEASE) + f"?token={SIGNATURE}",
        ]:
            with (
                self.subTest(case=url.split("?")[0]),
                self.assertRaises((worker.WorkerError, ValueError)),
            ):
                worker.storage_url(url, job_id=JOB)
        with self.assertRaises(worker.WorkerError):
            worker.Config(TOKEN, "http://localhost:8000")


if __name__ == "__main__":
    unittest.main()

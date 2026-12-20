"""Authorized isolated Preview E2E: two test users and synthetic media only."""

import asyncio
import json
import os
from pathlib import Path
from urllib.parse import urlsplit
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import uuid

import httpx
import uvicorn

FIXED = "https://oogttovmbltsdoysfqun.supabase.co"
ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "PythonEngine"))
import worker


def main():
    key = os.environ["AIMW_WORKSPACE_PUBLISHABLE"]
    accounts = json.loads(os.environ["AIMW_WORKSPACE_TEST_ACCOUNTS"])
    origin = os.environ["AIMW_WORKSPACE_TEST_WEB"]
    detached = sys.argv[1:] == ["--detached"]
    worker_token = "" if detached else os.environ["AIMW_PREVIEW_WORKER_TOKEN"]
    assert key.startswith("sb_publishable_")
    assert len(accounts) == 2 and all(
        x["email"].startswith("aimw-preview-") and x["email"].endswith("@example.com")
        for x in accounts
    )
    assert urlsplit(origin).scheme == "https" and urlsplit(origin).hostname.endswith(
        ".vercel.app"
    )
    assert (
        int(
            subprocess.check_output(
                [
                    "nvidia-smi",
                    "--query-gpu=memory.free",
                    "--format=csv,noheader,nounits",
                ],
                text=True,
                timeout=5,
            ).splitlines()[0]
        )
        >= 1400
    )
    assert (Path.home() / ".cache/torch/hub/checkpoints/955717e8-8726e21a.th").is_file()
    ctx = ssl.create_default_context()
    edge = FIXED + "/functions/v1/workspace-preview/"
    with (
        httpx.Client(timeout=18, trust_env=False, verify=ctx) as client,
        tempfile.TemporaryDirectory(prefix="aimw-workspace-e2e-") as directory,
        socket.socket() as sock,
    ):
        tokens = []
        ids = []
        for account in accounts:
            got = client.post(
                FIXED + "/auth/v1/token?grant_type=password",
                headers={"apikey": key},
                json=account,
            )
            assert got.status_code == 200, ("sign_in", got.status_code)
            data = got.json()
            tokens.append(data["access_token"])
            ids.append(data["user"]["id"])
        assert len(set(ids)) == 2
        print("PASS: two signed-in Preview test accounts.", flush=True)
        a, b = [{"Authorization": "Bearer " + x, "Origin": origin} for x in tokens]
        options = client.options(
            edge + "prepare",
            headers={
                "Origin": origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization, content-type",
            },
        )
        assert (
            options.is_success
            and options.headers.get("access-control-allow-origin") == origin
        )
        os.environ.update(
            AMW_RUNTIME_ROOT=directory,
            AMW_LOCAL_ENGINE_ONLY="1",
            AMW_DEMUCS_DEVICE="cuda",
            AMW_DEMUCS_SEGMENT="3",
            AMW_DEMUCS_SHIFTS="0",
            PYTHON_DOTENV_DISABLED="1",
        )
        from benchmark_quick import make_fixture, main as engine

        assert Path(engine.UPLOAD_DIR).parent == Path(directory)
        job_id = os.getenv("AIMW_WORKSPACE_EXISTING_TEST_JOB")
        if job_id:
            uuid.UUID(job_id)
            queued = client.get(edge + "status", params={"jobId": job_id}, headers=a)
            assert queued.is_success and queued.json()["status"] == "queued"
            forbidden = client.get(edge + "status", params={"jobId": job_id}, headers=b)
            assert forbidden.status_code == 404
        else:
            fixture = make_fixture(Path(directory) / "aimw-synthetic.mp3", 8)
            prep = client.post(
                edge + "prepare",
                headers=a,
                json={
                    "name": "aimw-synthetic.mp3",
                    "sizeBytes": len(fixture),
                    "mimeType": "audio/mpeg",
                },
            )
            assert prep.is_success, (
                "prepare",
                prep.status_code,
                prep.json().get("error"),
            )
            j = prep.json()
            job_id, upload = j["jobId"], j["uploadUrl"]
            assert upload.startswith(
                FIXED + "/storage/v1/object/upload/sign/aimw-workspace-preview/"
            )
            upload_rsp = client.put(
                upload,
                files={"": ("aimw-synthetic.mp3", fixture, "audio/mpeg")},
                data={"cacheControl": "0"},
                headers={"Origin": origin},
            )
            assert upload_rsp.is_success, ("storage_put", upload_rsp.status_code)
            forbidden = client.get(edge + "status", params={"jobId": job_id}, headers=b)
            assert forbidden.status_code == 404, (
                "cross_account_status",
                forbidden.status_code,
            )
            queued = client.post(
                edge + "submit", headers=a, json={"jobId": job_id, "mode": "stems"}
            )
            assert queued.is_success, (
                "submit",
                queued.status_code,
                queued.json().get("error"),
            )
            print(
                "PASS: signed private upload, owner submitted four stems, second account got 404.",
                flush=True,
            )
        if detached:
            end_time = time.monotonic() + 180
            while True:
                state = client.get(edge + "status", headers=a, params={"jobId": job_id})
                assert state.is_success, ("owner_status", state.status_code)
                if state.json().get("status") in {"succeeded", "failed"}:
                    break
                assert time.monotonic() < end_time, (
                    "Detached worker did not finish in time"
                )
                time.sleep(3)
        else:
            sock.bind(("127.0.0.1", 0))
            sock.listen()
            local = f"http://127.0.0.1:{sock.getsockname()[1]}"
            server = uvicorn.Server(
                uvicorn.Config(engine.app, access_log=False, log_level="error")
            )
            thread = threading.Thread(
                target=server.run, kwargs={"sockets": [sock]}, daemon=True
            )
            thread.start()
            try:
                for _ in range(120):
                    if server.started:
                        break
                    time.sleep(0.05)
                assert server.started

                async def process():
                    async with httpx.AsyncClient(
                        trust_env=False, verify=ctx, follow_redirects=False
                    ) as transport:
                        return await worker.run_once(
                            transport,
                            worker.Config(worker_token, local, Path(directory)),
                        )

                state = asyncio.run(process())
                assert state == "completed", ("worker", state)
            finally:
                server.should_exit = True
                thread.join(timeout=10)
            state = client.get(edge + "status", headers=a, params={"jobId": job_id})
        assert state.is_success, ("owner_status", state.status_code)
        result = state.json()
        assert result["status"] == "succeeded" and set(result["stems"]) == {
            "vocals",
            "drums",
            "bass",
            "other",
        }, ("incomplete", result.get("status"))
        for url in [result["originalUrl"], *result["stems"].values()]:
            assert url.startswith(
                FIXED + "/storage/v1/object/sign/aimw-workspace-preview/"
            )
            binary = client.get(
                url, headers={"Range": "bytes=0-2047", "Origin": origin}
            )
            assert binary.status_code == 206 and len(binary.content) == 2048, (
                "range",
                binary.status_code,
            )
            assert binary.headers.get("access-control-allow-origin") in ("*", origin), (
                "storage_cors",
                binary.headers.get("access-control-allow-origin"),
            )
        hidden = client.get(edge + "status", headers=b, params={"jobId": job_id})
        assert hidden.status_code == 404 and "Url" not in hidden.text
        print(
            json.dumps(
                {
                    "jobId": job_id,
                    "status": "succeeded",
                    "durationSeconds": result["analysis"]["durationSeconds"],
                    "stemCount": len(result["stems"]),
                    "ranges": 5,
                    "crossAccount": hidden.status_code,
                }
            ),
            flush=True,
        )


if __name__ == "__main__":
    main()

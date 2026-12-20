"""Read-only Audius, one attributed CC BY fixture, no production or Spotify audio."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx

API = "https://api.audius.co"
ID = "gJx2lqp"
PERMALINK = "/Enlia/enlia-free-royalty-free-vocal-sample-37-cmin-120bpm"
FIXTURE_URL = "https://audius.co" + PERMALINK
CREATOR = "Enlia"
LICENSE = "https://creativecommons.org/licenses/by/4.0/"
LIMIT = 16 * 1024 * 1024
# Approved Audius fixture payload only. This is not a fingerprint of a Spotify master.
EXPECTED_BYTES = 9671866
EXPECTED_SHA256 = "c9f1a77f334f233cf83abbf3ab8b0bcaa34b9b8f0e2097495945e4b7f341b951"
STEMS = ["bass", "drums", "other", "vocals"]
ROOT = Path(__file__).resolve().parents[3]


def destination(source: str, location: str, *, resolving: bool = False) -> str:
    if not location or "\\" in location or any(ord(x) <= 32 for x in location):
        raise ValueError("Invalid Audius redirect.")
    url = urljoin(source, location)
    p = urlsplit(url)
    if p.scheme != "https" or p.netloc != p.hostname or p.fragment:
        raise ValueError("Untrusted Audius redirect.")
    if resolving:
        if p.hostname != "api.audius.co" or p.path != f"/v1/tracks/{ID}":
            raise ValueError("Audius link did not resolve to the reviewed fixture.")
    elif p.hostname != "api.audius.co" and not re.fullmatch(
        r"val[0-9]{3}\.open-audio-validator\.com", p.hostname or ""
    ):
        raise ValueError("Unverified download host; stop without fetching its content.")
    return url


def verified_fixture(client: httpx.Client, user_link: str) -> dict:
    if user_link != FIXTURE_URL:
        raise ValueError(
            "No verified recording for this link. This pilot supports only the reviewed Audius fixture."
        )
    r = client.get(API + "/v1/resolve", params={"url": user_link})
    if r.is_redirect:
        r = client.get(
            destination(str(r.url), r.headers.get("location", ""), resolving=True)
        )
    r.raise_for_status()
    data = r.json()["data"]
    if isinstance(data, list) and len(data) == 1:
        data = data[0]
    if (
        not isinstance(data, dict)
        or data.get("id") != ID
        or data.get("permalink") != PERMALINK
        or data.get("user", {}).get("handle") != CREATOR
        or data.get("license") != "Attribution CC BY"
        or data.get("is_downloadable") is not True
        or data.get("is_download_gated") is not False
        or data.get("download_conditions")
        or data.get("is_stream_gated")
    ):
        raise ValueError("Fixture identity, permission or licence changed.")
    return data


def get_audio(client: httpx.Client, directory: Path) -> tuple[Path, str, int]:
    url = API + f"/v1/tracks/{ID}/download?original=true"
    start = time.monotonic()
    for _ in range(3):
        with client.stream(
            "GET", url, headers={"Accept": "audio/mpeg,application/octet-stream"}
        ) as r:
            if r.is_redirect:
                url = destination(url, r.headers.get("location", ""))
                continue
            r.raise_for_status()
            mime = r.headers.get("content-type", "").split(";")[0].lower()
            suffix = {
                "audio/mpeg": ".mp3",
                "audio/mp3": ".mp3",
                "audio/wave": ".wav",
                "audio/wav": ".wav",
                "audio/x-wav": ".wav",
            }.get(mime)
            if not suffix:
                raise ValueError(
                    "No supported source audio was returned by the official download endpoint."
                )
            path = directory / ("official" + suffix)
            if int(r.headers.get("content-length", "0")) > LIMIT:
                raise ValueError("Source exceeds pilot limit.")
            count = 0
            with path.open("xb") as f:
                for piece in r.iter_bytes(65536):
                    count += len(piece)
                    if count > LIMIT or time.monotonic() - start > 45:
                        raise ValueError("Download exceeded pilot limits.")
                    f.write(piece)
            if not count:
                raise ValueError("Empty audio response.")
            return path, mime, count
    raise ValueError("Too many redirects.")


def verify_original(path: Path, expected_bytes: int, expected_sha256: str) -> None:
    if expected_bytes <= 0 or not re.fullmatch(r"[a-f0-9]{64}", expected_sha256 or ""):
        raise ValueError("No approved file reference; analysis not started.")
    if path.stat().st_size != expected_bytes:
        raise ValueError(
            "Source file does not match the approved reference; analysis not started."
        )
    with path.open("rb") as audio:
        if hashlib.file_digest(audio, "sha256").hexdigest() != expected_sha256:
            raise ValueError(
                "Source file does not match the approved reference; analysis not started."
            )


def duration(path: Path, *, source: bool = False) -> float:
    p = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=codec_name,duration",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    a = json.loads(p.stdout)["streams"][0]
    codec = a["codec_name"]
    if codec != "mp3" and not (
        source and path.suffix == ".wav" and codec.startswith("pcm_")
    ):
        raise ValueError("Unexpected audio codec.")
    return float(a["duration"])


def run(url: str, *, verify_only: bool = False) -> None:
    if url != FIXTURE_URL:
        raise ValueError(
            "No verified recording for this link. Only the reviewed Audius fixture is supported."
        )
    t = time.perf_counter()
    with tempfile.TemporaryDirectory(prefix="aimw-audius-pilot-") as tmp:
        path = Path(tmp).resolve()
        with httpx.Client(
            verify=ssl.create_default_context(),
            timeout=12,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            info = verified_fixture(client, url)
            source, mime, size = get_audio(client, path)
        verify_original(source, EXPECTED_BYTES, EXPECTED_SHA256)
        seconds = duration(source, source=True)
        if abs(seconds - info["duration"]) > 1:
            raise ValueError(
                "Downloaded audio duration differs from the reviewed recording."
            )
        fetch_time = time.perf_counter() - t
        print(
            json.dumps(
                {
                    "creator": CREATOR,
                    "title": info["title"],
                    "source": url,
                    "license": LICENSE,
                    "source_media_type": mime,
                    "source_bytes": size,
                    "duration_s": round(seconds, 2),
                    "download_and_validation_s": round(fetch_time, 2),
                }
            ),
            flush=True,
        )
        if verify_only:
            print(
                "PASS: verified the original file byte-for-byte; no analysis started."
            )
            return
        gpu = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=5,
            check=True,
        )
        if int(gpu.stdout.splitlines()[0]) < 1400:
            raise ValueError(
                "At least 1400 MiB of free GPU memory is needed to continue."
            )
        if not (
            Path.home() / ".cache/torch/hub/checkpoints/955717e8-8726e21a.th"
        ).is_file():
            raise ValueError(
                "The Demucs model must already be cached; no download attempted."
            )
        os.environ.update(
            AMW_RUNTIME_ROOT=str(path),
            AMW_LOCAL_ENGINE_ONLY="1",
            AMW_DEMUCS_DEVICE="cuda",
            AMW_DEMUCS_SEGMENT="3",
            AMW_DEMUCS_SHIFTS="0",
            AIMW_QUICK_UPLOAD_MAX_MIB="16",
            PYTHON_DOTENV_DISABLED="1",
        )
        os.environ.pop("TORCH_HOME", None)
        sys.path.insert(0, str(ROOT / "PythonEngine"))
        from fastapi.testclient import TestClient
        import main

        assert Path(main.UPLOAD_DIR).parent == path
        with (
            TestClient(main.app, base_url="http://127.0.0.1") as engine,
            source.open("rb") as f,
        ):
            q = engine.post("/analyze-quick", files={"file": (source.name, f, mime)})
            if q.status_code != 200 or q.json().get("status") != "success":
                raise ValueError("Local quick analysis did not succeed.")
            dt_quick = time.perf_counter() - t - fetch_time
            original = q.json()["original_path"]
            s = engine.post(
                "/separate-stems", json={"file_path": original, "stems": STEMS}
            )
            if s.status_code != 200 or s.json().get("status") != "success":
                raise ValueError("Local stem separation did not succeed.")
            tracks = s.json()["extracted_stems"]
            if set(tracks) != set(STEMS):
                raise ValueError("Unexpected stem set.")
            durations = {}
            for name in STEMS:
                route = tracks[name]
                match = re.fullmatch(
                    r"/audio/htdemucs/[A-Za-z0-9_-]+/" + re.escape(name) + r"\.mp3",
                    route,
                )
                if not match:
                    raise ValueError("Unexpected stem location.")
                part = engine.get(route, headers={"Range": "bytes=0-2047"})
                if part.status_code != 206 or len(part.content) != 2048:
                    raise ValueError(
                        "Stem did not return a valid partial audio response."
                    )
                d = duration(Path(main.OUT_DIR) / route.removeprefix("/audio/"))
                if abs(d - seconds) > 0.4:
                    raise ValueError("Stem duration mismatch.")
                durations[name] = round(d, 2)
            print(
                json.dumps(
                    {
                        "quick_s": round(dt_quick, 2),
                        "stem_mp3_durations": durations,
                        "ranges": 4,
                        "total_s": round(time.perf_counter() - t, 2),
                    }
                ),
                flush=True,
            )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("url")
    p.add_argument("--verify-only", action="store_true")
    args = p.parse_args()
    try:
        run(args.url, verify_only=args.verify_only)
    except httpx.HTTPStatusError as exc:
        sys.exit(f"Audius HTTP {exc.response.status_code}; no fallback used.")
    except (
        ValueError,
        KeyError,
        TypeError,
        IndexError,
        httpx.RequestError,
        subprocess.SubprocessError,
    ) as exc:
        sys.exit(
            str(exc)
            if isinstance(exc, ValueError)
            else f"Pilot stopped: {type(exc).__name__}."
        )

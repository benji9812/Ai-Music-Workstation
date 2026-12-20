"""Opt-in outbound worker for the isolated Workstation Preview (Python 3.11+)."""

import argparse
import asyncio
import json
import importlib.util
import math
import os
import re
import ssl
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

import httpx

STORAGE_HOST = "oogttovmbltsdoysfqun.supabase.co"
EDGE = f"https://{STORAGE_HOST}/functions/v1/workspace-preview"
BUCKET = "aimw-workspace-preview"
STEMS = ("vocals", "drums", "bass", "other")
CATALOG_KEY = "audius-gJx2lqp"
MIB = 1024 * 1024
MEDIA_LIMIT = 20 * MIB
JSON_LIMIT = 256 * 1024
CONTROL_TIMEOUT = 15
MEDIA_TIMEOUT = 60
QUICK_TIMEOUT = 120
STEMS_TIMEOUT = 240
MIME = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".ogg": "audio/ogg",
    ".webm": "audio/webm",
}
ACCEPT_BINARY = set(MIME.values()) | {
    "application/octet-stream",
    "audio/x-wav",
    "audio/x-flac",
    "audio/x-m4a",
    "video/mp4",
    "video/webm",
}
ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
OBJECT_SEGMENT = re.compile(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,255}")
TOKEN = re.compile(r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2}")


class WorkerError(Exception):
    """Fixed diagnostic only; not a response body or transport traceback."""


@dataclass(frozen=True)
class Config:
    token: str = field(repr=False)
    engine: str = "http://127.0.0.1:8000"
    runtime_root: Path | None = None

    def __post_init__(self):
        if not re.fullmatch(r"[a-fA-F0-9]{64}", self.token):
            raise WorkerError("Expected the isolated worker token.")
        match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})", self.engine)
        if not match or int(match[1]) > 65535:
            raise WorkerError("The engine must use a literal IPv4 loopback address.")


def storage_url(value, *, job_id, lease_id=None, stem=None, original_upload=False):
    """Accept only native signed-object routes on the isolated Storage service."""
    if (
        not isinstance(value, str)
        or not value.isascii()
        or len(value) > 4096
        or any(ord(char) <= 32 or ord(char) == 127 or char == "\\" for char in value)
    ):
        raise WorkerError("Invalid signed Storage URL.")
    parts = urlsplit(value)
    upload = stem is not None or original_upload
    action = "upload/sign" if upload else "sign"
    prefix = f"/storage/v1/object/{action}/{BUCKET}/{job_id}/"
    if stem is not None:
        prefix += f"{lease_id}/"
    if (
        parts.scheme != "https"
        or parts.netloc != STORAGE_HOST
        or parts.fragment
        or not parts.path.startswith(prefix)
    ):
        raise WorkerError("Storage URL is outside the isolated project.")
    segments = parts.path[len(prefix) :].split("/")
    if (
        len(segments) != 1
        or not OBJECT_SEGMENT.fullmatch(segments[0])
        or (
            (stem is not None and segments[0] != f"{stem}.mp3")
            or (original_upload and segments[0] != "input.wav")
        )
    ):
        raise WorkerError("Unexpected Storage object path.")
    query = parse_qsl(parts.query, keep_blank_values=True, max_num_fields=1)
    if len(query) != 1 or query[0][0] != "token" or not TOKEN.fullmatch(query[0][1]):
        raise WorkerError("Expected a signed Storage object.")
    return value, segments[0]


def file_extension(name):
    if not isinstance(name, str) or len(name) > 255:
        return None
    ext = Path(name).suffix.lower()
    return ext if ext in MIME else None


async def request(
    client,
    method,
    url,
    *,
    expected,
    limit,
    timeout,
    headers=None,
    target=None,
    **kwargs,
):
    # Wall-clock and byte caps are independent of socket idle time and Content-Length.
    async with asyncio.timeout(timeout):
        async with client.stream(
            method,
            url,
            headers={"Accept-Encoding": "identity", **(headers or {})},
            follow_redirects=False,
            timeout=httpx.Timeout(float(timeout), connect=min(10.0, float(timeout))),
            **kwargs,
        ) as response:
            if response.status_code not in expected:
                raise WorkerError("Unexpected HTTP status.")
            if response.headers.get("content-encoding", "identity") != "identity":
                raise WorkerError("Unexpected content encoding.")
            length = response.headers.get("content-length")
            if length is not None and (
                not length.isdecimal() or len(length) > 12 or int(length) > limit
            ):
                raise WorkerError("Response exceeds the worker limit.")
            if (
                target is not None
                and response.headers.get("content-type", "").split(";", 1)[0].lower()
                not in ACCEPT_BINARY
            ):
                raise WorkerError("Unexpected audio response type.")
            data = bytearray()
            size = 0
            async for chunk in response.aiter_raw(chunk_size=65536):
                size += len(chunk)
                if size > limit:
                    raise WorkerError("Response exceeds the worker limit.")
                if target is not None:
                    target.write(chunk)
                else:
                    data.extend(chunk)
            if target is not None and size == 0:
                raise WorkerError("Empty audio response.")
            return response.status_code, bytes(data)


def object_response(raw):
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise WorkerError("Expected a JSON object.")
    return value


async def edge_request(
    client, config, action, body, *, expected=(200,), limit=JSON_LIMIT
):
    return await request(
        client,
        "POST",
        f"{EDGE}/{action}",
        timeout=CONTROL_TIMEOUT,
        expected=expected,
        limit=limit,
        headers={"Authorization": f"Bearer {config.token}"},
        json=body,
    )


def finite_number(value, minimum, maximum):
    if (
        type(value) not in (int, float)
        or not minimum <= value <= maximum
        or not math.isfinite(value)
    ):
        return None
    return round(value, 3)


def public_analysis(data):
    duration = finite_number(data.get("duration_seconds"), 0.001, 7200)
    if duration is None or data.get("status") != "success":
        raise WorkerError("Invalid engine analysis.")
    bpm = finite_number(data.get("bpm"), 1, 400)
    key = data.get("key")
    if not isinstance(key, str) or not re.fullmatch(r"[A-G][#b]? (?:major|minor)", key):
        key = None
    time_signature = data.get("time_signature")
    if type(time_signature) is not int or not 1 <= time_signature <= 16:
        time_signature = None
    chords = []
    items = data.get("chords")
    if isinstance(items, list):
        for item in items[:1000]:
            if isinstance(item, dict):
                time = finite_number(item.get("time"), 0, duration + 0.1)
                chord = item.get("chord")
                if (
                    time is not None
                    and isinstance(chord, str)
                    and re.fullmatch(
                        r"(?:N|[A-G][#b]?(?:[A-Za-z0-9+°ø()/ -]{0,15}))", chord
                    )
                ):
                    chords.append({"time": time, "chord": chord})
    return {
        "durationSeconds": duration,
        "bpm": bpm,
        "key": key,
        "timeSignature": time_signature,
        "chords": chords,
    }


def validated_original(value, extension):
    if not isinstance(value, str) or not re.fullmatch(
        r"upload_[0-9a-f]{32}" + re.escape(extension), value
    ):
        raise WorkerError("Unexpected engine upload reference.")
    return value


def cleanup_job(runtime_root, original):
    """Remove only this engine-generated upload/stems, never recurse or follow a link."""
    if runtime_root is None or original is None:
        return
    root = runtime_root.resolve()
    folder = root / "separated" / "htdemucs" / Path(original).stem
    upload = root / "temp_uploads" / original
    try:
        # Even a symlink at an intermediate component prevents deletion.
        if upload.resolve() == upload:
            upload.unlink(missing_ok=True)
        if folder.resolve() == folder and folder.is_dir():
            for stem in STEMS:
                item = folder / f"{stem}.mp3"
                if item.resolve() == item:
                    item.unlink(missing_ok=True)
            folder.rmdir()
    except OSError:
        # Launcher owns the private runtime and retry/teardown sweep.
        pass


def catalog_probe():
    source = Path(__file__).resolve().parents[1] / "audius-pilot" / "probe.py"
    spec = importlib.util.spec_from_file_location(
        "aimw_reviewed_audius_fixture", source
    )
    if not spec or not spec.loader:
        raise WorkerError("Approved Audius source is unavailable.")
    probe = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(probe)
    return probe


def fetch_catalog_audio(scratch, probe):
    # Retry via the official API only. Never fetch an unapproved redirect host.
    for attempt in range(3):
        try:
            with tempfile.TemporaryDirectory(
                prefix="verified-source-", dir=scratch
            ) as directory:
                with httpx.Client(
                    verify=ssl.create_default_context(),
                    timeout=12,
                    trust_env=False,
                    follow_redirects=False,
                ) as public:
                    probe.verified_fixture(public, probe.FIXTURE_URL)
                    path, _, _ = probe.get_audio(public, Path(directory))
                if path.suffix != ".wav":
                    raise WorkerError(
                        "Catalog source format differs from its approval."
                    )
                probe.verify_original(path, probe.EXPECTED_BYTES, probe.EXPECTED_SHA256)
                target = scratch / "input.wav"
                path.replace(target)
                return target
        except ValueError as exc:
            if str(exc).startswith("Unverified download host;") and attempt < 2:
                continue
            raise WorkerError(
                "Approved Audius original could not be verified."
            ) from None
    raise WorkerError("Approved Audius source is unavailable.")


async def original_input(client, config, lease, job, scratch):
    source = job.get("sourceKey")
    if source is not None and source != CATALOG_KEY:
        raise WorkerError("Unexpected verified catalog reference.")
    if job.get("mode") not in {"quick", "stems"}:
        raise WorkerError("Unsupported job mode.")
    if source and not job.get("inputUrl"):
        destination, label = storage_url(
            job.get("originalUploadUrl"), job_id=lease["jobId"], original_upload=True
        )
        if label != "input.wav":
            raise WorkerError("Unexpected source destination.")
        input_file = await asyncio.to_thread(
            fetch_catalog_audio, scratch, catalog_probe()
        )
        with input_file.open("rb") as f:
            await request(
                client,
                "PUT",
                destination,
                expected=(200, 201, 204),
                limit=4096,
                timeout=MEDIA_TIMEOUT,
                headers={"x-upsert": "false"},
                data={"cacheControl": "0"},
                files={"": ("input.wav", f, "audio/wav")},
            )
        await edge_request(client, config, "source-ready", lease, expected=(200,))
        return input_file, ".wav"

    parent = job.get("parentId")
    if parent is not None and (
        not isinstance(parent, str)
        or not ID.fullmatch(parent)
        or job["mode"] != "stems"
    ):
        raise WorkerError("Unexpected parent reference.")
    url, source_name = storage_url(job.get("inputUrl"), job_id=parent or lease["jobId"])
    extension = (
        file_extension(source_name)
        or file_extension(job.get("name"))
        or file_extension(job.get("originalName"))
    )
    if extension is None or (
        (source or parent) and (extension != ".wav" or source_name != "input.wav")
    ):
        raise WorkerError("Unsupported input format.")
    input_file = scratch / f"input{extension}"
    with input_file.open("wb") as target:
        await request(
            client,
            "GET",
            url,
            expected=(200,),
            limit=MEDIA_LIMIT,
            timeout=MEDIA_TIMEOUT,
            target=target,
        )
    if source or parent:
        probe = catalog_probe()
        probe.verify_original(input_file, probe.EXPECTED_BYTES, probe.EXPECTED_SHA256)
    return input_file, extension


async def do_job(client, config, lease, job, scratch):
    input_file, extension = await original_input(client, config, lease, job, scratch)
    original = None
    try:
        if job.get("parentId"):
            if config.runtime_root is None:
                raise WorkerError("Expected the private shared engine runtime.")
            selected = job.get("requestedStems")
            if (
                not isinstance(selected, list)
                or not selected
                or len(selected) > 4
                or not all(isinstance(s, str) and s in STEMS for s in selected)
                or len(set(selected)) != len(selected)
            ):
                raise WorkerError("Unexpected stem selection.")
            import shutil
            from uuid import uuid4

            original = f"upload_{uuid4().hex}.wav"
            target = config.runtime_root / "temp_uploads" / original
            with input_file.open("rb") as src, target.open("xb") as dst:
                shutil.copyfileobj(src, dst)
            await upload_stems(client, config, lease, original, scratch, selected)
            return None
        with input_file.open("rb") as f:
            _, raw = await request(
                client,
                "POST",
                config.engine + "/analyze-quick",
                expected=(200,),
                limit=JSON_LIMIT,
                timeout=QUICK_TIMEOUT,
                files={"file": (input_file.name, f, MIME[extension])},
            )
        analysis = object_response(raw)
        original = validated_original(analysis.get("original_path"), extension)
        parts = public_analysis(analysis)
        if job["mode"] == "stems":
            selected = job.get("requestedStems", list(STEMS))
            if (
                not isinstance(selected, list)
                or not selected
                or len(selected) > 4
                or not all(isinstance(s, str) and s in STEMS for s in selected)
                or len(set(selected)) != len(selected)
            ):
                raise WorkerError("Unexpected stem selection.")
            await upload_stems(client, config, lease, original, scratch, selected)
        return parts
    finally:
        cleanup_job(config.runtime_root, original)


async def upload_stems(client, config, lease, original, scratch, selected):
    _, raw = await request(
        client,
        "POST",
        config.engine + "/separate-stems",
        expected=(200,),
        limit=JSON_LIMIT,
        timeout=STEMS_TIMEOUT,
        json={"file_path": original, "stems": selected},
    )
    separated = object_response(raw)
    expected = {
        stem: f"/audio/htdemucs/{Path(original).stem}/{stem}.mp3" for stem in selected
    }
    if (
        separated.get("status") != "success"
        or separated.get("extracted_stems") != expected
    ):
        raise WorkerError("Unexpected local stem paths.")
    _, raw = await edge_request(client, config, "upload-stems", lease)
    uploads = object_response(raw).get("uploads")
    if not isinstance(uploads, dict) or set(uploads) != set(selected):
        raise WorkerError("Unexpected signed stem destinations.")
    signed = {}
    for stem in selected:
        if not isinstance(uploads[stem], dict):
            raise WorkerError("Unexpected signed stem destination.")
        signed[stem], _ = storage_url(
            uploads[stem].get("uploadUrl"),
            job_id=lease["jobId"],
            lease_id=lease["leaseId"],
            stem=stem,
        )
    for stem in selected:
        fpath = scratch / f"{stem}.mp3"
        with fpath.open("wb") as target:
            await request(
                client,
                "GET",
                config.engine + expected[stem],
                expected=(200,),
                limit=MEDIA_LIMIT,
                timeout=MEDIA_TIMEOUT,
                target=target,
            )
        with fpath.open("rb") as f:
            # Supabase storage-js's signed URL protocol uses cacheControl and a
            # multipart file with the empty field name. No bearer/api key is sent.
            await request(
                client,
                "PUT",
                signed[stem],
                expected=(200, 201, 204),
                limit=4096,
                timeout=MEDIA_TIMEOUT,
                headers={"x-upsert": "false"},
                data={"cacheControl": "0"},
                files={"": (f"{stem}.mp3", f, "audio/mpeg")},
            )
        fpath.unlink()


async def run_once(client, config):
    """Return idle, completed, or failed; do not retry an uncertain completion."""
    status, raw = await edge_request(
        client, config, "claim", {}, expected=(200, 204), limit=8192
    )
    if status == 204:
        return "idle"
    job = object_response(raw)
    lease = {k: job.get(k) for k in ("jobId", "leaseId")}
    if not all(
        isinstance(value, str) and ID.fullmatch(value) for value in lease.values()
    ):
        raise WorkerError("Invalid job lease.")
    finish = "finish-split" if job.get("parentId") else "finish"
    try:
        with tempfile.TemporaryDirectory(prefix="amw-workspace-preview-") as directory:
            result = await do_job(client, config, lease, job, Path(directory))
    except Exception:
        await edge_request(
            client, config, finish, {**lease, "failed": True}, expected=(200, 204)
        )
        return "failed"
    await edge_request(
        client,
        config,
        finish,
        lease if job.get("parentId") else {**lease, "analysis": result},
        expected=(200, 204),
    )
    return "completed"


async def run(config, polls=1):
    async with httpx.AsyncClient(
        follow_redirects=False,
        trust_env=False,
        verify=ssl.create_default_context(),
        timeout=httpx.Timeout(15.0, read=STEMS_TIMEOUT),
    ) as client:
        for i in range(polls):
            outcome = await run_once(client, config)
            print(f"Preview worker: {outcome}.", flush=True)
            if outcome == "failed":
                return 1
            if i + 1 < polls:
                await asyncio.sleep(5)
    return 0


def main():
    parser = argparse.ArgumentParser(
        description="One isolated Preview job (bounded polling is opt-in)."
    )
    parser.add_argument(
        "--polls",
        type=int,
        default=1,
        help="1–12 attempts, with five seconds between attempts",
    )
    args = parser.parse_args()
    if not 1 <= args.polls <= 12:
        parser.error("--polls must be between 1 and 12")
    try:
        if os.getenv("AMW_LOCAL_ENGINE_ONLY") != "1":
            raise WorkerError("Start a local-only Preview engine.")
        runtime = os.getenv("AMW_RUNTIME_ROOT")
        if not runtime or not Path(runtime).is_absolute():
            raise WorkerError("Use an isolated engine runtime.")
        return asyncio.run(
            run(
                Config(
                    os.getenv("AIMW_PREVIEW_WORKER_TOKEN", ""),
                    os.getenv(
                        "AMW_ENGINE_BASE_URL",
                        os.getenv("AIMW_ENGINE_BASE_URL", "http://127.0.0.1:8000"),
                    ),
                    Path(runtime),
                ),
                args.polls,
            )
        )
    except KeyboardInterrupt:
        return 130
    except Exception:
        # Transport exception strings may include complete signed URLs.
        print(
            "Preview worker stopped; check configuration, engine, or isolated queue.",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())

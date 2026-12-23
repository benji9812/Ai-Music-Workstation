"""Own one private, outbound-only workstation Preview worker per Windows user."""

import argparse
import asyncio
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import msvcrt
import os
from pathlib import Path
import socket
import subprocess
import ssl
import sys
import tempfile
import threading
import time

import httpx

import worker

HERE = Path(__file__).resolve()
ENGINE_DIR = HERE.parents[3] / "PythonEngine"
TOKEN_NAME = "AIMW_PREVIEW_WORKER_TOKEN"


@contextmanager
def instance_lock(path):
    with path.open("a+b") as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            if exc.errno not in (13, 36):
                raise
            yield False
            return
        try:
            yield True
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def watch_parent():
    # A supervisor crash must not leave the audio engine listening on the PC.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    parent = kernel.OpenProcess(0x00100000, False, os.getppid())  # SYNCHRONIZE
    if not parent:
        raise worker.WorkerError("The Preview supervisor is not available.")

    def wait():
        kernel.WaitForSingleObject(parent, 0xFFFFFFFF)
        os._exit(1)

    threading.Thread(target=wait, daemon=True).start()


def engine_child(port_file):
    """Run only the wrapped engine in a child with a reserved loopback socket."""
    import uvicorn

    watch_parent()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    with sock:
        sock.bind(("127.0.0.1", 0))
        sock.listen()
        # Announce the port only after owning the socket; HTTP health must also pass.
        tmp = port_file.with_suffix(".writing")
        tmp.write_text(str(sock.getsockname()[1]), encoding="ascii")
        tmp.replace(port_file)
        sys.path.insert(0, str(ENGINE_DIR))
        config = uvicorn.Config(
            "main:app",
            log_level="warning",
            access_log=False,
            proxy_headers=False,
            ws="none",
        )
        server = uvicorn.Server(config)

        def watch_stop():
            end = port_file.with_suffix(".stop")
            while not end.exists():
                time.sleep(0.25)
            server.should_exit = True

        threading.Thread(target=watch_stop, daemon=True).start()
        server.run(sockets=[sock])


@contextmanager
def engine(runtime):
    env = dict(
        os.environ,
        AMW_LOCAL_ENGINE_ONLY="1",
        AMW_RUNTIME_ROOT=str(runtime),
        AIMW_QUICK_UPLOAD_MAX_MIB="20",
        PYTHON_DOTENV_DISABLED="1",
        PYTHONIOENCODING="utf-8",
    )
    # Fit the measured 6 GiB card. An alternate host can override either value.
    env.setdefault("AMW_DEMUCS_SEGMENT", "3")
    env.setdefault("AMW_DEMUCS_SHIFTS", "0")
    for key in (TOKEN_NAME, "GROQ_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY"):
        env.pop(key, None)
    port_file = runtime / "engine.port"
    process = subprocess.Popen(
        [sys.executable, "-B", str(HERE), "--engine-child", str(port_file)],
        cwd=ENGINE_DIR,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    try:
        yield process, port_file
    finally:
        if process.poll() is None:
            port_file.with_suffix(".stop").touch()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=10)


async def pause(seconds, stop):
    end = time.monotonic() + seconds
    while not stop.exists() and time.monotonic() < end:
        await asyncio.sleep(min(1, max(0, end - time.monotonic())))


async def await_engine(client, process, port_file, stop):
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline and not stop.exists():
        if process.poll() is not None:
            break
        if port_file.exists():
            port = int(port_file.read_text(encoding="ascii"))
            url = f"http://127.0.0.1:{port}"
            try:
                status = await client.get(url + "/health", timeout=1)
                if status.status_code == 200 and status.json() == {"status": "ok"}:
                    return url
            except (httpx.HTTPError, ValueError):
                pass
        await asyncio.sleep(0.25)
    if not stop.exists():
        raise worker.WorkerError("The private loopback engine didn't become ready.")


async def supervise(runtime, stop, token, hours, dry_run):
    deadline = time.monotonic() + hours * 3600
    with engine(runtime) as (process, port_file):
        async with httpx.AsyncClient(
            follow_redirects=False, trust_env=False, verify=ssl.create_default_context()
        ) as client:
            base_url = await await_engine(client, process, port_file, stop)
            if base_url is None:
                return
            if dry_run:
                print(
                    "Verified private loopback engine; no cloud requests.", flush=True
                )
                return
            config = worker.Config(token, base_url, runtime)
            delay = 15
            latest = None
            while time.monotonic() < deadline and not stop.exists():
                if process.poll() is not None:
                    raise worker.WorkerError("The private loopback engine stopped.")
                try:
                    outcome = await worker.run_once(client, config)
                except (httpx.HTTPError, TimeoutError, worker.WorkerError):
                    outcome = "waiting for queue"
                if outcome != latest or outcome in {"completed", "failed"}:
                    print(f"Preview worker: {outcome}.", flush=True)
                latest = outcome
                # Back off without starting a second GPU job or retrying the same
                # uncertain completion; only the queue controls lease recovery.
                await pause(min(delay, max(0, deadline - time.monotonic())), stop)
                delay = (
                    min(delay * 2, 60)
                    if outcome in {"idle", "waiting for queue"}
                    else 15
                )


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="One independent local worker for Workstation Preview."
    )
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument(
        "--dry-run",
        action="store_true",
        help="Verify only the private engine; no queue access.",
    )
    modes.add_argument(
        "--status",
        action="store_true",
        help="Check if the supervisor holds the local lock.",
    )
    modes.add_argument(
        "--stop",
        action="store_true",
        help="Finish current job, then shut down the engine.",
    )
    modes.add_argument("--engine-child", type=Path, help=argparse.SUPPRESS)
    parser.add_argument(
        "--hours", type=int, default=12, choices=range(1, 25), metavar="1..24"
    )
    args = parser.parse_args(argv)
    if args.engine_child:
        engine_child(args.engine_child)
        return 0
    try:
        base = (
            Path(os.environ["LOCALAPPDATA"])
            / "AiMusicWorkstation"
            / "workspace-preview"
        )
        token = os.environ.pop(TOKEN_NAME, "")
        if not (args.stop or args.status or args.dry_run):
            worker.Config(token)
        if not base.exists() and (args.status or args.stop):
            print("Preview worker is not running.")
            return 0
        base.mkdir(parents=True, exist_ok=True)
        stop = base / "stop.request"
        with instance_lock(base / "supervisor.lock") as got_lock:
            if not got_lock:
                if args.stop:
                    stop.touch()
                    print("Preview worker will stop after the current job.")
                else:
                    print("Preview worker is already running.")
                return 0 if args.stop or args.status else 1
            if args.stop or args.status:
                print("Preview worker is not running.")
                return 0
            stop.unlink(missing_ok=True)
            try:
                with tempfile.TemporaryDirectory(
                    prefix="runtime-", dir=base
                ) as directory:
                    asyncio.run(
                        supervise(
                            Path(directory), stop, token, args.hours, args.dry_run
                        )
                    )
            finally:
                stop.unlink(missing_ok=True)
        return 0
    except KeyboardInterrupt:
        return 130
    except Exception:
        # Do not log request URLs, headers, keys or subprocess output.
        print(
            "Preview worker stopped; check its private engine and configuration.",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())

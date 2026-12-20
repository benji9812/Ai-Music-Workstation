"""Windows integration test: real isolated engine, mocked remote queue."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

import httpx


HERE = Path(__file__).resolve().parent
MOCK_QUEUE = """
import supervisor
async def idle(*args):
    return 'idle'
supervisor.worker.run_once = idle
raise SystemExit(supervisor.main(['--hours', '1']))
"""


def command(action, env):
    return subprocess.run(
        [sys.executable, "-B", "supervisor.py", action],
        cwd=HERE,
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
        check=True,
    ).stdout


@unittest.skipUnless(os.name == "nt", "Windows supervisor")
class SupervisorLifecycleTests(unittest.TestCase):
    def test_single_process_stop_and_restart(self):
        with tempfile.TemporaryDirectory() as appdata:
            env = dict(
                os.environ, LOCALAPPDATA=appdata, AIMW_PREVIEW_WORKER_TOKEN="0" * 64
            )
            runs = Path(appdata) / "AiMusicWorkstation" / "workspace-preview"
            for _ in range(2):
                with subprocess.Popen(
                    [sys.executable, "-B", "-c", MOCK_QUEUE],
                    cwd=HERE,
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                ) as proc:
                    port = None
                    try:
                        with httpx.Client(trust_env=False) as client:
                            deadline = time.monotonic() + 60
                            while time.monotonic() < deadline and proc.poll() is None:
                                files = list(runs.glob("runtime-*/engine.port"))
                                if files:
                                    port = int(files[0].read_text(encoding="ascii"))
                                    try:
                                        result = client.get(
                                            f"http://127.0.0.1:{port}/health", timeout=1
                                        )
                                        if result.json() == {"status": "ok"}:
                                            break
                                    except (httpx.HTTPError, ValueError):
                                        pass
                                time.sleep(0.25)
                            else:
                                self.fail("Isolated engine did not become ready.")
                        self.assertIn("already running", command("--status", env))
                        self.assertIn("stop after", command("--stop", env))
                        stdout, stderr = proc.communicate(timeout=15)
                        self.assertEqual(proc.returncode, 0, (stdout, stderr))
                    finally:
                        if proc.poll() is None:
                            proc.kill()
                            proc.wait(timeout=10)
                    self.assertIn("not running", command("--status", env))
                    self.assertEqual(list(runs.glob("runtime-*")), [])
                    with httpx.Client(trust_env=False) as client:
                        with self.assertRaises(httpx.ConnectError):
                            client.get(f"http://127.0.0.1:{port}/health", timeout=4)


if __name__ == "__main__":
    unittest.main()

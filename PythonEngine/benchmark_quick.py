"""Local-only quick analysis baseline; no credentials, uploads to cloud, or database."""
import argparse
import io
import json
import statistics
import subprocess
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

with patch("dotenv.load_dotenv", return_value=False):
    import main


def make_fixture(path: Path, duration: int) -> bytes:
    rate = 22050
    t = np.arange(rate * duration, dtype=np.float64) / rate
    pulse = np.exp(-18 * (t % 0.5))
    progression = np.array([[130.81, 164.81, 196.00], [110.00, 130.81, 164.81],
                            [87.31, 110.00, 130.81], [98.00, 123.47, 146.83]])
    notes = progression[(t / 2).astype(int) % len(progression)]
    audio = 0.11 * np.sum(np.sin(2 * np.pi * notes * t[:, None]), axis=1)
    audio *= 0.65 + 0.35 * pulse
    audio += 0.40 * pulse * np.sin(2 * np.pi * 66 * t)
    wav = io.BytesIO()
    sf.write(wav, audio, rate, format="WAV")
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "wav", "-i", "pipe:0",
         "-codec:a", "libmp3lame", "-b:a", "96k", str(path)],
        input=wav.getvalue(), check=True, timeout=30,
    )
    return path.read_bytes()


def run(duration: int, warm_runs: int) -> None:
    with tempfile.TemporaryDirectory(prefix="aimw-benchmark-") as folder:
        fixture = make_fixture(Path(folder) / "fixture.mp3", duration)
        warm = []
        failures = 0
        with (
            patch.object(main, "UPLOAD_DIR", folder),
            patch.object(main, "OUT_DIR", folder),
            patch.object(main, "log_step"),
            TestClient(main.app) as client,
        ):
            for index in range(warm_runs + 1):
                started = time.perf_counter()
                response = client.post("/analyze-quick", files={"file": ("sample.mp3", fixture, "audio/mpeg")})
                wall = time.perf_counter() - started
                if response.status_code != 200:
                    failures += 1
                    print(json.dumps({"run": index, "http": response.status_code}), flush=True)
                    continue
                result = response.json()
                print(json.dumps({"run": index, "cold_process": index == 0,
                                  "wall_s": round(wall, 3), "audio_s": result["duration_seconds"],
                                  "bpm": result["bpm"], "key": result["key"]}), flush=True)
                if abs(result["duration_seconds"] - duration) > 0.2:
                    raise RuntimeError("Unexpected media duration")
                if index:
                    warm.append(wall)
            print(json.dumps({
                "warm_runs": len(warm), "failed": failures,
                "warm_median_s": round(statistics.median(warm), 3) if warm else None,
                "warm_p95_s": round(float(np.percentile(warm, 95)), 3) if warm else None,
                "warm_seconds_per_audio_min": round(statistics.median(warm) * 60 / duration, 3) if warm else None,
                "external_requests": 0,
            }), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=180, choices=range(5, 241), metavar="5–240")
    parser.add_argument("--warm-runs", type=int, default=20, choices=range(0, 31), metavar="0–30")
    args = parser.parse_args()
    run(args.seconds, args.warm_runs)

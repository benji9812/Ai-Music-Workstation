"""Synthetic local quick analysis, CUDA separation, MP3 durations and seeking."""
import argparse
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path


def run(seconds: int) -> None:
    config = subprocess.run(
        ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
        capture_output=True, text=True, timeout=5, check=True,
    )
    if int(config.stdout.splitlines()[0]) < 1400:
        raise SystemExit("At least 1400 MiB of free GPU memory is required for this test.")
    # No provider keys or records are needed, and no model should be downloaded.
    if not (Path.home() / ".cache/torch/hub/checkpoints/955717e8-8726e21a.th").is_file():
        raise SystemExit("The htdemucs weights must already be cached.")
    os.environ.update({
        "AMW_DEMUCS_DEVICE": "cuda", "AMW_DEMUCS_SEGMENT": "3", "AMW_DEMUCS_SHIFTS": "0",
        "PYTHON_DOTENV_DISABLED": "1",
    })
    os.environ.pop("TORCH_HOME", None)

    import soundfile as sf
    from fastapi.testclient import TestClient

    with tempfile.TemporaryDirectory(prefix="aimw-route-cuda-") as directory:
        os.environ["AMW_RUNTIME_ROOT"] = directory
        from benchmark_quick import make_fixture, main

        assert Path(main.UPLOAD_DIR).parent == Path(directory)
        fixture = make_fixture(Path(directory) / "fixture.mp3", seconds)
        with TestClient(main.app) as client:
            start = time.perf_counter()
            upload = client.post("/analyze-quick", files={"file": ("demo.mp3", fixture, "audio/mpeg")})
            upload.raise_for_status()
            quick = upload.json()
            assert quick["status"] == "success" and abs(quick["duration_seconds"] - seconds) < 0.2
            quick_elapsed = time.perf_counter() - start
            names = ["bass", "drums", "other", "vocals"]
            separate = client.post("/separate-stems", json={"file_path": quick["original_path"], "stems": names})
            separate.raise_for_status()
            results = separate.json()
            assert results["status"] == "success"
            tracks = {}
            for name, audio_url in results["extracted_stems"].items():
                part = client.get(audio_url, headers={"Range": "bytes=0-2047"})
                assert part.status_code == 206 and len(part.content) == 2048
                info = sf.info(Path(main.OUT_DIR) / audio_url.removeprefix("/audio/"))
                assert abs(info.duration - seconds) < 0.4
                tracks[name] = round(info.duration, 2)
            assert set(tracks) == set(names)
            print(json.dumps({"quick_s": round(quick_elapsed, 2),
                              "separate_s": results["analysis_time_seconds"],
                              "total_s": round(time.perf_counter() - start, 2),
                              "mp3_stems": tracks, "range_http": 206}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=180, choices=range(5, 241), metavar="5–240")
    run(parser.parse_args().seconds)

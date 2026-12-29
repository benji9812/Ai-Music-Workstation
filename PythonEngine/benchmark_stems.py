"""Synthetic local quick analysis, CUDA separation, MP3 durations and seeking."""
import argparse
import json
import os
import subprocess
import sys
import tempfile
from unittest.mock import patch
import time
from pathlib import Path


def profile_child(report: Path, args: list[str]) -> None:
    """Instrument the pinned Demucs CLI only inside the synthetic benchmark."""
    started = time.perf_counter()
    import demucs.separate as cli
    from verified_demucs import get_model_from_args, load_track, save_pcm

    timings = {"imports_s": time.perf_counter() - started}

    def measure(name, function):
        def timed(*args, **kwargs):
            before = time.perf_counter()
            result = function(*args, **kwargs)
            timings[name] = timings.get(name, 0) + time.perf_counter() - before
            return result
        return timed

    with (
        patch.object(cli, "get_model_from_args", measure("model_load_s", get_model_from_args)),
        patch.object(cli, "load_track", measure("decode_s", load_track)),
        patch.object(cli, "apply_model", measure("inference_s", cli.apply_model)),
        patch.object(cli, "save_audio", measure("pcm_write_s", save_pcm)),
    ):
        cli.main(args)
    report.write_text(json.dumps({key: round(value, 3) for key, value in timings.items()}))


def run(seconds: int) -> None:
    config = subprocess.run(
        ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
        capture_output=True, text=True, timeout=5, check=True,
    )
    if int(config.stdout.splitlines()[0]) < 1400:
        raise SystemExit("At least 1400 MiB of free GPU memory is required for this test.")
    # No provider keys or records are needed, and no model should be downloaded.
    model_dir = Path(os.getenv("AMW_DEMUCS_MODEL_DIR", Path.home() / ".cache/torch/hub/checkpoints"))
    if not (model_dir / "955717e8-8726e21a.th").is_file():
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
            report = Path(directory) / "timings.json"
            launch = subprocess.run

            def profile(cmd, **kwargs):
                if cmd[0] == sys.executable and Path(cmd[1]).name == "verified_demucs.py":
                    cmd = [sys.executable, __file__, "--profile-child", str(report), *cmd[2:]]
                return launch(cmd, **kwargs)

            with patch.object(main.subprocess, "run", side_effect=profile):
                separate = client.post("/separate-stems", json={"file_path": quick["original_path"], "stems": names})
            ready = time.perf_counter() - start
            separate.raise_for_status()
            results = separate.json()
            assert results["status"] == "success"
            tracks = {}
            for name, audio_url in results["extracted_stems"].items():
                part = client.get(audio_url, headers={"Range": "bytes=0-2047"})
                assert part.status_code == 206 and len(part.content) == 2048
                info = sf.info(Path(main.OUT_DIR) / audio_url.removeprefix("/audio/"))
                assert info.samplerate == 44100 and info.channels == 2
                assert abs(info.duration - seconds) < 0.05
                tracks[name] = round(info.duration, 2)
            assert set(tracks) == set(names)
            print(json.dumps({"quick_s": round(quick_elapsed, 2),
                              "separate_s": results["analysis_time_seconds"],
                              "total_s": round(ready, 2),
                              **json.loads(report.read_text()),
                              "mp3_stems": tracks, "range_http": 206}), flush=True)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--profile-child"]:
        profile_child(Path(sys.argv[2]), sys.argv[3:])
        sys.exit(0)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=180, choices=range(5, 241), metavar="5–240")
    run(parser.parse_args().seconds)

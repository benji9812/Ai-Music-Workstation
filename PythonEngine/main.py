import asyncio
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import warnings
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from functools import lru_cache
from pathlib import Path, PureWindowsPath
from typing import List, Optional

try:
    import allin1  # pyright: ignore[reportMissingImports]

    ALLIN1_AVAILABLE = True
except ImportError:
    allin1 = None
    ALLIN1_AVAILABLE = False

try:
    import essentia.standard as es  # pyright: ignore[reportMissingImports]

    ESSENTIA_AVAILABLE = True
except ImportError:
    es = None
    ESSENTIA_AVAILABLE = False
import librosa
import numpy as np
import soundfile as sf
import uvicorn
from dotenv import load_dotenv
from fastapi import (
    FastAPI,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel
from verified_demucs import UNVERIFIED_MODEL_EXIT

warnings.filterwarnings("ignore")

BASE_DIR = Path(__file__).resolve().parent
# Load environment variables from both root and local .env if available
load_dotenv(dotenv_path=BASE_DIR.parent / ".env")
load_dotenv(dotenv_path=BASE_DIR / ".env")

_runtime_root = os.getenv("AMW_RUNTIME_ROOT")
RUNTIME_ROOT = Path(_runtime_root).expanduser().resolve() if _runtime_root else BASE_DIR
UPLOAD_DIR = os.path.join(RUNTIME_ROOT, "temp_uploads")
OUT_DIR = os.path.join(RUNTIME_ROOT, "separated")
os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(OUT_DIR, exist_ok=True)
os.environ["PATH"] += os.pathsep + str(BASE_DIR)

NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "Bb", "B"]
DEMUCS_MODEL = "htdemucs_6s"
DEMUCS_CORE_MODEL = "htdemucs"
DEMUCS_CORE_STEMS = ("vocals", "drums", "bass", "other")
DEMUCS_ALL_STEMS = (*DEMUCS_CORE_STEMS, "guitar", "piano")
DEMUCS_LOCK = threading.Lock()
DEMUCS_TIMEOUT_SECONDS = 900
TARGET_AUDIO_SR = 44100

AUDIO_LOAD_SR = 22050
AUDIO_LOAD_MONO = True
AUDIO_ANALYZE_DURATION = None
AUDIO_CHORDS_DURATION = None
WHISPER_SR = 16000

COMMON_FALSE_POSITIVES = {
    "you",
    "i",
    "the",
    "a",
    "it",
    "me",
    "my",
    "in",
    "to",
    "is",
    "on",
    "that",
    "this",
    "for",
}

# --- CORS middleware for web frontend support ---
origins = [
    "https://ai-music-workstation.vercel.app",
    "http://localhost:5173",
]


@asynccontextmanager
async def lifespan(app: FastAPI):  # pyright: ignore[reportUnusedParameter]
    ensure_runtime_dirs()
    print("🚀 AI Music Engine starting up...", flush=True)
    yield
    print("🛑 AI Music Engine shutting down...", flush=True)


app = FastAPI(title="AI Music Engine", lifespan=lifespan)
if os.getenv("AMW_LOCAL_ENGINE_ONLY") == "1":
    from starlette.middleware.trustedhost import TrustedHostMiddleware
    from starlette.responses import JSONResponse

    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])

    @app.middleware("http")
    async def require_local_gateway(request: Request, call_next):
        if (
            request.headers.get("origin")
            or request.headers.get("sec-fetch-site") == "cross-site"
        ):
            return JSONResponse(
                {"detail": "Use the local Workstation gateway."}, status_code=403
            )
        return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_methods=["*"],
    allow_headers=["*"],
)


AUDIO_TYPES = {
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".flac": "audio/flac",
    ".mp4": "audio/mp4", ".m4a": "audio/mp4", ".webm": "audio/webm",
    ".ogg": "audio/ogg", ".opus": "audio/ogg", ".aac": "audio/aac",
    ".aiff": "audio/aiff", ".aif": "audio/aiff", ".wma": "audio/x-ms-wma",
}


@app.get("/audio/{filename}")
async def get_audio_upload(filename: str):
    """Serve original audio files from UPLOAD_DIR with range support."""
    media_type = AUDIO_TYPES.get(Path(filename).suffix.lower())
    file_path = resolve_uploaded_audio_path(filename) if media_type else None
    if not file_path:
        raise HTTPException(status_code=404, detail="File not found")

    return FileResponse(
        file_path,
        media_type=media_type,
        headers={"Accept-Ranges": "bytes"},
    )


def resolve_stem_audio_path(model: str, folder: str, filename: str) -> Optional[Path]:
    # Validate all URL components before using Windows filesystem APIs.
    if model not in {DEMUCS_CORE_MODEL, DEMUCS_MODEL}:
        return None
    if not re.fullmatch(r"[A-Za-z0-9._ -]{1,255}", folder):
        return None
    if folder != folder.strip() or folder.endswith(".") or PureWindowsPath(folder).is_reserved():
        return None
    allowed = DEMUCS_CORE_STEMS if model == DEMUCS_CORE_MODEL else DEMUCS_ALL_STEMS
    if filename not in {f"{stem}.mp3" for stem in allowed}:
        return None
    try:
        root = Path(OUT_DIR).resolve()
        expected = root / model / folder / filename
        resolved = expected.resolve(strict=True)
        if resolved == expected and resolved.is_file():
            return resolved
    except (OSError, RuntimeError):
        pass
    return None


@app.api_route("/audio/{model}/{folder}/{filename}", methods=["GET", "HEAD"])
async def get_stem_audio(model: str, folder: str, filename: str):
    file_path = resolve_stem_audio_path(model, folder, filename)
    if file_path is None:
        raise HTTPException(status_code=404, detail="File not found")
    return FileResponse(file_path, media_type="audio/mpeg", headers={"Accept-Ranges": "bytes"})

# --- Background job tracking ---
jobs: dict = {}  # job_id -> { status, stage, progress, result, error }


def job_update(job_id: str, stage: str, progress: int = -1, status: str = "running"):
    if job_id in jobs:
        jobs[job_id]["stage"] = stage
        jobs[job_id]["status"] = status
        if progress >= 0:
            jobs[job_id]["progress"] = progress
        print(f"[job:{job_id}] {stage}", flush=True)


def ensure_runtime_dirs():
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)


def now():
    return time.time()


def elapsed(start):
    return round(time.time() - start, 2)


def log_step(message: str):
    print(message, flush=True)


def sanitize_filename(filename: str) -> str:
    if not filename:
        filename = "upload.mp3"
    filename = os.path.basename(filename)
    filename = re.sub(r"[^A-Za-z0-9._-]", "_", filename)
    name, ext = os.path.splitext(filename)
    if not ext:
        ext = ".mp3"
    unique = uuid.uuid4().hex[:8]
    return f"{name}_{unique}{ext}"


def resolve_uploaded_audio_path(file_path: str) -> Optional[str]:
    """Resolve a validated upload reference directly beneath UPLOAD_DIR."""
    if not file_path or file_path != file_path.strip():
        return None

    if "/" in file_path or "\\" in file_path:
        return None

    if PureWindowsPath(file_path).is_absolute():
        return None

    filename_match = re.fullmatch(r"[A-Za-z0-9._-]+", file_path)
    if not filename_match:
        return None

    validated_basename = filename_match.group(0)
    if validated_basename in {".", ".."}:
        return None

    try:
        trusted_upload_dir = Path(UPLOAD_DIR).resolve()
        for entry in trusted_upload_dir.iterdir():
            if entry.name != validated_basename:
                continue

            resolved_entry = entry.resolve()
            if resolved_entry.parent == trusted_upload_dir and resolved_entry.is_file():
                return str(resolved_entry)
    except OSError:
        return None

    return None


def cleanup_file(path: str):
    try:
        if path and os.path.exists(path):
            os.remove(path)
    except Exception as e:
        log_step(f"⚠️  Could not cleanup file {path}: {e}")


def require_file(path: str, label: str):
    if not os.path.exists(path):
        raise RuntimeError(f"{label} is missing: {path}")


def encode_stem(source: Path) -> Path:
    """Encode a staged PCM stem once, with gapless metadata on seekable output."""
    target = source.with_suffix(".mp3")
    result = subprocess.run(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-i", str(source),
            "-ar", str(TARGET_AUDIO_SR), "-ac", "2", "-codec:a", "libmp3lame",
            "-q:a", "2", str(target),
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=120,
        check=False,
    )
    if result.returncode or not target.is_file() or not target.stat().st_size:
        raise RuntimeError("Selected stem could not be encoded.")
    return target


@app.get("/health")
async def health():
    return {"status": "ok"}


@lru_cache(maxsize=1)
def get_gemini_client():
    from google import genai as google_genai

    api_key = os.getenv("GOOGLE_API_KEY")
    if not api_key:
        raise RuntimeError("GOOGLE_API_KEY is missing.")
    return google_genai.Client(api_key=api_key)


@lru_cache(maxsize=1)
def get_groq_client():
    from groq import Groq

    api_key = os.getenv("GROQ_API_KEY")
    if not api_key:
        raise RuntimeError("GROQ_API_KEY is missing.")
    log_step("✅ Groq Whisper Large v3 redo")
    return Groq(api_key=api_key)


def prepare_vocals_for_whisper(vocals_path: str):
    try:
        y, sr = librosa.load(
            vocals_path,
            sr=WHISPER_SR,
            mono=True,
            duration=AUDIO_ANALYZE_DURATION,
        )
        y = y / (np.max(np.abs(y)) + 1e-6)
        temp_path = vocals_path.replace(".mp3", "_clean.wav")
        sf.write(temp_path, y, sr)
        return temp_path
    except Exception as e:
        log_step(f"⚠️ prepare_vocals_for_whisper fallback: {e}")
        return vocals_path


def transcribe_with_groq(audio_path: str):
    groq_client = get_groq_client()
    with open(audio_path, "rb") as f:
        transcription = groq_client.audio.transcriptions.create(
            file=(os.path.basename(audio_path), f),
            model="whisper-large-v3",
            response_format="verbose_json",
            language="en",
        )
    segments = []

    # Robustly convert response to dict/object access
    if isinstance(transcription, dict):
        raw_segments = transcription.get("segments")
        raw_text = transcription.get("text", "")
    else:
        raw_segments = getattr(transcription, "segments", None)
        raw_text = getattr(transcription, "text", "")

    if raw_segments:
        for s in raw_segments:
            if isinstance(s, dict):
                start = s.get("start", 0.0)
                end = s.get("end", 0.0)
                text = s.get("text", "").strip()
            else:
                start = getattr(s, "start", 0.0)
                end = getattr(s, "end", 0.0)
                text = getattr(s, "text", "").strip()
            segments.append({"start": start, "end": end, "text": text})
    else:
        segments.append(
            {"start": 0.0, "end": 0.0, "text": raw_text.strip() if raw_text else ""}
        )
    return segments


def post_process_lyrics(lyrics: List[dict], audio_duration: float):
    """Validate and clean lyrics."""
    if not lyrics:
        return []

    # a. Remove lines where text is a single common false-positive word
    processed = []
    for seg in lyrics:
        text = seg["text"].strip().lower()
        if text in COMMON_FALSE_POSITIVES or not text:
            continue
        processed.append(seg)

    if not processed:
        return []

    # b. Ensure first lyric line starts at or before first vocal occurrence (handled by sorted start times)
    processed.sort(key=lambda x: x["start"])

    # c. Trim trailing lines after song effectively ended (last 2 seconds)
    max_time = audio_duration - 2.0
    processed = [s for s in processed if s["start"] < max_time]

    return processed


def detect_bpm_robust(y, sr):
    duration = librosa.get_duration(y=y, sr=sr)
    segments = [
        y[int(sr * duration * 0.10) : int(sr * duration * 0.35)],
        y[int(sr * duration * 0.35) : int(sr * duration * 0.65)],
        y[int(sr * duration * 0.65) : int(sr * duration * 0.90)],
    ]
    bpms = []
    for seg in segments:
        if len(seg) > sr * 5:
            t, _ = librosa.beat.beat_track(y=seg, sr=sr)
            bpms.append(float(np.atleast_1d(t)[0]))
    if not bpms:
        t, _ = librosa.beat.beat_track(y=y, sr=sr)
        bpm = float(np.atleast_1d(t)[0])
    else:
        bpm = float(np.median(bpms))
    if not np.isfinite(bpm) or bpm <= 0:
        return None
    while bpm > 140:
        bpm /= 2
    while bpm < 60:
        bpm *= 2
    return round(bpm, 1)


def detect_time_signature(y, sr, bpm):
    if bpm is None:
        return None
    try:
        hop_length = 512
        onset_env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=hop_length)
        ac = librosa.autocorrelate(onset_env, max_size=len(onset_env) // 2)
        beat_frames = int(round(60.0 * sr / (bpm * hop_length)))
        score_3 = float(ac[beat_frames * 3]) if beat_frames * 3 < len(ac) else 0
        score_4 = float(ac[beat_frames * 4]) if beat_frames * 4 < len(ac) else 0
        score_6 = float(ac[beat_frames * 6]) if beat_frames * 6 < len(ac) else 0
        best = max(score_3, score_4, score_6)
        margin = 0.15
        if best == score_3 and score_3 > score_4 * (1 + margin):
            return 3
        if best == score_6 and score_6 > score_4 * (1 + margin):
            return 6
        return 4
    except Exception:
        return None


def compute_librosa_chroma(y, sr):
    harmonic = librosa.effects.harmonic(y, margin=4)
    return librosa.feature.chroma_cqt(
        y=harmonic, sr=sr, hop_length=512, bins_per_octave=36
    )


def detect_key(file_path: str, shared_chroma=None):
    """Detect key/scale using Essentia KeyExtractor."""
    if ESSENTIA_AVAILABLE:
        try:
            # Load audio using Essentia's MonoLoader
            audio = es.MonoLoader(filename=file_path, sampleRate=44100)()  # pyright: ignore[reportOptionalMemberAccess]
            # Extract key and scale
            key, scale, strength = es.KeyExtractor()(audio)  # pyright: ignore[reportUnusedVariable, reportOptionalMemberAccess]

            # Format to match requested output (e.g. "C major", "C# minor")
            suffix = " minor" if scale == "minor" else " major"
            return f"{key}{suffix}"
        except Exception as e:
            log_step(f"⚠️ Essentia key detection failed: {e}. Falling back to librosa.")

    # Fallback to librosa if essentia is unavailable or fails
    try:
        if shared_chroma is None:
            y, sr = librosa.load(file_path, sr=22050, mono=True)
            chroma = compute_librosa_chroma(y, sr)
        else:
            chroma = shared_chroma()
        chroma_avg = np.mean(chroma, axis=1)
        major_profile = [
            6.35,
            2.23,
            3.48,
            2.33,
            4.38,
            4.09,
            2.52,
            5.19,
            2.39,
            3.66,
            2.29,
            2.88,
        ]
        minor_profile = [
            6.33,
            2.68,
            3.52,
            5.38,
            2.60,
            3.53,
            2.54,
            4.75,
            3.98,
            2.69,
            3.34,
            3.17,
        ]

        def correlations(profile):
            return [
                np.corrcoef(chroma_avg, np.roll(profile, i))[0, 1] for i in range(12)
            ]

        major_corrs = correlations(major_profile)
        minor_corrs = correlations(minor_profile)
        if not np.all(np.isfinite(major_corrs + minor_corrs)):
            return None
        if max(major_corrs) > max(minor_corrs):
            res = NOTES[np.argmax(major_corrs)] + " major"
        else:
            res = NOTES[np.argmax(minor_corrs)] + " minor"
        return res
    except Exception as e2:
        log_step(f"⚠️ Librosa fallback also failed: {e2}")
        return None


def get_chords(file_path: str, shared_chroma=None):
    """Detect chords using Essentia."""
    if ESSENTIA_AVAILABLE:
        try:
            # Load audio
            audio = es.MonoLoader(filename=file_path, sampleRate=44100)()  # pyright: ignore[reportOptionalMemberAccess]

            # Frame-based processing for HPCP
            hopSize = 2048
            frameSize = 4096

            # Algorithms
            windowing = es.Windowing(type="hann")  # pyright: ignore[reportOptionalMemberAccess]
            spectrum = es.Spectrum()  # pyright: ignore[reportOptionalMemberAccess]
            spectralPeaks = es.SpectralPeaks()  # pyright: ignore[reportOptionalMemberAccess]
            hpcp_calc = es.HPCP()  # pyright: ignore[reportOptionalMemberAccess]
            chords_det = es.ChordsDetection()  # pyright: ignore[reportOptionalMemberAccess]

            hpcps = []
            for frame in es.FrameGenerator(  # pyright: ignore[reportOptionalMemberAccess]
                audio, frameSize=frameSize, hopSize=hopSize, startFromZero=True
            ):
                spec = spectrum(windowing(frame))
                peaks, magnitudes = spectralPeaks(spec)
                hpcp = hpcp_calc(peaks, magnitudes)
                hpcps.append(hpcp)

            # Detect chords
            chords, strength = chords_det(hpcps)  # pyright: ignore[reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable, reportUnusedVariable]

            # Format output
            res = []
            prev_chord = None
            for i, chord in enumerate(chords):
                timestamp = float(i * hopSize / 44100.0)
                # Essentia returns chords like "C", "Cmin", "G#maj", etc.
                # We might want to normalize "min" to "m" and "maj" to ""
                normalized_chord = chord.replace("min", "m").replace("maj", "")

                if normalized_chord != prev_chord:
                    res.append({"time": timestamp, "chord": normalized_chord})
                    prev_chord = normalized_chord
            return res
        except Exception as e:
            log_step(
                f"⚠️ Essentia chord detection failed: {e}. Falling back to librosa."
            )

    # Fallback to current librosa-based logic
    try:
        sr = 22050
        if shared_chroma is None:
            y, sr = librosa.load(file_path, sr=sr, mono=True)
            chroma = compute_librosa_chroma(y, sr)
        else:
            chroma = shared_chroma()

        def classify_chord(c):
            best_score = -1
            best_chord = "C"
            for root in range(12):
                candidates = {
                    NOTES[root]: c[root % 12] + c[(root + 4) % 12] + c[(root + 7) % 12],
                    NOTES[root] + "m": c[root % 12]
                    + c[(root + 3) % 12]
                    + c[(root + 7) % 12],
                }
                for chord_name, score in candidates.items():
                    if score > best_score:
                        best_score = score
                        best_chord = chord_name
            return best_chord

        chords = []
        step = max(1, int(2.0 * sr / 512))
        prev_chord = None
        for i in range(0, chroma.shape[1], step):
            chord = classify_chord(chroma[:, i])
            timestamp = float(i * 512 / sr)
            if chord != prev_chord:
                chords.append({"time": timestamp, "chord": chord})
                prev_chord = chord
        return chords
    except Exception as e2:
        log_step(f"⚠️ Librosa chord fallback failed: {e2}")
        return []


def demucs_local_cli_options():
    device = os.getenv("AMW_DEMUCS_DEVICE")
    segment = os.getenv("AMW_DEMUCS_SEGMENT")
    shifts = os.getenv("AMW_DEMUCS_SHIFTS")
    options = []
    if device is not None:
        if device not in {"cpu", "cuda"}:
            raise ValueError("AMW_DEMUCS_DEVICE must be cpu or cuda.")
        options.extend(["--device", device])
    for name, value, flag, low, high in [
        ("AMW_DEMUCS_SEGMENT", segment, "--segment", 1, 7),
        ("AMW_DEMUCS_SHIFTS", shifts, "--shifts", 0, 10),
    ]:
        if value is not None:
            if len(value) > 2 or not re.fullmatch(r"[0-9]+", value):
                raise ValueError(
                    f"{name} must be a whole number between {low} and {high}."
                )
            number = int(value)
            if not low <= number <= high:
                raise ValueError(f"{name} must be between {low} and {high}.")
            options.extend([flag, str(number)])
    return options


def stem_audio_url(path: str) -> str:
    return "/audio/" + Path(path).relative_to(OUT_DIR).as_posix()


def run_demucs(
    file_path: str,
    stems_to_extract: Optional[List[str]] = None,
    job_id: Optional[str] = None,
):
    requested = DEMUCS_CORE_STEMS if stems_to_extract is None else stems_to_extract
    want_stems = list(dict.fromkeys(requested))
    if not want_stems or not set(want_stems).issubset(DEMUCS_ALL_STEMS):
        raise ValueError("Unsupported stem selection.")
    model = (
        DEMUCS_CORE_MODEL
        if set(want_stems).issubset(DEMUCS_CORE_STEMS)
        else DEMUCS_MODEL
    )
    cli_options = demucs_local_cli_options()

    if job_id:
        job_update(job_id, "Waiting for the local stem separator...")
    if not DEMUCS_LOCK.acquire(timeout=DEMUCS_TIMEOUT_SECONDS):
        raise RuntimeError("The stem separator is busy. Please try again.")
    try:
        # Keep new or incomplete files off the served path until the child succeeds.
        # A separate directory also prevents a narrow selection from deleting older outputs.
        output_dir = Path(OUT_DIR)
        output_dir.mkdir(parents=True, exist_ok=True)
        folder_name = Path(file_path).stem
        with tempfile.TemporaryDirectory(
            prefix="amw-demucs-", dir=output_dir.parent
        ) as stage:
            cmd = [
                sys.executable,
                str(BASE_DIR / "verified_demucs.py"),
                "-n",
                model,
                "-o",
                stage,
                *cli_options,
                "--",
                os.path.abspath(file_path),
            ]
            if job_id:
                job_update(job_id, "Separating stems (Demucs)...")
            started = time.perf_counter()
            try:
                completed = subprocess.run(
                    cmd,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=DEMUCS_TIMEOUT_SECONDS,
                    check=False,
                )
            except subprocess.TimeoutExpired:
                raise RuntimeError("Stem separation timed out.") from None
            if completed.returncode == UNVERIFIED_MODEL_EXIT:
                raise RuntimeError("Approved Demucs checkpoint missing or failed verification.")
            if completed.returncode != 0:
                raise RuntimeError(f"Demucs exited with code {completed.returncode}.")
            log_step(f"Demucs {model} finished in {time.perf_counter() - started:.2f}s")

            staged_folder = Path(stage, model, folder_name)
            sources = [staged_folder / f"{stem}.wav" for stem in want_stems]
            if not all(path.is_file() and path.stat().st_size for path in sources):
                raise RuntimeError("Demucs did not produce all requested stems.")

            # Finish every encode before publishing any changes to the current mix.
            encode_start = time.perf_counter()
            with ThreadPoolExecutor(max_workers=min(2, len(sources))) as pool:
                staged_files = dict(zip(want_stems, pool.map(encode_stem, sources)))
            log_step(f"Stem encoding finished in {time.perf_counter() - encode_start:.2f}s")
            final_folder = output_dir / model / folder_name
            final_folder.mkdir(parents=True, exist_ok=True)
            result = {}
            for stem, path in staged_files.items():
                target = final_folder / path.name
                os.replace(path, target)
                result[stem] = str(target)
            return result
    finally:
        DEMUCS_LOCK.release()


async def save_limited_upload(file: UploadFile, path: str, limit: int):
    written = 0
    with open(path, "xb") as target:
        while chunk := await file.read(256 * 1024):
            written += len(chunk)
            if written > limit:
                raise HTTPException(status_code=413, detail="Audio exceeds upload limit.")
            target.write(chunk)
    if not written:
        raise HTTPException(status_code=400, detail="Empty audio file.")


@app.post("/analyze-quick")
async def analyze_quick(
    request: Request,
    file: UploadFile = File(...),
    tempo: bool = Form(True),
    tonality: bool = Form(True),
    harmony: bool = Form(True),
):
    started = time.perf_counter()
    file_path = None
    outcome = "error"
    forwarded = request.headers.get("X-Correlation-ID", "")
    correlation_id = (
        forwarded if re.fullmatch(r"[a-f0-9]{32}", forwarded) else uuid.uuid4().hex
    )
    try:
        ensure_runtime_dirs()
        if not file.filename:
            raise HTTPException(status_code=400, detail="No file was sent.")
        safe_filename = sanitize_filename(file.filename)
        extension = Path(safe_filename).suffix
        file_path = os.path.join(UPLOAD_DIR, f"upload_{uuid.uuid4().hex}{extension}")
        try:
            max_upload_mib = min(
                20, max(1, int(os.getenv("AIMW_QUICK_UPLOAD_MAX_MIB", "6")))
            )
        except ValueError:
            max_upload_mib = 6
        max_upload_bytes = max_upload_mib * 1024 * 1024
        await save_limited_upload(file, file_path, max_upload_bytes)
        audio_duration = float(librosa.get_duration(path=file_path))
        if not np.isfinite(audio_duration) or not 0 < audio_duration <= 7200:
            raise HTTPException(status_code=422, detail="Invalid audio duration.")
        if tempo or tonality or harmony:
            y_audio, sr = librosa.load(
                file_path, sr=AUDIO_LOAD_SR, mono=AUDIO_LOAD_MONO,
                duration=AUDIO_ANALYZE_DURATION,
            )

        @lru_cache(maxsize=1)
        def shared_chroma():
            if sr == 22050 and AUDIO_LOAD_MONO and AUDIO_ANALYZE_DURATION is None:
                return compute_librosa_chroma(y_audio, sr)
            full_audio, full_sr = librosa.load(file_path, sr=22050, mono=True)
            return compute_librosa_chroma(full_audio, full_sr)

        bpm = detect_bpm_robust(y_audio, sr) if tempo else None
        time_signature = detect_time_signature(y_audio, sr, bpm) if tempo else None
        key = detect_key(file_path, shared_chroma) if tonality else None
        chords = get_chords(file_path, shared_chroma) if harmony else []

        def state(enabled, value):
            if not enabled:
                return "skipped"
            return "estimated" if value else "unavailable"

        outcome = "success"
        return {
            "status": "success",
            "bpm": bpm,
            "key": key,
            "time_signature": time_signature,
            "chords": chords,
            "lyrics": [],
            "stems_path": "",
            "original_path": os.path.basename(file_path),
            "duration_seconds": audio_duration,
            "analysis_status": {
                "bpm": state(tempo, bpm),
                "key": state(tonality, key),
                "chords": state(harmony, chords),
            },
            "analysis_time_seconds": round(time.perf_counter() - started, 3),
            "analysis_window_seconds": AUDIO_ANALYZE_DURATION,
        }
    except HTTPException as error:
        outcome = "invalid_input" if error.status_code < 500 else "error"
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Quick analysis failed.") from None
    finally:
        if outcome != "success" and file_path and os.path.isfile(file_path):
            try:
                os.unlink(file_path)
            except OSError:
                pass
        try:
            await file.close()
        finally:
            log_step(
                f"quick_analysis correlation_id={correlation_id} outcome={outcome} elapsed_ms={round((time.perf_counter() - started) * 1000)}"
            )


@app.post("/analyze")
async def analyze(
    file: UploadFile = File(...),
    title: Optional[str] = None,
    artist: Optional[str] = None,
):
    """Full analysis: Demucs stem separation + Whisper lyrics + BPM/key/chords."""
    total_start = now()
    file_path = None
    stems_folder = None
    try:
        ensure_runtime_dirs()
        if not file.filename:
            raise HTTPException(status_code=400, detail="No file was sent.")
        suffix = Path(sanitize_filename(file.filename)).suffix
        file_path = os.path.join(UPLOAD_DIR, f"upload_{uuid.uuid4().hex}{suffix}")
        await save_limited_upload(file, file_path, 20 * 1024 * 1024)

        load_start = now()
        y_audio, sr = librosa.load(
            file_path,
            sr=AUDIO_LOAD_SR,
            mono=AUDIO_LOAD_MONO,
            duration=AUDIO_ANALYZE_DURATION,
        )
        audio_duration = float(librosa.get_duration(y=y_audio, sr=sr))
        log_step(
            f"🎵 Audio loaded ({elapsed(load_start)}s), duration: {audio_duration:.2f}s"
        )

        bpm = detect_bpm_robust(y_audio, sr)
        time_signature = detect_time_signature(y_audio, sr, bpm)
        log_step(f"🥁 BPM: {bpm}, Time Signature: {time_signature}/4")

        key = detect_key(file_path)
        log_step(f"🎹 Key: {key}")

        chords = get_chords(file_path)
        log_step(f"🎸 Chords: {len(chords)} detected")

        demucs_start = now()
        extracted_stems = await asyncio.to_thread(run_demucs, file_path)
        stems_folder = (
            os.path.dirname(list(extracted_stems.values())[0])
            if extracted_stems
            else None
        )
        vocals_path = extracted_stems.get("vocals")
        log_step(f"🎚️ Demucs finished ({elapsed(demucs_start)}s)")

        lyrics = []
        # 1. Whisper transcription
        if vocals_path and provider_enabled("GROQ"):
            try:
                clean_vocals = prepare_vocals_for_whisper(vocals_path)
                lyrics = transcribe_with_groq(clean_vocals)
                if clean_vocals != vocals_path:
                    cleanup_file(clean_vocals)
                log_step(f"🗣️ Lyrics (Whisper): {len(lyrics)} segments")
            except Exception:
                log_step("Lyrics transcription unavailable.")

        # 2. Quality fixes
        lyrics = post_process_lyrics(lyrics, audio_duration)

        result = {
            "status": "success",
            "title": title or "",
            "artist": artist or "",
            "bpm": bpm,
            "key": key,
            "time_signature": time_signature,
            "chords": chords,
            "lyrics": lyrics,
            "stems_path": stems_folder or "",
            "extracted_stems": {
                stem: stem_audio_url(path) for stem, path in extracted_stems.items()
            },
            "original_path": os.path.basename(file_path),
            "duration_seconds": audio_duration,
            "analysis_time_seconds": elapsed(total_start),
            "analysis_window_seconds": AUDIO_ANALYZE_DURATION,
        }

        if stems_folder and os.path.isdir(stems_folder):
            json_path = os.path.join(stems_folder, "analysis.json")
            try:
                with open(json_path, "w") as f:
                    json.dump(result, f, indent=2)
                log_step(f"💾 Analysis JSON saved to {json_path}")
            except Exception as e:
                log_step(f"⚠️ Could not save analysis JSON: {e}")

        log_step(f"✅ /analyze finished in {elapsed(total_start)}s")
        return result
    except HTTPException:
        if file_path:
            cleanup_file(file_path)
        raise
    except Exception:
        if file_path:
            cleanup_file(file_path)
        raise HTTPException(status_code=500, detail="Analysis failed.") from None
    finally:
        try:
            await file.close()
        except Exception:
            pass


class SeparateStemsRequest(BaseModel):
    stems: List[str]
    file_path: str


@app.post("/separate-stems")
async def separate_stems(request_data: SeparateStemsRequest):
    total_start = now()
    try:
        ensure_runtime_dirs()

        stems_list = request_data.stems
        if not stems_list:
            detail = "No stems specified (stems_list is empty). Required: vocals, drums, etc."
            log_step(f"❌ 400 Bad Request: {detail}")
            raise HTTPException(status_code=400, detail=detail)

        if not set(stems_list).issubset(DEMUCS_ALL_STEMS):
            raise HTTPException(status_code=400, detail="Unsupported stem selection.")

        audio_file_path = resolve_uploaded_audio_path(request_data.file_path)

        if not audio_file_path:
            detail = "Uploaded audio file was not found."
            log_step(f"❌ 404 Not Found: {detail}")
            raise HTTPException(status_code=404, detail=detail)

        log_step(f"🎚️ Initiating stem separation for: {', '.join(stems_list)}")
        extracted_stems = await asyncio.to_thread(
            run_demucs, audio_file_path, stems_to_extract=stems_list
        )

        result_stems_urls = {
            stem: stem_audio_url(path) for stem, path in extracted_stems.items()
        }

        log_step(f"✅ /separate-stems finished in {elapsed(total_start)}s")
        return {
            "status": "success",
            "extracted_stems": result_stems_urls,
            "analysis_time_seconds": elapsed(total_start),
        }

    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Stem separation failed.") from None


def provider_enabled(provider: str) -> bool:
    # A configured key alone never authorizes a remote audio transfer.
    return (
        os.getenv(f"AMW_ENABLE_{provider}") == "1"
        and bool(os.getenv(f"{provider}_API_KEY"))
    )


def require_upload(reference: Optional[str]) -> str:
    path = resolve_uploaded_audio_path(reference or "")
    if not path:
        raise HTTPException(status_code=404, detail="Uploaded audio not found.")
    return path


class StructureRequest(BaseModel):
    artist: str
    title: str
    duration: float
    file_path: Optional[str] = None


@app.post("/structure")
async def structure(request: StructureRequest):
    """Song structure analysis via allin1 (local) with Gemini fallback."""
    sections = []
    used_method = "none"

    actual_path = require_upload(request.file_path)
    if not np.isfinite(request.duration) or request.duration <= 0:
        raise HTTPException(status_code=422, detail="Invalid duration.")

    # 1. Try allin1 (Local ML)
    if ALLIN1_AVAILABLE and actual_path:
        if os.path.exists(actual_path) and os.path.isfile(actual_path):
            try:
                log_step("Running local structure analysis.")
                # allin1.analyze returns a result object
                result = allin1.analyze(actual_path)  # pyright: ignore[reportOptionalMemberAccess]

                # Map allin1 segments to our format
                # Labels mapping: allin1 has many labels, we try to map to our 5 labels
                label_map = {
                    "intro": "Intro",
                    "verse": "Verse",
                    "chorus": "Chorus",
                    "bridge": "Bridge",
                    "outro": "Outro",
                    "solo": "Solo",
                    "silence": "Silence",
                }

                for segment in result.segments:
                    mapped_label = label_map.get(segment.label.lower(), "Unknown")
                    sections.append(
                        {
                            "label": mapped_label,
                            "start": float(segment.start),
                            "end": float(segment.end),
                        }
                    )

                if sections:
                    used_method = "allin1"
                    log_step("✅ Structure analysis completed via allin1")
                    return {
                        "status": "success",
                        "sections": sections,
                        "method": used_method,
                    }

            except Exception:
                log_step("Local structure analysis unavailable.")

    if not provider_enabled("GOOGLE"):
        raise HTTPException(status_code=503, detail="Structure analysis unavailable.")
    max_retries = 2
    for attempt in range(max_retries + 1):
        try:
            gemini = get_gemini_client()
            prompt = (
                f"Analyze the song structure of '{request.title}' by '{request.artist}'.\n"
                f"The total audio duration is exactly {request.duration:.1f} seconds.\n"
                "Provide a list of song sections using ONLY these labels: Intro, Verse, Chorus, Bridge, Outro.\n"
                "CRITICAL:\n"
                f"1. Sections must cover 0.0 to {request.duration:.1f} without gaps.\n"
                f"2. The last section MUST end at {request.duration:.1f}.\n"
                'Return a JSON array: [{"label": "...", "start": 0.0, "end": 10.0}, ...]\n'
                "Only return valid JSON, no extra text."
            )

            gemini_file = gemini.files.upload(file=actual_path)
            try:
                response = gemini.models.generate_content(
                    model="gemini-1.5-flash",
                    contents=[gemini_file, prompt],
                    config={"max_output_tokens": 8192},
                )
            finally:
                try:
                    gemini.files.delete(name=gemini_file.name)
                except Exception:
                    log_step("Remote file cleanup could not be confirmed.")

            raw = (response.text or "").strip()
            if not raw:
                raise ValueError("Empty response from Gemini")

            if raw.startswith("```"):
                raw = re.sub(r"^```[a-z]*\n?", "", raw)
                raw = re.sub(r"\n?```$", "", raw)
            raw = raw.strip()

            sections = json.loads(raw)
            if not isinstance(sections, list) or not sections or len(sections) > 500:
                raise ValueError("Invalid sections")
            previous = 0.0
            cleaned = []
            for item in sections:
                label = item["label"]
                start, end = float(item["start"]), float(item["end"])
                if label not in ("Intro", "Verse", "Chorus", "Bridge", "Outro") or not (
                    previous <= start < end <= request.duration
                ):
                    raise ValueError("Invalid section")
                cleaned.append({"label": label, "start": start, "end": end})
                previous = end
            return {"status": "success", "sections": cleaned, "method": "gemini_fallback"}
        except Exception:
            if attempt < max_retries:
                await asyncio.sleep(2 ** attempt)
    raise HTTPException(status_code=503, detail="Structure analysis unavailable.")


@app.post("/import-url")
@app.post("/import-url-async")
@app.post("/start-analyze-quick-job")
async def reject_unverified_import():
    """Only the isolated catalog can authorize an exact recording."""
    raise HTTPException(status_code=422, detail="exact_version_unverified")


class StartLyricsJobRequest(BaseModel):
    file_path: str


@app.post("/start-lyrics-job")
async def start_lyrics_job(request: StartLyricsJobRequest):
    file_path = require_upload(request.file_path)
    if not provider_enabled("GROQ"):
        raise HTTPException(status_code=503, detail="Lyrics transcription unavailable.")
    job_id = uuid.uuid4().hex[:12]
    jobs[job_id] = {
        "job_type": "lyrics",
        "status": "running",
        "stage": "⏳ Starting lyrics transcription...",
        "progress": 0,
        "result": None,
        "error": None,
    }

    def run_lyrics_job():
        total_start = now()
        try:
            ensure_runtime_dirs()
            job_update(job_id, "🗣️ Transcribing lyrics with Whisper...", progress=10)
            lyrics = transcribe_with_groq(file_path)
            audio_duration = float(librosa.get_duration(path=file_path))
            lyrics = post_process_lyrics(lyrics, audio_duration)

            jobs[job_id]["result"] = {"lyrics": lyrics}
            jobs[job_id]["status"] = "done"
            jobs[job_id]["stage"] = "✅ Lyrics transcription complete!"
            jobs[job_id]["progress"] = 100

            log_step(f"✅ Lyrics job {job_id} complete in {elapsed(total_start)}s")

        except Exception:
            jobs[job_id].update(status="error", error="Analysis unavailable.", stage="Failed")

    t = threading.Thread(target=run_lyrics_job, daemon=True)
    t.start()
    return {"job_id": job_id, "status": "started"}


@app.post("/start-structure-job")
async def start_structure_job(request: StructureRequest):
    require_upload(request.file_path)
    if not ALLIN1_AVAILABLE and not provider_enabled("GOOGLE"):
        raise HTTPException(status_code=503, detail="Structure analysis unavailable.")
    job_id = uuid.uuid4().hex[:12]
    jobs[job_id] = {
        "job_type": "structure",
        "status": "running",
        "stage": "⏳ Starting structure analysis...",
        "progress": 0,
        "result": None,
        "error": None,
    }

    def run_structure_job():
        total_start = now()
        try:
            job_update(job_id, "🧠 Analyzing song structure...", progress=10)

            res = asyncio.run(structure(request))
            jobs[job_id]["result"] = res
            jobs[job_id]["status"] = "done"
            jobs[job_id]["stage"] = "✅ Structure analysis complete!"
            jobs[job_id]["progress"] = 100

            log_step(f"✅ Structure job {job_id} complete in {elapsed(total_start)}s")

        except Exception:
            jobs[job_id].update(status="error", error="Analysis unavailable.", stage="Failed")

    t = threading.Thread(target=run_structure_job, daemon=True)
    t.start()
    return {"job_id": job_id, "status": "started"}


@app.get("/job-status/{job_id}")
async def job_status(job_id: str):
    """Poll status of a background import job."""
    if job_id not in jobs:
        raise HTTPException(status_code=404, detail="Job not found")
    job = jobs[job_id]
    return {
        "job_id": job_id,
        "job_type": job.get("job_type"),
        "status": job["status"],
        "stage": job["stage"],
        "progress": job.get("progress", 0),
        "result": job.get("result"),
        "error": job.get("error"),
    }


@app.get("/rescan-stems")
async def rescan_stems():
    """Find complete core stem sets; keep the legacy location when both exist."""
    found = {}
    for model in (DEMUCS_MODEL, DEMUCS_CORE_MODEL):
        base = Path(OUT_DIR, model)
        if not base.is_dir():
            continue
        for folder in sorted(base.iterdir()):
            if folder.name in found or not folder.is_dir():
                continue
            if all((folder / f"{stem}.mp3").is_file() for stem in DEMUCS_CORE_STEMS):
                found[folder.name] = {
                    "folder_name": folder.name,
                    "stems_path": str(folder),
                    "title": folder.name.replace("dl_", "").replace("_", " "),
                }
    log_step(f"Rescan found {len(found)} stem folders")
    return {"stems": list(found.values())}


@app.get("/analysis-data/{model}/{folder_name}")
async def get_analysis_data(model: str, folder_name: str):
    """Retrieve the analysis.json file for a given separated stem folder."""
    if model not in (DEMUCS_MODEL, DEMUCS_CORE_MODEL) or not re.fullmatch(
        r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", folder_name
    ):
        raise HTTPException(status_code=404, detail="Analysis data not found.")
    root = Path(OUT_DIR).resolve()
    path = root / model / folder_name / "analysis.json"
    if path.resolve() != path or not path.is_file():
        raise HTTPException(status_code=404, detail="Analysis data not found.")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise HTTPException(status_code=500, detail="Invalid analysis data.") from None


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 10000))
    uvicorn.run("main:app", host="127.0.0.1", port=port)

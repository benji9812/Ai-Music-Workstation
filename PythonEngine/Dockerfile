FROM python:3.11-slim

RUN apt-get update && apt-get install -y \
    ffmpeg \
    libsndfile1 \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt requirements-constraints.txt requirements-tooling.txt ./
RUN python -m pip install --no-cache-dir --only-binary=:all: -r requirements-tooling.txt \
    && python -m pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.13.0 torchaudio==2.11.0 \
    && python -m pip install --no-cache-dir -r requirements.txt \
    && python -m pip check

COPY main.py advanced_analysis.py verified_demucs.py ./

ENV AMW_RUNTIME_ROOT=/var/lib/aimw AMW_LOCAL_ENGINE_ONLY=1 PYTHON_DOTENV_DISABLED=1
RUN groupadd --system aimw \
    && useradd --system --gid aimw --home-dir /home/aimw --create-home aimw \
    && mkdir -p /var/lib/aimw \
    && chown aimw:aimw /var/lib/aimw
USER aimw

CMD sh -c "uvicorn main:app --host 127.0.0.1 --port ${PORT:-10000}"

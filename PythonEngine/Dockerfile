FROM python:3.11-slim

RUN apt-get update && apt-get install -y \
    ffmpeg \
    libsndfile1 \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt requirements-constraints.txt ./
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.7.1 torchaudio==2.7.1 \
    && pip install --no-cache-dir -r requirements.txt

COPY main.py advanced_analysis.py ./

ENV AMW_RUNTIME_ROOT=/var/lib/aimw
RUN groupadd --system aimw \
    && useradd --system --gid aimw --home-dir /home/aimw --create-home aimw \
    && mkdir -p /var/lib/aimw \
    && chown aimw:aimw /var/lib/aimw
USER aimw

EXPOSE 10000

CMD sh -c "uvicorn main:app --host 0.0.0.0 --port ${PORT:-10000}"

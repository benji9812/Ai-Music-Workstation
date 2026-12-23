# AI Music Workstation

A web workspace for practicing and analysing music. Import an approved recording, play the original, then choose which stems to separate. Quick analysis provides tempo, key and chords. An unverified link must never import a substitute.

## Project map

| Path | Responsibility |
|---|---|
| `AiMusicWorkstation.Web` | React/Vite web app, playback, mixer, and import UI; deployed on Vercel |
| `AiMusicWorkstation.Api` | ASP.NET Core API for the existing library and analysis integration |
| `AiMusicWorkstation.{Application,Domain,Infrastructure}` | Use cases, entities, database and external-service adapters |
| `PythonEngine` | FastAPI engine, basic analysis, Demucs, and local audio processing |
| `infra/compute/workspace-preview` | Isolated test queue, private storage contracts, supervised PC worker and regression tests |
| `scripts` | Local-only startup and Preview worker utilities |

## Run and verify

- Frontend: use Node 24 and run `npm ci`, `npm run lint`, `npm test`, and `npm run build` from `AiMusicWorkstation.Web`. Keep the development server listening on loopback.
- API: install the .NET 10 SDK and run `dotnet test AiMusicWorkstation.slnx -c Release`.
- Engine: Python 3.11 and FFmpeg. Follow [local engine setup](infra/compute/CLEAN-BETA.md), then run `python -m pytest -q PythonEngine`.
- SQL and Edge tests: in `infra/compute/workspace-preview`, run `npm ci --ignore-scripts` and `npm test`. These tests use an embedded database and mocked requests, not a production account.
- Full flow: see [Deploy and test](DEPLOYMENT_INSTRUCTIONS.md) and the [private Preview runbook](infra/compute/workspace-preview/README.md).

## Current scope

Vercel hosts the web app. Supabase Preview holds test authentication, queue state and private audio assets. Jobs run on a local GPU worker that connects out; the Python engine is on loopback only. The endpoint contract can support a different worker later without changing the frontend.

The strict Preview accepts one rights-reviewed Audius recording. It is not a Spotify downloader and does not search for alternative recordings. The old Azure backend is not part of this design. Do not commit credentials, private audio, signed file URLs or machine-local environment files. See [SECURITY.md](SECURITY.md) for containment and release rules.

The supported link flow runs through the isolated catalog. The older Python
and gateway URL routes return HTTP 422 without reading a remote source or
creating jobs. Spotify IDs may identify metadata only. Local files, existing
library playback and the approved Enlia fixture remain separate paths.
See [beta checkpoints](infra/compute/BETA-CHECKS.md).

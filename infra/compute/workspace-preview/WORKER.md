# Local Python worker for Workstation Preview

This worker only accepts work from the isolated `workspace-preview` Edge endpoint. The Windows supervisor can start the engine and poll automatically for a bounded session. It does not configure a Windows Service, Scheduled Task, or sign-in hook.

## Windows: start, stop, verify

From the checkout, use `./scripts/Start-WorkspacePreviewWorker.ps1` in PowerShell 7. To select a separately verified environment, pass `-PythonPath <absolute-path-to-python.exe>`. Leave the existing development environment untouched. Start mutating Preview jobs only after securely provisioning `AIMW_PREVIEW_WORKER_TOKEN` to that PowerShell process. Do not type the secret into command history, put it on a command line, or persist it in a repo, PowerShell profile, scheduled task, or system environment.

- `-DryRun`: start the private loopback engine, check its health and shut it down. No token, queue, Supabase or external inference is used.
- No flags: start a windowless session for up to 12 hours. `-Hours 1` through `-Hours 24` sets a different limit. Use `-Foreground` to see status transitions. Logging does not include user data or signed URLs.
- `-Status`: check the supervisor is running. This does not claim that a cloud queue is reachable.
- `-Stop`: request a graceful stop after the current job. Verify with `-Status` before restarting. No queued job is claimed after a stop request has been noticed. Polling backs off to 60 seconds when idle, and the PC must be powered on and awake.

A per-user lock prevents parallel supervisors. The worker starts one engine with an OS-assigned port bound only to `127.0.0.1`, does not pass its Preview token or known optional inference keys to the engine, and removes its exclusive runtime on graceful shutdown. A sudden process termination can leave private scratch files; clean an abandoned runtime only after verifying the process is stopped and no engine owns that directory. The Preview service does not use or change the separately running local development app.

## Manual worker

- Use the engine's Python 3.11+ environment with `httpx`.
- Start FastAPI on `127.0.0.1` (default worker port `8000`), set `AMW_LOCAL_ENGINE_ONLY=1`, set a unique absolute `AMW_RUNTIME_ROOT` outside the repository which both the engine and worker share, and use `AIMW_QUICK_UPLOAD_MAX_MIB=20`. The process supervising the engine should stop it and clean that dedicated runtime afterward, including after interrupted runs. Never point it at another instance's music folders.
- Pass `AMW_ENGINE_BASE_URL` (an explicit `http://127.0.0.1:PORT` override if needed), `AMW_LOCAL_ENGINE_ONLY=1`, `AMW_RUNTIME_ROOT` and the isolated `AIMW_PREVIEW_WORKER_TOKEN` to the worker in its process environment. Never write the token to the repository, print it, or use a production credential.
- One attempt: `python infra/compute/workspace-preview/worker.py`. Optional bounded polling: `--polls 12` (maximum 12 attempts, five seconds between attempts). Queue statuses are the only output.
- Inputs and each derived stem are bounded to 20 MiB in transit. Signed object paths are pinned by project, bucket, job, lease, and exact stem name. Raw media goes only to private isolated objects and to the loopback engine. Worker temp files are deleted on normal or handled failure; engine outputs are cleaned by the worker where it knows their exact paths and the dedicated runtime teardown remains required. Cloud retention is managed by the isolated backend.
- Quick analysis never calls Demucs. Explicit stem jobs use vocals, drums, bass and other only. No package install, queue request, network, GPU, or credentials are required by the mocked tests:

```powershell
$env:PYTHONDONTWRITEBYTECODE = '1'
python -m unittest discover -s infra/compute/workspace-preview -p test_worker.py -v
```

[Supabase Storage signed uploads](https://supabase.com/docs/reference/javascript/storage-from-uploadtosignedurl) · [Storage client implementation](https://github.com/supabase/storage-js/blob/main/src/packages/StorageFileApi.ts)

## Reproduce the local timing and change hosts

Use the engine environment and a cached htdemucs model. From PythonEngine run
`python benchmark_stems.py --seconds 180` and
`python benchmark_quick.py --seconds 180 --warm-runs 3` on an idle GPU.
The supervisor defaults to 3-second segments and zero random shifts. The CLI
chooses the available device. The benchmark explicitly requires CUDA.
Demucs still computes all components. Private temporary PCM files are discarded
after at most two concurrent FFmpeg encoders produce the requested tracks.

To relocate, stop the old supervisor and verify shutdown. On the replacement
host use the same pinned Python dependencies, FFmpeg with libmp3lame,
preloaded approved weights, loopback engine and private scratch directory.
Use the manual runner above on Linux with a single bounded process under
a supervisor. Allow only outbound access to the isolated HTTPS endpoints
and approved provider. Provision the worker token at runtime. Start with
a health check and one synthetic job, verify the lease, cleanup and HTTP 206,
then enable bounded polling. No browser endpoint or database change is needed.

## Verified local model artifacts

The worker executes `PythonEngine/verified_demucs.py` through the engine.
There is no runtime model download. Keep approved checkpoints provisioned
in the Torch hub checkpoints directory or set `AMW_DEMUCS_MODEL_DIR` to an
absolute directory shared by the engine's read-only model store. For Docker,
mount this directory read-only and use a separate writable runtime.
The official Demucs file list and HTTPS model host supply:

| Model | Checkpoint | Bytes | SHA-256 |
| --- | --- | ---: | --- |
| htdemucs | 955717e8-8726e21a.th | 84141911 | 8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4 |
| htdemucs_6s | 5c90dfd2-34c22ccb.th | 54996327 | 34c22ccb381c6f9fdbf324f04e1e2fe21aaaf293f5ded163a162697ff9a02ddd |

Both were independently downloaded over verified HTTPS on 2026-12-23
from `https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/` and
the first hash matched the existing cached model. Only the exact bytes
are accepted. The loader reads its verified private temporary copy and
rejects missing or changed models before deserialization. The temporary
copy does not persist after loading. No model file belongs in Git.

These are trusted serialized Python model packages; this restriction
contains the checkpoint attack path but does not remediate PyTorch's
other published advisories. See [the PyTorch advisory](https://github.com/pytorch/pytorch/security/advisories/GHSA-63cw-57p8-fm3p)
and the [upstream model list](https://github.com/facebookresearch/demucs/blob/main/demucs/remote/files.txt).

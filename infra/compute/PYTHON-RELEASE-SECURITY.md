# Python release security review — 2026-12-23

## Audit scope and decision

The original 19 findings refer to **19 distinct pinned package names**,
each potentially carrying several advisory records. GHSA and PYSEC aliases
can describe the same vulnerability. The review used the version-specific
PyPI JSON advisory feed, installed distribution metadata and platform
markers. The old Windows environment had 128 distributions. The graph
for the reviewed requirements identified 64 runtime, four additional test
and ten additional optional provider packages. The six other affected
constraints were outside these graphs. The experimental allin1 stack was
not installed or validated. Linux marker evaluation of the existing
metadata found none of the six inactive packages in the selected graph;
a native Linux/Docker installation still needs validation.

The existing development environment remains untouched. A separate
environment reproduced the original Torch 2.7.1+cu118 stack and then
installed the selected updates in groups. Public PyPI wheel bytes were
obtained using validated HTTPS and checked against the exact release's
SHA-256 before offline installation. pip's initial certificate failure
did not lead to a disabled TLS check. A separate 2.13.0+cu126 candidate
used the official PyTorch index's pinned wheel hashes.

| Scope and original version | Resolution | Actual use and attack surface |
| --- | --- | --- |
| anyio 4.13.0 | 4.14.2 | HTTPX/Starlette async dependency. IDNA TLS mismatch and process-pool blocking. The app allows fixed ASCII hosts and does not expose AnyIO process-pool calls. |
| certifi 2026.1.4 | 2026.10.18 | CA trust bundle. Compromised issuing chain is relevant to default HTTPS clients. Worker connections use explicit verified SSL contexts. The package update does not alter Windows trust settings. |
| filelock 3.24.2 | 4.3.0 | Torch-associated local locks. Advisories include shared-directory races, symlinks and corrupted lock state. The worker uses a private runtime and never accepts a caller-selected lock path. Major-version compatibility was tested. |
| fsspec 2026.2.0 | 2026.6.0 | Torch transitive. ReferenceFileSystem template evaluation is affected; the app does not open caller-provided filesystem reference documents. |
| idna 3.11 | 3.15 | HTTP client hostname processing. Pathological IDNA input can exhaust CPU; source and Storage hosts are pinned. |
| msgpack 1.1.2 | 1.2.3 | Librosa transitive. Malformed MessagePack can crash or leak memory. API inputs are JSON/multipart/audio rather than MessagePack streams. |
| requests 2.32.5 | 2.33.0 | Pooch/Librosa and optional clients. Unsafe predictable temporary zip extraction requires local file access. Reviewed job paths never accept zip extraction requests. |
| starlette 1.0.1 | 1.3.1 | **Direct API dependency.** The former Windows StaticFiles mount was a relevant UNC/path-resolution surface. It has been replaced with a strict generated-MP3 route, checked before filesystem operations; HTTP 206 and HEAD preserved. Other findings involve form limits, request URL reconstruction and generic endpoint method dispatch. |
| torch 2.7.1 | 2.13.0 | **Direct inference dependency.** The feed flagged memory corruption, deserialization, tensor-operation and availability issues. The checkpoint loader now verifies fixed SHA-256 and length before passing the same private copied bytes to PyTorch; all other model files fail closed and runtime downloads are disabled. Upgraded and tested on the GTX 1660 Ti. |
| urllib3 2.6.3 | 2.8.0 | Requests transitive. Findings include redirect authorization, compressed-stream limits and proxy TLS handling. The Preview worker uses HTTPX with explicit redirect denial, identity encoding and response caps. |
| pygments 2.19.2 | 2.20.0 | Development-only test diagnostics. Regex DoS in an ADL lexer is not a workstation endpoint. |
| pytest 9.0.2 | 9.0.3 | Development-only. Predictable shared UNIX temporary directories can be abused locally; pytest is not installed by runtime requirements. |
| pyasn1 0.6.3 | 0.6.5 | Disabled-by-default external provider stack. Crafted ASN.1 can cause disproportionate decoding work. Separate provider-only import, DER round trip and pip check passed without API requests. |
| aiohttp 3.13.3 | Removed unused constraint | Many HTTP parser/redirect/TLS and availability findings. No aiohttp server/client in the selected dependency graph. |
| dnspython 2.8.0 | Removed unused constraint | DNS name decompression and zone parser resource exhaustion. No DNS wire/zone parser in the selected graph. |
| httplib2 0.31.2 | Removed unused constraint | Unbounded HTTP response decompression. Historical Google API client dependencies only; current provider graph does not require it. |
| multidict 6.7.1 | Removed unused constraint | C-extension items-view memory leak. Not required by the selected graph. |
| pillow 12.0.0 | Removed unused constraint | Image decoders and related parser findings. Previously pulled by legacy torchvision; current audio workload does not depend on Pillow or torchvision. No image parsing was enabled. |
| pydantic-settings 2.13.0 | Removed unused constraint | Secrets-directory symlink traversal in optional settings source. Runtime uses Pydantic models and separately managed configuration; no NestedSecretsSettingsSource. |

These are reachability assessments based on source, the installed graph and
contract tests; they are not claims of exploit-proof behavior for arbitrary
audio or native libraries. The removed pins are not installed into the
new runtime. They may still exist in the preserved old development venv,
which must not be used for the new Preview worker.

The independent tooling findings in pip 26.1.1 and setuptools 82.0.0
concern installation/build paths. The verified environment now uses pinned
pip 26.2 and setuptools 84.1.0. Bootstrap them before installing dependencies.
Docker's CPU bootstrap is updated but the container image has not been built
in this Windows validation session.

## Reproduce the audit

Use the selected isolated Python 3.11 environment, and run from the review root:

```powershell
python infra/compute/audit_python.py --output "$env:TEMP/aimw-python-audit.json"
python infra/compute/audit_python.py --locks-only --output "$env:TEMP/aimw-lock-audit.json"
python -m pip check
```

For a provider-only probe on the same Python/platform, use
`--profile providers --site-packages <its-site-packages-path>`.
The scanner includes installed distributions and all declared pins,
normalizing CUDA local-version tags to their upstream public version.
It reports exact advisory IDs, aliases, fixed versions and any unresolved
metadata. Exit 0 requires no advisories, missing selected dependencies,
unpinned/unexpected packages or version mismatches. It fails on unavailable
metadata; there is no advisory suppression. CI repeats the lock check.
The scan covers package-level records, not all CPython, FFmpeg, CUDA-driver,
embedded native-library or OS advisories.

Final checks on the cu126 candidate, provider-only environment and the complete
pinned set each checked 116 public package versions and returned zero affected
versions, with no incomplete checks or metadata mismatches. The cu118
reference remains available for rollback/testing; its audit correctly reports
Torch as affected.

Sources: [PyPI JSON API](https://docs.pypi.org/api/json/),
[pip-audit's advisory source](https://pypi.org/project/pip-audit/),
[PyTorch checkpoint advisory](https://github.com/pytorch/pytorch/security/advisories/GHSA-63cw-57p8-fm3p),
[Starlette security advisories](https://github.com/Kludex/starlette/security/advisories).

## CUDA compatibility and measured performance

The official cu118 index ends at Torch 2.7.1. The reviewed public Torch
2.13.0 version returned no advisories. The official cu126 Windows wheels
for Python 3.11 were available for Torch 2.13.0 and TorchAudio 2.11.0.
TorchAudio 2.11's stable ABI supports later Torch versions. Its media I/O
changed to TorchCodec: the engine instead reuses Demucs' FFmpeg decode and
its existing soundfile PCM staging, preserving clip handling, range reads,
and selective MP3 encoding. No TorchCodec dependency was added.

The exact CUDA candidate download hashes from the official index:
- torch-2.13.0+cu126-cp311-cp311-win_amd64.whl — 8095729db14e7fd5178a39676fdd679208eff4041407ea34e3d898336c90f5c5
- torchaudio-2.11.0+cu126-cp311-cp311-win_amd64.whl — bb5f58154b78c618006716d1eebbe38a161149e6b46f88a0b1b12ce6ede0acd3

The GPU has compute capability 7.5 and driver 621.47. The candidate reports
CUDA 12.6 and supports sm_75. Both independently verified Demucs checkpoints
loaded and executed on that GPU. Models and segmentation settings are
unchanged (3-second segments, zero random shifts).

| Local synthetic probe | Updated cu118 baseline | cu126 candidate |
| --- | ---: | ---: |
| 180 s four-stem separation incl. encoding | 54.90 s | 37.43 s |
| Actual CUDA model inference | 38.935 s | 22.032 s |
| All four stereo MP3 durations | 180.0 s | 180.0 s |
| Six-stem model, selected guitar/piano, 12 s | 20.04 s | 10.15 s |
| Separate warm quick analysis median (180 s) | previous 11.846 s | 11.693 s |

Initial cold quick analysis on the newly installed candidate took 66.93 s.
A later cold process took 24.798 s. An 8-second CPU-mode separation
using the candidate and two CPU threads also returned a valid Range 206
in 42.2 s. These are local results with a
synthetic track; queue, real network and user-browser time are excluded.

[Official Torch release compatibility](https://github.com/pytorch/pytorch/blob/main/RELEASE.md),
[TorchAudio stable ABI and media I/O](https://docs.pytorch.org/audio/stable/installation),
[Demucs model source list](https://github.com/facebookresearch/demucs/blob/main/demucs/remote/files.txt).

## Remaining release decisions

Historical cookie exposure and Google key revocation remain unverified.
The live isolated migration, exact protected Vercel deployment and two
approved-account E2E are prepared in [RELEASE.md](workspace-preview/RELEASE.md)
and await release clearance. Native components and the Docker image have
not undergone a separate supply-chain/security scan. The model weights
also need a rights review before external/commercial distribution: the
upstream maintainer described pretrained-model weights as limited to
scientific purposes in a [2022 issue](https://github.com/facebookresearch/demucs/issues/327).
That comment predates the current HTDemucs release; verify the terms
applicable to the exact artifacts. This review used them for local
technical evaluation only.

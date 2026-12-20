# Audius link-to-stems pilot

Run on the Windows PC, from the checkout, with the existing PythonEngine venv, FFmpeg/ffprobe, CUDA, and cached htdemucs:

```powershell
$env:PYTHONIOENCODING = 'utf-8'
./PythonEngine/venv/Scripts/python.exe -X utf8 -B infra/compute/audius-pilot/probe.py 'https://audius.co/Enlia/enlia-free-royalty-free-vocal-sample-37-cmin-120bpm'
```

This checks one reviewed, publicly downloadable Audius sample, **Enlia – Free royalty free Vocal Sample 37 Cmin 120BPM**. Audius lists Enlia as creator, Attribution CC BY, and a download with no access gate. [Source](https://audius.co/Enlia/enlia-free-royalty-free-vocal-sample-37-cmin-120bpm) / [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) / [official artist catalogue](https://enlia.bandcamp.com/album/enlia-free-royalty-free-vocal-samples-full-collection). The script derives four separated stems (modification) for local verification only; source and outputs are temporary. No audio is uploaded, committed, shared, or kept in the repo.

It verifies that the exact public Audius link resolves to the reviewed track ID and creator, checks the licence and access flags, rejects untrusted or non-HTTPS redirects, limits download size and time, verifies the source codec and duration, and tests the local engine for four actual MP3 files and their byte-range responses. It blocks every other URL before doing network I/O; this is intentionally **not** an open catalogue importer.

A separate real Audius metadata test for Last to Know by Three Days Grace returned zero results for both title/artist query orders. The existing Spotify URL for that song is rejected by this pilot, without downloading a cover or substitute. No verified Spotify-to-Audius asset mapping was established. To expand, require an independently verified mapping to the same master/reference asset and permission to deliver stems, then regression-test ambiguous matches and reject them. Do not silently substitute by title, duration, or ISRC alone.

No production, Vercel, Supabase or worker configuration changed.

### Strict source verification

The original Audius WAV for this reviewed fixture is pinned by byte length and SHA-256. A changed
payload is rejected before decoding, analysis, or Demucs, even if its length and track metadata match.
An unknown provider redirect remains a hard stop, not a reason to fall back to another source.
Append --verify-only to test the live original without running the engine. A re-encode is not the same
file and must be reviewed before updating a pin. This does not establish that the fixture has a
Spotify equivalent, and the original should never be overwritten by a derived MP3.

For a real Spotify-link integration, require an independently verified mapping to the same master,
the provider's authority to supply/process/export stems, and an integrity reference or reviewed
source asset. Fail before enqueue on an unverified mapping, with the worker checking the file before
decoding as defence in depth. This pilot does not modify any deployed or legacy import route.

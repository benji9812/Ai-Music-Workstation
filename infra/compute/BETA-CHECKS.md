# Review checkpoints, 2026-12-23

Baseline `8e1475f0` builds locally on Node 22.17 and SDK 11 targeting .NET 10.
55 gateway tests, 31 web tests and 9 Edge/SQL tests passed. Python, worker and
provider tests passed 31 cases plus 21 subtests, with one Windows symlink skip.
The checkout on dev has 17 extra untracked prototype files outside this branch.
No ownership was inferred from file timestamps.

The isolated Preview has workspace-preview v5, a private 20 MiB bucket,
split RPCs and RLS on both queue tables. Neither client role has table reads
or execution on the 13 workspace RPCs. The protected December 20 Vercel
deployment has no matching GitHub SHA. Its runtime results do not certify
this branch. Historical credential revocation and release approval remain open.

## Acceptance checks

- Reject unverified links with HTTP 422 before any job, download, logging of
  links or library write. Test Last to Know and the unconfirmed Ramen Rain ID.
  Keep Enlia's reviewed link, attribution, byte count and hash unchanged.
- Verify zero Demucs calls on quick analysis. For a three-minute synthetic
  file measure warm quick analysis and four-track separation on idle CUDA.
  Check four durations and byte ranges. Separate local timings from queue,
  cloud writes and browser delay.
- Exercise original, vocals, vocals plus bass, neither, cached vocals. Require
  just two new separation jobs. Keep the original usable on failed jobs.
  Reject stale leases and deny the second account all metadata and grants.
- Require green local checks on the final SHA, then verified credential
  containment, owner attribution and explicit release clearance before push.
  Test actual login, signed 206 responses, worker and mix sync after tempo
  and pitch changes on a protected build of that SHA. No production cutover.

## Local GPU measurement

GTX 1660 Ti, PyTorch 2.7.1+cu118, Demucs 4.0.1, segment 3, shifts 0.
One 180-second synthetic track per route run with the GPU initially at 2-3%.
The baseline took 23.84 s quick plus 98.37 s separation and encoding.
Single encoding took 23.60 s cold quick plus 62.22 s for four MP3s,
85.83 s until ready. The latter included 8.86 s imports, 1.06 s model load,
0.54 s decode, 43.31 s inference, 1.11 s PCM writes and 5.54 s encoding.
All four were 44.1 kHz stereo, 180.00 s, HTTP 206 locally. A separate
three-run warm quick median was 11.63 s. No cloud queue, upload or browser
time was measured. These are sample timings, not throughput guarantees.

## Dependency checks

The review web lockfile moved to Vite 8.4.5 and Vitest 5.0.3. npm audit
reported 0 findings after a clean install with scripts disabled, down from
24 (all development dependencies). The root and Edge locks reported 0.
The six .NET projects reported no vulnerable packages including transitives.
The initial Python audit flagged 19 pinned package names, including torch,
Starlette, aiohttp and Pillow. The subsequent release-security review
classified their dependency graphs, verified replacements with isolated
tests, and moved the reviewed worker onto a verified Torch 2.13.0/cu126
candidate. The final package-level scan of 116 public versions returned
no affected versions. See [the Python release security review](PYTHON-RELEASE-SECURITY.md)
for scope, timings and remaining hosted/native verification. Never load
user-provided model checkpoints.

## Local playback check

Use an isolated Chrome profile with mocked authentication, Edge and private
Range responses. Play 25 s test tones (440 Hz original and vocals, 110 Hz
bass). Reject Last to Know, choose the reviewed Enlia link, seek in the
original, enable vocals then bass, mute, solo, adjust volume and change
speed to 75%. Check both media clocks after seeking and changing pitch.
Remove both, replay the original, reselect cached vocals, then loop.

Two simulated separation requests and six local Range responses were seen.
At 75% speed the analyser measured 439 Hz before transposition and about
521 / 369 Hz at +3 / -3 semitones. Sampled media clocks differed by at
most 3 ms in this run. This checks transport and synthetic pitch in Chrome.
Live signed access, real material, other browsers and long-run drift need
separate testing. Speed and pitch affect live playback only. WAV export
applies mixer gains at the original rate and pitch.

## Original before analysis

The catalog reports the first owner-scoped signed original grant after the
worker's verified upload. The browser enables playback immediately and
polls for analysis independently. No media URL, clock, mixer or playing
state is reset when analysis arrives. Track selection waits for successful
analysis because the split RPC requires it. If analysis fails the verified
original is still available, and switching imports aborts the old poll.

The regression suite covers invalid grants, success while playing, analysis
failure and replacing a pending import. A local Chrome run with synthetic
audio and delayed mocked analysis sought to 11.324 s during processing and
continued to 12.914 s after analysis completed, with one active channel.
It also observed two simulated separation requests, six HTTP 206 responses,
no browser exceptions and a maximum sampled mix drift of 1 ms at 75% speed.

## Repeat the local browser check

From the review worktree, use Node 24, Chrome, FFmpeg and a test-only
installation of playwright-core (the test was run with 1.58.2). Set the
module path in `AIMW_PLAYWRIGHT_MODULE` if it is installed outside the repo.
Use a fresh output directory for `AIMW_SCREENSHOT_DIR` or leave that variable
unset for a generated temporary directory. The script generates and removes
three synthetic audio files. All browser responses are intercepted.

```powershell
$env:VITE_SUPABASE_URL = 'https://oogttovmbltsdoysfqun.supabase.co'
$env:VITE_SUPABASE_ANON_KEY = 'synthetic-browser-fixture'
$env:VITE_WORKSPACE_PREVIEW_API = "$env:VITE_SUPABASE_URL/functions/v1/workspace-preview"
$env:VITE_WORKSPACE_CATALOG = 'true'
$env:VITE_LIBRARY_RECOVERY = 'false'
$env:VITE_API_URL = ''
$env:AIMW_OFFLINE_TEST_BUILD = '1'
Push-Location AiMusicWorkstation.Web
npm run build
Pop-Location
node infra/compute/workspace-preview/local-browser-smoke.cjs
```

Open the screenshots from the test output. The browser check includes the
rejected link, early playback while analysis is pending, two synthetic job
requests, original/selected/cache playback, tempo and pitch, seeking and
looping. It does not involve a cloud session or GPU. The local bundle uses
an inert API key and must stay local. For the real protected Preview,
configure only the isolated project and its public key per CLEAN-BETA.md.

## 2026-12-30: catalog selection continuity

Tested on the review branch (base `9700a5eb`) in a separate Linux checkout.
Changing selected tracks or reloading a private mix now retains the current
playhead and settings for still-active channels, drops removed channels' mixer
state, and leaves playback paused at the retained position. A new import still
starts at zero. The choice is applied to the latest playback/mixer state, not
the state captured when the worker request began.

- React/Vitest: 84 passed; lint, TypeScript and offline Vite build passed.
- Real headless Chromium 158, synthetic 45-second media, all HTTP intercepted:
  original remained playing through analysis; position before and after the
  first track selection was 13.062 s; two selected channels aligned at 13.780 s.
  Mixer settings persisted for vocals and new bass used defaults. Tempo,
  transpose, mute, solo, seek, loop, cached selection and Range audio passed.
  Maximum observed two-channel spread was 6 ms.
- The smoke script accepts `AIMW_CHROMIUM_PATH` for an installed Chromium
  executable; otherwise it uses the standard Chrome channel.
- These checks did not exercise the live worker, Supabase writes or production.

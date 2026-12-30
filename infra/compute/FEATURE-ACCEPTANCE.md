# Workstation feature acceptance

Review base: 39ad041ea2bbf373abd5d680f76d9d6a448c68a3 (2026-12-30).
This is a release checklist, not a declaration that all features work. Browser
acceptance uses synthetic tones and intercepted HTTP; live acceptance uses only
approved rights-cleared content and isolated accounts. Keep production unchanged.

| Area | Evidence at review base | Required acceptance before full release |
| --- | --- | --- |
| Exact link import | Private strict catalog accepts one reviewed source; no substitutes. | Import only verified, authorized audio; fail clearly for unavailable sources. |
| Early playback / optional stems | Real Chromium synthetic browser check and previous two-account cache test. | Fresh worker job, selected stems only, add/remove and account isolation; preserve playhead and mixer on change. |
| Live transpose | Synthetic 440 Hz became ~522 Hz (+3) and ~371 Hz (-3); 75% speed tested independently. | Test ±12 semitones, multiple simultaneous stems, music quality and duration. |
| Lyrics | Legacy gateway transcription exists; explicitly unavailable in isolated Preview. | Authorized vocal fixture, timestamp accuracy, seek/speed, persistence and honest unavailable states. |
| Structure | Legacy API/editor exists; unavailable in isolated Preview. | Authorized recording with annotated sections, seeks, rename/add/remove, persistent save and reload. |
| Library | Legacy gateway supports projects and groups; Preview does not connect library. | Account-isolated persist/reopen, edit title/artist, search/filter/group, remove and reopen; no media leakage or destructive shared deletion. |
| Chords | Existing analysis estimates major/minor; binary search follows source time. UI simplifies 7th and suspended chords. | Known synthetic harmony, timestamps, seek/speed/transpose, chord quality and no-chord handling; compare detected vs annotated timing. |
| Chord diagrams | Active chord name only; no fingering or keyboard diagram in chord panel. | Verify diagram tones/fingerings and changes in lockstep with active chord; no fabricated unsupported chord. |
| Scale | Major/natural-minor intervals correct, but enharmonics are sharp-normalized; fallback can show C with no valid key. | All 24 major/minor keys, correct spelling, no unknown-as-C, transposition and active-chord tones. |
| BPM | Tempo estimator normalized to 60–140 BPM and UI multiplies by playback speed. | Ground truth click fixtures across BPM range, identify half/double-tempo ambiguity; label estimates. |
| Key | Chroma/Essentia estimate; UI transposes its label. | Ground truth major/minor, silence/unknown, sharp/flat normalization, transposition; label estimates. |
| Time signature | Integer beat count from 3/4/6 autocorrelation; UI hardcodes denominator 4, including 6. | Distinguish 3/4, 4/4, 6/8 and unknown with confidence; denominator must not be invented. |
| Transport | Play/pause, forward, seek and repeat verified in browser; back/restart code present. | Repeat, ±10s clamp at both ends, stop/reset, restart during playback and pause, count-in cancellation. |
| Metronome / Count-in | Web Audio scheduler exists; fixed four-beat count-in and fallback 120 BPM. | Audible beats, measure accent/grid, meter-aware count-in, tempo changes, cancellation and repeated starts. |
| WAV export | Review-base implementation applies gain/mute/solo but silently skips failed downloads and ignores transpose; signed URLs incorrectly used authenticated fetch. | Capture WAV, check PCM header, channels, duration, mute/solo/volume and selected stems, ± transpose frequencies, explicit tempo behavior; fail rather than silently omit active audio. |

## Release gates

- Every row must have a reproducible test and a result; distinguish fixture
  validation from live production-quality accuracy.
- Keep the isolated protected Preview, account-scoped data and rights-verified
  audio. Do not fetch copyrighted music from external sources.
- Do not use production for an acceptance test or raise free-plan quotas to
  make tests pass. Use existing approved cached test fixtures or separately
  authorize fresh capacity.
- Review commit, lint/typecheck/build, unit tests and real browser test before
  moving forward. No production cutover without Benji's separate approval.

## Export fix, 2026-12-30

The candidate export fix now renders the selected channels and their mixer
gain, applies the same time-preserving pitch graph as live playback, and
fetches signed storage media without an application bearer token. A failed
active track aborts the export rather than silently dropping it. Export uses
original tempo (even when live playback speed is changed).

- Vitest: 87 passed, including three new export tests. Lint and Vite build
  passed.
- Real headless Chromium synthetic 45-second 44.1 kHz PCM16 stereo WAV:
  vocals muted → bass 110 Hz present, 440 Hz suppressed; vocals soloed +3 →
  523 Hz present, 131 Hz suppressed; cached vocals -3 → 370 Hz present,
  440 Hz suppressed. All files retained 45 seconds. Exported samples were
  inspected with a frequency-window test and discarded after verification.
- Existing browser contract passed (early playback, optional stems/cache,
  position/mixer continuity, live gain/speed/pitch, seek and repeat). No
  production, protected music, cloud audio imports, or live worker writes.

## Panel and private library candidate (2026-12-30)

- Every workstation panel has the same upper-right minimize/maximize chevron.
  Content collapses upward to the panel's own title row; the control remains
  visible and can restore the panel. No global toggles or focus presets. Tempo,
  Time Signature and Key have their own disclosure; layout wraps on small screens.
- The lyric panel accepts real timed segments, displays millisecond timestamps,
  seeks on line selection, follows the active line during playback, and pauses
  auto-follow for five seconds after manual wheel/touch/keyboard interaction.
  Native scrolling stays enabled with a visually hidden scrollbar. No lyrics
  are invented where the Preview worker has no transcription.
- Manual sections show fractional timestamps and seek, accept add/edit/delete,
  validate range and overlap, and autosave with revision checking. A valid
  persisted project is required; switching song/logout is blocked during a
  dirty draft. Failure retains the draft; cache and media are not deleted.
- A gated isolated server library supports auto-save of approved imports,
  signed reopen, search/sort, metadata edits and metadata-only removal.
  `library.sql` and the Edge routes require a separately approved isolated
  release before `VITE_WORKSPACE_LIBRARY=true`. No production update.
- Synthetic application/DOM tests cover two songs, account remount/isolation,
  autosave persistence, stale revision, deletion, individual disclosure controls, timestamp seek
  and manual lyric follow. PGlite and mocked Edge check owner/revision
  enforcement and storage protection. Real hosted two-account acceptance
  remains required; automatic structure inference and lyric transcription
  remain distinct unresolved work in Preview.

Panel layout correction: the 11 individual arrows all remain visible when
minimized, no preset buttons remain, and the actual browser contract checks
collapse/restore and header positioning at desktop and phone widths.
`panel-browser-smoke.cjs` passed using the synthetic offline build; 92
frontend tests passed. Real hosted lyric transcription remains unimplemented.

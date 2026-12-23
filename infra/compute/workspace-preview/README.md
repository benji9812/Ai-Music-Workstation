# Private workspace Preview

## Protected Vercel verification (2026-12-20)

- Actual React workspace build: https://ai-music-workstation-preview-probe-ejh60ea9r-aimusicworkstation.vercel.app/.
  It is a protected Preview deployment, not an alias for the original
  production frontend. Preview mode is compiled only when the test project
  URL and test API URL match the isolated project.
- Storage is private and limited for Preview; the browser uses short-lived
  signed URLs for PUT/GET and does not send its auth token to Storage.
  Python workers use outgoing HTTPS to the queue and a loopback-only engine.
  Worker secrets and token digests are not stored in tracked code.
- Two synthetic, directly confirmed test users (no email sent) were allowed
  explicitly in the isolated database. Using an owned eight-second synthetic
  MP3, account A uploaded and received original plus four Demucs stems;
  all five yielded 206 for seeking and account B received 404 for the same
  job before and after the result. No production authentication, media,
  database configuration or Vercel deployment was changed.
- This Preview intentionally does not import the saved production library,
  run URL imports, use paid analytics providers, or auto-start the PC worker.
  A production switch still needs delivery credentials, retention and
  quotas, a persistent worker availability decision, the user's actual
  account/legacy-storage strategy, and a rollback plan.

The browser test signed into the real React workspace, picked the generated
synthetic file in four-stem mode, showed analysis and playback controls, and
advanced to 00:03/00:08 for both the four private stems and the re-signed
private original. The local follow-up filters mixer channels to actual
returned stems; it has not been redeployed to the already verified URL.

## 20 December: strict-link Vercel Preview

- The protected React build enables `VITE_WORKSPACE_CATALOG=true` only with the isolated Preview endpoint and Supabase project. The usual Vercel deployment and the original library project are not changed. The older protected upload-only Preview still works independently.
- The strict form accepts only the explicitly reviewed Audius URL for Enlia's Vocal Sample 37 (CC BY 4.0). An unverified link returns HTTP 422 before reserving a job. No streaming search, arbitrary URL fetching, third-party fallback, cloud inference, or upload from the browser is involved.
- The Edge route requires the exact protected preview Origin, a valid Preview session and the existing two-account allowlist. It reserves no more than one fixed catalog sample per approved account (max two new catalog jobs), reuses the same job on repeat requests, and does not increase the old upload cap.
- The PC worker retrieves the reviewed provider original through Audius's official downloadable route and verifies its exact byte length and pinned SHA-256 before sending it to the local engine or private test storage. The existing job lease signs its precise destination. Acknowledging the original stores no unsigned URL, and stems remain private to the owner.
- Run the local frontend suite with no Preview build flags; run Edge mocks with `node --test edge.test.mjs`. With a live private Preview, `e2e_catalog.py` expects two credential fixtures only via private process environment. It checks the rejected Spotify URL, approved URL, duplicate job ID, correct original bytes, all four private MP3 range responses and second-account denial. Never paste passwords or signed URLs into documentation.
- This is not a Spotify-to-Audius match. A real licensed source must supply a verified master mapping and evidence of permission for analysis and export. A title/artist, duration, or ISRC-only match is not accepted. The strict test only creates four stems with its fixed fixture, not user-selectable subgroups or a broad catalogue.


## Optional stems after exact-link import

- The new protected React build uses `catalog-import / split-status / select-stems`. The reviewed source is first imported and analysed in quick mode; no Demucs job runs on import. The existing original is never overwritten when adding or removing tracks.
- Checked tracks form the desired selection. An empty selection uses the original. Only missing tracks are queued, and a completed selection can reuse existing private MP3 objects without repeating GPU work. Unchecking a track removes it from the workspace mix, not from the private cache; older signed grants still expire normally.
- A separation uses the already-verified parent WAV and its existing analysis. The four-source model still computes its component signals; for subsets the local worker only MP3-encodes and stores the missing requested outputs. Runtime remains bounded by the same isolated lease and per-parent quota.
- Apply `split.sql` and then `retry-split.sql` only on the dedicated Preview database. On an existing split installation, use only the latter migration. Explicit reimport can retry a failed quick job within its two-attempt limit. Expired exhausted children no longer block a cached selection. Keep the existing origins configured and add the exact new protected deployment origin as `AIMW_WORKSPACE_NEXT_SPLIT_ORIGIN`. The existing split origin remains authorized during review; both values are exact origins. The previous Preview's legacy routes remain available.
- `e2e_split.py` tests the approved original, unverified Spotify rejection, single track, incremental add, removal, empty selection, cached reuse, exact owner checks and four-stage storage isolation using two synthetic test fixtures. It supports reruns on the same approved account and reports how many new jobs were queued. Use `--require-fresh` to enforce two new GPU jobs on an unused fixture. The test only runs against the designated isolated project and checks direct private object denial with the second account.

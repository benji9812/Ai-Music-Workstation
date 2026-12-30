# Protected Preview release handoff

The release gate in [SECURITY.md](../../../SECURITY.md) applies. Build and
test a clean commit on `review/workstation-private-beta-2026-12-20`.
There is no automatic production promotion and no need for a paid plan.

## Verified read-only inventory (2026-12-23)

- Preview ref `oogttovmbltsdoysfqun` is ACTIVE_HEALTHY. Production ref
  `rsynmievakeeccdbczqy` is outside this handoff.
- The Preview has two RLS-enabled queue tables, 13 workspace RPCs, no
  anon/authenticated direct reads or RPC execution, and a private
  20 MiB-per-object bucket with a restrictive direct-object policy.
  The bounded retry/status functions have not been applied.
- Edge `workspace-preview` is active at version 5, with platform JWT
  verification disabled because the app validates the user session and
  the worker capability separately. The deployed source has four injected
  configuration lines and an encoding difference in a chord regex.
  The reviewed source uses explicit environment variables and ASCII escapes.
- Vercel team `aimusicworkstation`, project
  `ai-music-workstation-preview-probe` is not Git-linked. It has Standard
  Protection (`all_except_custom_domains`), framework unset and Node 26.x.
  Its READY December 20 build has no Git source SHA.
  The existing public production project must not be changed.

## Prepare the isolated migration

After release approval:

1. Verify the project ref through the Supabase project selector immediately
   before each operation. Run `preflight.sql` as a read-only query on the
   isolated ref. Check 13 RPCs, 13 service-role grants, zero client grants,
   two RLS tables, zero client reads, private bucket, 20971520-byte limit
   and one restrictive policy.
2. On this existing split installation, apply only `retry-split.sql`.
   Earlier `schema.sql`, `catalog.sql` and `split.sql` are already
   represented by the existing objects. The new migration replaces three
   functions without replacing tables or resetting accounts or objects.
   Run the same preflight query after migration; only the last two booleans
   should change to true. Use the local PGlite suite to verify failure,
   stale lease and owner cases before applying.
3. Deploy the reviewed UTF-8 `index.ts` as `workspace-preview` to that
   same ref, explicitly preserving `verify_jwt=false`. Do not substitute
   values into source. Set the following exact non-secret origins through
   the isolated Edge environment:

   | Setting | Value |
   | --- | --- |
   | AIMW_WORKSPACE_WEB_ORIGIN | https://ai-music-workstation-preview-probe-ejh60ea9r-aimusicworkstation.vercel.app |
   | AIMW_WORKSPACE_CATALOG_ORIGIN | https://ai-music-workstation-preview-probe-fqjmwsss9-aimusicworkstation.vercel.app |
   | AIMW_WORKSPACE_SPLIT_ORIGIN | https://ai-music-workstation-preview-probe-o0x1esxgw-aimusicworkstation.vercel.app |
   | AIMW_WORKSPACE_NEXT_SPLIT_ORIGIN | exact newly protected deployment URL, no trailing slash |

   Use the SHA-256 digest of the *existing* securely provisioned Preview
   worker capability as `AIMW_WORKSPACE_WORKER_SHA256`. Keep actual
   credential values in the private environment. Supabase supplies its
   project URL, anon and service-role credentials to the Edge function.
   Verify the deployed source and the expected CORS rejection after
   deployment, without printing its configuration or credentials.

The replacement origin permits side-by-side testing and rollback to the
older split Preview without reconfiguring or resetting its data. Runbook
steps requiring hosted changes stay pending until the release is approved.

## Vercel Preview settings

Use only the separate project named above, on the Hobby team. Before a
deployment, verify the project and protection scope, and check its actual
deployment target. Configure Vite, repository root
`AiMusicWorkstation.Web`, Node 24.x, install `npm ci --ignore-scripts`,
build `npm run build` and output `dist`. The latter three settings and
framework are also declared in that directory's vercel.json.

Set these in Preview scope only:

| Setting | Value |
| --- | --- |
| VITE_SUPABASE_URL | https://oogttovmbltsdoysfqun.supabase.co |
| VITE_WORKSPACE_PREVIEW_API | https://oogttovmbltsdoysfqun.supabase.co/functions/v1/workspace-preview |
| VITE_WORKSPACE_CATALOG | true |
| VITE_SUPABASE_ANON_KEY | publishable key from the isolated project |

Leave `VITE_API_URL`, `VITE_LIBRARY_RECOVERY` and
`AIMW_OFFLINE_TEST_BUILD` unset. Keep Vercel Authentication enabled and
assign no public domain. The build rejects private Supabase key formats.

The existing project can remain unlinked to avoid triggering a production
build during Git connection. After authorization, the CLI can link locally
to that existing project, pull **Preview** settings and build the clean
commit with `vercel build`, then use `vercel deploy --prebuilt` (Preview
target). Never pass `--prod` or create a temporary production deployment.
Record the full commit SHA before building, hashes of the prebuilt
artifacts and deployment ID; inspect the protected files after upload and
compare them against the local hashes. Label this provenance as a verified
local build, rather than a Vercel Git source SHA. For Git-based delivery,
first verify the owner/author mapping and ensure that linking/pushing will
not trigger a production build; then require Vercel Git source metadata
with that exact review SHA. No branch visibility or domain changes.

## Two-account and worker handoff

Provision the existing Preview worker capability through the private
process environment, check the selected venv's pip audit and model hashes,
and run the isolated worker. The two existing allowed fixture accounts
must be distinct; securely supply `AIMW_WORKSPACE_TEST_ACCOUNTS`,
`AIMW_WORKSPACE_PUBLISHABLE` and `AIMW_WORKSPACE_TEST_WEB` in the
test process environment. The last variable is the exact replacement
protected URL. Never supply real accounts or service-role credentials.

Run `e2e_split.py` from the reviewed Python environment. It verifies
both denied recordings, original hash and Range 206, selected vocals/bass,
empty selection, cached reuse and direct access denial for the second
account. Repeat on the same fixtures without resetting. Use
`--require-fresh` only if an approved unused fixture exists. Confirm
early original playback and pitch/tempo/seek/mixer in the live protected
browser without leaking signed grants. Capture the precise SHA and
test results. Stop the worker or leave it running only as agreed.

## Optional persistent Preview library (release candidate)

The panel layout and timestamp/seek UI do not require a database change.
Keep `VITE_WORKSPACE_LIBRARY` **unset** in the currently working Preview. Only
after reviewing this candidate and approving a release on the isolated ref:

1. Verify the isolated project ref and existing split + retry schema with
   read-only `preflight.sql`. The current baseline is 13 RPCs and 2 RLS tables;
   no client reads/execute; private storage unchanged.
2. Apply **only** the additive `library.sql` once. Never rerun the initial
   queue/storage migrations or alter production. The postflight now expects
   14 RPCs (all 14 available only to service_role), 3 RLS tables, zero client
   executes and direct reads. Other preflight fields remain unchanged.
3. Deploy the reviewed Edge source preserving exact allowed protected origins,
   existing worker configuration and JWT verification mode. Verify a permitted
   origin and the rejection of a foreign origin. Library routes derive the
   account from the existing checked user token; clients cannot choose an
   owner, access the private table directly, or write new jobs/media.
4. Only then enable `VITE_WORKSPACE_LIBRARY=true` on a new protected isolated
   Preview. Verify with the two existing approved accounts and cached
   fixtures: list, re-open with refreshed signed grants, title/artist edits,
   decimal section timestamps, save/reload across song switch and logout,
   stale-revision failure and cross-account denial. Do not spend fresh
   capacity, delete any media, or benchmark production.
5. If the check fails, keep the existing protected release or build with the
   flag unset. The migration is additive; leave existing private library rows
   intact. Do not delete the table as a rollback.

The library stores editable metadata keyed to succeeded parent jobs. Removing
an entry explicitly removes only that account's saved metadata, not audio,
cached stems or jobs. Re-importing the same approved recording recreates
default metadata only if the user removed the saved entry; otherwise it
preserves title/artist/sections. Structure edits autosave after 600 ms, validate
against actual duration with fractional seconds, and block song switch/logout
while unsaved. Invalid edits and failed/stale writes retain the draft with a
retry/discard path. Preview automatic structure analysis and lyrics
transcription remain unavailable; users can manually create sections. No
migration, live-function deploy, or Preview flag activation is implied by
passing the synthetic local suite.

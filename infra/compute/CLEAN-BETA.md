# Local clean-up and beta gate

## Local setup

- Web: use the CI Node 24 line; run `npm ci` in `AiMusicWorkstation.Web`, then `npm run lint`, `npm test` and `npm run build`. Keep Vite loopback-only. Use the committed lockfile and check npm audit on Node 24. Do not pass an all-interface host flag for development.
- API: .NET 10 target. Run `dotnet restore AiMusicWorkstation.slnx` followed by `dotnet test AiMusicWorkstation.slnx -c Release`. Installed dependency auditing is the same in CI. The hosted API must not serve legacy filesystem audio routes or application internals.
- Engine: Python 3.11 and FFmpeg. In a new virtual environment, bootstrap the installer with `python -m pip install --only-binary=:all: -r PythonEngine/requirements-tooling.txt`. Then install `torch==2.13.0 torchaudio==2.11.0` from the official PyTorch CUDA 12.6 index (`https://download.pytorch.org/whl/cu126`) as a separate command. TorchAudio 2.11 supports the stable ABI of newer Torch releases. For CPU use the official PyTorch CPU index instead. Then install `PythonEngine/requirements.txt` from PyPI, or `requirements-dev.txt` for tests. The constraints file pins known transitives without directly installing them. `requirements-structure.txt` is a separate, unverified optional Linux experiment, not part of quick analysis or the Preview worker.
- No shared media path: the legacy native player is limited to loopback in explicit LocalMode. Protected Preview uses authenticated owner-filtered state and signed URLs for media. Migrations are explicit; startup auto-migration defaults off and must only be enabled deliberately in disposable environments.

## Frontend target

Set the isolated Preview Supabase URL and public anon key. Use
`VITE_WORKSPACE_PREVIEW_API=https://oogttovmbltsdoysfqun.supabase.co/functions/v1/workspace-preview`
and `VITE_WORKSPACE_CATALOG=true` for the link flow. Use a publishable
key from that project. The Vite configuration rejects non-public keys,
legacy anon JWTs for another Supabase project, and unknown key formats
before generating a bundle. Offline test builds may set
`AIMW_OFFLINE_TEST_BUILD=1` with the fixed synthetic CI/browser values.
Never enable that setting on Vercel. Leave `VITE_API_URL`
and `VITE_LIBRARY_RECOVERY` unset. Mixed targets stop before auth loads.
For local gateway development omit the Preview flags and use loopback
port 5082 with isolated auth. A hosted gateway build needs an explicit
HTTPS origin. The retired Azure endpoint is disabled.

## Gateway target

Set `Supabase__AuthAuthority` explicitly. LocalMode requires the isolated
Preview URL with `/auth/v1`. The gateway checks the effective database
before pinging, migrating or opening connections. Use an isolated local
database, the exact Preview database host or its pooler with a matching
project suffix on the role. LocalMode preserves the configured database
host. Use an explicit pooler address for IPv4-only clients. Do not copy
production credentials into the test environment.

## Beta gate before any remote push

1. Confirm exposed sessions and keys have been revoked or rotated at the issuing service. Never paste the values into an issue, report, or configuration file. Cookie exports are not consumed by the engine and are excluded from Git/Docker; removing a path from the Git index does **not** remove old commits.
2. Review file lists and the staged/untracked diff. Never use a blanket `git add .` for the first review. Verify no personal recordings, configuration secrets, local environments or user assets enter a clean private branch/repository. Make decisions about public visibility, remote history and forks separately.
3. Confirm Azure push workflows and Vercel Git routes on GitHub before any publish. The old Azure workflows are disabled on GitHub and removed from the review tree. Future Vercel builds for a private repo require commits GitHub maps to the Vercel Hobby team owner; verify this before switching repository visibility.
4. Green API, Python, Edge and frontend tests from a clean checkout. Use the existing protected Preview for a rights-cleared original-only import, then add/remove stems and validate private access with two accounts. Do not point the web app to the retired Azure host.
5. Keep the existing private Preview/prod separate. Only after a verified clean beta, plan explicit Auth/Storage ownership, quotas, expired links, worker recovery, deployment and database rollback.

No new subscriptions or cloud infrastructure are needed to follow this checklist.

## Optional analysis

Local file import forwards three independent form choices through the gateway.
`tempo` includes the meter, `tonality` estimates key and `harmony` estimates
chords. The defaults remain enabled for existing clients. Clear all three
to retain the original and duration only. The protected catalog still uses
the fixed quick-analysis contract. Opening a library entry does not start
structure inference. Lyrics and structure are explicit requests with a
15-second start deadline and a two-minute status limit.

The default runtime excludes the optional hosted provider clients. A key
alone cannot authorize an upload. The legacy integration requires the
separate requirements-providers file, explicit operator authorization
(`AMW_ENABLE_GROQ` or `AMW_ENABLE_GOOGLE`), valid credentials, cost approval
and provider validation. Keep them disabled for the beta. Missing models
or services must report unavailable. The loopback container requires a
worker in the same network namespace. It is not a public HTTP service.

# Deploy and test

## Day-to-day workflow

1. Start from `dev` in a review branch, e.g. `review/optional-stems`.
2. Run the package checks in [README](README.md) and record what was not exercised. Use an owned or rights-reviewed fixture for end-to-end testing.
3. Commit reviewed files only with a message describing the intent. Check for private media, secrets and account-specific configuration. Do not bulk-stage a dirty checkout.
4. Push a branch only after the release gate in [SECURITY.md](SECURITY.md) is satisfied. Open a PR explicitly targeting `dev`. A protected Vercel Preview, not a production deployment, is the URL for owner testing.
5. The PR should link the exact Preview and describe account access, the fixture, how to start a new job, and which actions are already cached. Merge only with green checks, owner approval and verified Vercel Git target settings. Check the target whenever the Git integration changes.

## Verify Git identity before a private Vercel build

Use the repository owner's GitHub-provided noreply address for both author and committer. Check the commit author in GitHub once the review branch is approved for push; then verify the exact protected Vercel deployment. Do not equate an email configuration change with a successful Vercel deployment.

## Environments

- **Local development**: run `scripts/Start-LocalWorkstation.ps1` on Windows after following [CLEAN-BETA](infra/compute/CLEAN-BETA.md). Check its parameters with `Get-Help`; do not bind Python or Vite to the network. A database migration is a separate, explicit operation.
- **Protected Preview**: use a Vercel team session and a separate allowlisted Preview login. The [Preview runbook](infra/compute/workspace-preview/README.md) describes the exact fixture, auth gates, optional stems and the worker.
- **Worker**: check CUDA availability and launch with an isolated token provisioned securely; use the bounded launcher. To validate local engine health without accessing the queue, run `scripts/Start-WorkspacePreviewWorker.ps1 -DryRun`. Use `-Stop` and verify shutdown after testing. No new jobs complete while the worker is off or the PC is asleep. Cached selections can be tested without another GPU run.
- **Production**: the previous public frontend still references the retired Azure API. Do not reactivate the old App Service or VM workflows. The protected beta is not a production promotion. Before any cutover, verify real library ownership, private media, migration/backup and rollback independently.

## GitHub Actions

`ci.yml` defines .NET restore/audit/build/test, web lint/test/build, and isolated Edge/SQL tests. CI must be deliberately enabled on GitHub when the reviewed workflow is present. Vercel publishes through its Git integration, not through a duplicate GitHub workflow. The retired Azure workflow definitions and notification-only Vercel stub have been removed from the review tree; historical runs remain in GitHub.

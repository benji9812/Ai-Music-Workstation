# Security and release gate

- Never commit browser cookies, Auth/session tokens, provider keys, database passwords, signed media URLs or user recordings. Store secrets in a local secret manager or the environment configuration of the service that actually uses them.
- Report exposure privately to the repository owner, with provider, affected path and dates only. Do not copy secret values into reports, issues or commits.
- If a secret or session was exposed, revoke it at its issuer first. Removing one file or changing repository visibility is not revocation. A history rewrite affects branches, forks, clones, open reviews and deployment references; coordinate it separately. No production publish while exposure remains unresolved.
- GitHub secret scanning and push protection complement local review; a resolved alert or no alert is not proof of revocation or a clean history. See [GitHub's sensitive-data guidance](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository).
- Beta acceptance: a clean checkout passes CI; only the Vercel preview target is built; authorization is tested with two accounts; the original is playable without GPU separation; cached tracks do not queue another GPU job; unknown links fail closed.
- Do not point the web frontend to a public legacy Python audio route. Preview access depends on both Vercel access and Supabase owner authorization. An equivalent boundary is required for production.

## Python and Preview release evidence

Use the [Python security review](infra/compute/PYTHON-RELEASE-SECURITY.md)
and [protected Preview handoff](infra/compute/workspace-preview/RELEASE.md)
for the current verified dependency set, model artifact policy and isolated
deployment preflight. The package-level audit is mandatory for the reviewed
worker environment and exact pins; a missing advisory response is a failure.
Keep the legacy development venv separate from the released worker.

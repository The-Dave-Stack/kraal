# ADR 0003: Cookout Fork Release Sync (First-Parent Version Commit + Provenance Cross-Check)

- **Date:** 2026-12-24
- **Status:** Proposed (awaiting owner)

## Context

Upstream `mattpocock/cookout` (MIT since 2026-12-20, commit `f9078b2`; `0.25.0` is the first release after it) does not publish `vX.Y.Z` Git tags (only `deploy/<sha>` and `deployed`), leaves `gitHead` empty in npm metadata, uses `v1` as its integration branch (`main` for releases), and ships workflows (`release.yml`, `deploy*`, `red-v1.yml`) that would publish/deploy or auto-revert commits if enabled in a fork. Furthermore, npm SLSA provenance attestations point to the commit the release workflow *started* from (one commit before `"Version Packages"`), and GitHub Actions' default `GITHUB_TOKEN` cannot push `.github/workflows` changes or trigger CI checks on PRs it opens.

## Decision

1. Track `upstream/main` via real `git merge --no-ff` commits (never rebase).
2. Disable `release.yml`, `deploy*`, and `red-v1.yml` in the fork's GitHub Actions settings (do not delete the files, avoiding merge conflicts; verify safe toggle order before creating the fork).
3. Split detection from merging:
   - A daily GitHub Action (`check-upstream.yml`) polls npm `latest` (ignoring `next` snapshots) and opens a GitHub Issue when a new version is published (no extra tokens needed).
   - A local script (`scripts/sync-upstream.sh <version>`) run by the owner resolves the **first commit on `upstream/main` (first-parent only)** whose `package.json` carries `<version>` (`git log --first-parent --reverse --format=%H upstream/main -- package.json`), cross-checks that the npm SLSA provenance commit (`resolvedDependencies[].digest.gitCommit`) is an ancestor (`git merge-base --is-ancestor`), tags it `upstream/v<version>`, merges onto `sync/upstream-v<version>`, regenerates `pnpm-lock.yaml`, runs checks, and opens a PR for human merge (never auto-merge).
4. Follow SDK-first discipline (`PATCHES.md` starts empty) and keep fork-owned DB tables in a separate migration list and version table (never altering upstream tables or inserting into upstream's ordered migration list).

## Consequences

- Verifiable upstream release resolution without relying on upstream SemVer tags or a custom GitHub App/PAT.
- Minimal conflict surface, working CI checks on sync PRs, and zero risk of accidental upstream deploys or automated reverts.

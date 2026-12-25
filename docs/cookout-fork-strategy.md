# Cookout Fork Strategy (`The-Dave-Stack/cookout`)

> **Status:** Design agreed; GitHub fork not yet created (awaits explicit owner approval).

Cookout (`mattpocock/cookout`) is released under the **MIT license** (since 2026-12-20, commit `f9078b2`; `0.25.0` is the first release after it). To extend Cookout with custom capabilities (improved login UX, collaborative document Canvas with inline comments, collapsible sidebar sections, inline MP4/WebM video playback, etc.) without losing the ability to absorb upstream releases cleanly, we maintain **`The-Dave-Stack/cookout`** as a **sibling repository** to `The-Dave-Stack/kraal-platform` (see [ADR 0002](decisions/0002-two-sibling-repos-no-submodule.md) and [ADR 0003](decisions/0003-cookout-fork-release-sync.md)).

---

## 1. Repository & Branch Discipline

- **Real GitHub fork** (`The-Dave-Stack/cookout` forked from `mattpocock/cookout`), preserving full Git ancestry so upstream updates are real `git merge` commits (never `rebase` or manual porting).
- **Track `main`, not `v1`:** Upstream uses `v1` as its integration branch and `main` as its released branch. Our fork tracks `upstream/main`.
- **Keep upstream `LICENSE` and copyright notice intact.**
- **Rename the npm package** if we ever publish a package from the fork (never collide with `@ai-hero/cookout`).
- **Skip Nx on top of the fork for now:** Matt's existing `pnpm` workspace + scripts (`check`, tests, lint-ratchet) already work; adding Nx upfront only increases root-file merge surface.

---

## 2. Disabling Dangerous Upstream GitHub Actions (Day-0 Requirement)

Upstream ships workflows that **must never run in our fork**:
- `release.yml` — publishes to npm and deploys to Fly.
- `deploy` workflows — target upstream infrastructure.
- `red-v1.yml` — runs every 5 minutes and can automatically revert commits.

**Day-0 procedure right after creating the fork:**
1. Keep GitHub Actions **disabled** until `release.yml`, `deploy*`, and `red-v1.yml` are explicitly **disabled in the repository's Actions settings** (do **not** delete the workflow files from git, so future upstream merges have zero diff/conflict on them).
   - *Verification note before creating the fork:* verify whether GitHub allows disabling individual workflows while Actions are still off; if GitHub requires Actions enabled first to toggle per-workflow state, document and follow the safe order before enabling Actions on the fork.
2. Enable only `check`, `browser`, and our own lightweight `check-upstream.yml` notifier workflow.

---

## 3. Upstream Release Sync (First-Parent Version Commit + Provenance Cross-Check)

Upstream does **not** create `vX.Y.Z` Git tags (only `deploy/<sha>` and `deployed`), and npm metadata leaves `gitHead` empty. In addition, the npm SLSA provenance attestation records the commit the release workflow *started* from — one step *before* the `"Version Packages"` version-bump commit (e.g. for `0.26.0`, the attestation names `9ce52ef4e`, whose `package.json` still says `0.25.0`).

We also split **detection** from **merging**, because GitHub Actions' default `GITHUB_TOKEN` cannot push commits that touch `.github/workflows` (which upstream regularly updates) and PRs opened with `GITHUB_TOKEN` do not trigger CI checks:

### A. Daily Notifier (GitHub Action, `check-upstream.yml` — No Extra Tokens)
- Runs on a daily schedule (plus manual `workflow_dispatch`).
- Polls `npm view @ai-hero/cookout dist-tags.latest` (ignoring `next` snapshots).
- If `<version>` is newer than our latest `upstream/v*` tag, opens a GitHub Issue (`"Upstream Cookout v<version> is available"`). Never pushes or auto-merges.

### B. Local Sync Script (`scripts/sync-upstream.sh <version>`, Run by Owner)
1. **Resolve the exact release commit on `upstream/main`:**
   - Fetch `upstream/main`.
   - Find the **first commit on `upstream/main` (following first parents only)** whose `package.json` carries `"version": "<version>"`:
     ```sh
     git log --first-parent --reverse --format=%H upstream/main -- package.json
     ```
     *(Verified for `0.26.0`: `9dec94b58` `"Version Packages (#1293)"`, `package.json` = `0.26.0`, `LICENSE` present; same rule matched `0.22.0`–`0.25.0`.)*
2. **Cross-check with npm SLSA provenance attestation:**
   - Fetch `https://registry.npmjs.org/-/npm/v1/attestations/@ai-hero%2fcookout@<version>` and extract `resolvedDependencies[].digest.gitCommit` (e.g. `9ce52ef4e` for `0.26.0`).
   - Assert `git merge-base --is-ancestor <attested-sha> <release-sha>`. Abort immediately if the check fails.
3. **Tag & branch:**
   - Create our own tag `upstream/v<version>` on `<release-sha>` in our fork.
   - Create branch `sync/upstream-v<version>` from our `main`.
4. **Merge, verify & open PR (never auto-merge):**
   - Run `git merge --no-ff upstream/v<version>` (never rebase).
   - Regenerate `pnpm-lock.yaml` (`pnpm install`) instead of hand-resolving lockfile conflicts.
   - Run upstream's full check suite.
   - Push the branch and open a PR into `The-Dave-Stack/cookout` `main` (triggering CI checks cleanly) for **human review and merge**.
   - On merge conflicts, open the PR or an issue listing the exact conflicting files — never resolve conflicts silently.
   - *(Only consider automating the merge with a GitHub App or PAT later if running the local script ever becomes tedious.)*

---

## 4. Extension Discipline (SDK-First + Separate Migrations)

1. **Try the public SDK (`@ai-hero/cookout/sdk`) first:** Themes, desktop clients, sidebar grouping, and most UX customizations need **zero** core edits.
2. **`PATCHES.md` starts empty:** Every edit inside upstream packages must be a minimal hook/extension point and must have an entry in `PATCHES.md` explaining:
   - why the public SDK was not enough,
   - the minimal touched surface, and
   - whether an upstream issue/PR exists (every upstreamed feature is a patch we delete — currently tracking `#953` Antigravity harness, `#1288` 1:1 agent DMs, `#1290` collapsible sidebar sections).
3. **New features live in new packages** (e.g. `packages/canvas`, `apps/desktop`) with their own tables.
4. **Separate migration list & version table:** Upstream's migration list is strictly ordered and protected by a lint canary that rejects inserting in the middle; appending to it would collide with Matt's next migration. Fork-owned tables use our own migration list and our own migration version table, and **never alter upstream tables**.
5. **Additive auth/API changes only:** Any login/auth improvement must remain backwards-compatible with standard agent tokens and harness detection, and shared clients must detect fork-only features and degrade cleanly against stock upstream boards.

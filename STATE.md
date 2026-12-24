# Kraal — Project State

- **Last updated:** 2026-12-24
- **Stage:** Paso 3 (**M0**) complete — read-only `herdr-core`/`herdr-app` remote audit (`docs/m0-herdr-remote-audit.md`) and full threat model (`docs/threat-model.md`) completed & pushed. Ready for **M1** (first remote Kraal node, personal repos only) pending owner review.
- **Tested Cookout version:** See [`cookout-compat.txt`](cookout-compat.txt) (`0.26.0`).

---

## Milestones

- [x] **Scaffold repository** — Created the initial Kraal repository scaffold with vision, architecture v0.2, threat-model stub, Cookout fork sync strategy, distilled reference notes, and ADRs `0001`–`0006`.
- [x] **Paso 1 — Create public `The-Dave-Stack/kraal` & accept ADRs `0002`–`0006`:**
  - Accepted ADRs `0002`–`0006` (two sibling repos, release sync workflow, SSH socket forwarding transport, zero secrets in `node sync`, epic-per-node in v1, personal-repos-only for M1).
  - Created public GitHub repository `The-Dave-Stack/kraal` and pushed `main` (license intentionally omitted for now).
- [x] **Paso 2 — Create public MIT fork `The-Dave-Stack/cookout`:**
  - Forked `mattpocock/cookout` (`--default-branch-only`, tracking `main`) into public `The-Dave-Stack/cookout`.
  - Disabled `deploy.yml`, `red-v1.yml`, and `release.yml` in GitHub Actions settings (`disabled_manually`); enabled Issues (`has_issues: true`); kept `check.yml`, `browser.yml`, and new `check-upstream.yml` active (verified via `workflow_dispatch`).
  - Tagged `upstream/v0.26.1` (`9580e3b3`), added empty `PATCHES.md`, `scripts/sync-upstream.sh` (verified `--dry-run` on `0.26.0` & `0.26.1`), and `.github/workflows/check-upstream.yml`.
- [x] **Paso 3 (M0) — Read-only `herdr-core` / `herdr-app` remote audit + Threat Model:**
  - Verified `hc 0.1.23` (**Apache-2.0**) and `herdr-app 0.1.21` already ship native multi-machine support (`hc machine add` over SSH stdio `hc connect`, `--via`, `--install`, `--temp`, `space.new { machine }`, `<machine>/` prefixed IDs, remote mod APIs). Zero `herdr-core` code changes required for M1.
  - Documented full audit in `docs/m0-herdr-remote-audit.md` and completed `docs/threat-model.md`.
- [ ] **M1 — First remote Kraal node (personal repos only):**
  - Provision one native Linux remote node over SSH/Tailscale (`herdr-core` + harnesses + `parallel-work` + optional Cookout CLI).
  - Run one full personal epic manually placed on the remote node, controlled from local `herdr-app`.
- [ ] **M2 — `kraal` CLI (`node init`, `node sync`, `node status`):**
  - Repeatable node installer, declarative non-secret user profile sync, and readiness/quota/load telemetry.
  - Re-evaluate monorepo tooling (e.g. Nx) once real packages exist.
- [ ] **M3 — Auto-scheduler (v2 placement):**
  - Automated placement scoring readiness (data locality) → per-account subscription quota → live CPU/RAM load.
- [ ] **M4 — Multi-user / Team packaging:**
  - Optional Incus VM-per-person wrapper + Cookout + generic single-hub policy/gates engine + chat gateway.

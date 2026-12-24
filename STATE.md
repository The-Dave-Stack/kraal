# Kraal — Project State

- **Last updated:** 2026-12-24
- **Stage:** Paso 2 complete — public MIT fork `The-Dave-Stack/cookout` created, dangerous upstream workflows disabled, sync tooling & `PATCHES.md` pushed (`d41d5d26`, tag `upstream/v0.26.1`). Next: Paso 3 (**M0** — read-only `herdr-core`/`herdr-app` remote audit + threat model) pending owner review.
- **Tested Cookout version:** See [`cookout-compat.txt`](cookout-compat.txt) (`0.26.0`).

---

## Milestones

- [x] **Scaffold repository** — Created the initial Kraal repository scaffold with vision, architecture v0.2, threat-model stub, Cookout fork sync strategy, distilled reference notes, and ADRs `0001`–`0006`.
- [x] **Paso 1 — Create public `The-Dave-Stack/kraal` & accept ADRs `0002`–`0006`:**
  - Accepted ADRs `0002`–`0006` (two sibling repos, release sync workflow, SSH socket forwarding transport, zero secrets in `node sync`, epic-per-node in v1, personal-repos-only for M1).
  - Created public GitHub repository `The-Dave-Stack/kraal` and pushed `main` (license intentionally omitted for now).
- [x] **Paso 2 — Create public MIT fork `The-Dave-Stack/cookout`:**
  - Forked `mattpocock/cookout` (`--default-branch-only`, tracking `main`) into public `The-Dave-Stack/cookout`.
  - Disabled `deploy.yml`, `red-v1.yml`, and `release.yml` in GitHub Actions settings (`disabled_manually`); kept `check.yml`, `browser.yml`, and new `check-upstream.yml` active.
  - Tagged `upstream/v0.26.1` (`9580e3b3`), added empty `PATCHES.md`, `scripts/sync-upstream.sh` (verified `--dry-run` on `0.26.0` & `0.26.1`), and `.github/workflows/check-upstream.yml`.
- [ ] **M0 — Read-only `herdr-core` / `herdr-app` remote audit + Threat Model:**
  - Audit what `herdr-core` and `herdr-app` already support for remote sockets / multi-daemon UI; turn gaps into a concrete request for the `custom-herdr-app` maintainer.
  - Complete `docs/threat-model.md` before touching any remote machine.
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

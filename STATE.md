# Kraal — Project State

- **Last updated:** 2026-12-25
- **Stage:** **M1 complete** (isolated Incus VM node provisioned, verified, and linked via `hc`; operator logins and first remote `parallel-work` epic `M2-E0` executed on the node; ADRs `0007`–`0009` accepted; M1 runbook published). Moving into **M2** TypeScript CLI development managed by **`kraal-pm`** (`parallel-work` PM, GitHub Issues tracker).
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
- [x] **ADRs `0007`, `0008` & `0009` accepted:**
  - `0007`: `1 node = 1 environment` (native on small hosts, N isolated VMs/containers on large hosts from M2 onward).
  - `0008`: TypeScript + Node 26 LTS + `pnpm` as the primary stack for Kraal CLI and codebase.
  - `0009`: Node network reachability — isolated internal NAT (`incusbr0`) via SSH `ProxyCommand` by default, optional Tailscale or explicit L2 LAN bridge in M2+.
- [x] **M1 — First remote Kraal node (personal repos only):**
  - [x] Validated native remote `agy` execution controlled from local `herdr-app`.
  - [x] Provisioned isolated Incus VM node (`Ubuntu 24.04`, 4 vCPU, 6 GiB RAM, 40 GiB disk), linked via SSH `ProxyCommand` (`hc 0.1.23`, `Linger=yes`, 10/10 tools verified, zero secrets copied), and documented full runbook in `docs/m1-incus-node-runbook.md`.
  - [x] Operator logins (`gh` fine-grained PAT + `agy`) and first remote `parallel-work` epic execution (`M2-E0` on the isolated Incus VM node, orchestrated by `kraal-pm`).
- [ ] **M2 — `kraal` TypeScript CLI (`host prepare`, `node init`, `node check`, `node sync`, `node status`):**
  - First epic candidate (local): TypeScript CLI scaffold + `kraal node check` (managed by `kraal-pm`).
  - Subsequent epics: `kraal host prepare`, `kraal node init`, declarative non-secret `node sync`, and `node status` (running on the remote Incus VM node).
  - Re-evaluate monorepo tooling (e.g. Nx) once real packages exist.
- [ ] **M3 — Auto-scheduler (v2 placement):**
  - Automated placement scoring readiness (data locality) → per-account subscription quota → live CPU/RAM load.
- [ ] **M4 — Multi-user / Team packaging:**
  - Optional Incus VM-per-person wrapper + Cookout + generic single-hub policy/gates engine + chat gateway.

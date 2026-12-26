# Kraal — Project State

- **Last updated:** 2026-12-26
- **Stage:** **M1 complete** (isolated Incus VM node provisioned, verified, and linked via `hc`; operator logins and first remote `parallel-work` epic `M2-E0` executed on the node; ADRs `0007`–`0012` accepted; M1 runbook published). **M2 in progress** — `M2-E1` complete (`kraalctl node check`), `M2-E2` complete (merged via PR `#40`: core-first architecture ADR `0011`, `commander` CLI, `node check` hardening, `node status --json`, read-only `kraalctl mcp`), `M2-E3` in progress (ADR `0012`, explicit Kraal node registry, pluggable telemetry engine, standalone fail-open collector, `kraalctl agent status [--local] --json`, `kraal_agent_status` read-only MCP tool), managed by **`kraal-pm`** (`parallel-work` PM, GitHub Issues tracker).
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
- [x] **ADRs `0007`–`0012` accepted:**
  - `0007`: `1 node = 1 environment` (refined for remote topology by ADR `0012`).
  - `0008`: TypeScript + Node 26 LTS + `pnpm` as the primary stack for Kraal CLI and codebase.
  - `0009`: Node network reachability — isolated internal NAT (`incusbr0`) via SSH `ProxyCommand` by default, optional Tailscale or explicit L2 LAN bridge in M2+.
  - `0010`: Platform/package/CLI branding — `kraal-platform` (`The-Dave-Stack/kraal-platform`), primary CLI binary `kraalctl`, and optional short alias `krl`.
  - `0011`: Core-first architecture for CLI, MCP, and dual UIs (`src/hc/`, `src/node/`, `src/telemetry/` isolated from `src/cli/`, `src/mcp/` via `eslint-plugin-boundaries`; separate `package.json` `exports`; structured reason codes + `AbortSignal`; read-only MCP v2 over `stdio`).
  - `0012`: VM node topology, explicit Kraal node registry (`~/.config/kraal/nodes.json`, hypervisor hosts excluded), node autonomy invariant (`--local` mode), and v1/M2 primary-workstation routing.
- [x] **M1 — First remote Kraal node (personal repos only):**
  - [x] Validated native remote `agy` execution controlled from local `herdr-app`.
  - [x] Provisioned isolated Incus VM node (`Ubuntu 24.04`, 4 vCPU, 6 GiB RAM, 40 GiB disk), linked via SSH `ProxyCommand` (`hc 0.1.23`, `Linger=yes`, 10/10 tools verified, zero secrets copied), and documented full runbook in `docs/m1-incus-node-runbook.md`.
  - [x] Operator logins (`gh` fine-grained PAT + `agy`) and first remote `parallel-work` epic execution (`M2-E0` on the isolated Incus VM node, orchestrated by `kraal-pm`).
  - [ ] **Pending M1 carry-over:** Full VM reboot-persistence verification (`incus restart <NODE_NAME>` confirming automatic `hc` reconnection, `user@1000` linger, `/etc/sysctl.d/99-kraal-userns.conf` reload, and `/run/user/1000/...` socket binding — see `docs/m1-incus-node-runbook.md`).
- [ ] **M2 — `kraalctl` (alias `krl`) TypeScript CLI in `kraal-platform` (`host prepare`, `node init`, `node check`, `node sync`, `node status`, `agent status`, `mcp`):**
  - [x] `M2-E1` complete: TypeScript CLI scaffold + `kraalctl node check` (+ `krl` alias) + docs/ADR `0010` (merged to `main` via PR `#18`).
  - [x] `M2-E2` complete: Core-first architecture (ADR `0011` + `eslint-plugin-boundaries`), `commander` CLI, `node check` security/privacy hardening, `kraalctl node status --json`, read-only `kraalctl mcp` (`stdio`), and docs alignment (merged to `main` via PR `#40`).
  - [ ] `M2-E3` in progress: ADR `0012`, explicit Kraal node registry (`~/.config/kraal/nodes.json`), pluggable telemetry engine (`src/telemetry/`), standalone fail-open collector (`scripts/telemetry/`), `kraalctl node check` `telemetry-collector` check, `kraalctl agent status [--local] --json`, `kraal_agent_status` read-only MCP tool, and docs alignment.
  - [ ] Subsequent epics: `kraalctl host prepare`, `kraalctl node init`, and declarative non-secret `kraalctl node sync`.
  - Re-evaluate monorepo tooling (e.g. Nx) once real packages exist.
- [ ] **M3 — Auto-scheduler (v2 placement):**
  - Automated placement scoring readiness (data locality) → per-account subscription quota → live CPU/RAM load.
- [ ] **M4 — Multi-user / Team packaging:**
  - Optional Incus VM-per-person wrapper + Cookout + generic single-hub policy/gates engine + chat gateway.

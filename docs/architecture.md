# Kraal — Architecture (v0.2)

**Kraal** is a federated, multi-node agent execution and visualization platform. Each **Kraal node** is a self-contained Linux **environment** (`herdr-core` + harnesses + `parallel-work` + user toolchain) — either installed natively on a small host or running as one of several isolated VMs/containers on a larger host ([ADR 0007](decisions/0007-node-equals-environment.md)) — and a single local **`herdr-app`** client aggregates all of a user's nodes over SSH stdio (`hc connect`) or custom `--via` transports.

---

## 1. Layered Topology

```text
+-------------------------------------------------------------------+
|  LOCAL CLIENT: herdr-app (UI) + kraalctl CLI + kraalctl mcp       |
|  - Unified multi-node view (herdr-app/pw-desk via node status)    |
|  - Read-only MCP v2 (stdio: kraal_node_status, kraal_node_check)  |
|  - Manual epic placement (v1) -> Readiness+load scheduler (v2)    |
+---------------------------+-----------------------+---------------+
                            | SSH socket forwarding | SSH socket forwarding
                            | (opt. over Tailscale) | (opt. over Tailscale)
                            v                       v
+-------------------------------+       +-------------------------------+
|  KRAAL NODE: <local-laptop>   |       |  KRAAL NODE: <remote-node>    |
|  - herdr-core (hc daemon)     |       |  - herdr-core (hc daemon)     |
|  - harnesses (claude, agy...) |       |  - harnesses (claude, agy...) |
|  - parallel-work + worktrees  |       |  - parallel-work + worktrees  |
|  - user toolchain (mise/apt)  |       |  - user toolchain (mise/apt)  |
|  - readiness & load probe     |       |  - readiness & load probe     |
+---------------+---------------+       +---------------+---------------+
                |                                       |
                +------------+-------------+------------+
                             | (optional)  | (git: repos & PRs)
                             v             v
            +-------------------------------------------+
            |  COLLABORATION LAYER (ALL NODES: LOCAL &  |
            |  REMOTE — OPTIONAL MODULE, SHARED FABRIC) |
            |  - Cookout (shared board + Web Admin UI)  |
            |  - Policy/gates (single hub writer)       |
            |  - Chat bridge (Slack, etc.)              |
            +-------------------------------------------+
```

- **Mandatory core:** A Kraal node (`herdr-core` + harnesses + `parallel-work` + extensible user toolchain) + federated multi-node `herdr-app` + `kraalctl` CLI (`node init`, `node check`, `node sync`, `node status`, `mcp`; short alias `krl`).
- **Core-first package layering ([ADR 0011](decisions/0011-core-first-cli-mcp-ui.md)):**
  - **Pure core (`src/hc/`, `src/node/`):** Owns `hc` transport/protocol, node diagnostics, node status probes, structured reason codes (`reasonCode` + optional `value`), and cooperative `AbortSignal` timeout budgets. Core modules never import from `src/cli/`, `src/mcp/`, `src/bin/`, or `commander`; enforced in CI by `eslint-plugin-boundaries` and a boundary contract test.
  - **Thin adapters (`src/cli/`, `src/mcp/`):** `commander` CLI and read-only MCP v2 server (`@modelcontextprotocol/server@2.6.0`, `stdio` transport exposing strictly read-only `kraal_node_status` and `kraal_node_check` with zero write/exec tools).
  - **Explicit `package.json` `exports`:** Separates core entrypoints (`"."`, `"./hc"`, `"./node"`) from the CLI entrypoint (`"./cli"`).
  - **Dual UI integration:** Local Desktop UI (`herdr-app` / `pw-desk`) consumes `kraalctl node status --json`; Web Admin Dashboard extends the Cookout fork (`The-Dave-Stack/cookout`).
- **One node = one environment ([ADR 0007](decisions/0007-node-equals-environment.md)):** Small hosts run 1 native node directly on the OS; larger hosts can run **N isolated nodes** (e.g. Incus VMs or containers) on the same physical machine, each connected uniformly via `hc machine add` (`--via` SSH / `incus exec` / `docker exec`). Kraal supports both from M2 onward.
- **Optional collaboration & governance (spans ALL nodes — local and remote alike):** Cookout (one shared board connecting every human and agent across all local and remote nodes uniformly), single-hub policy/gates engine (one authoritative writer for permissions table, ledger, and bridge; every local and remote node attaches with skill + hook only), and chat bridge.

---

## 2. Core Contracts & Security Rules

### 2.1 `NodeTransport` (Federated Client ↔ Remote `herdr-core`)
- Each machine runs its own `herdr-core` daemon bound locally only.
- `hc send` types into a live agent terminal, which is equivalent to **remote code execution**.
- Remote connections from `herdr-app` and `kraalctl` CLI use **SSH Unix-socket forwarding always** (optionally over Tailscale for NAT traversal and device ACLs) with per-node keys — **never** bound to a LAN interface.
- A dedicated threat model (`docs/threat-model.md`) must be completed during M0 before provisioning M1.

### 2.2 `NodeProfile` (`kraalctl` CLI — Zero Secrets in Sync)
- `kraalctl node init` — installs the Kraal core (`herdr-core`, `parallel-work`, configured harnesses, optional Cookout CLI) on any Linux host.
- `kraalctl node sync` — applies the user's declarative non-secret profile (`mise.toml`, OS packages, plugins, non-secret dotfiles) across registered machines while preserving ad-hoc local installs.
- **Hard rule ([ADR 0005](decisions/0005-no-secrets-in-node-sync.md)):** `kraalctl node sync` **never** copies secrets (`gh`, MCP tokens, `.env`, SOPS/age keys, DB dump credentials, policy configs, or ledgers). Profiles only declare requirements (`needs: [...]`); each node holds the minimal secret set for what it runs, provisioned explicitly per node.
- **Personal vs. work boundary:** Personal hardware runs personal repositories only by default; placing company code or credentials on a personal node requires an explicit owner decision.

### 2.3 `PlacementPolicy` (Epic-per-Node v1 → Readiness + Quota + Load v2)
- **v1 — Manual epic-per-node ([ADR 0006](decisions/0006-epic-per-node-v1.md)):** Place an entire epic (coordinator, lane worktrees, local epic state, reviewers, QA, architect) on one chosen node (`--node <node-name>`). Cross-node lanes wait until epic state has a dedicated sync design (today epic state is local-only and coordinators/reviewers read worktrees and `hc` by local path).
- **v2 — Auto-scheduler:** Queries `kraalctl node status` across nodes and scores:
  1. **Readiness / data locality first:** repo cloned, dependencies installed, Docker/DB/local gateway ready (matters more than raw CPU).
  2. **Per-account subscription quota:** multiple nodes sharing one Claude/Antigravity seat share the same rate/usage limits.
  3. **Live load:** CPU cores, load average, free RAM, disk space, active lanes.

### 2.4 `HarnessAdapter` & Optional Board Isolation
- Pluggable CLIs (`claude-code`, `antigravity`, future harnesses).
- When Cookout is enabled across multiple boards, every node pins the exact CLI binary path per board to avoid PATH collisions.
- One runner per node; one live session token per agent identity (moving an agent between nodes requires `join --force`).

### 2.5 Component Ownership Boundaries
- `herdr-core` / `herdr-app` changes belong to the `custom-herdr-app` repository (M0 delivers a read-only audit + requirements, not ad-hoc patches).
- `parallel-work` launch/hook changes belong to the `parallel-work` repository.
- Cookout extensions live in the sibling MIT fork `The-Dave-Stack/cookout` (`docs/cookout-fork-strategy.md`).

---

## 3. Milestones

- **M0 — Read-only `herdr-core`/`herdr-app` remote audit + Threat Model:** Inspect existing remote socket / multi-daemon support, document gaps for `custom-herdr-app`, and complete `docs/threat-model.md`.
- **M1 — First remote Kraal node (`<remote-node>`, personal repos only):** Native Linux node over SSH/Tailscale with `herdr-core` + harnesses + `parallel-work` + optional Cookout CLI; run one complete personal epic manually on `<remote-node>`.
- **M2 — `kraalctl` CLI (`host prepare`, `node init`, `node check`, `node sync`, `node status`; alias `krl`):** Repeatable installer, declarative non-secret profile sync, and readiness/quota/load telemetry. Re-evaluate monorepo tooling (e.g. Nx) once real packages exist.
- **M3 — Auto-scheduler (v2 placement):** Automated readiness + quota + load placement (and cross-node lanes once epic state sync exists).
- **M4 — Multi-user / Team packaging:** Optional Incus VM wrapper + Cookout + generic single-hub policy/gates engine + chat gateway.

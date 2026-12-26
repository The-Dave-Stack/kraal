# Kraal (`kraal-platform`)

> **Status:** **M2 in progress** — TypeScript CLI (`kraalctl` / `krl`) and core-first architecture under active development in `kraal-platform` (see [ADR 0008](docs/decisions/0008-typescript-stack.md), [ADR 0010](docs/decisions/0010-branding-kraal-platform-kraalctl.md), [ADR 0011](docs/decisions/0011-core-first-cli-mcp-ui.md), and [ADR 0012](docs/decisions/0012-vm-node-topology-and-autonomy.md)).

**Kraal** is an open-source, self-hosted, multi-machine agent orchestration and execution platform. It lets a developer or team run coding agents (`claude-code`, `antigravity`, and future CLIs) with the **`parallel-work`** methodology across isolated remote Kraal VM nodes (explicitly declared in `~/.config/kraal/nodes.json`, with hypervisor hosts excluded per [ADR 0012](docs/decisions/0012-vm-node-topology-and-autonomy.md)) and visualize/control them from a single local **`herdr-app`** control workstation.

---

## Quickstart (Node 26 LTS + `pnpm`)

**Prerequisites:** Node.js `>=26` LTS and `pnpm` (project pins `pnpm@12.21.0`).

```bash
# Install dependencies, build the CLI, and run the full verification suite
pnpm install
pnpm build
pnpm test
pnpm check
```

After `pnpm build`, run the built entrypoint directly (`./dist/bin/kraalctl.js`), or install both binaries (`kraalctl` and its short alias `krl`) globally onto your `PATH`.

If `pnpm` has not yet configured its global bin directory on your machine, run `pnpm setup` first (and reload your shell / source your shell profile if `pnpm setup` updates it, e.g., `source ~/.bashrc` or `source ~/.zshrc`):

```bash
# First-time setup on a fresh environment (reload shell if your profile was updated)
pnpm setup

# Expose kraalctl and krl on PATH
pnpm add -g .

# Help and version (or replace kraalctl with ./dist/bin/kraalctl.js)
kraalctl --help
krl --help
kraalctl --version
krl --version

# Show reachability status for all declared Kraal VM nodes (~/.config/kraal/nodes.json)
kraalctl node status
kraalctl node status --json

# Show live agent telemetry across declared Kraal VM nodes, or locally without nodes.json
kraalctl agent status
kraalctl agent status --json
kraalctl agent status --local --json

# Run read-only diagnostics against a registered hc node (human-readable table)
kraalctl node check <node>
krl node check <node>

# Machine-readable JSON output (NodeCheckReport)
kraalctl node check <node> --json

# Start the read-only MCP server over stdio
kraalctl mcp
```

### `kraalctl node check <node> --json` Schema

The `--json` flag emits a `NodeCheckReport` object with additive optional `reasonCode` and `value` fields on each `CheckResult` for machine consumers:

```json
{
  "node": "node-1",
  "overallStatus": "pass",
  "checkedAt": "2026-12-25T00:00:00.000Z",
  "durationMs": 420,
  "checks": [
    {
      "id": "transport",
      "name": "Transport & persistence",
      "status": "pass",
      "summary": "Node connected with lingering enabled",
      "details": ["optional diagnostic lines"],
      "durationMs": 85,
      "reasonCode": "OK",
      "value": {
        "hcState": "connected",
        "keepsRunningAfterLogout": true
      }
    }
  ]
}
```

- `overallStatus`: `"pass" | "warn" | "fail"`
- `checks[].status`: `"pass" | "warn" | "fail" | "info"` (`details`, `reasonCode`, and `value` are optional)
- **Hardened check behaviors:**
  - **Least-privilege check:** Fails on `UID=0`, passwordless `sudo -n true`, membership in any of 7 root-equivalent groups (`sudo`, `wheel`, `docker`, `incus-admin`, `lxd`, `disk`, `libvirt`), or an empty/incomplete privilege probe (`PRIVILEGE_PROBE_INCOMPLETE`, fail-closed).
  - **Interactive `PATH` fallback:** When `hc` or binaries are absent from non-interactive `hc exec` `PATH` but present in the interactive login shell (`$SHELL -ic`), emits `warn` (`HC_INTERACTIVE_PATH_ONLY` / `BINARY_INTERACTIVE_PATH_ONLY`) with `~`-normalized paths (`~/.local/bin/...`, never `/home/<user>/...`).
  - **Node.js version check:** Emits `warn` when Node.js is below `v26` (`NODE_VERSION_BELOW_MIN`) or cannot be detected (`NODE_VERSION_UNDETECTED`).
  - **Operator auth readiness (informational only):** Reports 3-state harness auth (`authenticated` / `unauthenticated` / `unknown`) and classifies `gh` auth (`fine_grained` vs `broad_oauth` vs `authenticated` / `unauthenticated`) without leaking secrets.
  - **Agent telemetry collector (8th check, `telemetry-collector`):** Emits `pass` (`TELEMETRY_CONFIGURED`) only when at least one harness (`claude` or `agy`) has an active `statusLine` hook pointing to an executable `kraal-telemetry-statusline` script; emits `warn` (`TELEMETRY_NOT_CONFIGURED`) otherwise.

### `kraalctl node status [--json] [--timeout <ms>]`

Loads managed Kraal VM nodes from the explicit Kraal Node Registry (`~/.config/kraal/nodes.json`, excluding unlisted hypervisor hosts per [ADR 0012](docs/decisions/0012-vm-node-topology-and-autonomy.md)) and probes reachability via `hc` within bounded timeouts (**default:** `5000 ms` per-node probe timeout, `10000 ms` total timeout budget). `--timeout <ms>` accepts an integer between `100` and `600000` ms and caps both the total budget and per-node timeout (`min(5000, timeout)`).

**Exit codes:**
- `0` — Registry loaded and `hc` answered (including `0` declared nodes, or nodes reported as `offline`, `degraded`, `timeout`, or `unknown` — including `NODE_NOT_IN_HC`).
- `1` — `nodes.json` is missing or malformed, or `hc` failed, is missing, timed out while listing nodes, or returned invalid/error output (`ok: false`).
- `2` — CLI usage error (invalid `--timeout`, unknown flag, or unexpected arguments).

**Privacy contract:** `kraalctl node status` emits zero private SSH commands, IP addresses, ports, key paths, or usernames. The machine `name` returned by `hc` is the sole documented exception.

**`NodesStatusReport` (`ok: true`):**

```json
{
  "ok": true,
  "schemaVersion": "1",
  "checkedAt": "2026-12-25T00:00:00.000Z",
  "durationMs": 145,
  "nodes": [
    {
      "name": "node-1",
      "status": "online",
      "reasonCode": "NODE_ONLINE",
      "hcState": "connected",
      "keepsRunningAfterLogout": true,
      "latencyMs": 32
    }
  ]
}
```

- `nodes[].status`: `"online" | "offline" | "degraded" | "timeout" | "unknown"`
- `nodes[].reasonCode`: `"NODE_ONLINE" | "NODE_OFFLINE" | "NODE_NOT_IN_HC" | "NODE_DEGRADED" | "NODE_UNKNOWN" | "STATUS_TIMEOUT" | "STATUS_PROBE_ERROR" | "HC_UNREACHABLE"`
- Optional per-node fields: `hcState`, `keepsRunningAfterLogout`, `latencyMs`

**`NodesStatusError` (`ok: false`):**

```json
{
  "ok": false,
  "schemaVersion": "1",
  "checkedAt": "2026-12-25T00:00:00.000Z",
  "durationMs": 12,
  "error": {
    "code": "HC_MISSING",
    "message": "The hc binary is not installed or not found on PATH."
  }
}
```

- `error.code`: `"NODE_REGISTRY_MISSING" | "NODE_REGISTRY_INVALID" | "HC_MISSING" | "HC_INVALID_OUTPUT" | "HC_ERROR_PAYLOAD" | "HC_EXEC_FAILED" | "STATUS_TIMEOUT"`

### Kraal Node Registry (`~/.config/kraal/nodes.json`)

Per [ADR 0012](docs/decisions/0012-vm-node-topology-and-autonomy.md), fleet commands (`kraalctl node status`, `kraalctl agent status`) only poll remote Kraal VM nodes explicitly declared in `~/.config/kraal/nodes.json`. Hypervisor/physical hosts registered in `hc` are never probed unless listed.

- **Path precedence:** `KRAAL_NODES_FILE` → `${XDG_CONFIG_HOME}/kraal/nodes.json` → `~/.config/kraal/nodes.json`.
- **Missing or malformed registry:** Outside explicit `--local` mode, returns a structured actionable error (`NODE_REGISTRY_MISSING` or `NODE_REGISTRY_INVALID`, `exit 1`). An explicitly empty `"nodes": []` list is valid and succeeds with zero nodes.
- **Missing from `hc`:** A declared node absent from `hc machine ls` is still reported with `reasonCode: "NODE_NOT_IN_HC"`.

Minimal `nodes.json` example:

```json
{
  "schemaVersion": "1",
  "nodes": [
    {
      "name": "kraal-vm-1",
      "description": "Primary isolated worker VM",
      "tags": ["vm", "personal"]
    }
  ]
}
```

### Agent Telemetry Collector (`scripts/telemetry/`)

`kraalctl` itself remains strictly read-only. To emit live context-window and auto-compact telemetry from Claude Code or Antigravity CLI (`agy`) on a node or workstation, install the standalone fail-open statusLine collector using the idempotent installer script:

```bash
# Install for auto-detected harnesses (or pass --claude, --agy, or --all)
./scripts/telemetry/install.sh --all

# Uninstall and restore any previous statusLine hook
./scripts/telemetry/uninstall.sh --all
```

- **Options:** `--claude`, `--agy`, `--all`, `--bin-dir <dir>` (`--target-dir <dir>`), `--uninstall`.
- **Environment overrides:** `CLAUDE_CONFIG_DIR` (default `~/.claude`), `AGY_CONFIG_DIR` (default `~/.gemini/antigravity-cli`), `KRAAL_TELEMETRY_BIN_DIR` (default `${XDG_DATA_HOME:-~/.local/share}/kraal/telemetry/bin`), `XDG_CONFIG_HOME`, `XDG_DATA_HOME`.
- **Fail-open & chaining:** Preserves any existing harness `statusLine` command by chaining it, never breaks the harness if collection fails, and writes atomic JSON state under `${XDG_STATE_HOME:-~/.local/state}/kraal/telemetry/`.
- **Verification:** `kraalctl node check <node>` includes the 8th check (`telemetry-collector`), reporting `pass` (`TELEMETRY_CONFIGURED`) only when `statusLine` actively points to an executable `kraal-telemetry-statusline` and `warn` (`TELEMETRY_NOT_CONFIGURED`) otherwise.

### `kraalctl agent status [--json] [--local] [--timeout <ms>]`

Collects live agent telemetry across all declared Kraal VM nodes in `nodes.json` (fleet mode) or directly on the current machine with `--local` (no `nodes.json` or `hc machine ls` required — works identically inside a Kraal VM node and on the primary control workstation).

- **Timeouts:** Default `5000 ms` per-node timeout, `10000 ms` total timeout budget (`--timeout <ms>` accepts `100`–`600000` ms).
- **Exit codes:** `0` on `ok: true`, `1` on `ok: false` (e.g. `NODE_REGISTRY_MISSING`, `NODE_REGISTRY_INVALID`, `HC_MISSING`, `STATUS_TIMEOUT`), `2` on CLI usage error.
- **Live-agent identity:** A telemetry file is matched as active only when live `hc` terminal + `pid` + `pidStartTime` match.
- **Closed allow-list privacy contract:** Never emits raw `hc ls` fields (`cwd`, `where`, `name`), secrets, hostnames, LAN IPs, SSH strings, key paths, emails, or `/home/<user>` paths (sole documented exception: `node` as named by `hc`).

**`AgentsStatusReport` (`ok: true`):**

```json
{
  "ok": true,
  "schemaVersion": "1",
  "checkedAt": "2026-12-26T00:00:00.000Z",
  "durationMs": 210,
  "source": "agents",
  "nodes": [
    {
      "node": "kraal-vm-1",
      "status": "ok",
      "reasonCode": "TELEMETRY_OK",
      "latencyMs": 95,
      "data": {
        "agents": [
          {
            "address": "kraal-vm-1/t1",
            "terminal": "t1",
            "engine": "claude",
            "model": "claude-opus-4-6",
            "state": "working",
            "telemetryStatus": "MEASURED",
            "usedTokens": 42000,
            "windowTokens": 200000,
            "windowPercent": 21,
            "compactPercent": 26.3,
            "measuredAt": "2026-12-26T00:00:00.000Z",
            "pid": 4123,
            "sessionId": "session-example"
          }
        ]
      }
    }
  ]
}
```

- `nodes[].status`: `"ok" | "offline" | "error" | "timeout"`
- `nodes[].reasonCode`: `"TELEMETRY_OK" | "NODE_OFFLINE" | "NODE_NOT_IN_HC" | "TELEMETRY_TIMEOUT" | "TELEMETRY_COLLECTION_ERROR"`
- `agents[].engine`: `"claude" | "agy"`
- `agents[].state`: `"working" | "idle" | "done" | "blocked" | null`
- `agents[].telemetryStatus`: `"MEASURED" | "NOT_YET_MEASURED" | "NO_COLLECTOR"`
- `agents[].compactPercent`: percentage **spent** toward auto-compact (`0`–`100+`) when the harness reports `used_percentage` against a compaction threshold below 95% of the context window (both Claude Code and `agy >= 1.5.30`); `null` when unknown (for example older `agy`, full-window reporting, or before first turn), **never `0`**. `windowPercent` is always computed from `usedTokens / windowTokens`. False `0`-token readings from resumed harnesses map to `null` / `NOT_YET_MEASURED`.
- `agents[].pid` and `agents[].sessionId`: emitted in CLI output only and **omitted from MCP** (`kraal_agent_status`).

### `kraalctl mcp` (Read-Only MCP Server)

`kraalctl mcp` runs a read-only Model Context Protocol server (`@modelcontextprotocol/server@2.6.0`) over **`stdio`** transport (see [ADR 0011](docs/decisions/0011-core-first-cli-mcp-ui.md)).

- **Exposed tools:**
  - `kraal_node_status` — returns the structured `NodesStatusResult` for all Kraal VM nodes declared in `~/.config/kraal/nodes.json`.
  - `kraal_node_check` — runs the read-only `NodeCheckReport` diagnostics against a single registered node.
  - `kraal_agent_status` — returns the structured read-only `McpAgentsStatusResult` (supports optional `local: true` and timeout budgets). **`sessionId` and `pid` are omitted from MCP output** (CLI-only).
- **Safety posture:** All tools declare `readOnlyHint: true`, `destructiveHint: false`, and `idempotentHint: true`. The server exposes **zero write or arbitrary command execution tools**.

Sample MCP client configuration:

```json
{
  "mcpServers": {
    "kraal": {
      "command": "kraalctl",
      "args": ["mcp"]
    }
  }
}
```

---

## Repository Topology

Kraal and our Cookout fork live as **two separate sibling repositories** under the `The-Dave-Stack` GitHub organization (no Git submodules — see [ADR 0002](docs/decisions/0002-two-sibling-repos-no-submodule.md)):

- **`The-Dave-Stack/kraal-platform`** (this repo): multi-machine node core, `kraalctl` CLI (alias `krl`), placement/scheduler, architecture, ADRs, and optional adapters.
- **`The-Dave-Stack/cookout`** (sibling MIT fork of `mattpocock/cookout`): optional shared human+agent board extended with custom features while staying cleanly synced with upstream releases (see [Cookout Fork Strategy](docs/cookout-fork-strategy.md)).

The tested Cookout version is tracked in [`cookout-compat.txt`](cookout-compat.txt).

---

## Documentation Map

- [Vision](docs/vision.md) — building blocks, differentiators, the five swappable interfaces, and open questions.
- [Architecture (v0.2)](docs/architecture.md) — federated topology, core contracts, security boundaries, and milestones (M0–M4).
- [Threat Model (M0 complete)](docs/threat-model.md) — `NodeTransport` & node security controls required before M1.
- [M0 `herdr` Remote Audit](docs/m0-herdr-remote-audit.md) — verified native multi-machine capabilities in `hc 0.1.23` and `herdr-app 0.1.21`.
- [M1 Incus VM Node Runbook](docs/m1-incus-node-runbook.md) — verified provisioning steps, gotchas, and M2 CLI blueprints (`kraalctl host prepare`, `kraalctl node init`, `kraalctl node check`).
- [Cookout Fork Strategy](docs/cookout-fork-strategy.md) — upstream provenance-based release sync, workflow safety, separate migrations, and SDK-first `PATCHES.md` discipline.
- [Architecture Decision Records](docs/decisions/) — ADRs `0001`–`0012` (including [ADR 0010: `kraal-platform` / `kraalctl` / `krl` branding](docs/decisions/0010-branding-kraal-platform-kraalctl.md), [ADR 0011: Core-First Architecture for CLI, MCP, and Dual UIs](docs/decisions/0011-core-first-cli-mcp-ui.md), and [ADR 0012: VM Node Topology, Explicit Node Registry, and Node Autonomy](docs/decisions/0012-vm-node-topology-and-autonomy.md)).
- [Reference Notes](docs/references/) — distilled patterns for multi-owner hubs, policy/gates concepts, `herdr-app` + Cookout integration, and structured board action buttons.
- [Project State](STATE.md) — live milestone status and next actions.

---

## Open Questions (Pending Maintainer Decision)

1. **Kraal license:** Not yet chosen (no `LICENSE` file committed yet; candidates include Apache-2.0 or AGPL-3.0).
2. **Component licenses:** Verify and align licenses for `parallel-work` and `pw-desk`. (`herdr-core` / `hc` is **Apache-2.0**, verified in M0; `cookout` is **MIT** since 2026-12-20, commit `f9078b2`, with `0.25.0` as the first release after it.)
3. **v1 scope:** Ship `parallel-work` multi-machine execution from v1, or start with Answer + Review modes first?
4. **Distribution:** Self-hosted only, or hosted/cloud offering later?
5. **Model credentials on shared team hosts:** Per-person seats in isolated VMs vs. organization API keys.

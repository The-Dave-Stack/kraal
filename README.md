# Kraal (`kraal-platform`)

> **Status:** **M2 in progress** — TypeScript CLI (`kraalctl` / `krl`) and core-first architecture under active development in `kraal-platform` (see [ADR 0008](docs/decisions/0008-typescript-stack.md), [ADR 0010](docs/decisions/0010-branding-kraal-platform-kraalctl.md), and [ADR 0011](docs/decisions/0011-core-first-cli-mcp-ui.md)).

**Kraal** is an open-source, self-hosted, multi-machine agent orchestration and execution platform. It lets a developer or team run coding agents (`claude-code`, `antigravity`, and future CLIs) with the **`parallel-work`** methodology across any number of Linux machines (local laptop, LAN workstation, VPS, bare metal, or isolated VMs/containers) and visualize/control them from a single local **`herdr-app`** workspace.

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

# Show reachability status for all registered hc nodes
kraalctl node status
kraalctl node status --json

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

### `kraalctl node status [--json] [--timeout <ms>]`

Queries all nodes registered in `hc` and probes reachability within bounded timeouts (**default:** `5000 ms` per-node probe timeout, `10000 ms` total timeout budget). `--timeout <ms>` accepts an integer between `100` and `600000` ms and caps both the total budget and per-node timeout (`min(5000, timeout)`).

**Exit codes:**
- `0` — `hc` answered (including `0` registered nodes, or nodes reported as `offline`, `degraded`, `timeout`, or `unknown`).
- `1` — `hc` failed, is missing, timed out while listing nodes, or returned invalid/error output (`ok: false`).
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
- `nodes[].reasonCode`: `"NODE_ONLINE" | "NODE_OFFLINE" | "NODE_DEGRADED" | "NODE_UNKNOWN" | "STATUS_TIMEOUT" | "STATUS_PROBE_ERROR" | "HC_UNREACHABLE"`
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

- `error.code`: `"HC_MISSING" | "HC_INVALID_OUTPUT" | "HC_ERROR_PAYLOAD" | "HC_EXEC_FAILED" | "STATUS_TIMEOUT"`

### `kraalctl mcp` (Read-Only MCP Server)

`kraalctl mcp` runs a read-only Model Context Protocol server (`@modelcontextprotocol/server@2.6.0`) over **`stdio`** transport (see [ADR 0011](docs/decisions/0011-core-first-cli-mcp-ui.md)).

- **Exposed tools:**
  - `kraal_node_status` — returns the structured `NodesStatusResult` for all registered `hc` nodes.
  - `kraal_node_check` — runs the read-only `NodeCheckReport` diagnostics against a single registered node.
- **Safety posture:** Both tools declare `readOnlyHint: true`, `destructiveHint: false`, and `idempotentHint: true`. The server exposes **zero write or arbitrary command execution tools**.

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
- [Architecture Decision Records](docs/decisions/) — ADRs `0001`–`0011` (including [ADR 0010: `kraal-platform` / `kraalctl` / `krl` branding](docs/decisions/0010-branding-kraal-platform-kraalctl.md) and [ADR 0011: Core-First Architecture for CLI, MCP, and Dual UIs](docs/decisions/0011-core-first-cli-mcp-ui.md)).
- [Reference Notes](docs/references/) — distilled patterns for multi-owner hubs, policy/gates concepts, `herdr-app` + Cookout integration, and structured board action buttons.
- [Project State](STATE.md) — live milestone status and next actions.

---

## Open Questions (Pending Maintainer Decision)

1. **Kraal license:** Not yet chosen (no `LICENSE` file committed yet; candidates include Apache-2.0 or AGPL-3.0).
2. **Component licenses:** Verify and align licenses for `parallel-work` and `pw-desk`. (`herdr-core` / `hc` is **Apache-2.0**, verified in M0; `cookout` is **MIT** since 2026-12-20, commit `f9078b2`, with `0.25.0` as the first release after it.)
3. **v1 scope:** Ship `parallel-work` multi-machine execution from v1, or start with Answer + Review modes first?
4. **Distribution:** Self-hosted only, or hosted/cloud offering later?
5. **Model credentials on shared team hosts:** Per-person seats in isolated VMs vs. organization API keys.

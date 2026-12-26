# ADR 0012: VM Node Topology, Explicit Node Registry, and Node Autonomy

- **Date:** 2026-12-26
- **Status:** Accepted (2026-12-26)

## Context

[ADR 0007](0007-node-equals-environment.md) established that one Kraal node equals one isolated Linux environment rather than one physical machine. In practice, operators run a local workstation with `herdr-app` and `kraalctl` alongside one or more remote Linux machines that host Incus VMs, and `hc machine ls` may list both managed Kraal VMs and the underlying physical/hypervisor host itself.

Polling `hc machine ls` indiscriminately as the source of truth for Kraal fleet membership causes two problems:

1. **Hypervisor leakage:** Physical/hypervisor hosts registered in `hc` for host administration are not Kraal worker nodes and must never be polled, managed, or surfaced by `kraalctl node status` or `kraalctl agent status`.
2. **Silent drift:** If a declared Kraal VM is missing from `hc machine ls` (for example, removed or never added), relying solely on `hc machine ls` silently hides the missing node instead of surfacing an explicit error status.

In addition, remote Kraal VM nodes must remain useful when the operator's primary workstation sleeps or goes offline, and operators or agents running inside a VM need a local inspection path without maintaining a fleet registry on every worker.

## Decision

### 1. Primary Control Node and VM-Only Worker Topology

- **Primary control node:** The operator's local workstation (running `herdr-app` / `kraalctl`) is the primary control node for fleet visibility and coordination.
- **Remote Kraal worker nodes:** Every remote Kraal worker node is **always an isolated VM** (for example, an Incus VM) running its own `herdr-core` daemon, toolchains, and scoped credentials.
- **Hypervisor exclusion:** Physical/hypervisor hosts (such as a Linux workstation or server hosting VMs) are **not** Kraal nodes. They must never be polled, managed, or surfaced by `kraalctl node status` or `kraalctl agent status`, even when they appear in `hc machine ls`.

### 2. Explicit Kraal Node Registry

- Managed Kraal VM nodes are declared explicitly in `~/.config/kraal/nodes.json` (overridable via `KRAAL_NODES_FILE`, or `${XDG_CONFIG_HOME}/kraal/nodes.json` when `XDG_CONFIG_HOME` is set).
- Fleet commands (`kraalctl node status`, `kraalctl agent status`) load and validate the registry before polling `hc`:
  - Any `hc` machine **not** listed in `nodes.json` is excluded and never probed.
  - Any node listed in `nodes.json` that is **absent** from `hc machine ls` is still surfaced in the report with an explicit error status (`NODE_NOT_IN_HC`), never silently dropped.
  - If `nodes.json` is missing (outside explicit `--local` mode) or malformed, commands return a structured, actionable error with a non-zero exit code rather than silently reporting zero nodes.
  - An explicitly empty registry (`"nodes": []`) is valid and succeeds with zero nodes.

### 3. Node Autonomy Invariant and `--local` Mode

- **Autonomy invariant:** Each Kraal VM node continues executing its own work and recording local telemetry independently when the primary control workstation is offline or disconnected. No worker node depends on a live connection to the primary workstation to run agents or write local telemetry.
- **Explicit `--local` mode:** `kraalctl agent status --local` inspects local telemetry state and local `hc ls` without requiring `nodes.json` or `hc machine ls`. It behaves identically inside a Kraal VM node and on the primary workstation.

### 4. Inter-Node Communication Routing

- In v1 / M2, all inter-node coordination and telemetry aggregation routes through the primary control workstation.
- Direct inter-VM mesh networking and peer-to-peer node communication are explicitly deferred to M3.

## Consequences

- `kraalctl node status` and `kraalctl agent status` operate strictly on explicitly declared Kraal VM nodes, eliminating accidental probing or reporting of hypervisor hosts.
- Missing or misconfigured node registries fail fast with actionable guidance instead of masking configuration errors as an empty fleet.
- Kraal VM nodes remain autonomous during workstation disconnects, and `--local` gives both operators and in-VM tooling a uniform, zero-config local inspection surface.
- Fleet telemetry sources share a single registry-aware, bounded fan-out engine (`src/telemetry/`) aligned with [ADR 0011](0011-core-first-cli-mcp-ui.md) core-first boundaries.

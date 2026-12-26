# ADR 0007: One Kraal Node Equals One Environment (Not One Physical Machine)

- **Date:** 2026-12-24
- **Status:** Accepted (2026-12-24) — refined for remote topology by [ADR 0012](0012-vm-node-topology-and-autonomy.md)

> **Topology refinement ([ADR 0012](0012-vm-node-topology-and-autonomy.md)):** From `M2-E3` onward, remote Kraal worker nodes are **always isolated VMs** (for example, Incus VMs), while the operator's local workstation remains the primary control node. Underlying physical/hypervisor hosts are excluded from Kraal fleet membership via the explicit node registry (`~/.config/kraal/nodes.json`) and are never polled or surfaced by `kraalctl node status` or `kraalctl agent status`.

## Context

Early architecture drafts described Kraal nodes as "one native install per machine", reserving VMs/containers only for multi-user shared servers in M4. However, a single developer or team with a powerful host often wants **multiple isolated Kraal nodes on the same physical machine** (e.g. separating personal vs. work environments, clients, toolchains, or cleanly destroying and recreating a node without touching the host OS).

## Decision

Define a **Kraal node as an isolated Linux environment**, not a physical machine:
- **Small / dedicated host:** 1 native Kraal node directly on the OS (zero virtualization overhead).
- **Powerful host / server:** N isolated Kraal nodes on the same physical machine (e.g. Incus VMs — recommended for guest-kernel isolation and native Docker-in-VM — or containers), each with its own `herdr-core` daemon, harnesses, toolchain, and scoped credentials.
- Every node connects uniformly via `hc machine add` (native SSH stdio or `--via` command such as `incus exec` / `docker exec`) and appears in `herdr-app` as a first-class node.
- `kraal node init` and `kraal node check` must support both native and VM/container-backed nodes from **M2** onward (not deferred to M4).

## Consequences

- Cleanly supports single-machine multi-node isolation (work/personal, per-client, disposable rebuilds) as well as multi-machine fleets under one uniform model.
- Does **not** require a VM just to run more parallel agents (one node can run multiple epics); nodes sharing the same model subscription still share account rate limits (tracked in v2 placement).

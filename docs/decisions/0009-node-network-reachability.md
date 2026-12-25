# ADR 0009: Node Network Reachability (NAT by Default, Optional Tailscale / LAN Bridge)

- **Date:** 2026-12-25
- **Status:** Accepted (2026-12-25)

## Context

Under [ADR 0007](0007-node-equals-environment.md), a single physical host may run multiple isolated Kraal nodes (such as Incus VMs). A common assumption is that every VM-backed node needs its own LAN IP via an L2 network bridge so the operator can SSH to it directly. In practice, L2 bridging fails on Wi-Fi adapters, is restricted or unavailable on many office networks and cloud VPS hosts, and unnecessarily exposes agent VMs directly on the local network. M1 provisioning verified that an isolated VM behind the host's internal NAT bridge (`incusbr0`) is reliably reachable over SSH `ProxyCommand` (`<HOST_USER>@<HOST_IP>` → `<VM_IP>`) with no LAN exposure.

## Decision

Establish the following network reachability and topology rules for Kraal nodes:

- **Core rule:** A Kraal node requires a **client-reachable transport address** (via SSH host jump `ProxyCommand`, Tailscale, or LAN) — never a mandatory LAN IP. Transport remains SSH Unix-socket forwarding only, per [ADR 0004](0004-ssh-tailscale-only-transport.md).
- **Default for `kraal node init`:** Isolated internal NAT (`incusbr0`) behind the host, reached from the operator's machine via SSH `ProxyCommand` through the host. This works uniformly across Wi-Fi hosts (where L2 bridging fails), home networks, offices, and cloud VPS providers, while minimizing L2 LAN exposure.
- **Optional direct modes (M2+):**
  - **Tailscale inside the VM:** Gives the node a direct tailnet IP and device-level ACLs per [ADR 0004](0004-ssh-tailscale-only-transport.md) without exposing the VM to the local LAN.
  - **Explicit L2 LAN bridge:** Opt-in only on wired hosts when direct LAN access is explicitly requested by the operator.
- **UI topology principle:** In infrastructure and Machines views, nest VM/container child nodes under their parent host (`Host → Node`) to reflect reachability and lifecycle ownership; keep project and workspace views flat per node, consistent with [ADR 0007](0007-node-equals-environment.md).

## Consequences

- `kraal node init` succeeds out of the box on laptops, Wi-Fi workstations, office networks, and cloud VMs without requiring host bridge reconfiguration or extra LAN IP allocations.
- Isolating VM nodes behind `incusbr0` by default shrinks the attack surface on shared LANs while preserving an upgrade path to direct Tailscale or opted-in L2 LAN connectivity in M2+.
- `herdr-app` and CLI node registration (`hc machine add --via`) rely on a uniform SSH transport contract regardless of whether a node is reached through a host jump, Tailscale, or LAN.

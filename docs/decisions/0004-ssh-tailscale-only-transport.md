# ADR 0004: SSH / Tailscale-Only Transport for Remote `herdr-core`

- **Date:** 2026-12-21
- **Status:** Proposed (awaiting owner; threat model required in M0)

## Context

`hc send` types directly into a live agent terminal, which is equivalent to arbitrary remote code execution on that node.

## Decision

`herdr-core` daemons must bind locally only and must **never** be exposed directly on a LAN or public interface. Remote connections from `herdr-app` or `kraal` CLI use **SSH Unix-socket forwarding always** (optionally over Tailscale for NAT traversal and device ACLs), with per-node keys. A complete threat model (`docs/threat-model.md`) is a hard prerequisite before M1.

## Consequences

- Eliminates unauthenticated LAN exposure of agent terminals.
- Keeps the federated topology simple (no central control plane required) while enforcing strong transport authentication from day one.

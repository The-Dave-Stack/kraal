# Kraal

> **Status:** Early design / architecture (alpha working name: **Kraal**). No application code or public release yet.

**Kraal** is an open-source, self-hosted, multi-machine agent orchestration and execution platform. It lets a developer or team run coding agents (`claude-code`, `antigravity`, and future CLIs) with the **`parallel-work`** methodology across any number of Linux machines (local laptop, LAN workstation, VPS, bare metal, or isolated VMs/containers) and visualize/control them from a single local **`herdr-app`** workspace.

---

## Repository Topology

Kraal and our Cookout fork live as **two separate sibling repositories** under the `The-Dave-Stack` GitHub organization (no Git submodules — see [ADR 0002](docs/decisions/0002-two-sibling-repos-no-submodule.md)):

- **`The-Dave-Stack/kraal`** (this repo): multi-machine node core, `kraal` CLI, placement/scheduler, architecture, ADRs, and optional adapters.
- **`The-Dave-Stack/cookout`** (sibling MIT fork of `mattpocock/cookout`): optional shared human+agent board extended with custom features while staying cleanly synced with upstream releases (see [Cookout Fork Strategy](docs/cookout-fork-strategy.md)).

The tested Cookout version is tracked in [`cookout-compat.txt`](cookout-compat.txt).

---

## Documentation Map

- [Vision](docs/vision.md) — building blocks, differentiators, the five swappable interfaces, and open questions.
- [Architecture (v0.2)](docs/architecture.md) — federated topology, core contracts, security boundaries, and milestones (M0–M4).
- [Threat Model (M0 complete)](docs/threat-model.md) — `NodeTransport` & node security controls required before M1.
- [M0 `herdr` Remote Audit](docs/m0-herdr-remote-audit.md) — verified native multi-machine capabilities in `hc 0.1.23` and `herdr-app 0.1.21`.
- [M1 Incus VM Node Runbook](docs/m1-incus-node-runbook.md) — verified provisioning steps, gotchas, and M2 CLI blueprints (`host prepare`, `node init`, `node check`).
- [Cookout Fork Strategy](docs/cookout-fork-strategy.md) — upstream provenance-based release sync, workflow safety, separate migrations, and SDK-first `PATCHES.md` discipline.
- [Architecture Decision Records](docs/decisions/) — ADRs `0001`–`0008`.
- [Reference Notes](docs/references/) — distilled patterns for multi-owner hubs, policy/gates concepts, `herdr-app` + Cookout integration, and structured board action buttons.
- [Project State](STATE.md) — live milestone status and next actions.

---

## Open Questions (Pending Maintainer Decision)

1. **Kraal license:** Not yet chosen (no `LICENSE` file committed yet; candidates include Apache-2.0 or AGPL-3.0).
2. **Component licenses:** Verify and align licenses for `parallel-work` and `pw-desk`. (`herdr-core` / `hc` is **Apache-2.0**, verified in M0; `cookout` is **MIT** since 2026-12-20, commit `f9078b2`, with `0.25.0` as the first release after it.)
3. **v1 scope:** Ship `parallel-work` multi-machine execution from v1, or start with Answer + Review modes first?
4. **Distribution:** Self-hosted only, or hosted/cloud offering later?
5. **Model credentials on shared team hosts:** Per-person seats in isolated VMs vs. organization API keys.

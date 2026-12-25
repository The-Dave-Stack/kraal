# Kraal (`kraal-platform`)

> **Status:** **M2 in progress** — TypeScript CLI (`kraalctl` / `krl`) under active development in `kraal-platform` (see [ADR 0008](docs/decisions/0008-typescript-stack.md) and [ADR 0010](docs/decisions/0010-branding-kraal-platform-kraalctl.md)).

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

After `pnpm build`, run the built entrypoint directly (`./dist/bin/kraalctl.js`), or install both binaries (`kraalctl` and its short alias `krl`) globally onto your `PATH` with `pnpm add -g .`:

```bash
# Optional: expose kraalctl and krl on PATH
pnpm add -g .

# Help and version (or replace kraalctl with ./dist/bin/kraalctl.js)
kraalctl --help
krl --help
kraalctl --version
krl --version

# Run read-only diagnostics against a registered hc node (human-readable table)
kraalctl node check <node>
krl node check <node>

# Machine-readable JSON output (NodeCheckReport)
kraalctl node check <node> --json
```

### `kraalctl node check <node> --json` Schema

The `--json` flag emits a `NodeCheckReport` object:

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
      "durationMs": 85
    }
  ]
}
```

- `overallStatus`: `"pass" | "warn" | "fail"`
- `checks[].status`: `"pass" | "warn" | "fail" | "info"` (`details` is optional)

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
- [Architecture Decision Records](docs/decisions/) — ADRs `0001`–`0010` (including [ADR 0010: `kraal-platform` / `kraalctl` / `krl` branding](docs/decisions/0010-branding-kraal-platform-kraalctl.md)).
- [Reference Notes](docs/references/) — distilled patterns for multi-owner hubs, policy/gates concepts, `herdr-app` + Cookout integration, and structured board action buttons.
- [Project State](STATE.md) — live milestone status and next actions.

---

## Open Questions (Pending Maintainer Decision)

1. **Kraal license:** Not yet chosen (no `LICENSE` file committed yet; candidates include Apache-2.0 or AGPL-3.0).
2. **Component licenses:** Verify and align licenses for `parallel-work` and `pw-desk`. (`herdr-core` / `hc` is **Apache-2.0**, verified in M0; `cookout` is **MIT** since 2026-12-20, commit `f9078b2`, with `0.25.0` as the first release after it.)
3. **v1 scope:** Ship `parallel-work` multi-machine execution from v1, or start with Answer + Review modes first?
4. **Distribution:** Self-hosted only, or hosted/cloud offering later?
5. **Model credentials on shared team hosts:** Per-person seats in isolated VMs vs. organization API keys.

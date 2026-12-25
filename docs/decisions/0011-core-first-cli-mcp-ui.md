# ADR 0011: Core-First Architecture for CLI, MCP, and Dual UIs

- **Date:** 2026-12-25
- **Status:** Accepted (2026-12-25)

## Context

`kraal-platform` ([ADR 0008](0008-typescript-stack.md), [ADR 0010](0010-branding-kraal-platform-kraalctl.md)) started with a single CLI command (`kraalctl node check <node>`) whose hand-rolled argument parser and core probe logic lived side by side. As M2 expands to `kraalctl node status --json`, a read-only MCP server, and future UI surfaces, coupling business logic to CLI parsing, stdout formatting, or process exit codes would create duplication and brittle adapters across every consumer.

We also need clear architectural boundaries before introducing remote MCP tooling and UI integrations so security invariants ([`docs/threat-model.md`](../threat-model.md)) remain enforceable by construction.

## Decision

Adopt a **core-first layered architecture** across `kraal-platform` with strict adapter isolation, typed contracts, dual UI integration, and a read-only-first MCP v2 surface:

### 1. Core-First Layering & CI Boundary Enforcement

- **Pure core (`src/hc/`, `src/node/`, shared types/services):** Owns remote transport wrappers, protocol parsers, node diagnostics, node status probes, and structured domain types. Core modules MUST NOT import from `src/cli/`, `src/mcp/`, `src/bin/`, or CLI frameworks (`commander`).
- **Thin adapters (`src/cli/`, `src/mcp/`, future UIs):** Parse input, wire dependencies, invoke core services, and render outputs or exit codes. `commander` (`15.x`) is confined strictly to `src/cli/`.
- **CI enforcement:** Layering rules are enforced automatically in ESLint via `eslint-plugin-boundaries` (plus import restrictions on `commander` inside core) and verified by an automated contract test that runs ESLint against synthetic boundary violations.

### 2. Separate `package.json` `exports`

Expose explicit ESM entrypoints in `package.json` separating core surfaces from CLI adapters:

- `"."` — primary package entrypoint
- `"./hc"` — `hc` runner and protocol core
- `"./node"` — node check/status types, probes, and formatters
- `"./cli"` — `kraalctl` / `krl` CLI entrypoint (`runCli`)

### 3. Structured Reason Codes & `AbortSignal`

- Core checks and node status probes return **structured reason codes** and optional typed values additively over existing `node check --json` fields so machine consumers (CLI, MCP, Desktop UI, Web Dashboard) can classify outcomes without scraping human-readable summaries.
- Core transport calls (`HcRunner`) accept an optional `AbortSignal` for cooperative cancellation and honor exact caller-specified timeout budgets without silently adding unrequested local grace buffers.

### 4. Dual UI Topology

- **Web Admin Dashboard — Extended Cookout fork (`The-Dave-Stack/cookout`):** Serves as the web control plane (including a unified Reviews view), following [`docs/cookout-fork-strategy.md`](../cookout-fork-strategy.md). Admin permissions MUST remain strictly isolated from chat tokens. Sharing a Postgres instance with Cookout via a dedicated `kraal` database is **gated on automated backups and a tested restore procedure** before production use.
- **Desktop UI — `herdr-app` / `pw-desk`:** Consumes structured read-only CLI outputs such as `kraalctl node status --json` (and future read-only commands) directly on the operator workstation.

### 5. MCP v2 Modular Architecture

- Built on `@modelcontextprotocol/server@2.6.0` with **`stdio` transport first** (and Streamable HTTP reserved for later authenticated deployments).
- Aligned with MCP Skills (`SEP-2640`) and backed by a Zod-validated `ToolRegistry` that declares explicit tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`).
- **Read-only first:** Initial MCP tools expose strictly read-only inspection (`kraal_node_status`, `kraal_node_check`).
- **Zero arbitrary command execution tools:** The MCP server MUST NOT expose arbitrary shell or command execution tools against managed nodes.

## Consequences

- Core domain services (`src/hc/`, `src/node/`) are reusable across CLI, MCP, and future UI/service consumers without pulling in CLI parsing dependencies or triggering `process.exit()`.
- Architectural drift is caught in CI immediately by `eslint-plugin-boundaries` and the boundary contract test.
- Wave-level and cross-surface consumers share stable, additive JSON and TypeScript contracts (`reasonCode`, typed values, `AbortSignal` timeouts) while preserving backwards compatibility with existing `kraalctl node check --json` consumers.
- Security posture stays aligned with the threat model: read-only MCP exposure first, isolated web admin privileges, and backup/restore gating before shared Postgres adoption.

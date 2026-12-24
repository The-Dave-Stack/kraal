# ADR 0006: Epic-per-Node Placement in v1

- **Date:** 2026-12-21
- **Status:** Proposed (awaiting owner)

## Context

In `parallel-work`, epic state lives locally (gitignored, never committed), and coordinators, reviewers, and architects read lane worktrees, `STATE.md`, and `hc` terminals by local path.

## Decision

In **v1**, `PlacementPolicy` places an **entire epic** (coordinator + all its lanes, worktrees, reviewers, QA, and architect) on one chosen Kraal node (`--node <node-name>`). Cross-node lane placement is deferred until a dedicated epic-state sync mechanism exists. In **v2**, automated placement scores node readiness (data locality) first, then per-account subscription quota, then live CPU/RAM load.

## Consequences

- `parallel-work` works cleanly on remote nodes in v1 without rewriting its local worktree, state, or bus invariants.
- Keeps the placement interface uniform so the v2 auto-scheduler plugs in cleanly later.

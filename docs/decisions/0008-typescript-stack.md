# ADR 0008: TypeScript as the Primary Stack for Kraal

- **Date:** 2026-12-24
- **Status:** Accepted (2026-12-24)

## Context

Kraal will grow from M1's manual provisioning into a CLI (`kraal host prepare`, `kraal node init`, `kraal node check`, `kraal node sync`, `kraal node status`) and later a scheduler, adapters, and optional UI/services. Choosing a single primary language early avoids polyglot drift across the Kraal repository and its sibling Cookout fork (`The-Dave-Stack/cookout`), which is already TypeScript + `pnpm`.

## Decision

Standardize the **Kraal CLI and the Kraal codebase on TypeScript** (running on Node.js 26 LTS (`26+`), matching the verified `26.15.x` LTS runtime on operator and node machines, and managed with `pnpm`):
- **Operator-side execution:** The `kraal` CLI runs on the operator's local machine (where Node/TypeScript is already available) and orchestrates remote hosts and nodes over SSH.
- **Minimal remote bootstrap:** Freshly provisioned Linux hosts or VMs do not have Node installed initially; only a minimal, auditable POSIX shell bootstrap runs on the remote target to install base prerequisites (e.g., `mise` / `node`), while all orchestration logic, checks, and state handling live in TypeScript.
- **Monorepo tooling:** Keep a lightweight `pnpm` workspace initially; re-evaluate adding Nx once multiple apps/packages exist (consistent with ADR `0002` and `STATE.md`).

## Consequences

- Single language (`TypeScript`) across Kraal and the sibling Cookout fork, making code sharing (SDK clients, types, schemas) straightforward.
- Requires Node.js 26 LTS (`26+`, verified on `26.15.x`) on the operator's workstation and node machines (already part of the standard node toolchain).
- Keeps remote target dependencies minimal during initial bootstrap.

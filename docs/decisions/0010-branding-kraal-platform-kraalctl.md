# ADR 0010: Platform, Package, and CLI Branding (`kraal-platform` / `kraalctl` / `krl`)

- **Date:** 2026-12-25
- **Status:** Accepted (2026-12-25)

## Context

[ADR 0001](0001-working-name-kraal.md) adopted **Kraal** as the working name for the project. As the project moves into M2 and prepares to publish a TypeScript CLI package ([ADR 0008](0008-typescript-stack.md)), bare `kraal` has existing public collisions across GitHub (`vodhash/kraal`, `zzjcool/kraal`), npm, PyPI, and `kraal.dev`. Shipping packages or CLI binaries under bare `kraal` would cause registry conflicts and operator ambiguity.

## Decision

Standardize Kraal's public identifiers across repositories, packages, and CLI binaries:

- **Platform, repository, and primary package name:** **`kraal-platform`** (`The-Dave-Stack/kraal-platform`).
- **Primary CLI binary name:** **`kraalctl`**.
- **Optional short CLI alias:** **`krl`** (exposed alongside `kraalctl` in `package.json` `bin`, letting operators choose full or short invocation).
- **Short prose name:** **"Kraal"** remains acceptable in prose, headings, and architecture descriptions; commands, package names, and repository URLs use `kraalctl` (or `krl`) and `kraal-platform`.

## Consequences

- Provides a clean, collision-free namespace across GitHub, npm, and operator `PATH` environments.
- Supersedes earlier `kraal <subcommand>` CLI wording in prior ADRs ([0005](0005-no-secrets-in-node-sync.md), [0007](0007-node-equals-environment.md), [0008](0008-typescript-stack.md), [0009](0009-node-network-reachability.md)) without rewriting historical ADR prose.
- Living documentation (`README.md`, `STATE.md`, `docs/`) adopts `kraal-platform` and `kraalctl` (with `krl` as the short alias) for all commands and package references.

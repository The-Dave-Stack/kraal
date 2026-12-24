# ADR 0002: Two Sibling Repositories, No Git Submodule

- **Date:** 2026-12-24
- **Status:** Proposed (awaiting owner)

## Context

Kraal's core is multi-machine agent execution (`herdr-core` + harnesses + `parallel-work` + `kraal` CLI), while Cookout is an optional (recommended) shared board that we also want to fork under `The-Dave-Stack/cookout` to extend cleanly.

## Decision

Maintain **`The-Dave-Stack/kraal`** and **`The-Dave-Stack/cookout`** as **two separate sibling repositories**, with **no Git submodule** linking them. Kraal records its tested Cookout version in a single-line compatibility file (`cookout-compat.txt`).

## Consequences

- `The-Dave-Stack/cookout` keeps pure upstream Git ancestry with `mattpocock/cookout` and zero Kraal CLI clutter.
- Cookout remains genuinely optional in Kraal — avoiding submodule pointer bumps on every upstream sync and avoiding making an optional module look mandatory.
- Monorepo tooling (such as Nx) is deferred until M2 when Kraal has real packages.

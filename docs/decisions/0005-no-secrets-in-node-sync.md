# ADR 0005: Zero Secrets in `kraal node sync`

- **Date:** 2026-12-21
- **Status:** Proposed (awaiting owner)

## Context

A coding node may need harness logins, `gh` tokens, MCP tokens, `.env` files, encryption keys, or DB credentials. Automatically copying credentials across machines multiplies blast radius and violates least privilege (especially across personal vs. work hardware).

## Decision

`kraal node sync` synchronizes **only non-secret declarative configuration** (`mise.toml`, OS packages, plugins, non-secret dotfiles). Profiles declare secret requirements (`needs: [...]`), and secrets are provisioned explicitly per node (by hand or via a dedicated secret store) with the minimum set required for what that node runs. Policy tables, audit ledgers, and chat bridges keep a single authoritative writer and are never replicated by `node sync`.

## Consequences

- Safe to store and version user node profiles in Git.
- Personal nodes never accidentally inherit corporate credentials or full team policy state.

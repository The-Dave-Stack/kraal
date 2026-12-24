# AGENTS.md — Kraal Workspace Rules

This repository hosts **Kraal** (`The-Dave-Stack/kraal`).

## Hard Rules

1. **Personal git identity only:** Always commit with the repository-local personal author identity, never a corporate email.
2. **No secrets, no company specifics, no private host data:** Never commit `.env` files, tokens, keys, personal/LAN IPs, machine hostnames, internal company names, coworker names, or private ticket IDs.
3. **No GitHub repo creation, fork creation, or remote pushes without explicit owner confirmation.**
4. **Component ownership boundaries:**
   - Changes to `herdr-core` / `herdr-app` belong to the `custom-herdr-app` repository (produce read-only audits and concrete requirements here, not ad-hoc patches).
   - Changes to `parallel-work` launch/hooks belong to the `parallel-work` repository.
   - Extensions to Cookout live in the sibling fork `The-Dave-Stack/cookout`, following `docs/cookout-fork-strategy.md` (SDK-first; minimal core hooks tracked in `PATCHES.md`).
5. **Threat model before remote execution:** Complete `docs/threat-model.md` (M0) before provisioning or exposing any remote `herdr-core` transport (M1).
6. **Keep `STATE.md` current:** Log milestone transitions and key decisions in `STATE.md` and `docs/decisions/`.

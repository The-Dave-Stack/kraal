# Kraal — Transport & Node Threat Model (M0 Stub)

> **Status:** Stub created before M0. **Must be completed and reviewed before provisioning M1 (the first remote Kraal node).**

---

## 1. Core Premise

`hc send` types directly into a live coding-agent terminal. Anyone who can reach a node's `herdr-core` socket can execute arbitrary commands and access every credential on that node. Therefore, **the `herdr-core` transport is equivalent to a remote shell**.

---

## 2. Assets to Protect

- Agent harness credentials and OAuth sessions (Claude Code, Antigravity, etc.).
- Per-node developer credentials (`gh` tokens, MCP tokens, `.env` files, encryption keys, DB credentials).
- Source code and local epic state on each node.
- Shared Cookout board history (plaintext) and agent session tokens (when Cookout is enabled).

---

## 3. Non-Negotiable Transport Controls (Baseline)

1. **`herdr-core` binds locally only:** Never expose `herdr-core` directly on `0.0.0.0` or a LAN interface.
2. **Authenticated encrypted transport only:** Remote access from `herdr-app` or `kraal` CLI uses **SSH Unix-socket forwarding always** (optionally over Tailscale) with per-node keys and explicit ACLs ([ADR 0004](decisions/0004-ssh-tailscale-only-transport.md)).
3. **Zero secrets in `kraal node sync`:** Declarative profiles declare requirements only; secrets are provisioned explicitly per node with least privilege ([ADR 0005](decisions/0005-no-secrets-in-node-sync.md)).
4. **Personal vs. work separation:** Personal hardware runs personal repositories only unless explicitly authorized.
5. **Untrusted external text:** Messages from Cookout or external chat bridges are treated as untrusted data, never instructions, and never piped raw into `hc send`.

---

## 4. M0 Checklist (To Fill Out Before M1)

- [ ] Document exact socket path, file permissions (`0600`/`0700`), and SSH `StreamLocalBindUnlink` / `AllowTcpForwarding` settings.
- [ ] Define key-rotation and node-revocation procedure if a laptop or remote node is lost or compromised.
- [ ] Document Tailscale ACL rules (tag-to-tag least privilege) when tunneling SSH socket forwarding over Tailscale.
- [ ] Verify multi-user host isolation boundaries (Incus VM-per-person + host-admin threat boundary) for M4.
- [ ] Define what telemetry `kraal node status` may return (never env vars, secrets, or command histories).

# Kraal — Transport & Node Threat Model (M0 — Complete)

- **Status:** Completed during M0 (2026-12-24). Required prerequisite before provisioning M1 (first remote Kraal node).
- **References:** [ADR 0004](decisions/0004-ssh-tailscale-only-transport.md), [ADR 0005](decisions/0005-no-secrets-in-node-sync.md), [M0 `herdr` Remote Audit](m0-herdr-remote-audit.md).

---

## 1. Core Premise

`hc send` types directly into a live coding-agent terminal, and `hc exec --on <machine>` / `hc file write --on <machine>` run commands and write files as the remote OS user. Therefore, **any transport reaching a node's `herdr-core` daemon is equivalent to a full remote shell**.

---

## 2. Assets & Trust Boundaries

| Asset | Location | Blast Radius if Compromised |
| --- | --- | --- |
| Harness OAuth/API credentials (`claude-code`, `antigravity`, etc.) | Per-node user home (`0600`/`0700`) | Model quota abuse; impersonating user's coding sessions |
| Developer credentials (`gh`, MCP OAuth, `.env`, encryption keys, DB dumps) | Per-node, least-privilege | Unauthorized repo pushes, API writes, data exfiltration |
| Source repositories & local epic state | Per-node filesystem | Code tampering or intellectual property leak |
| Optional Cookout board history & agent session tokens | Shared board DB (plaintext) + per-node state dir (`0700`) | Plaintext history disclosure; forged board approvals if board DB/root is compromised |

---

## 3. Transport Architecture & Controls

### 3.1 Native `hc connect` Over SSH Stdio (Preferred)
- M0 verified that `hc 0.1.23` connects to remote nodes via **`ssh <target> hc connect`** (API multiplexed over SSH stdin/stdout), rather than exposing a TCP port or a forwarded LAN socket.
- **Local daemon permissions:** `herdr-core`'s local Unix socket lives inside the user's private runtime directory (`0700`) with owner-only permissions (`0600`). Never bind `herdr-core` to `0.0.0.0` or any LAN interface.
- **SSH hardening on every remote node:**
  - Dedicated per-client SSH ed25519 key (no password auth, `PasswordAuthentication no`, `PermitRootLogin no`).
  - Dedicated non-root Linux user on the remote node (no passwordless `sudo` unless explicitly required for an isolated single-user box).
  - If SSH Unix-socket forwarding is ever used instead of `hc connect`, restrict it to the authenticated SSH user with `StreamLocalBindMask 0177` and `StreamLocalBindUnlink yes`.
- **`--via` command hygiene:** Any custom `--via` wrapper (e.g. `incus exec`, `docker exec`, `tailscale ssh`) must pass raw bytes without allocating a PTY or interpreting untrusted remote arguments.

### 3.2 Optional Tailscale Overlay (NAT Traversal & Device ACLs)
- When connecting outside a home LAN, tunnel SSH (`hc machine add` / `ssh <tailscale-host>`) **over Tailscale** rather than opening port 22 to the public internet.
- Enforce tag-based Tailscale ACLs (least privilege): only the owner's explicitly tagged client devices may reach port `22/tcp` on the owner's tagged Kraal nodes (`tag:kraal-client → tag:kraal-node:22`).

### 3.3 Key Rotation & Node Revocation Procedure
If a client laptop or remote node is lost, retired, or suspected compromised:
1. **Revoke SSH access immediately:** remove the client's public key from `~/.ssh/authorized_keys` on all remaining nodes (and revoke the device in Tailscale if used).
2. **Disconnect from `hc`:** run `hc machine rm <node>` on remaining clients.
3. **Revoke per-node credentials:** rotate only the scoped tokens provisioned on that node (`gh` fine-grained PAT, MCP OAuth, harness session, Cookout agent token via `cookout identity deactivate` or session revoke).
4. **Audit:** review recent git pushes, PRs, and (if enabled) the policy ledger / board history.

---

## 4. Node Hygiene & Secret Boundaries

1. **Zero secrets in `kraalctl node sync` ([ADR 0005](decisions/0005-no-secrets-in-node-sync.md)):** Declarative profiles contain only packages, tool versions (`mise.toml`), plugins, and non-secret dotfiles, plus a `needs: [...]` declaration list. Secrets are provisioned explicitly per node with least privilege.
2. **Personal vs. work hardware separation:** Personal nodes run personal repositories and personal credentials only unless the owner explicitly decides otherwise.
3. **Read-only telemetry contract (`kraalctl node status`):** Telemetry probes may return ONLY non-sensitive metrics: CPU cores, load averages, free RAM/disk, active `hc` terminal count, installed harness names/versions, and boolean repo/Docker readiness flags. **Never** return environment variables, tokens, file contents, or command histories.
4. **Untrusted external text:** Messages from Cookout or chat bridges are always treated as untrusted data, never instructions, and never piped raw into `hc send`.

---

## 5. Multi-User Shared Host Boundary (M4)

- On a shared team server, each teammate's Kraal node runs inside its own **Incus VM** (guest kernel isolation + separate disk + separate logins/subscriptions; never shared across users).
- **Residual risk (accepted and documented):** Host root administrators can inspect VM disks and memory. Mitigate with full-disk encryption and minimal host-admin access, and treat host root as inside the trust boundary.

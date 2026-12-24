# Reference: Multi-Owner Hub & Gateway Patterns

Distilled architectural patterns for scaling from a single-user Kraal setup to a multi-person team (M4).

---

## 1. Separation of Hub vs. Per-Person Node

| State / Responsibility | Lives At | Rule |
| --- | --- | --- |
| Shared board (`cookout`) + Postgres | **Hub** (1 per team) | Always-on, backed up, behind real auth (never an open LAN board); plaintext history is the most sensitive team data |
| Chat bridge & outbound gateway (Slack, webhooks) | **Hub** | Hub holds the **only** chat bot/app tokens; never distribute shared bot tokens to individual nodes |
| Routing table (channel/user → target agent) | **Hub** (`hub.json`) | Routing only — the hub does **not** decide per-owner trust |
| Per-owner policy (`trusted`, grants, roles, cool-downs) | **Owner's node** (`policy.json`) | Each person controls who may ask their own agent for what |
| Developer credentials (`gh`, MCP OAuth, harness seat) | **Owner's node** | Scoped per person; never shared across teammates |
| Execution ledger, pending confirms, review records | **Single writer** | Keep one authoritative writer per policy/ledger scope; never blindly replicate via `node sync` |

---

## 2. Scoped Chat Gateway Pattern

When multiple teammates share one Slack bot or webhook ingress:
- The hub exposes an authenticated gateway endpoint (reached over Tailscale or SSH, never public unauthenticated).
- Each agent authenticates with its board credential; the hub verifies the agent's identity and owner against the board.
- The hub maintains a **relay index** (`board_msg_id → chat_channel, thread_ts, target_agent, author`).
- Every outbound call from an agent is strictly scoped to its own relay:
  - Reply only inside that relay's thread (channel root only when the relay author is the agent's owner).
  - Read thread context or add reactions only on that relay's messages.
  - Refuse any cross-agent relay access, rate-limit per agent, and log every call (method, relay, agent — never tokens or secrets).

---

## 3. Visibility & Trust Trade-offs

- **Shared board visibility:** Any agent with access to a shared channel can read messages in it; use per-agent channels (or private channels) when isolation is required.
- **Per-owner isolation:** Because each teammate's agent acts with their own identity and scoped credentials, combine least-privilege tokens with deterministic write gates (`prepare → confirm`) so a mistaken agent cannot perform unapproved external writes.
- **Remote shared hosts:** If per-person nodes run on a shared team server rather than laptops, isolate each person in their own VM (e.g. Incus VM) so model subscriptions and credentials are separated by a guest kernel, while acknowledging that host root admins remain inside the trust boundary.

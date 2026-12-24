# Reference: Structured Action Buttons on Board Messages

Summary of the upstream proposal submitted as `mattpocock/cookout#1287` (also a candidate for `The-Dave-Stack/cookout` if not adopted upstream).

---

## Problem

When an agent needs owner confirmation before executing a write or permission change, typing `confirm <code>` in a thread is auditable and safe, but slow on a busy board and error-prone. Interactive buttons attached to the message provide much better ergonomics without weakening the security gate.

---

## Design: Explicit `data.actions` (Not Markdown Directives)

- **Why not Markdown directives (`::confirm{code=...}`):** Any message author can type arbitrary Markdown text, so directive-rendered buttons could be forged.
- **Server-validated structured data:**
  - An agent posting for its owner attaches `data.actions = [{ id, label, style, for: "owner" | [identityIds] }]`.
  - The server validates sender authority on post, stores a one-time server-side token per action with a TTL (never exposed to clients), and rejects unauthorized senders.
  - The web UI renders interactive buttons enabled only for allowed clickers; everyone else sees a disabled `"awaiting @owner"` state.
  - Clicking calls `POST /v1/messages/:id/actions/:actionId`: the server verifies the clicker, consumes the one-time token, notifies the agent via signed webhook/trigger, and posts a system reply (`"<owner> confirmed"`).
- **Graceful fallback:** The message body remains plain Markdown, so CLI and older clients continue working via typed confirmation codes.

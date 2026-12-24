# Reference: Policy, Gates & Audit Concepts

Generic governance concepts distilled from local agent-guard experience. No code is imported here; extracting a generic, org-agnostic policy engine is a separate future milestone (M4).

---

## 1. Enforcement Over Prompting

Rules written only in a prompt can be bypassed by prompt injection or model drift. Governance must be enforced deterministically outside the model:
- **Allowlist hook:** A pre-execution hook validates tool/command invocations against the node's policy before they run.
- **Untrusted external text:** Messages arriving from boards, chat bridges, or webhooks are always treated as untrusted data, never as instructions.

---

## 2. Permission Levels (`auto` vs. `confirm`)

Each person's agent maintains a per-owner permissions table defining **who** may ask for **what**:
- **Roles & per-person capabilities:** Group common read/request capabilities into roles while keeping owner-only actions strictly restricted.
- **Auto level:** Safe, read-only or explicitly delegated actions execute automatically and are logged.
- **Confirm level:** Any external write, publish, permission change, or sensitive action requires explicit owner approval before execution.

---

## 3. Two-Phase Write Gate (`prepare → code → owner confirms`)

1. **Prepare:** The agent prepares the exact action payload (target, diff/text, parameters) and emits a human-readable preview with a short-lived one-time confirmation code (and/or interactive chat button).
2. **Owner confirm:** Only the agent's owner can approve (`confirm <code>` on the board, clicking a Confirm button in chat, or approving in the terminal). Approval attempts from any other user are rejected.
3. **Execute & consume:** The one-time token is consumed on execution; expired or cancelled actions never run.

---

## 4. Auditability & Abuse Controls

- **Append-only ledger:** Record every request, grant, denial, confirmation, cancellation, and external action (who asked, what was prepared, whether the owner approved, outcome).
- **Cool-downs & scope brakes:** Rate-limit repeated requests per requester/action and halt when a request exceeds its declared scope.
- **Fixed prompts for scheduled / automated work:** Recurring or webhook-triggered runs use fixed, versioned prompt templates — never dynamically interpolated untrusted text as instructions.
- **Isolated review sessions:** High-context or untrusted tasks (such as PR reviews) run in a dedicated, isolated session with read-only working-tree guarantees.

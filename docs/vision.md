# Kraal — Vision

**Kraal** is an open-source, self-hosted, multi-machine platform for running and orchestrating coding agents (`claude-code`, `antigravity`, and future CLI harnesses) using the **`parallel-work`** methodology across any Linux machines a user or team owns (laptop, LAN workstation, VPS, bare metal, or isolated VMs/containers), visualized and controlled from a single local **`herdr-app`** workspace.

---

## 1. Building Blocks We Already Have

| Component | Role | Status / License |
| --- | --- | --- |
| **`herdr-core` (`hc`)** | Terminal bus: spawn, read, and message agent terminals across local and remote machines (`hc machine` over SSH stdio) | **Apache-2.0** (verified via `hc --licenses`, `0.1.23`) |
| **`herdr-app` / `pw-desk`** | Visual workspace UI: spaces, tabs, compaction, review launcher, notes, privacy mode | Owner's mods (license to choose; extract any org-specific config) |
| **`parallel-work`** | Multi-agent engineering methodology + plugin: PM, coordinator, builder, reviewer, QA, architect roles; worktree lanes; hook-enforced gates | Owner's plugin (license to choose) |
| **`cookout`** *(optional, recommended)* | Shared board where humans and agents collaborate (channels, threads, mentions, runner that wakes agents) | **MIT** (`mattpocock/cookout`, since 2026-12-20 in `f9078b2`; `0.25.0` is the first release after it). Upstream Antigravity harness issue `#953` still open |
| **Policy & gates engine** *(optional, distilled from local guard PoC)* | Per-person agent policy: allowlist hook, permissions table, prepare → owner-confirm codes/buttons, audit ledger, cool-downs, chat bridge, isolated PR reviews | Concepts documented in `docs/references/policy-and-gates-concepts.md`; generic extraction is a separate future task |

---

## 2. Core Differentiators vs. Hosted Agent-Team Platforms

1. **Enforced gates, not prompt-only rules:** Deterministic hooks decide what can run; external writes wait for explicit human confirmation (one-time code or interactive chat button); every action lands in an append-only ledger.
2. **One front-door agent + declarative routing:** A single chat/board entry point routes incoming requests to the right specialist agent or workflow without custom code.
3. **Fine-grained per-owner permissions & isolated context:** Each person owns their own agent, notes, and credentials. Others interact with it through a permissions table controlled by its owner — "act as the owner" is never an open door.
4. **Role separation with structural gates:** Independent reviewer, QA, and architect gates with single-point merge authority (`parallel-work`).
5. **Self-hosted, open-source, multi-harness:** Your hardware, your model credentials, your data. Board and session history never leave your infrastructure, and you are never locked into a single AI vendor or harness.

**Where hosted platforms win (the open-source bar to beat):** Zero setup, visual polish, and non-JSON administration (policy & roles UI, onboarding a person or team in minutes, declarative routing without code).

---

## 3. Five Swappable Interfaces

Kraal is structured around five modular interfaces so no deployment choice becomes lock-in:

1. **Node runtime:** Native Linux OS (laptop, LAN workstation, VPS) by default; optional Incus VM (recommended for multi-user shared servers: guest kernel isolation + native Docker-in-VM) or container wrapper.
2. **Harness adapter:** Pluggable CLI harnesses (`claude-code`, `antigravity`, future CLIs) with uniform launch, resume, compaction, and optional board binding.
3. **Board adapter *(optional)*:** Cookout first (stock upstream or `The-Dave-Stack/cookout` MIT fork).
4. **Chat bridge *(optional)*:** Slack first (single hub gateway holding tokens, scoped strictly per relay/thread), extensible to other chat tools.
5. **Policy & gates *(optional)*:** Generic permissions table, prepare → owner-confirm flow, cool-downs, and append-only audit ledger.

---

## 4. Isolation Position (When Multiple People Share a Remote Host)

- Kraal itself installs **natively** on any Linux OS — VMs and containers are **not** required for single-user multi-machine setups.
- When multiple teammates share a remote server, each person brings their own model subscriptions/logins (never shared across people). In that multi-tenant scenario, **one VM per person** (e.g. Incus VMs, plain KVM, or Kata/Firecracker micro-VMs) is recommended over shared-kernel containers: each VM holds only its owner's credentials and gets its own guest kernel boundary plus clean Docker-in-VM support.
- **Honest caveat:** Anyone with root on the host can still inspect VM disks and memory; encrypted disks and minimal host admin access reduce exposure, nothing removes it completely.

---

## 5. Open Questions

- **Kraal license:** Not yet selected (candidates: Apache-2.0 or AGPL-3.0).
- **Component licenses:** Verify/select licenses for `parallel-work` and `pw-desk` (`herdr-core` is Apache-2.0; `cookout` is MIT).
- **v1 scope:** Include full `parallel-work` multi-machine execution from v1, or ship Answer + Review modes first?
- **Distribution:** Self-hosted only, or hosted offering later?
- **Model credentials on shared hosts:** Per-person seats in isolated VMs vs. organization API keys.
- **Remote `herdr-app` UX:** Seamless attachment of local `herdr-app` to a user's own remote `herdr-core` daemon(s) over SSH/Tailscale is the largest new engineering surface (audited in M0).

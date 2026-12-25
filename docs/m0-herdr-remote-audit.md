# M0 Audit: `herdr-core` & `herdr-app` Native Remote Capabilities

- **Date:** 2026-12-24
- **Scope:** Read-only audit of installed `herdr-core` (`hc 0.1.23`) and `herdr-app` (`0.1.21`). No patches made to either component (ownership stays with `herdr` / `pw-desk-maintainer`).

---

## 1. Executive Summary

**Multi-machine remote execution and UI visualization are ALREADY built natively into `hc 0.1.23` and `herdr-app 0.1.21`.**

Kraal does **not** need to build a custom remote socket proxy or fork `herdr-core` to connect local `herdr-app` to remote Linux nodes. Instead, Kraal layers node provisioning (`kraalctl node init` / `sync`), readiness/quota/load telemetry (`kraalctl node status`), and `parallel-work` placement on top of `hc machine`.

---

## 2. Verified Capabilities Out of the Box

### `herdr-core` (`hc 0.1.23`, **Apache-2.0**)
- **License verified (`hc --licenses`):** `hc` (`herdr-core`) is **Apache-2.0** (bundles Ghostty's `libghostty-vt`, MIT).
- **Machine management (`hc machine`):**
  - `hc machine add <target> [--name <name>] [--via <command>] [--install] [--temp]`
  - `hc machine ls | login | update | rename | rm`
  - `--install` copies the local `hc` binary to the remote host if absent or outdated; `hc machine update` upgrades remote `hc` without killing running remote terminals.
  - `--via <command>` supports arbitrary bidirectional stdio transports (custom SSH flags/keys, Tailscale SSH, `incus exec <vm> -- sh -c`, `docker exec -i <ctr> sh -c`, `fly ssh console`, etc.).
  - `--temp` marks ephemeral task sandboxes so clients display them apart from persistent nodes.
- **Transport mechanism (`hc connect`):**
  - Speaks the `herdr-core` API directly over **SSH stdin/stdout** (`ssh <host> hc connect`).
  - **Zero network ports opened and zero forwarded socket files exposed on the LAN.**
- **Remote execution & file primitives:**
  - `hc run --on <machine> <cmd>` (persistent terminal on remote node)
  - `hc exec --on <machine> <cmd>` (non-terminal command execution)
  - `hc file read|write|edit --on <machine> <path>`

### `herdr-app` (`0.1.21`)
- **Multi-machine UI built in:**
  - Settings includes a `machines` section.
  - `space.new { name?, folder?, tab?, argv?, task?, machine?, focus? }` creates spaces directly on any registered `hc machine`.
  - Remote space/tab/pane IDs are automatically prefixed with `<machine>/`.
  - Clipboard image paste (`Ctrl+V`) automatically lands the file on the focused remote terminal's machine.
- **Mod APIs (`herdr.d.ts`):**
  - `exec(cmd, args, { cwd, on, timeout })`
  - `readTextFile(path, { on })`
  - `knownAgents({ on })` — checks which coding harnesses are installed on a remote machine.

---

## 3. Remaining Gaps & Ownership Split

| Gap | Owner | Action Needed |
| --- | --- | --- |
| **`pw-desk space new --machine <m>`** (verify/expose `machine` flag in `pw-desk` spaces mod & reboot snapshot/restore for remote spaces) | `pw-desk-maintainer` | Small feature request when starting M1/M2 (native `herdr-app do space.new '{"machine":"<name>"}'` already works in M1) |
| **Node provisioning & extensible user toolchain** (`hc machine add --install` only installs `hc`, not harnesses, `parallel-work`, `mise`, or user packages) | **Kraal** (M1 manual → M2 `kraalctl node init` / `sync`) | Build in `The-Dave-Stack/kraal-platform` (zero secrets in sync, ADR `0005`) |
| **Readiness, quota & load telemetry** (`kraalctl node status`) | **Kraal** (M2/M3) | Collect via `hc exec --on <machine>` using a read-only probe (no secrets/env vars) |
| **Epic placement** (manual `--node` in v1 → auto-scheduler in v2) | **Kraal** + `parallel-work` | In M1, open a remote `herdr-app` space on `<remote-node>` and run the full epic natively there (ADR `0006`) |
| **Optional Cookout on remote nodes** | **Kraal** (optional module) | Each remote node runs its own board-pinned CLI + runner over HTTPS, independent of `hc` |

---

## 4. Impact on M1

Because `hc machine add` + `herdr-app` spaces on remote machines already exist, **M1 needs zero `herdr-core` code changes**:
1. Complete and approve `docs/threat-model.md`.
2. Add `<remote-node>` with `hc machine add <ssh-target> --name <remote-node> --install`.
3. Provision harnesses (`claude-code` / `antigravity`), `parallel-work`, and personal repo on `<remote-node>`.
4. Open a remote space in `herdr-app` (`machine: <remote-node>`) and run one complete personal epic end-to-end.

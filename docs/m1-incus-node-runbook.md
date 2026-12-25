# M1 Runbook — Provisioning an Incus VM Kraal Node (v2)

This runbook captures the verified steps, hardening rules, and real-world operational findings encountered while provisioning and validating the first isolated Incus VM Kraal node (`<NODE_NAME>`) during **M1**. It serves as the direct blueprint for **`kraalctl host prepare`**, **`kraalctl node init`**, and **`kraalctl node check`** in **M2** (TypeScript CLI, see [ADR 0008](decisions/0008-typescript-stack.md) and [ADR 0010](decisions/0010-branding-kraal-platform-kraalctl.md)).

> All hostnames, IPs, subnets, and usernames below are placeholders. Never copy secrets or credentials across nodes ([ADR 0005](decisions/0005-no-secrets-in-node-sync.md)).

---

## 1. Host Preparation (`kraalctl host prepare` blueprint)

Run once on a Linux host with hardware virtualization (`/dev/kvm`, `vmx`/`svm`) and `sudo`.

### Preflight checks before touching the host
1. Verify `/dev/kvm` exists and CPU flags include `vmx` or `svm`.
2. Check host RAM/CPU/disk and filesystem type:
   - **Btrfs + VMs caveat:** Incus discourages default Btrfs quotas for VMs because snapshots/state can hit quota early. Prefer `zfs` or `lvm` on dedicated servers; on Btrfs hosts, set `size.state` to **2× `size`** on the VM's `root` disk (e.g., `size=40GiB`, `size.state=80GiB`).
3. Check active firewalls (`ufw`, `firewalld`, `nftables`) and `docker` (Docker sets `FORWARD` policy to `DROP`).
4. **Port 53 conflict check:** Check `ss -ulnpH "sport = :53"` and `ss -tlnpH "sport = :53"`. Home/server hosts running **AdGuard Home**, **Pi-hole**, or **CoreDNS** on `0.0.0.0:53` will cause Incus's default `dnsmasq` to fail with `EADDRINUSE` (`failed to create listening socket for <BRIDGE_IP>`).

### Install & initialize Incus (Arch-based example)
```bash
sudo pacman -S --needed incus cdrtools btrfs-progs
echo "root:1000000:1000000000" | sudo tee -a /etc/subuid /etc/subgid
sudo usermod -aG incus-admin <HOST_USER>
sudo systemctl enable --now incus.socket incus.service
```
> **Note:** Open a **new** SSH session (or `newgrp incus-admin`) so `<HOST_USER>` inherits `incus-admin`. An already-running `herdr-core` daemon on the host will not see the new group until restarted.

### Storage pool & bridge network
By default, Kraal VM nodes sit behind an isolated internal NAT bridge (`incusbr0`) and are reached via SSH `ProxyCommand` through the host rather than requiring an L2 LAN IP (see [ADR 0009](decisions/0009-node-network-reachability.md)).

- **Standard case (port 53 free):**
  ```bash
  sudo incus admin init --minimal
  ```
  *(Gotcha: `--minimal` cannot be combined with `--storage-backend`; `--minimal` auto-detects the host filesystem.)*
- **Port 53 occupied (e.g., local DNS server on `0.0.0.0:53`):**
  Create the bridge with `raw.dnsmasq="port=0"` (DHCP-only) and point `dns.nameservers` to the bridge IP (or an upstream resolver):
  ```bash
  incus network create incusbr0 \
    ipv4.address=<BRIDGE_IP>/24 \
    ipv4.nat=true \
    ipv6.address=none \
    dns.nameservers=<BRIDGE_IP> \
    raw.dnsmasq="port=0"

  incus profile device add default root disk path=/ pool=default
  incus profile device add default eth0 nic network=incusbr0 name=eth0
  ```

### Firewall (`ufw`)
Allow only DHCP, DNS (if using host DNS), and NAT forwarding — never broad `ufw allow in on incusbr0`:
```bash
sudo ufw allow in on incusbr0 to any port 67 proto udp
sudo ufw allow in on incusbr0 to any port 53   # omit if using external DNS via DHCP
sudo ufw route allow in on incusbr0
```
> **Security TODO for `kraalctl host prepare`:** By default, `ufw route allow in on incusbr0` also permits egress to the host's LAN subnet (`RFC1918`). `kraalctl host prepare` should add an explicit deny rule for the host's LAN CIDR before the general route allow, unless the operator opts in (see [ADR 0009](decisions/0009-node-network-reachability.md)).

---

## 2. VM Creation & Base Provisioning (`kraalctl node init` blueprint)

### Create & start the VM (two-user least-privilege separation)
Provision **two distinct users** in `cloud-init`:
- **`kraal`**: unprivileged agent user — **no `sudo`**, **no `docker` group**. All agent sessions and `hc` terminals run as `kraal`.
- **`kraal-admin`**: operator administration user — has `sudo` and the operator's admin SSH key for host-side maintenance and package installation.

```bash
USER_DATA=$(cat <<'CLOUD_EOF'
#cloud-config
hostname: <NODE_NAME>
ssh_pwauth: false
package_update: false
users:
  - name: kraal
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - <OPERATOR_KRAAL_PUBLIC_KEY>
  - name: kraal-admin
    shell: /bin/bash
    groups: [sudo]
    sudo: ALL=(ALL) NOPASSWD:ALL
    lock_passwd: true
    ssh_authorized_keys:
      - <OPERATOR_ADMIN_PUBLIC_KEY>
CLOUD_EOF
)

# Gotcha: redirect </dev/null when running via SSH/heredoc, otherwise `incus init` reads stdin as YAML.
incus init images:ubuntu/24.04/cloud <NODE_NAME> --vm \
  -c limits.cpu=4 \
  -c limits.memory=6GiB \
  -c "cloud-init.user-data=${USER_DATA}" </dev/null

# Gotcha: override root disk options separately (on Btrfs, size.state = 2x size).
incus config device override <NODE_NAME> root size=40GiB size.state=80GiB </dev/null
incus config device override <NODE_NAME> eth0 ipv4.address=<VM_IP> </dev/null

incus start <NODE_NAME> </dev/null
```

### Verify network & cloud-init before installing anything
```bash
incus exec <NODE_NAME> -- cloud-init status --wait </dev/null
incus exec <NODE_NAME> -- ip -br a </dev/null
incus exec <NODE_NAME> -- getent hosts github.com </dev/null
incus exec <NODE_NAME> -- curl -fsSI --max-time 8 https://github.com </dev/null | head -n 5
```

### Provision inside the VM (zero secrets copied)
Run privileged steps (`apt`, `/etc/ssh`, `/etc/sysctl.d`, `loginctl`) as `kraal-admin` (or via `incus exec`), and user-space runtime setup as `kraal`:

1. **Base packages + hardened key-only `openssh-server` + official `gh` CLI:**
   - Install `openssh-server`, `git`, `gh`, `jq`, `curl`, `build-essential`, `ca-certificates`, `gnupg`, `unzip`.
   - `/etc/ssh/sshd_config.d/99-kraal.conf`: `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `PermitRootLogin no`, `PubkeyAuthentication yes`.
   - **Gotcha (`account is locked`):** `cloud-init`'s `lock_passwd: true` sets `/etc/shadow` to `!`, causing Ubuntu `sshd` (`UsePAM yes`) to reject public-key logins with `User <user> not allowed because account is locked`. Set the shadow password field to `*` (not `!`) for both users:
     ```bash
     sudo usermod -p '*' kraal
     sudo usermod -p '*' kraal-admin
     ```
     *(Password auth remains impossible; public-key auth succeeds.)*

2. **AppArmor unprivileged userns sysctl:**
   Persist `kernel.apparmor_restrict_unprivileged_userns = 1` in `/etc/sysctl.d/` and apply immediately:
   ```bash
   echo 'kernel.apparmor_restrict_unprivileged_userns = 1' | sudo tee /etc/sysctl.d/99-kraal-userns.conf
   sudo sysctl --system
   ```
   - **Why:** When this sysctl is `0`, the Antigravity harness (`agy`) activates its user-namespace sandbox and cannot reach the local `hc` socket. Setting it to `1` keeps `hc` reachable inside the VM while relying on the VM boundary itself for isolation.

3. **Enable systemd user lingering *before* first `hc` startup:**
   ```bash
   sudo loginctl enable-linger kraal
   ```
   - **Ordering gotcha:** `loginctl enable-linger kraal` **must** run *before* `hc` starts for the first time on the node (i.e., before `hc machine add --install`). Without linger active beforehand, `hc` binds its Unix socket under `~/.local/state/...` instead of `/run/user/1000/...`, causing `hc` commands inside node terminals to fail.
   - **Recovery:** If `hc` already started before linger was enabled, `hc server restart` does **not** fix the socket path. Run `hc server stop` on the node and let the next `hc` connection restart the daemon cleanly under `/run/user/1000/...`.

4. **Live group removal on an existing VM:**
   If you remove a group (such as `sudo` or `docker`) from `kraal` on an already-running VM (e.g., `sudo gpasswd -d kraal sudo`), lingering processes under `user@1000` retain the old supplementary groups until the user manager is restarted:
   ```bash
   sudo systemctl restart user@1000
   ```

5. **Runtime toolchain (`node@26` LTS) & local parity (as `kraal`):**
   - Install `mise`, `node@26` (LTS), and `pnpm@latest`, then **symlink shims into `~/.local/bin/`**:
     - **Gotcha (non-interactive `PATH`):** `hc exec` includes `~/.local/bin` but NOT `~/.local/share/mise/shims`. Symlinking `node`, `npm`, `npx`, `pnpm`, `pnpx`, and `corepack` into `~/.local/bin/` guarantees non-interactive agents find them.
   - Install harness(es), e.g. Antigravity CLI (`agy`):
     ```bash
     curl -fsSL https://antigravity.google/cli/install.sh | bash
     ```
   - Install `parallel-work` shell launchers (`agy-coord`, `agy-build`, `agy-qa`, etc.) in `~/.bashrc` / `~/.zshrc` (following the plugin's setup workflow) so interactive node shells match local workstation ergonomics.
   - **Unattended execution mode on isolated nodes:** Because the VM runs as an unprivileged `kraal` user with no `sudo`, no `docker` group, and no host LAN access, operators may run harnesses in unattended/auto-approve mode inside the node — follow the `parallel-work` plugin's canonical launch guide for the current invocation flags rather than hardcoding flags here. Pair unattended execution with a **fine-grained GitHub PAT** scoped strictly to the target repositories (never copy broad personal credentials across nodes, per [ADR 0005](decisions/0005-no-secrets-in-node-sync.md)).
   - Clone target personal repository (with personal git identity configured locally).

---

## 3. Link Node to Local `herdr-core` (`hc`)

Per [ADR 0009](decisions/0009-node-network-reachability.md), nodes behind the host's internal NAT bridge (`incusbr0`) are reached using SSH `ProxyCommand` (`-W %h:%p`) through the host rather than `incus exec` (avoids running as `root` and avoids shell-quoting fragility in `hc machine add --via`) or an L2 LAN bridge. Optional direct Tailscale or opted-in L2 LAN modes follow the same SSH transport contract.

Ensure `loginctl enable-linger kraal` (§2.3) has already been run on the VM before registering it with `hc`:

```bash
KEY="<PATH_TO_DEDICATED_KRAAL_SSH_KEY>"
JUMP="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes"

# Pin VM host key once
ssh -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
  -o "ProxyCommand=$JUMP -W %h:%p <HOST_USER>@<HOST_IP>" \
  kraal@<VM_IP> 'whoami && hostname'

# Register node and install hc automatically
VIA="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ProxyCommand=\"$JUMP -W %h:%p <HOST_USER>@<HOST_IP>\" kraal@<VM_IP>"
hc machine add --name <NODE_NAME> --install --via "$VIA"
```

---

## 4. Verification Criteria (`kraalctl node check`)

A node is **not ready** just because `hc machine ls` says `connected`. `kraalctl node check <node>` (read-only over `hc`; short alias `krl node check <node>`) runs all **7 checks** below, distinguishing **Ubuntu/Incus-VM** rules from **generalized native Linux** hosts:

1. **Transport & persistence (`transport`):** `hc machine ls` reports `connected` **and** `keeps_running_after_logout: true` (directly reported by `hc machine ls` — no extra `loginctl` call needed).
2. **Internal `hc` reachability (`hc-internal`):**
   - **Generalized native Linux & VMs:** Runs `hc ls` from inside the node and checks for the runtime socket under `/run/user/$(id -u)` (dynamically resolved per user UID, e.g., `/run/user/1000` on the default Ubuntu/Incus VM) vs. the `~/.local/state` fallback socket (`HC_FALLBACK_SOCKET` -> `warn`).
   - If `hc` is missing from the non-interactive `hc exec` `PATH`, falls back to `$SHELL -ic` under `timeout -k 1 4s` (treating exit codes `124`/`137` as timeout) and emits `warn` (`HC_INTERACTIVE_PATH_ONLY`) with a `~`-normalized path (`~/.local/bin/...`, never `/home/<user>/...`).
3. **Sandbox sysctl (`sandbox-sysctl`):**
   - **Ubuntu/Incus-VM:** Requires `kernel.apparmor_restrict_unprivileged_userns = 1` (`SYSCTL_RESTRICTED` -> `pass`; `0` or other values -> `fail` with `SYSCTL_UNRESTRICTED`).
   - **Generalized native Linux:** Kernels without the Ubuntu AppArmor userns sysctl emit `info` (`SYSCTL_ABSENT`) rather than failing.
4. **Least-privilege agent user (`least-privilege`):**
   - Checks `UID != 0`, verifies `sudo -n true` is denied or `sudo` is absent, and verifies `id -Gn` excludes all **7 root-equivalent groups**: `sudo`, `wheel`, `docker`, `incus-admin`, `lxd`, `disk`, and `libvirt`.
   - **Fail-closed:** An empty or incomplete privilege probe (`UID`, `SUDO`, or `GROUPS` missing) fails with `PRIVILEGE_PROBE_INCOMPLETE`.
5. **Binaries & interactive launchers (`binaries-launchers`):**
   - Checks required binaries (`hc`, `git`, `node`, `pnpm`) and optional binaries (`gh`, `jq`, `curl`, `mise`, `npm`) in non-interactive `hc exec` `PATH`.
   - **Interactive `PATH` fallback:** If a binary is absent from non-interactive `PATH` but found via `$SHELL -ic` (`timeout -k 1 4s`, treating `124`/`137` as timeout), emits `warn` (`BINARY_INTERACTIVE_PATH_ONLY`) with `~`-normalized paths (`~/.local/bin/...`, never `/home/<user>/...`).
   - **Launchers:** Probes interactive `parallel-work` shell launchers (`agy-coord`, `agy-build`, `agy-qa`) using the user's login shell `$SHELL -ic` (generalized beyond `bash -ic` on Ubuntu VMs).
6. **Shell cleanliness, network, latency & versions (`shell-network`):**
   - Opens a real interactive shell (`$SHELL -ic` with `timeout -k 1 4s`, treating `124`/`137` as timeout -> `fail` `SHELL_TIMEOUT`) to catch blocking prompts (e.g., `oh-my-zsh` auto-update prompts on native hosts).
   - Verifies DNS resolution (`github.com`) and outbound HTTPS egress (`https://github.com`).
   - Emits `warn` on high `hc` RTT latency (`> 2000 ms`, `HIGH_LATENCY`) or when Node.js is below `v26` (`NODE_VERSION_BELOW_MIN`) or undetected (`NODE_VERSION_UNDETECTED`).
7. **Operator auth readiness (`operator-auth`, informational only):**
   - Reports `gh auth status` — classifying fine-grained PAT (`github_pat_`) vs. broad OAuth tokens without leaking secrets or raw token strings — and **never** fails the node check.
   - Probes installed harnesses (`agy`, `claude`, `codex`) into a 3-state status: `authenticated`, `unauthenticated`, or `unknown`.

> **Pending verification — full VM reboot persistence:** Full VM reboot persistence (running `incus restart <NODE_NAME>` and confirming automatic `hc` reconnection, `user@1000` linger, `/etc/sysctl.d/99-kraal-userns.conf` reload, and `/run/user/1000/...` socket binding) is **still to be verified**.

---

## 5. Clean Teardown

- **Remove VM only:**
  - Operator machine: `hc machine rm <NODE_NAME>`
  - Host: `incus delete -f <NODE_NAME>`
- **Remove Incus from host:** Delete VMs, `sudo systemctl disable --now incus.service incus.socket`, remove the `ufw` rules for `incusbr0`, `sudo gpasswd -d <HOST_USER> incus-admin`, `sudo pacman -Rns incus cdrtools`, and remove the `root:1000000:1000000000` line from `/etc/subuid` and `/etc/subgid`.

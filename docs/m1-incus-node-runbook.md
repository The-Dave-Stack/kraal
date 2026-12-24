# M1 Runbook — Provisioning an Incus VM Kraal Node

This runbook captures the exact, verified steps and real-world gotchas encountered while provisioning the first isolated Incus VM Kraal node (`<NODE_NAME>`) during **M1**. It serves as the direct blueprint for **`kraal host prepare`**, **`kraal node init`**, and **`kraal node check`** in **M2** (TypeScript CLI, see [ADR 0008](decisions/0008-typescript-stack.md)).

> All hostnames, IPs, subnets, and usernames below are placeholders. Never copy secrets or credentials across nodes ([ADR 0005](decisions/0005-no-secrets-in-node-sync.md)).

---

## 1. Host Preparation (`kraal host prepare` blueprint)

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
> **Security TODO for `kraal host prepare`:** By default, `ufw route allow in on incusbr0` also permits egress to the host's LAN subnet (`RFC1918`). `kraal host prepare` should add an explicit deny rule for the host's LAN CIDR before the general route allow, unless the operator opts in.

---

## 2. VM Creation & Base Provisioning (`kraal node init` blueprint)

### Create & start the VM
```bash
USER_DATA=$(cat <<'CLOUD_EOF'
#cloud-config
hostname: <NODE_NAME>
ssh_pwauth: false
package_update: false
users:
  - name: kraal
    shell: /bin/bash
    groups: [sudo]
    sudo: ALL=(ALL) NOPASSWD:ALL
    lock_passwd: true
    ssh_authorized_keys:
      - <OPERATOR_KRAAL_PUBLIC_KEY>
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
1. Install base packages + hardened key-only `openssh-server` + official `gh` CLI:
   - `openssh-server`, `git`, `gh`, `jq`, `curl`, `build-essential`, `ca-certificates`, `gnupg`, `unzip`
   - `/etc/ssh/sshd_config.d/99-kraal.conf`: `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `PermitRootLogin no`, `PubkeyAuthentication yes`
   - **Gotcha (`account is locked`):** `cloud-init`'s `lock_passwd: true` sets `/etc/shadow` to `!`, causing Ubuntu `sshd` (`UsePAM yes`) to reject public-key logins with `User kraal not allowed because account is locked`. Fix with:
     ```bash
     usermod -p '*' kraal
     ```
     (Password auth remains impossible; public-key auth succeeds.)
2. Enable systemd user lingering so `herdr-core` sessions survive SSH disconnect:
   ```bash
   sudo loginctl enable-linger kraal
   ```
3. Install `mise`, `node@24`, `pnpm@latest`, and **symlink shims into `~/.local/bin/`**:
   - **Gotcha (non-interactive `PATH`):** `hc exec` includes `~/.local/bin` but NOT `~/.local/share/mise/shims`. Symlinking `node`, `npm`, `npx`, `pnpm`, `pnpx`, `corepack` into `~/.local/bin/` guarantees non-interactive agents find them.
4. Install harness(es), e.g. Antigravity CLI (`agy`):
   ```bash
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   ```
5. Clone target personal repository (with personal git identity configured locally).

---

## 3. Link Node to Local `herdr-core` (`hc`)

Use SSH `ProxyCommand` (`-W %h:%p`) through the host rather than `incus exec` (avoids running as `root` and avoids shell-quoting fragility in `hc machine add --via`):

```bash
KEY="<PATH_TO_DEDICATED_KRAAL_SSH_KEY>"
JUMP="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes"

# Pin VM host key once
ssh -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
  -o "ProxyCommand=$JUMP -W %h:%p <HOST_USER>@<HOST_IP>" \
  kraal@<VM_IP> 'whoami && hostname'

# Register node and install hc 0.1.23 automatically
VIA="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ProxyCommand=\"$JUMP -W %h:%p <HOST_USER>@<HOST_IP>\" kraal@<VM_IP>"
hc machine add --name <NODE_NAME> --install --via "$VIA"
```

---

## 4. Verification Criteria (`kraal node check` blueprint)

A node is **not ready** just because `hc machine ls` says `connected`. `kraal node check` should gate on all of:

1. **Transport & persistence:** `hc machine ls` shows `connected`, and `loginctl show-user kraal -p Linger` returns `Linger=yes`.
2. **Non-interactive binary availability:** `hc exec --on <NODE_NAME>` finds `hc`, `git`, `gh`, `jq`, `curl`, `mise`, `node`, `npm`, `pnpm`, and the configured harness(es).
3. **Interactive shell cleanliness:** Opening a real interactive shell does **not** block on prompts (e.g., `oh-my-zsh` auto-update prompts caught on native hosts).
4. **Network & isolation:** DNS resolution and outbound HTTPS work; optional LAN-egress block check.
5. **Operator auth readiness:** Report (without copying) whether `gh auth status` and harness logins are authenticated.
6. **Live agent smoke test:** Opening a space with the target harness starts cleanly and responds to a read-only prompt.

---

## 5. Clean Teardown

- **Remove VM only:**
  - Operator machine: `hc machine rm <NODE_NAME>`
  - Host: `incus delete -f <NODE_NAME>`
- **Remove Incus from host:** Delete VMs, `sudo systemctl disable --now incus.service incus.socket`, remove the `ufw` rules for `incusbr0`, `sudo gpasswd -d <HOST_USER> incus-admin`, `sudo pacman -Rns incus cdrtools`, and remove the `root:1000000:1000000000` line from `/etc/subuid` and `/etc/subgid`.

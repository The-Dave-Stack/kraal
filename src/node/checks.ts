import { performance } from 'node:perf_hooks';

import { detectHcError, parseMachineList } from '../hc/protocol.js';
import type { HcExecResult, HcRunner } from '../hc/runner.js';
import type { CheckResult, NodeCheckReport, OverallCheckStatus } from './check-types.js';

export interface RunNodeChecksOptions {
  /** Threshold in ms above which `hc` RTT emits a latency warning (default: 2000). */
  latencyWarnMs?: number;
  /** Minimum recommended Node.js major version (default: 26). */
  minNodeMajor?: number;
  /** Override clock for deterministic tests. */
  now?: () => Date;
}

const DEFAULT_LATENCY_WARN_MS = 2_000;
const DEFAULT_MIN_NODE_MAJOR = 26;

const REQUIRED_BINARIES = ['hc', 'git', 'node', 'pnpm'] as const;
const OPTIONAL_BINARIES = ['gh', 'jq', 'curl', 'mise', 'npm'] as const;
const HARNESS_BINARIES = ['agy', 'claude', 'codex'] as const;
const LAUNCHER_NAMES = ['agy-coord', 'agy-build', 'agy-qa'] as const;
const PRIVILEGED_GROUPS = ['sudo', 'wheel', 'docker', 'incus-admin', 'lxd'] as const;
const VALID_SUDO_STATES = new Set(['allowed', 'denied', 'absent']);

const HC_INTERNAL_SCRIPT = [
  'uid=$(id -u)',
  'printf "UID=%s\\n" "$uid"',
  'printf "XDG_RUNTIME_DIR=%s\\n" "${XDG_RUNTIME_DIR:-}"',
  'if [ -d "/run/user/$uid" ] && find "/run/user/$uid" -maxdepth 3 -type s \\( -path "*herdr*" -o -name "*hc*" \\) 2>/dev/null | grep -q .; then',
  '  printf "RUN_USER_SOCK=yes\\n"',
  'else',
  '  printf "RUN_USER_SOCK=no\\n"',
  'fi',
  'if [ -d "$HOME/.local/state" ] && find "$HOME/.local/state" -maxdepth 3 -type s \\( -path "*herdr*" -o -name "*hc*" \\) 2>/dev/null | grep -q .; then',
  '  printf "FALLBACK_SOCK=yes\\n"',
  'else',
  '  printf "FALLBACK_SOCK=no\\n"',
  'fi',
  'if command -v hc >/dev/null 2>&1; then',
  '  if hc ls --json >/dev/null 2>&1 || hc ls >/dev/null 2>&1; then',
  '    printf "HC_LS=ok\\n"',
  '  else',
  '    printf "HC_LS=fail\\n"',
  '  fi',
  'else',
  '  printf "HC_LS=missing\\n"',
  'fi',
].join('\n');

const SANDBOX_SYSCTL_SCRIPT = [
  'if [ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then',
  '  printf "STATE=present\\nVALUE=%s\\n" "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)"',
  'elif command -v sysctl >/dev/null 2>&1 && val=$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null); then',
  '  printf "STATE=present\\nVALUE=%s\\n" "$val"',
  'else',
  '  printf "STATE=absent\\n"',
  'fi',
].join('\n');

const LEAST_PRIVILEGE_SCRIPT = [
  'printf "UID=%s\\n" "$(id -u)"',
  'if command -v sudo >/dev/null 2>&1; then',
  '  if sudo -n true >/dev/null 2>&1; then',
  '    printf "SUDO=allowed\\n"',
  '  else',
  '    printf "SUDO=denied\\n"',
  '  fi',
  'else',
  '  printf "SUDO=absent\\n"',
  'fi',
  'printf "GROUPS=%s\\n" "$(id -Gn)"',
].join('\n');

const BINARIES_LAUNCHERS_SCRIPT = [
  'for bin in hc git gh jq curl mise node npm pnpm agy claude codex; do',
  '  if command -v "$bin" >/dev/null 2>&1; then',
  '    printf "BIN_%s=ok\\n" "$bin"',
  '  else',
  '    printf "BIN_%s=missing\\n" "$bin"',
  '  fi',
  'done',
  'user_shell="${SHELL:-/bin/sh}"',
  'printf "SHELL_BIN=%s\\n" "$user_shell"',
  'probe_cmd=\'for fn in agy-coord agy-build agy-qa; do if type "$fn" >/dev/null 2>&1; then printf "LAUNCHER_%s=ok\\n" "$fn"; else printf "LAUNCHER_%s=missing\\n" "$fn"; fi; done\'',
  'if command -v timeout >/dev/null 2>&1; then',
  '  timeout 4s "$user_shell" -ic "$probe_cmd" </dev/null 2>/dev/null',
  '  rc=$?',
  'else',
  '  "$user_shell" -ic "$probe_cmd" </dev/null 2>/dev/null',
  '  rc=$?',
  'fi',
  'printf "LAUNCHER_PROBE_RC=%s\\n" "$rc"',
].join('\n');

const SHELL_NETWORK_SCRIPT = [
  'user_shell="${SHELL:-/bin/sh}"',
  'printf "SHELL_BIN=%s\\n" "$user_shell"',
  'if command -v timeout >/dev/null 2>&1; then',
  '  timeout 4s "$user_shell" -ic \'printf "%s\\n" "SHELL_INTERACTIVE=ok"\' </dev/null 2>/dev/null',
  '  shell_rc=$?',
  'else',
  '  "$user_shell" -ic \'printf "%s\\n" "SHELL_INTERACTIVE=ok"\' </dev/null 2>/dev/null',
  '  shell_rc=$?',
  'fi',
  'printf "SHELL_RC=%s\\n" "$shell_rc"',
  'if getent hosts github.com >/dev/null 2>&1; then',
  '  printf "DNS=ok\\n"',
  'else',
  '  printf "DNS=fail\\n"',
  'fi',
  'if command -v curl >/dev/null 2>&1; then',
  '  if curl -fsSI --max-time 5 https://github.com >/dev/null 2>&1; then',
  '    printf "HTTPS=ok\\n"',
  '  else',
  '    printf "HTTPS=fail\\n"',
  '  fi',
  'else',
  '  printf "HTTPS=curl_missing\\n"',
  'fi',
  'printf "NODE_VERSION=%s\\n" "$(node -v 2>/dev/null || echo missing)"',
  'printf "PNPM_VERSION=%s\\n" "$(pnpm -v 2>/dev/null || echo missing)"',
  'printf "HC_VERSION=%s\\n" "$(hc --version 2>/dev/null | head -n 1 || echo missing)"',
].join('\n');

const OPERATOR_AUTH_SCRIPT = [
  'if command -v gh >/dev/null 2>&1; then',
  '  printf "GH_PRESENT=yes\\n"',
  '  gh_out=$(gh auth status 2>&1)',
  '  gh_rc=$?',
  '  printf "GH_RC=%s\\n" "$gh_rc"',
  '  printf "GH_STATUS_BEGIN\\n%s\\nGH_STATUS_END\\n" "$gh_out"',
  'else',
  '  printf "GH_PRESENT=no\\n"',
  'fi',
  'harnesses=""',
  'for h in agy claude codex; do',
  '  if command -v "$h" >/dev/null 2>&1; then',
  '    harnesses="${harnesses}${harnesses:+ }${h}"',
  '  fi',
  'done',
  'printf "HARNESSES=%s\\n" "$harnesses"',
].join('\n');

function parseKeyValues(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const idx = rawLine.indexOf('=');
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const value = rawLine.slice(idx + 1).trim();
    if (key.length > 0) {
      values.set(key, value);
    }
  }
  return values;
}

function buildResult(
  id: string,
  name: string,
  status: CheckResult['status'],
  summary: string,
  durationMs: number,
  details?: string[],
): CheckResult {
  if (details && details.length > 0) {
    return { id, name, status, summary, details, durationMs };
  }
  return { id, name, status, summary, durationMs };
}

function describeExecFailure(res: HcExecResult): { summary: string; details: string[] } {
  const hcErr = detectHcError(res);
  if (hcErr) {
    return {
      summary: `hc exec error (${hcErr.kind})`,
      details: [hcErr.message],
    };
  }
  if (res.timedOut) {
    return {
      summary: `Remote probe timed out after ${res.durationMs}ms`,
      details: res.stderr.trim() ? [res.stderr.trim()] : [],
    };
  }
  const detail = res.stderr.trim() || res.stdout.trim();
  return {
    summary: `Remote probe exited with code ${res.exitCode}`,
    details: detail ? [detail] : [],
  };
}

function hasExecFailed(res: HcExecResult): boolean {
  return res.exitCode !== 0 || Boolean(res.timedOut) || detectHcError(res) !== null;
}

function redactSecrets(text: string): string {
  return text
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/g, '[REDACTED_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, '[REDACTED_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]+\b/gi, 'Bearer [REDACTED_TOKEN]');
}

function parseNodeMajor(versionStr: string | undefined): number | null {
  if (!versionStr) return null;
  const match = /^v?(\d+)\./.exec(versionStr.trim());
  if (!match?.[1]) return null;
  const major = Number.parseInt(match[1], 10);
  return Number.isNaN(major) ? null : major;
}

async function checkTransport(node: string, hc: HcRunner): Promise<CheckResult> {
  const id = 'transport';
  const name = 'Transport & persistence';
  const startedAt = performance.now();

  const res = await hc.machineLs();
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(
      id,
      name,
      'fail',
      `hc machine ls failed: ${fail.summary}`,
      durationMs,
      fail.details,
    );
  }

  const parsed = parseMachineList(res.stdout);
  if (!parsed.ok) {
    return buildResult(id, name, 'fail', 'Failed to parse hc machine ls JSON output', durationMs, [
      parsed.error,
    ]);
  }

  const machine =
    parsed.machines.find((m) => m.name === node) ?? parsed.machines.find((m) => m.host === node);

  if (!machine) {
    return buildResult(id, name, 'fail', `Node "${node}" not found in hc machine ls`, durationMs);
  }

  if (machine.state !== 'connected') {
    return buildResult(
      id,
      name,
      'fail',
      `Node "${node}" is not connected (state: ${machine.state ?? 'unknown'})`,
      durationMs,
    );
  }

  if (machine.keeps_running_after_logout !== true) {
    return buildResult(
      id,
      name,
      'warn',
      'Connected, but keeps_running_after_logout is false (linger not enabled)',
      durationMs,
      ['Enable systemd user lingering (loginctl enable-linger <user>) before starting hc.'],
    );
  }

  const details: string[] = [];
  if (machine.version) {
    details.push(`remote hc version: ${machine.version}`);
  }
  return buildResult(
    id,
    name,
    'pass',
    'Connected with keeps_running_after_logout enabled',
    durationMs,
    details,
  );
}

async function checkHcInternal(node: string, hc: HcRunner): Promise<CheckResult> {
  const id = 'hc-internal';
  const name = 'Internal hc reachability';
  const startedAt = performance.now();

  const res = await hc.execOnNode(node, ['sh', '-c', HC_INTERNAL_SCRIPT]);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(id, name, 'fail', fail.summary, durationMs, fail.details);
  }

  const kv = parseKeyValues(res.stdout);
  const uid = kv.get('UID') ?? 'unknown';
  const hcLs = kv.get('HC_LS') ?? 'fail';
  const runUserSock = kv.get('RUN_USER_SOCK') === 'yes';
  const fallbackSock = kv.get('FALLBACK_SOCK') === 'yes';

  if (hcLs === 'missing') {
    return buildResult(id, name, 'fail', 'hc binary not found in remote PATH', durationMs);
  }

  if (hcLs !== 'ok') {
    return buildResult(id, name, 'fail', `Internal hc ls failed (uid ${uid})`, durationMs, [
      `Expected runtime socket under /run/user/${uid}.`,
    ]);
  }

  if (!runUserSock && fallbackSock) {
    return buildResult(
      id,
      name,
      'warn',
      `hc ls succeeded via fallback ~/.local/state socket instead of /run/user/${uid}`,
      durationMs,
      [
        'hc likely started before systemd linger was enabled.',
        `Run "hc server stop" on the node so hc rebinds under /run/user/${uid}.`,
      ],
    );
  }

  if (runUserSock) {
    return buildResult(
      id,
      name,
      'pass',
      `hc ls succeeded with runtime socket under /run/user/${uid}`,
      durationMs,
    );
  }

  return buildResult(id, name, 'pass', `hc ls succeeded (uid ${uid})`, durationMs);
}

async function checkSandboxSysctl(node: string, hc: HcRunner): Promise<CheckResult> {
  const id = 'sandbox-sysctl';
  const name = 'Sandbox userns sysctl';
  const startedAt = performance.now();

  const res = await hc.execOnNode(node, ['sh', '-c', SANDBOX_SYSCTL_SCRIPT]);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(id, name, 'fail', fail.summary, durationMs, fail.details);
  }

  const kv = parseKeyValues(res.stdout);
  const state = kv.get('STATE');
  const value = kv.get('VALUE');

  if (state === 'absent') {
    return buildResult(
      id,
      name,
      'info',
      'AppArmor userns sysctl not present on this host profile',
      durationMs,
      ['Expected on native Linux hosts without AppArmor unprivileged userns restriction.'],
    );
  }

  if (state === 'present' && value === '1') {
    return buildResult(
      id,
      name,
      'pass',
      'kernel.apparmor_restrict_unprivileged_userns = 1',
      durationMs,
    );
  }

  return buildResult(
    id,
    name,
    'fail',
    `kernel.apparmor_restrict_unprivileged_userns = ${value ?? 'unknown'} (expected 1)`,
    durationMs,
    [
      'When set to 0, the agy userns sandbox blocks access to the local hc socket inside the VM.',
      'Persist kernel.apparmor_restrict_unprivileged_userns = 1 in /etc/sysctl.d/.',
    ],
  );
}

async function checkLeastPrivilege(node: string, hc: HcRunner): Promise<CheckResult> {
  const id = 'least-privilege';
  const name = 'Least-privilege agent user';
  const startedAt = performance.now();

  const res = await hc.execOnNode(node, ['sh', '-c', LEAST_PRIVILEGE_SCRIPT]);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(id, name, 'fail', fail.summary, durationMs, fail.details);
  }

  const kv = parseKeyValues(res.stdout);
  const uidRaw = kv.get('UID')?.trim() ?? '';
  const sudoState = kv.get('SUDO')?.trim() ?? '';
  const groupsRaw = kv.get('GROUPS')?.trim() ?? '';
  const groups = groupsRaw.split(/\s+/).filter((g) => g.length > 0);

  const probeProblems: string[] = [];
  if (!/^\d+$/.test(uidRaw)) {
    probeProblems.push(`Missing or invalid UID (${uidRaw || 'empty'}).`);
  }
  if (!VALID_SUDO_STATES.has(sudoState)) {
    probeProblems.push(`Missing or unknown SUDO state (${sudoState || 'empty'}).`);
  }
  if (groups.length === 0) {
    probeProblems.push('Missing or empty GROUPS output.');
  }

  if (probeProblems.length > 0) {
    return buildResult(
      id,
      name,
      'fail',
      'Incomplete privilege probe output (failing closed)',
      durationMs,
      probeProblems,
    );
  }

  const foundPrivileged = PRIVILEGED_GROUPS.filter((g) => groups.includes(g));

  const issues: string[] = [];
  if (Number(uidRaw) === 0) {
    issues.push('Agent user is root (UID 0).');
  }
  if (sudoState === 'allowed') {
    issues.push('Passwordless sudo (sudo -n true) succeeded.');
  }
  if (foundPrivileged.length > 0) {
    issues.push(`User belongs to privileged group(s): ${foundPrivileged.join(', ')}.`);
  }

  if (issues.length > 0) {
    return buildResult(id, name, 'fail', 'Agent user has elevated privileges', durationMs, issues);
  }

  const sudoNote = sudoState === 'absent' ? 'sudo absent' : 'sudo -n denied';
  return buildResult(
    id,
    name,
    'pass',
    `Unprivileged user (UID ${uidRaw}; ${sudoNote}; no privileged groups)`,
    durationMs,
  );
}

async function checkBinariesLaunchers(node: string, hc: HcRunner): Promise<CheckResult> {
  const id = 'binaries-launchers';
  const name = 'Binaries & interactive launchers';
  const startedAt = performance.now();

  const res = await hc.execOnNode(node, ['sh', '-c', BINARIES_LAUNCHERS_SCRIPT], {
    timeoutMs: 8_000,
  });
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(id, name, 'fail', fail.summary, durationMs, fail.details);
  }

  const kv = parseKeyValues(res.stdout);
  const missingRequired = REQUIRED_BINARIES.filter((bin) => kv.get(`BIN_${bin}`) !== 'ok');
  const missingOptional = OPTIONAL_BINARIES.filter((bin) => kv.get(`BIN_${bin}`) !== 'ok');
  const detectedHarnesses = HARNESS_BINARIES.filter((bin) => kv.get(`BIN_${bin}`) === 'ok');
  const missingLaunchers = LAUNCHER_NAMES.filter((fn) => kv.get(`LAUNCHER_${fn}`) !== 'ok');
  const shellBin = kv.get('SHELL_BIN') ?? '/bin/sh';
  const launcherProbeRc = kv.get('LAUNCHER_PROBE_RC');

  const details: string[] = [];
  if (detectedHarnesses.length > 0) {
    details.push(`Detected harnesses: ${detectedHarnesses.join(', ')}`);
  } else {
    details.push('Detected harnesses: none');
  }
  details.push(`Login shell: ${shellBin}`);

  if (missingRequired.length > 0) {
    details.unshift(`Missing required binaries: ${missingRequired.join(', ')}`);
    return buildResult(
      id,
      name,
      'fail',
      `Missing required binaries: ${missingRequired.join(', ')}`,
      durationMs,
      details,
    );
  }

  const warnings: string[] = [];
  if (missingOptional.length > 0) {
    warnings.push(`Missing optional binaries: ${missingOptional.join(', ')}`);
  }
  if (launcherProbeRc === '124') {
    warnings.push(`Interactive shell (${shellBin}) timed out while probing launchers`);
  } else if (missingLaunchers.length > 0) {
    warnings.push(`Missing shell launchers in ${shellBin}: ${missingLaunchers.join(', ')}`);
  }

  if (warnings.length > 0) {
    return buildResult(id, name, 'warn', warnings.join('; '), durationMs, [
      ...warnings,
      ...details,
    ]);
  }

  return buildResult(
    id,
    name,
    'pass',
    `All binaries and launchers present (${shellBin})`,
    durationMs,
    details,
  );
}

async function checkShellNetwork(
  node: string,
  hc: HcRunner,
  latencyWarnMs: number,
  minNodeMajor: number,
): Promise<CheckResult> {
  const id = 'shell-network';
  const name = 'Shell, network, latency & versions';
  const startedAt = performance.now();

  const rttRes = await hc.execOnNode(node, ['true'], { timeoutMs: 8_000 });
  if (hasExecFailed(rttRes)) {
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    const fail = describeExecFailure(rttRes);
    return buildResult(
      id,
      name,
      'fail',
      `hc latency probe failed: ${fail.summary}`,
      durationMs,
      fail.details,
    );
  }

  const rttMs = rttRes.durationMs;

  const res = await hc.execOnNode(node, ['sh', '-c', SHELL_NETWORK_SCRIPT], {
    timeoutMs: 12_000,
  });
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(id, name, 'fail', fail.summary, durationMs, fail.details);
  }

  const kv = parseKeyValues(res.stdout);
  const shellBin = kv.get('SHELL_BIN') ?? '/bin/sh';
  const shellInteractive = kv.get('SHELL_INTERACTIVE') === 'ok';
  const shellRc = kv.get('SHELL_RC') ?? '1';
  const dns = kv.get('DNS') ?? 'fail';
  const https = kv.get('HTTPS') ?? 'fail';
  const nodeVersion = kv.get('NODE_VERSION') ?? 'missing';
  const pnpmVersion = kv.get('PNPM_VERSION') ?? 'missing';
  const hcVersion = kv.get('HC_VERSION') ?? 'missing';

  const failures: string[] = [];
  const warnings: string[] = [];

  if (shellRc === '124') {
    failures.push(`Interactive shell (${shellBin}) timed out (possible blocking prompt)`);
  } else if (!shellInteractive || shellRc !== '0') {
    warnings.push(`Interactive shell (${shellBin}) exited with status ${shellRc}`);
  }

  if (dns !== 'ok') {
    failures.push('DNS resolution failed for github.com');
  }
  if (https === 'fail') {
    failures.push('Outbound HTTPS egress check to https://github.com failed');
  } else if (https === 'curl_missing') {
    warnings.push('curl is not installed; skipped outbound HTTPS egress probe');
  }

  if (rttMs > latencyWarnMs) {
    warnings.push(`High hc latency: ${rttMs}ms (threshold: ${latencyWarnMs}ms)`);
  }

  const nodeMajor = parseNodeMajor(nodeVersion);
  if (nodeMajor !== null && nodeMajor < minNodeMajor) {
    warnings.push(`Node.js ${nodeVersion} is below recommended v${minNodeMajor}`);
  }

  const versionLine = `Versions: node=${nodeVersion}, pnpm=${pnpmVersion}, hc=${hcVersion} (rtt=${rttMs}ms)`;

  if (failures.length > 0) {
    return buildResult(id, name, 'fail', failures.join('; '), durationMs, [
      ...failures,
      ...warnings,
      versionLine,
    ]);
  }

  if (warnings.length > 0) {
    return buildResult(id, name, 'warn', warnings.join('; '), durationMs, [
      ...warnings,
      versionLine,
    ]);
  }

  return buildResult(
    id,
    name,
    'pass',
    `Shell clean, DNS/HTTPS ok, latency ${rttMs}ms`,
    durationMs,
    [versionLine],
  );
}

function classifyGhAuth(
  ghStatusText: string,
  ghRc: number,
): { summary: string; details: string[] } {
  const sanitized = redactSecrets(ghStatusText);
  const lower = sanitized.toLowerCase();

  if (ghRc !== 0 || lower.includes('not logged into')) {
    return {
      summary: 'gh not authenticated on node',
      details: ['Run "gh auth login" directly on the node with a fine-grained PAT when ready.'],
    };
  }

  const hasFineGrainedHint = lower.includes('fine-grained') || lower.includes('github_pat_');
  const hasBroadOAuthScopes =
    /token scopes:\s*['"]?.*(repo|workflow|admin:org|delete_repo)/i.test(sanitized) ||
    lower.includes('oauth');

  if (hasFineGrainedHint) {
    return {
      summary: 'gh authenticated (fine-grained PAT)',
      details: ['Token type: fine-grained PAT (informational).'],
    };
  }

  if (hasBroadOAuthScopes) {
    return {
      summary: 'gh authenticated (broad OAuth token)',
      details: [
        'Broad OAuth token detected (informational). Prefer a repository-scoped fine-grained PAT on isolated nodes.',
      ],
    };
  }

  return {
    summary: 'gh authenticated',
    details: ['gh auth status succeeded (informational).'],
  };
}

function extractBetweenMarkers(text: string, startMarker: string, endMarker: string): string {
  const startIdx = text.indexOf(startMarker);
  if (startIdx === -1) return '';
  const contentStart = startIdx + startMarker.length;
  const endIdx = text.indexOf(endMarker, contentStart);
  if (endIdx === -1) return text.slice(contentStart).trim();
  return text.slice(contentStart, endIdx).trim();
}

async function checkOperatorAuth(node: string, hc: HcRunner): Promise<CheckResult> {
  const id = 'operator-auth';
  const name = 'Operator auth readiness';
  const startedAt = performance.now();

  const res = await hc.execOnNode(node, ['sh', '-c', OPERATOR_AUTH_SCRIPT]);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  // Operator auth is strictly informational and must never fail a node check.
  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(
      id,
      name,
      'info',
      `Unable to inspect operator auth (${fail.summary})`,
      durationMs,
      fail.details,
    );
  }

  const kv = parseKeyValues(res.stdout);
  const ghPresent = kv.get('GH_PRESENT') === 'yes';
  const harnesses = (kv.get('HARNESSES') ?? '').trim();
  const details: string[] = [];

  if (harnesses.length > 0) {
    details.push(`Installed harnesses: ${harnesses.split(/\s+/).join(', ')}`);
  } else {
    details.push('Installed harnesses: none detected');
  }

  if (!ghPresent) {
    return buildResult(id, name, 'info', 'gh CLI not installed on node', durationMs, details);
  }

  const ghRc = Number.parseInt(kv.get('GH_RC') ?? '1', 10);
  const ghStatusText = extractBetweenMarkers(res.stdout, 'GH_STATUS_BEGIN', 'GH_STATUS_END');
  const classified = classifyGhAuth(ghStatusText, Number.isNaN(ghRc) ? 1 : ghRc);

  return buildResult(id, name, 'info', classified.summary, durationMs, [
    ...classified.details,
    ...details,
  ]);
}

export function computeOverallStatus(checks: readonly CheckResult[]): OverallCheckStatus {
  if (checks.some((c) => c.status === 'fail')) {
    return 'fail';
  }
  if (checks.some((c) => c.status === 'warn')) {
    return 'warn';
  }
  return 'pass';
}

export async function runNodeChecks(
  node: string,
  hc: HcRunner,
  options: RunNodeChecksOptions = {},
): Promise<NodeCheckReport> {
  const latencyWarnMs = options.latencyWarnMs ?? DEFAULT_LATENCY_WARN_MS;
  const minNodeMajor = options.minNodeMajor ?? DEFAULT_MIN_NODE_MAJOR;
  const now = options.now ?? (() => new Date());

  const startedAt = performance.now();
  const checkedAt = now().toISOString();

  const transport = await checkTransport(node, hc);

  if (transport.status === 'fail') {
    const skipped: CheckResult[] = [
      buildResult(
        'hc-internal',
        'Internal hc reachability',
        'info',
        'Skipped: node transport is not connected',
        0,
      ),
      buildResult(
        'sandbox-sysctl',
        'Sandbox userns sysctl',
        'info',
        'Skipped: node transport is not connected',
        0,
      ),
      buildResult(
        'least-privilege',
        'Least-privilege agent user',
        'info',
        'Skipped: node transport is not connected',
        0,
      ),
      buildResult(
        'binaries-launchers',
        'Binaries & interactive launchers',
        'info',
        'Skipped: node transport is not connected',
        0,
      ),
      buildResult(
        'shell-network',
        'Shell, network, latency & versions',
        'info',
        'Skipped: node transport is not connected',
        0,
      ),
      buildResult(
        'operator-auth',
        'Operator auth readiness',
        'info',
        'Skipped: node transport is not connected',
        0,
      ),
    ];

    const checks = [transport, ...skipped];
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    return {
      node,
      overallStatus: computeOverallStatus(checks),
      checkedAt,
      durationMs,
      checks,
    };
  }

  const [hcInternal, sandboxSysctl, leastPrivilege, binariesLaunchers, shellNetwork, operatorAuth] =
    await Promise.all([
      checkHcInternal(node, hc),
      checkSandboxSysctl(node, hc),
      checkLeastPrivilege(node, hc),
      checkBinariesLaunchers(node, hc),
      checkShellNetwork(node, hc, latencyWarnMs, minNodeMajor),
      checkOperatorAuth(node, hc),
    ]);

  const checks: CheckResult[] = [
    transport,
    hcInternal,
    sandboxSysctl,
    leastPrivilege,
    binariesLaunchers,
    shellNetwork,
    operatorAuth,
  ];

  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  return {
    node,
    overallStatus: computeOverallStatus(checks),
    checkedAt,
    durationMs,
    checks,
  };
}

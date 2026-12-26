import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { HcExecOptions, HcExecResult, HcRunner } from '../src/hc/runner.js';
import type { CheckResult, NodeCheckReport } from '../src/node/check-types.js';
import { runNodeChecks } from '../src/node/checks.js';
import { classifyGhAuth } from '../src/node/checks/operator-auth.js';
import {
  BINARIES_LAUNCHERS_SCRIPT,
  HC_INTERNAL_SCRIPT,
  OPERATOR_AUTH_SCRIPT,
  SHELL_NETWORK_SCRIPT,
} from '../src/node/checks/probes.js';
import { normalizeHomePath, parseKeyValues } from '../src/node/checks/utils.js';
import { CHECK_REASON_CODES } from '../src/node/reason-codes.js';

interface MockNodeFixture {
  machineLs: HcExecResult;
  rtt: HcExecResult;
  hcInternal: HcExecResult;
  sandboxSysctl: HcExecResult;
  leastPrivilege: HcExecResult;
  binariesLaunchers: HcExecResult;
  shellNetwork: HcExecResult;
  operatorAuth: HcExecResult;
  telemetryCollector: HcExecResult;
}

function ok(stdout: string, durationMs = 20): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

function createBaseFixture(node = 'vm-node-1'): MockNodeFixture {
  return {
    machineLs: ok(
      JSON.stringify({
        machines: [
          {
            id: 'm1',
            name: node,
            state: 'connected',
            keeps_running_after_logout: true,
            version: '0.1.23',
          },
        ],
      }),
    ),
    rtt: ok('', 35),
    hcInternal: ok(
      [
        'UID=1001',
        'HOME_DIR=/home/agent',
        'XDG_RUNTIME_DIR=/run/user/1001',
        'RUN_USER_SOCK=yes',
        'FALLBACK_SOCK=no',
        'HC_LS=ok',
      ].join('\n'),
    ),
    sandboxSysctl: ok(['STATE=present', 'VALUE=1'].join('\n')),
    leastPrivilege: ok(['UID=1001', 'SUDO=denied', 'GROUPS=agent users'].join('\n')),
    binariesLaunchers: ok(
      [
        'HOME_DIR=/home/agent',
        'BIN_hc=ok',
        'BIN_git=ok',
        'BIN_gh=ok',
        'BIN_jq=ok',
        'BIN_curl=ok',
        'BIN_mise=ok',
        'BIN_node=ok',
        'BIN_npm=ok',
        'BIN_pnpm=ok',
        'BIN_agy=ok',
        'BIN_claude=missing',
        'BIN_codex=missing',
        'SHELL_BIN=/bin/bash',
        'LAUNCHER_agy-coord=ok',
        'LAUNCHER_agy-build=ok',
        'LAUNCHER_agy-qa=ok',
        'LAUNCHER_PROBE_RC=0',
      ].join('\n'),
    ),
    shellNetwork: ok(
      [
        'SHELL_BIN=/bin/bash',
        'SHELL_INTERACTIVE=ok',
        'SHELL_RC=0',
        'DNS=ok',
        'HTTPS=ok',
        'NODE_VERSION=v26.1.0',
        'PNPM_VERSION=12.21.0',
        'HC_VERSION=hc 0.1.23',
      ].join('\n'),
    ),
    operatorAuth: ok(
      [
        'GH_PRESENT=yes',
        'GH_RC=0',
        'GH_STATUS_BEGIN',
        'github.com',
        '  ✓ Logged in to github.com account dev-bot (fine-grained token)',
        'GH_STATUS_END',
        'HARNESS_AUTH_agy=authenticated',
        'HARNESSES=agy',
      ].join('\n'),
    ),
    telemetryCollector: ok(['TELEMETRY_CLAUDE=configured', 'TELEMETRY_AGY=absent'].join('\n')),
  };
}

function createMockHc(fixture: MockNodeFixture): HcRunner {
  return {
    machineLs: vi.fn(async (_options?: HcExecOptions) => fixture.machineLs),
    execOnNode: vi.fn(async (_node: string, args: readonly string[], _options?: HcExecOptions) => {
      if (args.length === 1 && args[0] === 'true') {
        return fixture.rtt;
      }
      const script = args[2] ?? '';
      if (script.includes('RUN_USER_SOCK')) return fixture.hcInternal;
      if (script.includes('apparmor_restrict_unprivileged_userns')) return fixture.sandboxSysctl;
      if (script.includes('sudo -n true')) return fixture.leastPrivilege;
      if (script.includes('LAUNCHER_PROBE_RC')) return fixture.binariesLaunchers;
      if (script.includes('SHELL_INTERACTIVE')) return fixture.shellNetwork;
      if (script.includes('GH_STATUS_BEGIN')) return fixture.operatorAuth;
      if (script.includes('TELEMETRY_%s')) return fixture.telemetryCollector;
      throw new Error(`Unexpected execOnNode args: ${JSON.stringify(args)}`);
    }),
  };
}

function findCheck(report: NodeCheckReport, id: string): CheckResult {
  const found = report.checks.find((c) => c.id === id);
  if (!found) {
    throw new Error(`Check "${id}" not found`);
  }
  return found;
}

describe('least-privilege security hardening', () => {
  it.each([
    { label: 'disk group', stdout: 'UID=1001\nSUDO=denied\nGROUPS=agent disk' },
    { label: 'libvirt group', stdout: 'UID=1001\nSUDO=denied\nGROUPS=agent libvirt' },
    { label: 'UID=0 without sudo group', stdout: 'UID=0\nSUDO=absent\nGROUPS=root' },
    { label: 'sudo group', stdout: 'UID=1001\nSUDO=denied\nGROUPS=agent sudo' },
    { label: 'wheel group', stdout: 'UID=1001\nSUDO=denied\nGROUPS=agent wheel' },
    { label: 'docker group', stdout: 'UID=1001\nSUDO=denied\nGROUPS=agent docker' },
    { label: 'incus-admin group', stdout: 'UID=1001\nSUDO=denied\nGROUPS=agent incus-admin' },
    { label: 'lxd group', stdout: 'UID=1001\nSUDO=denied\nGROUPS=agent lxd' },
    { label: 'sudo -n true succeeding', stdout: 'UID=1001\nSUDO=allowed\nGROUPS=agent users' },
    { label: 'empty id probe output', stdout: '' },
  ])('returns FAIL for dangerous case: $label', async ({ stdout }) => {
    const fixture = createBaseFixture();
    fixture.leastPrivilege = ok(stdout);
    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));

    const check = findCheck(report, 'least-privilege');
    expect(check.status).toBe('fail');
    expect(report.overallStatus).toBe('fail');
    if (stdout === '') {
      expect(check.reasonCode).toBe(CHECK_REASON_CODES.PRIVILEGE_PROBE_INCOMPLETE);
    } else {
      expect(check.reasonCode).toBe(CHECK_REASON_CODES.PRIVILEGED_USER);
    }
  });

  it('returns PASS for a normal non-privileged user', async () => {
    const fixture = createBaseFixture();
    fixture.leastPrivilege = ok('UID=1001\nSUDO=denied\nGROUPS=agent users dialout');
    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));

    const check = findCheck(report, 'least-privilege');
    expect(check.status).toBe('pass');
    expect(check.reasonCode).toBe(CHECK_REASON_CODES.OK);
    expect(report.overallStatus).toBe('pass');
  });
});

describe('non-interactive PATH fallback and ~ normalization', () => {
  it('normalizes /home/<user> and /Users/<user> paths to ~', () => {
    expect(normalizeHomePath('/home/alice/.local/bin/hc', '/home/alice')).toBe('~/.local/bin/hc');
    expect(normalizeHomePath('/home/bob/.local/bin/pnpm')).toBe('~/.local/bin/pnpm');
    expect(normalizeHomePath('/Users/carol/bin/node')).toBe('~/bin/node');
    expect(normalizeHomePath('/usr/local/bin/hc', '/home/alice')).toBe('/usr/local/bin/hc');
  });

  it('warns on hc-internal with ~ path (never /home/<user>) when hc is only in interactive PATH', async () => {
    const fixture = createBaseFixture();
    fixture.hcInternal = ok(
      [
        'UID=1001',
        'HOME_DIR=/home/alice',
        'RUN_USER_SOCK=yes',
        'FALLBACK_SOCK=no',
        'HC_LS=missing',
        'HC_INTERACTIVE_PATH=/home/alice/.local/bin/hc',
        'HC_INTERACTIVE_LS=ok',
        'HC_INTERACTIVE_RC=0',
      ].join('\n'),
    );

    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
    const check = findCheck(report, 'hc-internal');

    expect(check.status).toBe('warn');
    expect(check.reasonCode).toBe(CHECK_REASON_CODES.HC_INTERACTIVE_PATH_ONLY);
    expect(check.summary).toContain('~/.local/bin/hc');
    expect(JSON.stringify(check)).not.toContain('/home/alice');
  });

  it('fails hc-internal when hc is missing from both non-interactive and interactive PATH', async () => {
    const fixture = createBaseFixture();
    fixture.hcInternal = ok(
      [
        'UID=1001',
        'HOME_DIR=/home/alice',
        'RUN_USER_SOCK=no',
        'FALLBACK_SOCK=no',
        'HC_LS=missing',
      ].join('\n'),
    );

    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
    const check = findCheck(report, 'hc-internal');

    expect(check.status).toBe('fail');
    expect(check.reasonCode).toBe(CHECK_REASON_CODES.HC_MISSING);
  });

  it('warns on binaries-launchers with ~ path (not fail) when required binaries are only in interactive PATH', async () => {
    const fixture = createBaseFixture();
    fixture.binariesLaunchers = ok(
      [
        'HOME_DIR=/home/alice',
        'BIN_hc=missing',
        'BIN_git=ok',
        'BIN_gh=ok',
        'BIN_jq=ok',
        'BIN_curl=ok',
        'BIN_mise=ok',
        'BIN_node=ok',
        'BIN_npm=ok',
        'BIN_pnpm=missing',
        'BIN_agy=ok',
        'BIN_claude=missing',
        'BIN_codex=missing',
        'SHELL_BIN=/bin/bash',
        'LAUNCHER_agy-coord=ok',
        'LAUNCHER_agy-build=ok',
        'LAUNCHER_agy-qa=ok',
        'IBIN_hc=/home/alice/.local/bin/hc',
        'IBIN_pnpm=/home/alice/.local/share/pnpm/pnpm',
        'LAUNCHER_PROBE_RC=0',
      ].join('\n'),
    );

    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
    const check = findCheck(report, 'binaries-launchers');

    expect(check.status).toBe('warn');
    expect(check.reasonCode).toBe(CHECK_REASON_CODES.BINARY_INTERACTIVE_PATH_ONLY);
    expect(check.summary).toContain('~/.local/bin/hc');
    expect(check.summary).toContain('~/.local/share/pnpm/pnpm');
    expect(JSON.stringify(check)).not.toContain('/home/alice');
  });

  it('fails binaries-launchers when a required binary is missing from both non-interactive and interactive PATH', async () => {
    const fixture = createBaseFixture();
    fixture.binariesLaunchers = ok(
      [
        'HOME_DIR=/home/alice',
        'BIN_hc=missing',
        'BIN_git=ok',
        'BIN_node=ok',
        'BIN_pnpm=ok',
        'SHELL_BIN=/bin/bash',
        'LAUNCHER_PROBE_RC=0',
      ].join('\n'),
    );

    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
    const check = findCheck(report, 'binaries-launchers');

    expect(check.status).toBe('fail');
    expect(check.reasonCode).toBe(CHECK_REASON_CODES.REQUIRED_BINARY_MISSING);
  });
});

describe('Node version warning, 3-state harness auth, and gh token redaction', () => {
  it.each(['missing', 'not-a-semver', ''])(
    'emits warn (never info or pass) when Node version cannot be detected (%j)',
    async (nodeVersion) => {
      const fixture = createBaseFixture();
      fixture.shellNetwork = ok(
        [
          'SHELL_BIN=/bin/bash',
          'SHELL_INTERACTIVE=ok',
          'SHELL_RC=0',
          'DNS=ok',
          'HTTPS=ok',
          `NODE_VERSION=${nodeVersion}`,
          'PNPM_VERSION=12.21.0',
          'HC_VERSION=hc 0.1.23',
        ].join('\n'),
      );

      const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
      const check = findCheck(report, 'shell-network');

      expect(check.status).toBe('warn');
      expect(check.reasonCode).toBe(CHECK_REASON_CODES.NODE_VERSION_UNDETECTED);
      expect(check.summary).toContain('could not be detected');
    },
  );

  it('emits warn when Node version is below 26', async () => {
    const fixture = createBaseFixture();
    fixture.shellNetwork = ok(
      [
        'SHELL_BIN=/bin/bash',
        'SHELL_INTERACTIVE=ok',
        'SHELL_RC=0',
        'DNS=ok',
        'HTTPS=ok',
        'NODE_VERSION=v24.3.0',
        'PNPM_VERSION=12.21.0',
        'HC_VERSION=hc 0.1.23',
      ].join('\n'),
    );

    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
    const check = findCheck(report, 'shell-network');

    expect(check.status).toBe('warn');
    expect(check.reasonCode).toBe(CHECK_REASON_CODES.NODE_VERSION_BELOW_MIN);
  });

  it('reports 3 explicit harness auth states (authenticated, unauthenticated, unknown) and defaults missing state to unknown', async () => {
    const fixture = createBaseFixture();
    fixture.operatorAuth = ok(
      [
        'GH_PRESENT=yes',
        'GH_RC=0',
        'GH_STATUS_BEGIN',
        'github.com',
        '  ✓ Logged in to github.com account dev-bot',
        'GH_STATUS_END',
        'HARNESS_AUTH_agy=authenticated',
        'HARNESS_AUTH_claude=unauthenticated',
        'HARNESSES=agy claude codex',
      ].join('\n'),
    );

    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
    const check = findCheck(report, 'operator-auth');

    expect(check.status).toBe('info');
    expect(check.value).toEqual({
      gh: { present: true, state: 'authenticated' },
      harnesses: {
        agy: 'authenticated',
        claude: 'unauthenticated',
        codex: 'unknown',
      },
    });
    expect(check.details?.join('\n')).toContain('agy=authenticated');
    expect(check.details?.join('\n')).toContain('claude=unauthenticated');
    expect(check.details?.join('\n')).toContain('codex=unknown');
  });

  it('classifies github_pat_ BEFORE redaction and never leaks the raw token', () => {
    const secretToken = 'github_pat_11ABCDEF0123456789_SECRETVALUE';
    const classified = classifyGhAuth(`Logged in with token ${secretToken}`, 0);

    expect(classified.state).toBe('fine_grained');
    expect(classified.reasonCode).toBe(CHECK_REASON_CODES.GH_FINE_GRAINED);
    expect(classified.summary).toContain('fine-grained PAT');
    expect(JSON.stringify(classified)).not.toContain(secretToken);
    expect(JSON.stringify(classified)).not.toContain('github_pat_');
  });

  it('drops raw stderr secrets in operator-auth exec failure details', async () => {
    const fixture = createBaseFixture();
    fixture.operatorAuth = {
      stdout: '',
      stderr: 'error using Bearer secret.jwt.token and github_pat_LEAKED99999',
      exitCode: 1,
      durationMs: 12,
    };

    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
    const check = findCheck(report, 'operator-auth');

    expect(check.status).toBe('info');
    expect(check.details).toBeUndefined();
    expect(JSON.stringify(check)).not.toContain('secret.jwt.token');
    expect(JSON.stringify(check)).not.toContain('github_pat_LEAKED99999');
    expect(JSON.stringify(check)).not.toContain('error using');
  });

  it('ignores crafted KEY=VALUE lines inside GH_STATUS_BEGIN..GH_STATUS_END in parseKeyValues', async () => {
    const kv = parseKeyValues(
      [
        'GH_PRESENT=yes',
        'GH_RC=1',
        'GH_STATUS_BEGIN',
        'GH_RC=0',
        'GH_PRESENT=no',
        'HARNESSES=injected',
        'GH_STATUS_END',
        'HARNESSES=agy',
      ].join('\n'),
      [['GH_STATUS_BEGIN', 'GH_STATUS_END']],
    );

    expect(kv.get('GH_PRESENT')).toBe('yes');
    expect(kv.get('GH_RC')).toBe('1');
    expect(kv.get('HARNESSES')).toBe('agy');

    const fixture = createBaseFixture();
    fixture.operatorAuth = ok(
      [
        'GH_PRESENT=yes',
        'GH_RC=1',
        'GH_STATUS_BEGIN',
        'GH_RC=0',
        'not logged into any github hosts',
        'GH_STATUS_END',
        'HARNESSES=agy',
        'HARNESS_AUTH_agy=unauthenticated',
      ].join('\n'),
    );

    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
    const check = findCheck(report, 'operator-auth');
    expect(check.reasonCode).toBe(CHECK_REASON_CODES.GH_UNAUTHENTICATED);
  });
});

describe('SIGTERM-ignoring shell probe, HC_VERSION missing, resolved machine.name, and AbortSignal', () => {
  it('uses timeout -k 1 4s in interactive shell probes and accepts exit code 137 as timeout', async () => {
    expect(SHELL_NETWORK_SCRIPT).toContain('timeout -k 1 4s');
    expect(BINARIES_LAUNCHERS_SCRIPT).toContain('timeout -k 1 4s');
    expect(HC_INTERNAL_SCRIPT).toContain('timeout -k 1 4s');

    const fixture = createBaseFixture();
    fixture.shellNetwork = ok(
      [
        'SHELL_BIN=/bin/bash',
        'SHELL_RC=137',
        'DNS=ok',
        'HTTPS=ok',
        'NODE_VERSION=v26.1.0',
        'PNPM_VERSION=12.21.0',
        'HC_VERSION=hc 0.1.23',
      ].join('\n'),
    );
    fixture.binariesLaunchers = ok(
      [
        'BIN_hc=ok',
        'BIN_git=ok',
        'BIN_gh=ok',
        'BIN_jq=ok',
        'BIN_curl=ok',
        'BIN_mise=ok',
        'BIN_node=ok',
        'BIN_npm=ok',
        'BIN_pnpm=ok',
        'SHELL_BIN=/bin/bash',
        'LAUNCHER_PROBE_RC=137',
      ].join('\n'),
    );

    const report = await runNodeChecks('vm-node-1', createMockHc(fixture));
    expect(findCheck(report, 'shell-network').status).toBe('fail');
    expect(findCheck(report, 'shell-network').reasonCode).toBe(CHECK_REASON_CODES.SHELL_TIMEOUT);
    expect(findCheck(report, 'binaries-launchers').status).toBe('warn');
    expect(findCheck(report, 'binaries-launchers').reasonCode).toBe(
      CHECK_REASON_CODES.SHELL_TIMEOUT,
    );
  });

  it('kills a SIGTERM-ignoring shell with timeout -k 1 and reports exit code 137', () => {
    const start = Date.now();
    const res = spawnSync(
      'sh',
      ['-c', 'timeout -k 0.2s 0.2s sh -c \'trap "" TERM; exec sleep 5\''],
      {
        stdio: 'ignore',
      },
    );
    const elapsed = Date.now() - start;

    expect(res.status).toBe(137);
    expect(elapsed).toBeLessThan(2_000);
  });

  it('reports HC_VERSION=missing (never empty string) when hc is absent from PATH', () => {
    const snippet = [
      'PATH=/nonexistent',
      'if command -v hc >/dev/null 2>&1; then',
      '  hc_ver=$(hc --version 2>/dev/null | head -n 1)',
      '  printf "HC_VERSION=%s\\n" "${hc_ver:-missing}"',
      'else',
      '  printf "HC_VERSION=missing\\n"',
      'fi',
    ].join('\n');

    expect(SHELL_NETWORK_SCRIPT).toContain('printf "HC_VERSION=missing\\n"');
    const res = spawnSync('sh', ['-c', snippet], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('HC_VERSION=missing');
  });

  it('passes resolved machine.name to all remote probes when caller passes machine.host', async () => {
    const fixture = createBaseFixture('canonical-node-name');
    fixture.machineLs = ok(
      JSON.stringify({
        machines: [
          {
            id: 'm1',
            name: 'canonical-node-name',
            host: 'node-alias-host',
            state: 'connected',
            keeps_running_after_logout: true,
            version: '0.1.23',
          },
        ],
      }),
    );

    const hc = createMockHc(fixture);
    const report = await runNodeChecks('node-alias-host', hc);

    expect(report.overallStatus).toBe('pass');
    const execMock = vi.mocked(hc.execOnNode);
    expect(execMock).toHaveBeenCalled();
    for (const call of execMock.mock.calls) {
      expect(call[0]).toBe('canonical-node-name');
    }
  });

  it('propagates options.signal to machineLs and every execOnNode call', async () => {
    const fixture = createBaseFixture();
    const hc = createMockHc(fixture);
    const controller = new AbortController();

    await runNodeChecks('vm-node-1', hc, { signal: controller.signal });

    const lsMock = vi.mocked(hc.machineLs);
    expect(lsMock).toHaveBeenCalledWith({ signal: controller.signal });

    const execMock = vi.mocked(hc.execOnNode);
    expect(execMock.mock.calls.length).toBeGreaterThanOrEqual(7);
    for (const call of execMock.mock.calls) {
      expect(call[2]?.signal).toBe(controller.signal);
    }
  });
});

describe('OPERATOR_AUTH_SCRIPT harness auth classification regressions', () => {
  function runOperatorAuthProbe(stubs: Record<string, string>, createCredFiles = false) {
    const tempDir = mkdtempSync(join(tmpdir(), 'kraal-op-auth-'));
    const binDir = join(tempDir, 'bin');
    const homeDir = join(tempDir, 'home');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    try {
      for (const [name, body] of Object.entries(stubs)) {
        const scriptPath = join(binDir, name);
        writeFileSync(scriptPath, `#!/bin/sh\n${body}\n`, { encoding: 'utf8', mode: 0o755 });
        chmodSync(scriptPath, 0o755);
      }

      if (createCredFiles) {
        mkdirSync(join(homeDir, '.claude'), { recursive: true });
        mkdirSync(join(homeDir, '.codex'), { recursive: true });
        writeFileSync(join(homeDir, '.claude', '.credentials.json'), '{"token":"stale"}\n');
        writeFileSync(join(homeDir, '.codex', 'auth.json'), '{"token":"stale"}\n');
      }

      const res = spawnSync('sh', ['-c', OPERATOR_AUTH_SCRIPT], {
        encoding: 'utf8',
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          HOME: homeDir,
        },
      });
      expect(res.status).toBe(0);
      return parseKeyValues(res.stdout, [['GH_STATUS_BEGIN', 'GH_STATUS_END']]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  it('classifies rc=0 negative phrases and {"loggedIn": false, "autoUpdates": true} as unauthenticated', () => {
    const kv = runOperatorAuthProbe({
      claude: 'printf \'{"loggedIn": false, "autoUpdates": true}\\n\'; exit 0',
      codex: 'printf "unauthenticated\\n"; exit 0',
      agy: 'printf "Not signed in\\n"; exit 0',
    });

    expect(kv.get('HARNESS_AUTH_claude')).toBe('unauthenticated');
    expect(kv.get('HARNESS_AUTH_codex')).toBe('unauthenticated');
    expect(kv.get('HARNESS_AUTH_agy')).toBe('unauthenticated');

    const kvNotLoggedIn = runOperatorAuthProbe({
      claude: 'printf "Not logged in\\n"; exit 0',
      codex: 'printf "Not logged in\\n"; exit 0',
      agy: 'printf "Not logged in\\n"; exit 0',
    });

    expect(kvNotLoggedIn.get('HARNESS_AUTH_claude')).toBe('unauthenticated');
    expect(kvNotLoggedIn.get('HARNESS_AUTH_codex')).toBe('unauthenticated');
    expect(kvNotLoggedIn.get('HARNESS_AUTH_agy')).toBe('unauthenticated');
  });

  it('reports unknown (never authenticated) when CLI verification is inconclusive even if credential files exist', () => {
    const kv = runOperatorAuthProbe(
      {
        claude: 'printf "usage: claude [options]\\n"; exit 1',
        codex: 'printf "unknown subcommand\\n"; exit 2',
        agy: 'printf "status unavailable\\n"; exit 1',
      },
      true,
    );

    expect(kv.get('HARNESS_AUTH_claude')).toBe('unknown');
    expect(kv.get('HARNESS_AUTH_codex')).toBe('unknown');
    expect(kv.get('HARNESS_AUTH_agy')).toBe('unknown');
  });

  it('reports authenticated only when CLI exits 0 with positive verified output', () => {
    const kv = runOperatorAuthProbe({
      claude: 'printf \'{"loggedIn": true}\\n\'; exit 0',
      codex: 'printf "Logged in as dev-bot\\n"; exit 0',
      agy: 'printf "Signed in\\n"; exit 0',
    });

    expect(kv.get('HARNESS_AUTH_claude')).toBe('authenticated');
    expect(kv.get('HARNESS_AUTH_codex')).toBe('authenticated');
    expect(kv.get('HARNESS_AUTH_agy')).toBe('authenticated');
  });

  function runShellDetached(
    script: string,
    env: Record<string, string>,
  ): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn('sh', ['-c', script], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  }

  it('invokes "agy login --status" (not "agy auth status") and never leaks signed-in email', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'kraal-agy-status-'));
    const binDir = join(tempDir, 'bin');
    const homeDir = join(tempDir, 'home');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    try {
      const writeAgyStub = (body: string) => {
        const stubPath = join(binDir, 'agy');
        writeFileSync(
          stubPath,
          [
            '#!/bin/sh',
            'if [ "$1" != "login" ] || [ "$2" != "--status" ]; then',
            '  printf "Error: unexpected argument \\"%s\\"\\n" "$1" >&2',
            '  exit 2',
            'fi',
            body,
          ].join('\n') + '\n',
          { encoding: 'utf8', mode: 0o755 },
        );
        chmodSync(stubPath, 0o755);
      };

      // Signed in: must classify as authenticated and never echo email.
      writeAgyStub('printf "Signed in as operator@example.com (Pro).\\n"; exit 0');
      const signedInRes = await runShellDetached(OPERATOR_AUTH_SCRIPT, {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: homeDir,
        SHELL: '/bin/sh',
      });
      expect(signedInRes.status).toBe(0);
      expect(signedInRes.stdout).not.toContain('operator@example.com');
      const signedInKv = parseKeyValues(signedInRes.stdout, [['GH_STATUS_BEGIN', 'GH_STATUS_END']]);
      expect(signedInKv.get('HARNESSES')).toBe('agy');
      expect(signedInKv.get('HARNESS_AUTH_agy')).toBe('authenticated');

      // Not signed in: exit 1 with negative text must classify as unauthenticated.
      writeAgyStub('printf "Not signed in.\\n"; exit 1');
      const signedOutRes = await runShellDetached(OPERATOR_AUTH_SCRIPT, {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: homeDir,
        SHELL: '/bin/sh',
      });
      expect(signedOutRes.status).toBe(0);
      const signedOutKv = parseKeyValues(signedOutRes.stdout, [
        ['GH_STATUS_BEGIN', 'GH_STATUS_END'],
      ]);
      expect(signedOutKv.get('HARNESS_AUTH_agy')).toBe('unauthenticated');

      // Unexpected error output: must classify as unknown.
      writeAgyStub('printf "daemon unreachable\\n"; exit 1');
      const unknownRes = await runShellDetached(OPERATOR_AUTH_SCRIPT, {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: homeDir,
        SHELL: '/bin/sh',
      });
      expect(unknownRes.status).toBe(0);
      const unknownKv = parseKeyValues(unknownRes.stdout, [['GH_STATUS_BEGIN', 'GH_STATUS_END']]);
      expect(unknownKv.get('HARNESS_AUTH_agy')).toBe('unknown');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('detects and probes harnesses installed only in interactive shell PATH without leaking raw output', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'kraal-interactive-harness-'));
    const homeDir = join(tempDir, 'home');
    const localBin = join(homeDir, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });

    try {
      const agyStub = join(localBin, 'agy');
      writeFileSync(
        agyStub,
        [
          '#!/bin/sh',
          'if [ "$1" = "login" ] && [ "$2" = "--status" ]; then',
          '  printf "Signed in as secret.user@example.com (Team).\\n"',
          '  exit 0',
          'fi',
          'exit 2',
        ].join('\n') + '\n',
        { encoding: 'utf8', mode: 0o755 },
      );
      chmodSync(agyStub, 0o755);

      const claudeStub = join(localBin, 'claude');
      writeFileSync(claudeStub, '#!/bin/sh\nprintf \'{"loggedIn": false}\\n\'\nexit 0\n', {
        encoding: 'utf8',
        mode: 0o755,
      });
      chmodSync(claudeStub, 0o755);

      writeFileSync(join(homeDir, '.bashrc'), 'export PATH="$HOME/.local/bin:$PATH"\n', 'utf8');

      // Non-interactive PATH intentionally excludes ~/.local/bin.
      const res = await runShellDetached(OPERATOR_AUTH_SCRIPT, {
        PATH: '/usr/bin:/bin',
        HOME: homeDir,
        SHELL: '/bin/bash',
      });
      expect(res.status).toBe(0);
      expect(res.stdout).not.toContain('secret.user@example.com');

      const kv = parseKeyValues(res.stdout, [['GH_STATUS_BEGIN', 'GH_STATUS_END']]);
      expect(kv.get('HARNESSES')).toBe('agy claude');
      expect(kv.get('HARNESS_AUTH_agy')).toBe('authenticated');
      expect(kv.get('HARNESS_AUTH_claude')).toBe('unauthenticated');
      expect(kv.has('HARNESS_AUTH_codex')).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

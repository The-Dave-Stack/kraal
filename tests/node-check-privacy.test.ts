import { describe, expect, it, vi } from 'vitest';

import type { HcExecOptions, HcExecResult, HcRunner } from '../src/hc/runner.js';
import type { CheckResult, NodeCheckReport } from '../src/node/check-types.js';
import { runNodeChecks } from '../src/node/checks.js';
import { hasExecFailed, redactSecrets } from '../src/node/checks/utils.js';
import { formatNodeCheckTable } from '../src/node/format.js';
import { CHECK_REASON_CODES } from '../src/node/reason-codes.js';

const SENSITIVE_VALUES = [
  'ssh -i /home/alice/.ssh/id_ed25519 -p 2222 alice@203.0.113.42',
  '203.0.113.42',
  '198.51.100.77',
  '2001:db8::42',
  'alice@203.0.113.42',
  '/home/alice/.ssh/id_ed25519',
  '~/.ssh/id_ed25519',
  '/home/alice/.local/bin/zsh',
  '/home/alice',
  'github_pat_11FAKELEAKTOKEN1234567890',
  'gho_FAKEOAUTHTOKEN1234567890',
  'ghp_FAKEPATTOKEN1234567890',
  'Bearer fake.jwt.secret.token',
  'alice-linger',
  'secret-machine-id-9988',
] as const;

const SENSITIVE_BLOB = [
  'ssh -i /home/alice/.ssh/id_ed25519 -p 2222 alice@203.0.113.42',
  '198.51.100.77',
  '2001:db8::42',
  '~/.ssh/id_ed25519',
  '/home/alice/.local/bin/zsh',
  'github_pat_11FAKELEAKTOKEN1234567890',
  'gho_FAKEOAUTHTOKEN1234567890',
  'Bearer fake.jwt.secret.token',
].join(' ');

function ok(stdout: string, durationMs = 20): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

function assertNoSensitiveLeak(report: NodeCheckReport): void {
  const jsonText = JSON.stringify(report);
  const tableText = formatNodeCheckTable(report);
  for (const secret of SENSITIVE_VALUES) {
    expect(jsonText).not.toContain(secret);
    expect(tableText).not.toContain(secret);
  }
}

function findCheck(report: NodeCheckReport, id: string): CheckResult {
  const found = report.checks.find((c) => c.id === id);
  if (!found) {
    throw new Error(`Check "${id}" not found`);
  }
  return found;
}

interface MockFixture {
  machineLs: HcExecResult;
  rtt: HcExecResult;
  hcInternal: HcExecResult;
  sandboxSysctl: HcExecResult;
  leastPrivilege: HcExecResult;
  binariesLaunchers: HcExecResult;
  shellNetwork: HcExecResult;
  operatorAuth: HcExecResult;
}

function createConnectedFixture(node = 'public-node-1'): MockFixture {
  return {
    machineLs: ok(
      JSON.stringify({
        machines: [
          {
            id: 'secret-machine-id-9988',
            name: node,
            host: '203.0.113.42',
            target: 'ssh -i /home/alice/.ssh/id_ed25519 -p 2222 alice@203.0.113.42',
            logout_linger_user: 'alice-linger',
            state: 'connected',
            keeps_running_after_logout: true,
            version: '0.1.23',
          },
        ],
      }),
    ),
    rtt: ok('', 25),
    hcInternal: ok(
      [
        'UID=1001',
        'HOME_DIR=/home/alice',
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
        'HOME_DIR=/home/alice',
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
        'SHELL_BIN=/home/alice/.local/bin/zsh',
        'LAUNCHER_agy-coord=ok',
        'LAUNCHER_agy-build=ok',
        'LAUNCHER_agy-qa=ok',
        'LAUNCHER_PROBE_RC=0',
      ].join('\n'),
    ),
    shellNetwork: ok(
      [
        'HOME_DIR=/home/alice',
        'SHELL_BIN=/home/alice/.local/bin/zsh',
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
        '  ✓ Logged in to github.com account dev-bot (github_pat_11FAKELEAKTOKEN1234567890)',
        `  - Context: ${SENSITIVE_BLOB}`,
        'GH_STATUS_END',
        'HARNESS_AUTH_agy=authenticated',
        'HARNESSES=agy',
      ].join('\n'),
    ),
  };
}

function createMockHc(fixture: MockFixture): HcRunner {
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
      throw new Error(`Unexpected execOnNode args: ${JSON.stringify(args)}`);
    }),
  };
}

describe('runNodeChecks privacy sanitization across all 7 checks', () => {
  it('never leaks SSH/IP/key-path/home/token values on healthy run with sensitive metadata, SHELL_BIN, and gh status', async () => {
    const fixture = createConnectedFixture('public-node-1');
    const report = await runNodeChecks('public-node-1', createMockHc(fixture));

    expect(report.overallStatus).toBe('pass');
    expect(report.checks).toHaveLength(7);
    assertNoSensitiveLeak(report);

    const bins = findCheck(report, 'binaries-launchers');
    expect(bins.summary).toContain('~/.local/bin/zsh');
    expect(bins.value).toMatchObject({ shell: '~/.local/bin/zsh' });

    const shellNet = findCheck(report, 'shell-network');
    expect(shellNet.value).toMatchObject({ shell: '~/.local/bin/zsh' });

    const auth = findCheck(report, 'operator-auth');
    expect(auth.reasonCode).toBe(CHECK_REASON_CODES.GH_FINE_GRAINED);
  });

  it('normalizes SHELL_BIN in shell-network even when HOME_DIR is absent from probe stdout', async () => {
    const fixture = createConnectedFixture('public-node-1');
    fixture.shellNetwork = ok(
      [
        'SHELL_BIN=/home/alice/.local/bin/zsh',
        'SHELL_INTERACTIVE=fail',
        'SHELL_RC=124',
        'DNS=ok',
        'HTTPS=ok',
        'NODE_VERSION=v26.1.0',
        'PNPM_VERSION=12.21.0',
        'HC_VERSION=hc 0.1.23',
      ].join('\n'),
    );

    const report = await runNodeChecks('public-node-1', createMockHc(fixture));
    assertNoSensitiveLeak(report);

    const shellNet = findCheck(report, 'shell-network');
    expect(shellNet.status).toBe('fail');
    expect(shellNet.summary).toContain('~/.local/bin/zsh');
    expect(shellNet.value).toMatchObject({ shell: '~/.local/bin/zsh' });
  });

  it('drops raw hc error messages across all 6 remote checks and sanitizes hc error kind', async () => {
    const hcErrorPayload = ok(
      JSON.stringify({
        error: {
          kind: 'ssh_failed',
          message: SENSITIVE_BLOB,
        },
      }),
    );
    const poisonedKindPayload = ok(
      JSON.stringify({
        error: {
          kind: 'ssh -i /home/alice/.ssh/id_ed25519 alice@203.0.113.42',
          message: SENSITIVE_BLOB,
        },
      }),
    );

    const fixture = createConnectedFixture('public-node-1');
    fixture.rtt = hcErrorPayload;
    fixture.hcInternal = hcErrorPayload;
    fixture.sandboxSysctl = poisonedKindPayload;
    fixture.leastPrivilege = hcErrorPayload;
    fixture.binariesLaunchers = hcErrorPayload;
    fixture.shellNetwork = hcErrorPayload;
    fixture.operatorAuth = hcErrorPayload;

    const report = await runNodeChecks('public-node-1', createMockHc(fixture));
    assertNoSensitiveLeak(report);

    expect(findCheck(report, 'hc-internal').summary).toContain('ssh_failed');
    expect(findCheck(report, 'sandbox-sysctl').summary).toContain('unknown_error');
    expect(findCheck(report, 'operator-auth').status).toBe('info');
    for (const check of report.checks.slice(1)) {
      expect(check.details).toBeUndefined();
    }
  });

  it('drops raw stderr and stdout on non-zero exit, timeout, and abort across all 6 remote checks', async () => {
    const stderrFail: HcExecResult = {
      stdout: SENSITIVE_BLOB,
      stderr: SENSITIVE_BLOB,
      exitCode: 255,
      durationMs: 30,
    };
    const timeoutFail: HcExecResult = {
      stdout: SENSITIVE_BLOB,
      stderr: SENSITIVE_BLOB,
      exitCode: 124,
      durationMs: 8000,
      timedOut: true,
    };
    const abortedRes: HcExecResult = {
      stdout: SENSITIVE_BLOB,
      stderr: SENSITIVE_BLOB,
      exitCode: 0,
      durationMs: 15,
      aborted: true,
    };

    expect(hasExecFailed(abortedRes)).toBe(true);

    const fixture = createConnectedFixture('public-node-1');
    fixture.rtt = ok('', 10);
    fixture.hcInternal = stderrFail;
    fixture.sandboxSysctl = timeoutFail;
    fixture.leastPrivilege = abortedRes;
    fixture.binariesLaunchers = stderrFail;
    fixture.shellNetwork = stderrFail;
    fixture.operatorAuth = stderrFail;

    const report = await runNodeChecks('public-node-1', createMockHc(fixture));
    assertNoSensitiveLeak(report);

    expect(findCheck(report, 'least-privilege').status).toBe('fail');
    expect(findCheck(report, 'least-privilege').reasonCode).toBe(CHECK_REASON_CODES.PROBE_TIMEOUT);
    expect(findCheck(report, 'sandbox-sysctl').reasonCode).toBe(CHECK_REASON_CODES.PROBE_TIMEOUT);
    expect(findCheck(report, 'hc-internal').reasonCode).toBe(CHECK_REASON_CODES.PROBE_FAILED);
    expect(findCheck(report, 'operator-auth').status).toBe('info');
  });

  it('sanitizes transport errors, machine.state, machine.version, and invalid JSON parse failures', async () => {
    const poisonedStateFixture = createConnectedFixture('public-node-1');
    poisonedStateFixture.machineLs = ok(
      JSON.stringify({
        machines: [
          {
            id: 'secret-machine-id-9988',
            name: 'public-node-1',
            host: '203.0.113.42',
            target: 'ssh -i /home/alice/.ssh/id_ed25519 -p 2222 alice@203.0.113.42',
            state: 'ssh -i /home/alice/.ssh/id_ed25519 alice@203.0.113.42',
            keeps_running_after_logout: true,
          },
        ],
      }),
    );

    const stateReport = await runNodeChecks('public-node-1', createMockHc(poisonedStateFixture));
    assertNoSensitiveLeak(stateReport);
    const stateCheck = findCheck(stateReport, 'transport');
    expect(stateCheck.status).toBe('fail');
    expect(stateCheck.summary).toContain('state: unknown');
    expect(stateCheck.value).toMatchObject({ state: 'unknown' });

    const poisonedVersionFixture = createConnectedFixture('public-node-1');
    poisonedVersionFixture.machineLs = ok(
      JSON.stringify({
        machines: [
          {
            id: 'secret-machine-id-9988',
            name: 'public-node-1',
            state: 'connected',
            keeps_running_after_logout: true,
            version: '203.0.113.42',
          },
        ],
      }),
    );
    const versionReport = await runNodeChecks(
      'public-node-1',
      createMockHc(poisonedVersionFixture),
    );
    assertNoSensitiveLeak(versionReport);
    const versionCheck = findCheck(versionReport, 'transport');
    expect(versionCheck.status).toBe('pass');
    expect(versionCheck.details).toBeUndefined();

    const badJsonFixture = createConnectedFixture('public-node-1');
    badJsonFixture.machineLs = ok(`not-json ${SENSITIVE_BLOB}`);
    const badJsonReport = await runNodeChecks('public-node-1', createMockHc(badJsonFixture));
    assertNoSensitiveLeak(badJsonReport);
    expect(findCheck(badJsonReport, 'transport').reasonCode).toBe(CHECK_REASON_CODES.PARSE_ERROR);

    const lsErrorFixture = createConnectedFixture('public-node-1');
    lsErrorFixture.machineLs = {
      stdout: '',
      stderr: SENSITIVE_BLOB,
      exitCode: 1,
      durationMs: 12,
    };
    const lsErrorReport = await runNodeChecks('public-node-1', createMockHc(lsErrorFixture));
    assertNoSensitiveLeak(lsErrorReport);
    expect(findCheck(lsErrorReport, 'transport').status).toBe('fail');
  });
});

describe('redactSecrets scrubbing', () => {
  it('scrubs tokens, SSH commands, IPv4/IPv6 addresses, user@host, key paths, and /home/<user> prefixes', () => {
    const samples = [
      'github_pat_11FAKELEAKTOKEN1234567890',
      'gho_FAKEOAUTHTOKEN1234567890',
      'ghp_FAKEPATTOKEN1234567890',
      'ghu_FAKEUSERTOKEN1234567890',
      'ghs_FAKESERVERTOKEN1234567890',
      'ghr_FAKEREFRESHTOKEN1234567890',
      'Bearer fake.jwt.secret.token',
      'ssh -i /home/alice/.ssh/id_ed25519 -p 2222 alice@203.0.113.42',
      '203.0.113.42',
      '2001:db8::42',
      'alice@203.0.113.42',
      '~/.ssh/id_ed25519',
      '/home/alice/.ssh/id_ed25519',
      '/home/alice/.local/bin/zsh',
    ];

    const input = samples.join(' | ');
    const scrubbed = redactSecrets(input);

    for (const secret of samples) {
      expect(scrubbed).not.toContain(secret);
    }
    expect(scrubbed).not.toContain('/home/alice');
    expect(scrubbed).toContain('[REDACTED_TOKEN]');
    expect(scrubbed).toContain('[REDACTED_SSH]');
    expect(scrubbed).toContain('[REDACTED_IP]');
    expect(scrubbed).toContain('[REDACTED_HOST]');
    expect(scrubbed).toContain('[REDACTED_KEY_PATH]');
    expect(scrubbed).toContain('~/.local/bin/zsh');
  });
});

import { describe, expect, it, vi } from 'vitest';

import type { HcExecResult, HcRunner } from '../src/hc/runner.js';
import type { CheckResult, NodeCheckReport } from '../src/node/check-types.js';
import { computeOverallStatus, runNodeChecks } from '../src/node/checks.js';
import {
  exitCodeForReport,
  formatNodeCheckJson,
  formatNodeCheckTable,
} from '../src/node/format.js';

interface MockNodeFixture {
  machineLs?: HcExecResult;
  rtt?: HcExecResult;
  hcInternal?: HcExecResult;
  sandboxSysctl?: HcExecResult;
  leastPrivilege?: HcExecResult;
  binariesLaunchers?: HcExecResult;
  shellNetwork?: HcExecResult;
  operatorAuth?: HcExecResult;
  telemetryCollector?: HcExecResult;
}

function ok(stdout: string, durationMs = 25): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

function createUbuntuVmFixture(node = 'vm-node-1'): Required<MockNodeFixture> {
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
    rtt: ok('', 40),
    hcInternal: ok(
      [
        'UID=1001',
        'XDG_RUNTIME_DIR=/run/user/1001',
        'RUN_USER_SOCK=yes',
        'FALLBACK_SOCK=no',
        'HC_LS=ok',
      ].join('\n'),
    ),
    sandboxSysctl: ok(['STATE=present', 'VALUE=1'].join('\n')),
    leastPrivilege: ok(['UID=1001', 'SUDO=absent', 'GROUPS=kraal users'].join('\n')),
    binariesLaunchers: ok(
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
        'HARNESSES=agy',
      ].join('\n'),
    ),
    telemetryCollector: ok(['TELEMETRY_CLAUDE=configured', 'TELEMETRY_AGY=absent'].join('\n')),
  };
}

function createNativeLinuxFixture(node = 'native-host-1'): Required<MockNodeFixture> {
  return {
    ...createUbuntuVmFixture(node),
    hcInternal: ok(
      [
        'UID=1042',
        'XDG_RUNTIME_DIR=/run/user/1042',
        'RUN_USER_SOCK=yes',
        'FALLBACK_SOCK=no',
        'HC_LS=ok',
      ].join('\n'),
    ),
    sandboxSysctl: ok('STATE=absent\n'),
    leastPrivilege: ok(['UID=1042', 'SUDO=denied', 'GROUPS=agent users'].join('\n')),
    binariesLaunchers: ok(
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
        'BIN_agy=ok',
        'BIN_claude=ok',
        'BIN_codex=missing',
        'SHELL_BIN=/usr/bin/zsh',
        'LAUNCHER_agy-coord=ok',
        'LAUNCHER_agy-build=ok',
        'LAUNCHER_agy-qa=ok',
        'LAUNCHER_PROBE_RC=0',
      ].join('\n'),
    ),
    shellNetwork: ok(
      [
        'SHELL_BIN=/usr/bin/zsh',
        'SHELL_INTERACTIVE=ok',
        'SHELL_RC=0',
        'DNS=ok',
        'HTTPS=ok',
        'NODE_VERSION=v26.2.0',
        'PNPM_VERSION=12.21.0',
        'HC_VERSION=hc 0.1.23',
      ].join('\n'),
    ),
  };
}

function createMockHc(fixture: Required<MockNodeFixture>): HcRunner {
  return {
    machineLs: vi.fn(async () => fixture.machineLs),
    execOnNode: vi.fn(async (_node: string, args: readonly string[]) => {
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
    throw new Error(`Check "${id}" not found in report`);
  }
  return found;
}

describe('runNodeChecks — host profiles', () => {
  it('passes all checks for a healthy Ubuntu/Incus VM profile with non-1000 UID', async () => {
    const hc = createMockHc(createUbuntuVmFixture('vm-node-1'));
    const report = await runNodeChecks('vm-node-1', hc, {
      now: () => new Date('2026-12-25T12:00:00.000Z'),
    });

    expect(report.node).toBe('vm-node-1');
    expect(report.checkedAt).toBe('2026-12-25T12:00:00.000Z');
    expect(report.overallStatus).toBe('pass');
    expect(exitCodeForReport(report)).toBe(0);
    expect(report.checks).toHaveLength(8);

    expect(findCheck(report, 'transport').status).toBe('pass');
    expect(findCheck(report, 'hc-internal').status).toBe('pass');
    expect(findCheck(report, 'hc-internal').summary).toContain('/run/user/1001');
    expect(findCheck(report, 'sandbox-sysctl').status).toBe('pass');
    expect(findCheck(report, 'least-privilege').status).toBe('pass');
    expect(findCheck(report, 'least-privilege').summary).toContain('UID 1001');
    expect(findCheck(report, 'binaries-launchers').status).toBe('pass');
    expect(findCheck(report, 'shell-network').status).toBe('pass');
    expect(findCheck(report, 'operator-auth').status).toBe('info');
    expect(findCheck(report, 'telemetry-collector').status).toBe('pass');
  });

  it('passes a native Linux host profile (no AppArmor sysctl -> info, zsh login shell)', async () => {
    const hc = createMockHc(createNativeLinuxFixture('native-host-1'));
    const report = await runNodeChecks('native-host-1', hc);

    expect(report.overallStatus).toBe('pass');
    expect(exitCodeForReport(report)).toBe(0);

    const sysctl = findCheck(report, 'sandbox-sysctl');
    expect(sysctl.status).toBe('info');
    expect(sysctl.summary).toContain('not present');

    const bins = findCheck(report, 'binaries-launchers');
    expect(bins.status).toBe('pass');
    expect(bins.summary).toContain('/usr/bin/zsh');
  });
});

describe('runNodeChecks — individual check paths', () => {
  it('short-circuits remote checks when transport fails (node disconnected)', async () => {
    const fixture = createUbuntuVmFixture('vm-node-1');
    fixture.machineLs = ok(
      JSON.stringify({
        machines: [{ name: 'vm-node-1', state: 'disconnected', keeps_running_after_logout: true }],
      }),
    );
    const hc = createMockHc(fixture);

    const report = await runNodeChecks('vm-node-1', hc);

    expect(report.overallStatus).toBe('fail');
    expect(exitCodeForReport(report)).toBe(1);
    expect(findCheck(report, 'transport').status).toBe('fail');
    expect(hc.execOnNode).not.toHaveBeenCalled();
    expect(report.checks.slice(1).every((c) => c.status === 'info')).toBe(true);
  });

  it('warns on transport when keeps_running_after_logout is false and still runs remote checks', async () => {
    const fixture = createUbuntuVmFixture('vm-node-1');
    fixture.machineLs = ok(
      JSON.stringify({
        machines: [{ name: 'vm-node-1', state: 'connected', keeps_running_after_logout: false }],
      }),
    );
    const hc = createMockHc(fixture);

    const report = await runNodeChecks('vm-node-1', hc);

    expect(findCheck(report, 'transport').status).toBe('warn');
    expect(report.overallStatus).toBe('warn');
    expect(exitCodeForReport(report)).toBe(0);
    expect(hc.execOnNode).toHaveBeenCalled();
  });

  it('warns on hc-internal when hc ls only works via fallback ~/.local/state socket', async () => {
    const fixture = createUbuntuVmFixture('vm-node-1');
    fixture.hcInternal = ok(
      ['UID=1002', 'RUN_USER_SOCK=no', 'FALLBACK_SOCK=yes', 'HC_LS=ok'].join('\n'),
    );
    const hc = createMockHc(fixture);

    const report = await runNodeChecks('vm-node-1', hc);

    const check = findCheck(report, 'hc-internal');
    expect(check.status).toBe('warn');
    expect(check.summary).toContain('~/.local/state');
    expect(check.summary).toContain('/run/user/1002');
  });

  it('fails hc-internal when hc exec returns exit 0 with spawn_failed JSON error', async () => {
    const fixture = createUbuntuVmFixture('vm-node-1');
    fixture.hcInternal = ok('{"error":{"kind":"spawn_failed","message":"failed to spawn sh"}}\n');
    const hc = createMockHc(fixture);

    const report = await runNodeChecks('vm-node-1', hc);

    const check = findCheck(report, 'hc-internal');
    expect(check.status).toBe('fail');
    expect(check.summary).toContain('spawn_failed');
  });

  it('fails sandbox-sysctl when apparmor_restrict_unprivileged_userns is 0', async () => {
    const fixture = createUbuntuVmFixture('vm-node-1');
    fixture.sandboxSysctl = ok(['STATE=present', 'VALUE=0'].join('\n'));
    const hc = createMockHc(fixture);

    const report = await runNodeChecks('vm-node-1', hc);

    const check = findCheck(report, 'sandbox-sysctl');
    expect(check.status).toBe('fail');
    expect(check.summary).toContain('0');
  });

  it('fails least-privilege when sudo -n true succeeds or user is in wheel/sudo/docker', async () => {
    const fixture = createNativeLinuxFixture('native-host-1');
    fixture.leastPrivilege = ok(
      ['UID=1042', 'SUDO=allowed', 'GROUPS=agent wheel docker'].join('\n'),
    );
    const hc = createMockHc(fixture);

    const report = await runNodeChecks('native-host-1', hc);

    const check = findCheck(report, 'least-privilege');
    expect(check.status).toBe('fail');
    expect(check.details?.join('\n')).toContain('wheel');
    expect(check.details?.join('\n')).toContain('docker');
    expect(check.details?.join('\n')).toContain('Passwordless sudo');
  });

  it('fails least-privilege when agent user is root (UID 0) even with sudo absent and non-privileged groups', async () => {
    const fixture = createUbuntuVmFixture('vm-node-1');
    fixture.leastPrivilege = ok(['UID=0', 'SUDO=absent', 'GROUPS=root'].join('\n'));
    const hc = createMockHc(fixture);

    const report = await runNodeChecks('vm-node-1', hc);

    const check = findCheck(report, 'least-privilege');
    expect(check.status).toBe('fail');
    expect(check.summary).toContain('elevated privileges');
    expect(check.details?.join('\n')).toContain('Agent user is root (UID 0).');
  });

  it.each(['incus-admin', 'lxd'] as const)(
    'fails least-privilege when user belongs to root-equivalent group %s',
    async (group) => {
      const fixture = createNativeLinuxFixture('native-host-1');
      fixture.leastPrivilege = ok(['UID=1042', 'SUDO=denied', `GROUPS=agent ${group}`].join('\n'));
      const hc = createMockHc(fixture);

      const report = await runNodeChecks('native-host-1', hc);

      const check = findCheck(report, 'least-privilege');
      expect(check.status).toBe('fail');
      expect(check.summary).toContain('elevated privileges');
      expect(check.details?.join('\n')).toContain(group);
    },
  );

  it.each([
    { label: 'empty stdout', stdout: '' },
    { label: 'missing UID', stdout: ['SUDO=absent', 'GROUPS=kraal users'].join('\n') },
    {
      label: 'non-numeric UID',
      stdout: ['UID=notanumber', 'SUDO=absent', 'GROUPS=kraal users'].join('\n'),
    },
    { label: 'missing SUDO', stdout: ['UID=1001', 'GROUPS=kraal users'].join('\n') },
    { label: 'unknown SUDO', stdout: ['UID=1001', 'SUDO=maybe', 'GROUPS=kraal users'].join('\n') },
    { label: 'missing GROUPS', stdout: ['UID=1001', 'SUDO=absent'].join('\n') },
    { label: 'empty GROUPS', stdout: ['UID=1001', 'SUDO=absent', 'GROUPS='].join('\n') },
  ])(
    'fails closed on least-privilege when probe output is malformed ($label)',
    async ({ stdout }) => {
      const fixture = createUbuntuVmFixture('vm-node-1');
      fixture.leastPrivilege = ok(stdout);
      const hc = createMockHc(fixture);

      const report = await runNodeChecks('vm-node-1', hc);

      const check = findCheck(report, 'least-privilege');
      expect(check.status).toBe('fail');
      expect(check.summary).toContain('Incomplete privilege probe output');
    },
  );

  it('fails binaries-launchers when required binaries are missing and warns when launchers are missing', async () => {
    const missingRequiredFixture = createUbuntuVmFixture('vm-node-1');
    missingRequiredFixture.binariesLaunchers = ok(
      [
        'BIN_hc=ok',
        'BIN_git=ok',
        'BIN_node=missing',
        'BIN_pnpm=missing',
        'SHELL_BIN=/bin/bash',
        'LAUNCHER_PROBE_RC=0',
      ].join('\n'),
    );
    const failReport = await runNodeChecks('vm-node-1', createMockHc(missingRequiredFixture));
    expect(findCheck(failReport, 'binaries-launchers').status).toBe('fail');
    expect(findCheck(failReport, 'binaries-launchers').summary).toContain('node, pnpm');

    const missingLauncherFixture = createUbuntuVmFixture('vm-node-1');
    missingLauncherFixture.binariesLaunchers = ok(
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
        'LAUNCHER_agy-coord=ok',
        'LAUNCHER_agy-build=missing',
        'LAUNCHER_agy-qa=ok',
        'LAUNCHER_PROBE_RC=0',
      ].join('\n'),
    );
    const warnReport = await runNodeChecks('vm-node-1', createMockHc(missingLauncherFixture));
    expect(findCheck(warnReport, 'binaries-launchers').status).toBe('warn');
    expect(findCheck(warnReport, 'binaries-launchers').summary).toContain('agy-build');
  });

  it('warns on high hc latency and outdated Node version, fails on DNS/HTTPS or blocking shell', async () => {
    const warnFixture = createUbuntuVmFixture('vm-node-1');
    warnFixture.rtt = ok('', 2500);
    warnFixture.shellNetwork = ok(
      [
        'SHELL_BIN=/bin/bash',
        'SHELL_INTERACTIVE=ok',
        'SHELL_RC=0',
        'DNS=ok',
        'HTTPS=ok',
        'NODE_VERSION=v22.14.0',
        'PNPM_VERSION=12.21.0',
        'HC_VERSION=hc 0.1.23',
      ].join('\n'),
    );
    const warnReport = await runNodeChecks('vm-node-1', createMockHc(warnFixture));
    const warnCheck = findCheck(warnReport, 'shell-network');
    expect(warnCheck.status).toBe('warn');
    expect(warnCheck.summary).toContain('High hc latency');
    expect(warnCheck.summary).toContain('v22.14.0');

    const failFixture = createUbuntuVmFixture('vm-node-1');
    failFixture.shellNetwork = ok(
      [
        'SHELL_BIN=/usr/bin/zsh',
        'SHELL_RC=124',
        'DNS=fail',
        'HTTPS=fail',
        'NODE_VERSION=v26.1.0',
        'PNPM_VERSION=12.21.0',
        'HC_VERSION=hc 0.1.23',
      ].join('\n'),
    );
    const failReport = await runNodeChecks('vm-node-1', createMockHc(failFixture));
    const failCheck = findCheck(failReport, 'shell-network');
    expect(failCheck.status).toBe('fail');
    expect(failCheck.summary).toContain('timed out');
    expect(failCheck.summary).toContain('DNS');
    expect(failCheck.summary).toContain('HTTPS');
  });

  it('keeps operator-auth strictly informational (never fail) and redacts any token strings', async () => {
    const oauthFixture = createUbuntuVmFixture('vm-node-1');
    oauthFixture.operatorAuth = ok(
      [
        'GH_PRESENT=yes',
        'GH_RC=0',
        'GH_STATUS_BEGIN',
        'github.com',
        '  ✓ Logged in to github.com account dev-user (oauth)',
        '  - Token: ghp_1234567890abcdefSECRET',
        '  - Token scopes: "repo", "workflow"',
        'GH_STATUS_END',
        'HARNESSES=agy',
      ].join('\n'),
    );
    const oauthReport = await runNodeChecks('vm-node-1', createMockHc(oauthFixture));
    const oauthCheck = findCheck(oauthReport, 'operator-auth');
    expect(oauthCheck.status).toBe('info');
    expect(oauthCheck.summary).toContain('broad OAuth');
    expect(JSON.stringify(oauthCheck)).not.toContain('ghp_1234567890abcdefSECRET');

    const errorFixture = createUbuntuVmFixture('vm-node-1');
    errorFixture.operatorAuth = { stdout: '', stderr: 'probe boom', exitCode: 1, durationMs: 10 };
    const errorReport = await runNodeChecks('vm-node-1', createMockHc(errorFixture));
    expect(findCheck(errorReport, 'operator-auth').status).toBe('info');
    expect(errorReport.overallStatus).toBe('pass');
  });
});

describe('formatting and overall status', () => {
  it('computes overall status and exit codes accurately', () => {
    expect(
      computeOverallStatus([
        { id: 'a', name: 'A', status: 'pass', summary: 'ok', durationMs: 1 },
        { id: 'b', name: 'B', status: 'info', summary: 'note', durationMs: 1 },
      ]),
    ).toBe('pass');

    expect(
      computeOverallStatus([
        { id: 'a', name: 'A', status: 'pass', summary: 'ok', durationMs: 1 },
        { id: 'b', name: 'B', status: 'warn', summary: 'slow', durationMs: 1 },
      ]),
    ).toBe('warn');

    expect(
      computeOverallStatus([
        { id: 'a', name: 'A', status: 'warn', summary: 'slow', durationMs: 1 },
        { id: 'b', name: 'B', status: 'fail', summary: 'bad', durationMs: 1 },
      ]),
    ).toBe('fail');
  });

  it('formats human table and valid JSON matching NodeCheckReport schema', async () => {
    const hc = createMockHc(createUbuntuVmFixture('vm-node-1'));
    const report = await runNodeChecks('vm-node-1', hc, {
      now: () => new Date('2026-12-25T12:00:00.000Z'),
    });

    const table = formatNodeCheckTable(report);
    expect(table).toContain('Node check: vm-node-1');
    expect(table).toContain('STATUS');
    expect(table).toContain('PASS');
    expect(table).toContain('INFO');
    expect(table).toContain('Overall: PASS');

    const jsonText = formatNodeCheckJson(report);
    const parsed = JSON.parse(jsonText) as NodeCheckReport;
    expect(parsed).toEqual(report);
  });
});

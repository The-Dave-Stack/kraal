import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CheckResult, NodeCheckReport } from '../src/node/check-types.js';

interface PackageJson {
  name: string;
  version: string;
  bin: Record<string, string>;
  scripts: Record<string, string>;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as PackageJson;
const readme = readFileSync(resolve(repoRoot, 'README.md'), 'utf8');

const EXPECTED_CHECK_IDS = [
  'transport',
  'hc-internal',
  'sandbox-sysctl',
  'least-privilege',
  'binaries-launchers',
  'shell-network',
  'operator-auth',
  'telemetry-collector',
] as const;

const VALID_OVERALL_STATUSES = new Set(['pass', 'warn', 'fail']);
const VALID_CHECK_STATUSES = new Set(['pass', 'warn', 'fail', 'info']);

const FAKE_HC_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');

const args = process.argv.slice(2);
const scenario = process.env.FAKE_HC_SCENARIO || 'healthy-vm';
const logPath = process.env.FAKE_HC_LOG;

if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify(args) + '\\n', 'utf8');
}

if (args[0] === 'machine' && args[1] === 'ls' && args[2] === '--json') {
  if (scenario === 'missing-node') {
    process.stdout.write(JSON.stringify({ machines: [] }) + '\\n');
    process.exit(0);
  }
  if (scenario === 'disconnected-node') {
    process.stdout.write(
      JSON.stringify({
        machines: [
          {
            name: 'test-node-1',
            state: 'disconnected',
            keeps_running_after_logout: true,
            version: '0.1.23',
          },
        ],
      }) + '\\n',
    );
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify({
      machines: [
        {
          name: 'test-node-1',
          state: 'connected',
          keeps_running_after_logout: true,
          version: '0.1.23',
        },
      ],
    }) + '\\n',
  );
  process.exit(0);
}

if (args[0] === 'exec') {
  const sepIdx = args.indexOf('--');
  const remoteArgs = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];

  if (remoteArgs.length === 1 && remoteArgs[0] === 'true') {
    process.exit(0);
  }

  const script = remoteArgs[0] === 'sh' && remoteArgs[1] === '-c' ? remoteArgs[2] || '' : '';

  if (script.includes('RUN_USER_SOCK=')) {
    process.stdout.write(
      ['UID=1000', 'XDG_RUNTIME_DIR=/run/user/1000', 'RUN_USER_SOCK=yes', 'FALLBACK_SOCK=no', 'HC_LS=ok'].join('\\n') + '\\n',
    );
    process.exit(0);
  }

  if (script.includes('apparmor_restrict_unprivileged_userns')) {
    if (scenario === 'native-linux') {
      process.stdout.write('STATE=absent\\n');
    } else {
      process.stdout.write('STATE=present\\nVALUE=1\\n');
    }
    process.exit(0);
  }

  if (script.includes('sudo -n true')) {
    const groups = scenario === 'native-linux' ? 'dev users' : 'kraal users';
    process.stdout.write('UID=1000\\nSUDO=denied\\nGROUPS=' + groups + '\\n');
    process.exit(0);
  }

  if (script.includes('LAUNCHER_PROBE_RC=')) {
    const shellBin = scenario === 'native-linux' ? '/usr/bin/zsh' : '/bin/bash';
    process.stdout.write(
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
        'SHELL_BIN=' + shellBin,
        'LAUNCHER_agy-coord=ok',
        'LAUNCHER_agy-build=ok',
        'LAUNCHER_agy-qa=ok',
        'LAUNCHER_PROBE_RC=0',
      ].join('\\n') + '\\n',
    );
    process.exit(0);
  }

  if (script.includes('SHELL_INTERACTIVE=ok')) {
    const shellBin = scenario === 'native-linux' ? '/usr/bin/zsh' : '/bin/bash';
    process.stdout.write(
      [
        'SHELL_BIN=' + shellBin,
        'SHELL_INTERACTIVE=ok',
        'SHELL_RC=0',
        'DNS=ok',
        'HTTPS=ok',
        'NODE_VERSION=v26.15.1',
        'PNPM_VERSION=12.21.0',
        'HC_VERSION=hc 0.1.23',
      ].join('\\n') + '\\n',
    );
    process.exit(0);
  }

  if (script.includes('GH_STATUS_BEGIN')) {
    process.stdout.write(
      [
        'GH_PRESENT=yes',
        'GH_RC=0',
        'GH_STATUS_BEGIN',
        'github.com',
        '  ✓ Logged in to github.com account test-operator (fine-grained)',
        'GH_STATUS_END',
        'HARNESSES=agy',
      ].join('\\n') + '\\n',
    );
    process.exit(0);
  }

  if (script.includes('TELEMETRY_%s')) {
    process.stdout.write('TELEMETRY_CLAUDE=configured\\nTELEMETRY_AGY=absent\\n');
    process.exit(0);
  }

  process.stderr.write('unexpected fake hc exec script: ' + remoteArgs.join(' ') + '\\n');
  process.exit(2);
}

process.stderr.write('unexpected fake hc args: ' + args.join(' ') + '\\n');
process.exit(2);
`;

function assertValidNodeCheckReport(report: NodeCheckReport, expectedNode: string): void {
  expect(report.node).toBe(expectedNode);
  expect(VALID_OVERALL_STATUSES.has(report.overallStatus)).toBe(true);
  expect(typeof report.checkedAt).toBe('string');
  expect(Number.isNaN(Date.parse(report.checkedAt))).toBe(false);
  expect(typeof report.durationMs).toBe('number');
  expect(report.durationMs).toBeGreaterThanOrEqual(0);
  expect(Array.isArray(report.checks)).toBe(true);
  expect(report.checks).toHaveLength(8);
  expect(report.checks.map((c: CheckResult) => c.id)).toEqual([...EXPECTED_CHECK_IDS]);

  for (const check of report.checks) {
    expect(typeof check.id).toBe('string');
    expect(check.id.length).toBeGreaterThan(0);
    expect(typeof check.name).toBe('string');
    expect(check.name.length).toBeGreaterThan(0);
    expect(VALID_CHECK_STATUSES.has(check.status)).toBe(true);
    expect(typeof check.summary).toBe('string');
    expect(check.summary.length).toBeGreaterThan(0);
    expect(typeof check.durationMs).toBe('number');
    expect(check.durationMs).toBeGreaterThanOrEqual(0);
  }
}

function newestMtimeMs(targetPath: string): number {
  const stat = statSync(targetPath);
  if (!stat.isDirectory()) {
    return stat.mtimeMs;
  }

  let newest = stat.mtimeMs;
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const childMtime = newestMtimeMs(join(targetPath, entry.name));
    if (childMtime > newest) {
      newest = childMtime;
    }
  }
  return newest;
}

function isDistMissingOrStale(entryPath: string): boolean {
  if (!existsSync(entryPath)) {
    return true;
  }

  const distMtime = statSync(entryPath).mtimeMs;
  const latestSrcMtime = Math.max(
    newestMtimeMs(resolve(repoRoot, 'src')),
    statSync(resolve(repoRoot, 'package.json')).mtimeMs,
  );
  return distMtime < latestSrcMtime;
}

describe('Wave 2 cross-lane seams (CLI binary, node check, and README contract)', () => {
  let fakeBinDir = '';
  let logSeq = 0;

  beforeAll(() => {
    const entryPath = resolve(repoRoot, pkg.bin['kraalctl'] ?? '');
    if (isDistMissingOrStale(entryPath)) {
      execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'pipe' });
    }

    fakeBinDir = mkdtempSync(join(tmpdir(), 'kraal-qa-w2-hc-'));
    const fakeHcPath = join(fakeBinDir, 'hc');
    writeFileSync(fakeHcPath, FAKE_HC_SCRIPT, 'utf8');
    chmodSync(fakeHcPath, 0o755);
  });

  afterAll(() => {
    if (fakeBinDir) {
      rmSync(fakeBinDir, { recursive: true, force: true });
    }
  });

  function runCompiledBin(
    binName: 'kraalctl' | 'krl',
    args: readonly string[],
    scenario: string,
  ): { status: number | null; stdout: string; stderr: string; hcCalls: string[][] } {
    const binRel = pkg.bin[binName];
    if (!binRel) {
      throw new Error(`Missing package.json bin entry for "${binName}"`);
    }
    const binPath = resolve(repoRoot, binRel);
    logSeq += 1;
    const logPath = join(fakeBinDir, `hc-calls-${logSeq}.jsonl`);

    try {
      const result = spawnSync(process.execPath, [binPath, ...args], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}`,
          FAKE_HC_SCENARIO: scenario,
          FAKE_HC_LOG: logPath,
        },
      });

      const hcCalls = existsSync(logPath)
        ? readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as string[])
        : [];

      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        hcCalls,
      };
    } finally {
      rmSync(logPath, { force: true });
    }
  }

  describe('compiled binary seam (kraalctl & krl + fake hc on PATH)', () => {
    it('resolves both kraalctl and krl package.json bin entries to the exact same executable file', () => {
      const kraalctlPath = resolve(repoRoot, pkg.bin['kraalctl'] ?? '');
      const krlPath = resolve(repoRoot, pkg.bin['krl'] ?? '');

      expect(kraalctlPath).toBe(krlPath);
      expect(existsSync(kraalctlPath)).toBe(true);
    });

    it.each(['kraalctl', 'krl'] as const)(
      'runs "%s node check test-node-1 --json" end-to-end and emits documented NodeCheckReport schema',
      (binName) => {
        const res = runCompiledBin(
          binName,
          ['node', 'check', 'test-node-1', '--json'],
          'healthy-vm',
        );

        expect(res.status).toBe(0);
        expect(res.stderr).toBe('');

        const report = JSON.parse(res.stdout) as NodeCheckReport;
        assertValidNodeCheckReport(report, 'test-node-1');
        expect(report.overallStatus).toBe('pass');

        // Confirm the real PATH fake hc binary handled machine ls and all remote exec probes
        expect(res.hcCalls.some((c) => c[0] === 'machine' && c[1] === 'ls')).toBe(true);
        const execCalls = res.hcCalls.filter((c) => c[0] === 'exec');
        expect(execCalls.length).toBeGreaterThanOrEqual(7);
      },
    );

    it.each(['kraalctl', 'krl'] as const)(
      'runs "%s node check test-node-1" in human table mode and renders all 7 checks plus overall summary',
      (binName) => {
        const res = runCompiledBin(binName, ['node', 'check', 'test-node-1'], 'healthy-vm');

        expect(res.status).toBe(0);
        expect(res.stderr).toBe('');
        expect(res.stdout).toContain('Node check: test-node-1');
        expect(res.stdout).toContain('Transport & persistence');
        expect(res.stdout).toContain('Internal hc reachability');
        expect(res.stdout).toContain('Sandbox userns sysctl');
        expect(res.stdout).toContain('Least-privilege agent user');
        expect(res.stdout).toContain('Binaries & interactive launchers');
        expect(res.stdout).toContain('Shell, network, latency & versions');
        expect(res.stdout).toContain('Operator auth readiness');
        expect(res.stdout).toContain('Agent telemetry collector');
        expect(res.stdout).toMatch(/Overall: PASS \(7 pass, 0 warn, 0 fail, 1 info\) in \d+ms/);
      },
    );

    it.each(['missing-node', 'disconnected-node'] as const)(
      'returns exit 1 and short-circuits remote hc exec calls on %s in both --json and human modes',
      (scenario) => {
        const jsonRes = runCompiledBin(
          'kraalctl',
          ['node', 'check', 'test-node-1', '--json'],
          scenario,
        );
        expect(jsonRes.status).toBe(1);
        expect(jsonRes.stderr).toBe('');
        expect(jsonRes.hcCalls).toEqual([['machine', 'ls', '--json']]);

        const report = JSON.parse(jsonRes.stdout) as NodeCheckReport;
        assertValidNodeCheckReport(report, 'test-node-1');
        expect(report.overallStatus).toBe('fail');
        expect(report.checks[0]?.status).toBe('fail');
        for (const skipped of report.checks.slice(1)) {
          expect(skipped.status).toBe('info');
          expect(skipped.summary).toContain('Skipped');
        }

        const tableRes = runCompiledBin('krl', ['node', 'check', 'test-node-1'], scenario);
        expect(tableRes.status).toBe(1);
        expect(tableRes.stderr).toBe('');
        expect(tableRes.hcCalls).toEqual([['machine', 'ls', '--json']]);
        expect(tableRes.stdout).toContain('FAIL');
        expect(tableRes.stdout).toMatch(/Overall: FAIL \(0 pass, 0 warn, 1 fail, 7 info\)/);
      },
    );

    it('handles native Linux host profile (no AppArmor sysctl, zsh shell, wheel absent) with exit 0 and sandbox-sysctl=info', () => {
      const res = runCompiledBin(
        'kraalctl',
        ['node', 'check', 'test-node-1', '--json'],
        'native-linux',
      );

      expect(res.status).toBe(0);
      expect(res.stderr).toBe('');

      const report = JSON.parse(res.stdout) as NodeCheckReport;
      assertValidNodeCheckReport(report, 'test-node-1');
      expect(report.overallStatus).toBe('pass');

      const sysctl = report.checks.find((c) => c.id === 'sandbox-sysctl');
      expect(sysctl?.status).toBe('info');

      const leastPriv = report.checks.find((c) => c.id === 'least-privilege');
      expect(leastPriv?.status).toBe('pass');

      const binaries = report.checks.find((c) => c.id === 'binaries-launchers');
      expect(binaries?.status).toBe('pass');
      expect(binaries?.summary).toContain('/usr/bin/zsh');
    });
  });

  describe('CLI <-> README docs contract seam', () => {
    it('ensures every pnpm script documented in README.md exists in package.json', () => {
      const pnpmBuiltins = new Set(['install', 'link', 'exec', 'add', 'remove', 'dlx', 'setup']);
      const scriptMatches = Array.from(readme.matchAll(/\bpnpm\s+([a-zA-Z0-9:_-]+)/g)).map(
        (m) => m[1]!,
      );
      const documentedScripts = [...new Set(scriptMatches.filter((s) => !pnpmBuiltins.has(s)))];

      // Prove the extraction actually found documented scripts before comparing
      expect(documentedScripts.length).toBeGreaterThan(0);
      expect(documentedScripts).toEqual(expect.arrayContaining(['build', 'test', 'check']));

      const definedScripts = Object.keys(pkg.scripts);
      expect(definedScripts.length).toBeGreaterThan(0);

      for (const scriptName of documentedScripts) {
        expect(pkg.scripts[scriptName], `Missing package.json script "${scriptName}"`).toBeTruthy();
      }
    });

    it('verifies compiled CLI help outputs expose the exact subcommands and --json flag documented in README.md', () => {
      // Prove README documents these commands before checking the binary
      expect(readme).toContain('kraalctl --help');
      expect(readme).toContain('krl --help');
      expect(readme).toContain('kraalctl node check <node>');
      expect(readme).toContain('kraalctl node check <node> --json');

      const rootHelp = runCompiledBin('kraalctl', ['--help'], 'healthy-vm');
      expect(rootHelp.status).toBe(0);
      expect(rootHelp.stdout).toContain('kraalctl');
      expect(rootHelp.stdout).toContain('krl');
      expect(rootHelp.stdout).toContain('node check <node> [--json]');
      expect(rootHelp.stdout).toContain('--version');

      const nodeHelp = runCompiledBin('krl', ['node', '--help'], 'healthy-vm');
      expect(nodeHelp.status).toBe(0);
      expect(nodeHelp.stdout).toContain('check <node> [--json]');

      const checkHelp = runCompiledBin('kraalctl', ['node', 'check', '--help'], 'healthy-vm');
      expect(checkHelp.status).toBe(0);
      expect(checkHelp.stdout).toContain('kraalctl node check <node> [--json]');
      expect(checkHelp.stdout).toContain('--json');
    });

    it('matches the NodeCheckReport JSON schema keys documented in README.md against real CLI output', () => {
      const jsonBlockMatch = /```json\n([\s\S]*?)\n```/.exec(readme);
      expect(jsonBlockMatch?.[1]).toBeTruthy();

      const documentedExample = JSON.parse(jsonBlockMatch![1]!) as Record<string, unknown>;
      const documentedTopKeys = Object.keys(documentedExample);
      expect(documentedTopKeys.length).toBeGreaterThan(0);

      const documentedChecks = documentedExample['checks'] as Array<Record<string, unknown>>;
      expect(Array.isArray(documentedChecks)).toBe(true);
      expect(documentedChecks.length).toBeGreaterThan(0);
      const documentedRequiredCheckKeys = Object.keys(documentedChecks[0]!).filter(
        (k) => k !== 'details',
      );
      expect(documentedRequiredCheckKeys.length).toBeGreaterThan(0);

      const res = runCompiledBin(
        'kraalctl',
        ['node', 'check', 'test-node-1', '--json'],
        'healthy-vm',
      );
      expect(res.status).toBe(0);
      const liveReport = JSON.parse(res.stdout) as Record<string, unknown>;
      const liveTopKeys = Object.keys(liveReport);

      for (const key of documentedTopKeys) {
        expect(liveTopKeys).toContain(key);
      }

      const liveChecks = liveReport['checks'] as Array<Record<string, unknown>>;
      expect(liveChecks).toHaveLength(8);
      for (const check of liveChecks) {
        const keys = Object.keys(check);
        for (const reqKey of documentedRequiredCheckKeys) {
          expect(keys).toContain(reqKey);
        }
      }
    });
  });
});

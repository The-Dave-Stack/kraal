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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CheckResult, NodeCheckReport } from '../src/node/check-types.js';
import type { NodesStatusError, NodesStatusReport } from '../src/node/status-types.js';

interface PackageJson {
  name: string;
  version: string;
  bin: Record<string, string>;
  exports: Record<string, { types: string; default: string }>;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as PackageJson;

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

async function waitForProcessExit(pid: number, timeoutMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
        return true;
      }
      return false;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

const FAKE_HC_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const scenario = process.env.FAKE_HC_SCENARIO || 'healthy-mixed';
const pidDir = process.env.FAKE_HC_PID_DIR || '';

if (args[0] === 'machine' && args[1] === 'ls' && args[2] === '--json') {
  if (scenario === 'hung-two-nodes') {
    process.stdout.write(
      JSON.stringify({
        machines: [
          {
            name: 'hung-node-1',
            state: 'connected',
            keeps_running_after_logout: true,
          },
          {
            name: 'hung-node-2',
            state: 'connected',
            keeps_running_after_logout: true,
          },
        ],
      }) + '\\n',
    );
    process.exit(0);
  }

  if (scenario === 'healthy-and-disconnected') {
    process.stdout.write(
      JSON.stringify({
        machines: [
          {
            id: 'secret-machine-id-1',
            name: 'seam-online-1',
            host: 'secret-host.internal',
            target: '198.51.100.42',
            ssh: 'ssh -i /home/operator/.ssh/id_ed25519 user@198.51.100.42',
            logout_linger_user: 'private-operator',
            state: 'connected',
            keeps_running_after_logout: true,
            version: '0.1.23',
          },
          {
            id: 'secret-machine-id-2',
            name: 'seam-offline-2',
            host: 'secret-offline.internal',
            target: '198.51.100.43',
            logout_linger_user: 'private-operator',
            state: 'disconnected',
            keeps_running_after_logout: false,
            version: '0.1.23',
          },
        ],
      }) + '\\n',
    );
    process.exit(0);
  }

  if (scenario === 'exit-zero-error-payload') {
    process.stdout.write(
      JSON.stringify({
        error: {
          kind: 'daemon_unavailable',
          message: 'herdr daemon socket unavailable at /run/user/1000/herdr.sock',
        },
      }) + '\\n',
    );
    process.exit(0);
  }

  if (scenario === 'hardening-disk' || scenario === 'hardening-libvirt') {
    process.stdout.write(
      JSON.stringify({
        machines: [
          {
            name: 'hardening-node-1',
            state: 'connected',
            keeps_running_after_logout: true,
            version: '0.1.23',
          },
        ],
      }) + '\\n',
    );
    process.exit(0);
  }

  // Default healthy single node (for exports interop)
  process.stdout.write(
    JSON.stringify({
      machines: [
        {
          name: 'seam-node-1',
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
  const machineIdx = args.indexOf('--on');
  const machineName = machineIdx >= 0 ? args[machineIdx + 1] || 'unknown' : 'unknown';
  const sepIdx = args.indexOf('--');
  const remoteArgs = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];

  if (scenario === 'hung-two-nodes') {
    process.on('SIGTERM', () => {
      // Intentionally ignore SIGTERM to test SIGKILL process-group teardown
    });
    if (pidDir) {
      fs.writeFileSync(path.join(pidDir, machineName + '.pid'), String(process.pid), 'utf8');
    }
    setInterval(() => {}, 1000);
    return;
  }

  if (remoteArgs.length === 1 && remoteArgs[0] === 'true') {
    process.exit(0);
  }

  const script = remoteArgs[0] === 'sh' && remoteArgs[1] === '-c' ? remoteArgs[2] || '' : '';

  if (scenario === 'hardening-disk' || scenario === 'hardening-libvirt') {
    if (script.includes('RUN_USER_SOCK=')) {
      process.stdout.write(
        [
          'UID=1000',
          'HOME_DIR=/home/alice',
          'XDG_RUNTIME_DIR=/run/user/1000',
          'RUN_USER_SOCK=yes',
          'FALLBACK_SOCK=no',
          'HC_LS=missing',
          'HC_INTERACTIVE_PATH=/home/alice/.local/bin/hc',
          'HC_INTERACTIVE_LS=ok',
          'HC_INTERACTIVE_RC=0',
        ].join('\\n') + '\\n',
      );
      process.exit(0);
    }

    if (script.includes('apparmor_restrict_unprivileged_userns')) {
      process.stdout.write('STATE=present\\nVALUE=1\\n');
      process.exit(0);
    }

    if (script.includes('sudo -n true')) {
      const dangerousGroup = scenario === 'hardening-disk' ? 'disk' : 'libvirt';
      process.stdout.write('UID=1000\\nSUDO=denied\\nGROUPS=kraal users ' + dangerousGroup + '\\n');
      process.exit(0);
    }

    if (script.includes('LAUNCHER_PROBE_RC=')) {
      process.stdout.write(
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
          'BIN_claude=ok',
          'BIN_codex=ok',
          'SHELL_BIN=/bin/bash',
          'LAUNCHER_agy-coord=ok',
          'LAUNCHER_agy-build=ok',
          'LAUNCHER_agy-qa=ok',
          'IBIN_hc=/home/alice/.local/bin/hc',
          'IBIN_pnpm=/home/alice/.local/share/pnpm/pnpm',
          'LAUNCHER_PROBE_RC=0',
        ].join('\\n') + '\\n',
      );
      process.exit(0);
    }

    if (script.includes('SHELL_INTERACTIVE=ok')) {
      process.stdout.write(
        [
          'SHELL_BIN=/bin/bash',
          'SHELL_INTERACTIVE=ok',
          'SHELL_RC=0',
          'DNS=ok',
          'HTTPS=ok',
          'NODE_VERSION=v22.14.0',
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
          '  ✓ Logged in to github.com account test-operator (keyring)',
          '  - Token: github_pat_11FAKEEXAMPLETOKEN0123456789',
          'GH_STATUS_END',
          'HARNESS_AUTH_agy=authenticated',
          'HARNESS_AUTH_claude=unauthenticated',
          'HARNESS_AUTH_codex=unknown',
          'HARNESSES=agy claude codex',
        ].join('\\n') + '\\n',
      );
      process.exit(0);
    }
  }

  // Healthy default probes for seam-node-1
  if (script.includes('RUN_USER_SOCK=')) {
    process.stdout.write(
      ['UID=1000', 'XDG_RUNTIME_DIR=/run/user/1000', 'RUN_USER_SOCK=yes', 'FALLBACK_SOCK=no', 'HC_LS=ok'].join('\\n') + '\\n',
    );
    process.exit(0);
  }
  if (script.includes('apparmor_restrict_unprivileged_userns')) {
    process.stdout.write('STATE=present\\nVALUE=1\\n');
    process.exit(0);
  }
  if (script.includes('sudo -n true')) {
    process.stdout.write('UID=1000\\nSUDO=denied\\nGROUPS=kraal users\\n');
    process.exit(0);
  }
  if (script.includes('LAUNCHER_PROBE_RC=')) {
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
        'SHELL_BIN=/bin/bash',
        'LAUNCHER_agy-coord=ok',
        'LAUNCHER_agy-build=ok',
        'LAUNCHER_agy-qa=ok',
        'LAUNCHER_PROBE_RC=0',
      ].join('\\n') + '\\n',
    );
    process.exit(0);
  }
  if (script.includes('SHELL_INTERACTIVE=ok')) {
    process.stdout.write(
      [
        'SHELL_BIN=/bin/bash',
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
        'HARNESS_AUTH_agy=authenticated',
        'HARNESSES=agy',
      ].join('\\n') + '\\n',
    );
    process.exit(0);
  }
  if (script.includes('TELEMETRY_%s')) {
    process.stdout.write('TELEMETRY_CLAUDE=configured\\nTELEMETRY_AGY=absent\\n');
    process.exit(0);
  }

  process.stderr.write('unexpected fake hc exec: ' + args.join(' ') + '\\n');
  process.exit(2);
}

process.stderr.write('unexpected fake hc args: ' + args.join(' ') + '\\n');
process.exit(2);
`;

describe('M2-E2 Wave 2 cross-lane seams (l010 Commander + l020 hardening/HcRunner + l030 node status)', () => {
  let tempRoot = '';
  let fakeBinDir = '';
  let emptyBinDir = '';
  let fakeHcPath = '';

  beforeAll(() => {
    const entryPath = resolve(repoRoot, pkg.bin['kraalctl'] ?? '');
    if (isDistMissingOrStale(entryPath)) {
      execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'pipe' });
    }

    tempRoot = mkdtempSync(join(tmpdir(), 'kraal-m2e2-qa-w2-'));
    fakeBinDir = join(tempRoot, 'bin');
    emptyBinDir = join(tempRoot, 'empty-bin');
    execFileSync('mkdir', ['-p', fakeBinDir, emptyBinDir]);

    fakeHcPath = join(fakeBinDir, 'hc');
    writeFileSync(fakeHcPath, FAKE_HC_SCRIPT, 'utf8');
    chmodSync(fakeHcPath, 0o755);
  });

  afterAll(() => {
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  function writeNodesRegistry(names: string[], label: string): string {
    const file = join(tempRoot, `nodes-${label}.json`);
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: '1', nodes: names.map((name) => ({ name })) }),
      'utf8',
    );
    return file;
  }

  function runCompiledCli(
    binName: 'kraalctl' | 'krl',
    args: readonly string[],
    options: {
      scenario?: string;
      pidDir?: string;
      pathOverride?: string;
      nodesFile?: string;
    } = {},
  ): { status: number | null; stdout: string; stderr: string; elapsedMs: number } {
    const binPath = resolve(repoRoot, pkg.bin[binName]!);
    const defaultNodesFile =
      options.nodesFile ??
      writeNodesRegistry(
        options.scenario === 'hung-two-nodes'
          ? ['hung-node-1', 'hung-node-2']
          : options.scenario === 'healthy-and-disconnected'
            ? ['seam-online-1', 'seam-offline-2']
            : ['seam-node-1'],
        options.scenario ?? 'default',
      );
    const start = Date.now();
    const res = spawnSync(process.execPath, [binPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: options.pathOverride ?? `${fakeBinDir}:${process.env['PATH'] ?? ''}`,
        FAKE_HC_SCENARIO: options.scenario ?? 'healthy-mixed',
        KRAAL_NODES_FILE: defaultNodesFile,
        ...(options.pidDir ? { FAKE_HC_PID_DIR: options.pidDir } : {}),
      },
    });
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      elapsedMs: Date.now() - start,
    };
  }

  describe('compiled CLI seam: kraalctl & krl -> Commander (l010) -> node status (l030) -> HcRunner (l020)', () => {
    it('times out 2 simultaneous SIGTERM-ignoring hung hc children within budget, exits 0, and leaves 0 orphans (E2-14 + W1-A1)', async () => {
      const pidDir = mkdtempSync(join(tempRoot, 'hung-pids-'));
      const res = runCompiledCli('kraalctl', ['node', 'status', '--json', '--timeout', '600'], {
        scenario: 'hung-two-nodes',
        pidDir,
      });

      expect(res.status).toBe(0);
      expect(res.stderr).toBe('');
      // Parallel timeout + bounded SIGKILL escalation should finish well under 3s
      expect(res.elapsedMs).toBeLessThan(3_000);

      const report = JSON.parse(res.stdout) as NodesStatusReport;
      expect(report.ok).toBe(true);
      expect(report.schemaVersion).toBe('1');
      expect(report.nodes).toHaveLength(2);
      expect(report.nodes.map((n) => n.name)).toEqual(['hung-node-1', 'hung-node-2']);
      for (const node of report.nodes) {
        expect(node.status).toBe('timeout');
        expect(node.reasonCode).toBe('STATUS_TIMEOUT');
      }

      // Assert both hung child processes actually spawned and were reaped (0 orphans)
      for (const name of ['hung-node-1', 'hung-node-2']) {
        const pidPath = join(pidDir, `${name}.pid`);
        expect(existsSync(pidPath)).toBe(true);
        const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
        const exited = await waitForProcessExit(pid);
        expect(exited).toBe(true);
      }
    });

    it.each(['kraalctl', 'krl'] as const)(
      'reports 1 healthy + 1 disconnected node via %s with exit 0 and zero private host/target/ip/ssh leakage (E2-13 + E2-16)',
      (binName) => {
        const res = runCompiledCli(binName, ['node', 'status', '--json'], {
          scenario: 'healthy-and-disconnected',
        });

        expect(res.status).toBe(0);
        expect(res.stderr).toBe('');

        const report = JSON.parse(res.stdout) as NodesStatusReport;
        expect(report.ok).toBe(true);
        expect(report.schemaVersion).toBe('1');
        expect(report.nodes).toHaveLength(2);

        const online = report.nodes.find((n) => n.name === 'seam-online-1');
        const offline = report.nodes.find((n) => n.name === 'seam-offline-2');
        expect(online).toBeDefined();
        expect(online?.status).toBe('online');
        expect(online?.reasonCode).toBe('NODE_ONLINE');
        expect(online?.keepsRunningAfterLogout).toBe(true);
        expect(typeof online?.latencyMs).toBe('number');
        expect(online?.latencyMs).toBeGreaterThanOrEqual(0);

        expect(offline).toBeDefined();
        expect(offline?.status).toBe('offline');
        expect(offline?.reasonCode).toBe('NODE_OFFLINE');
        expect(offline?.keepsRunningAfterLogout).toBe(false);

        // Strict privacy boundary: zero host/target/ip/ssh/id/user leakage
        const combined = `${res.stdout}\n${res.stderr}`;
        expect(combined).not.toContain('secret-host.internal');
        expect(combined).not.toContain('secret-offline.internal');
        expect(combined).not.toContain('198.51.100.42');
        expect(combined).not.toContain('198.51.100.43');
        expect(combined).not.toContain('secret-machine-id');
        expect(combined).not.toContain('private-operator');
        expect(combined).not.toContain('id_ed25519');
        expect(combined).not.toContain('"host"');
        expect(combined).not.toContain('"target"');
        expect(combined).not.toContain('"ssh"');
      },
    );

    it('emits structured JSON error and non-zero exit when hc is missing from PATH (E2-17)', () => {
      const res = runCompiledCli('kraalctl', ['node', 'status', '--json'], {
        pathOverride: emptyBinDir,
      });

      expect(res.status).toBe(1);
      expect(res.stderr).toBe('');

      const payload = JSON.parse(res.stdout) as NodesStatusError;
      expect(payload.ok).toBe(false);
      expect(payload.schemaVersion).toBe('1');
      expect(payload.error.code).toBe('HC_MISSING');
      expect(payload.error.message.length).toBeGreaterThan(0);
    });

    it('emits structured JSON error and non-zero exit when hc returns an exit-0 error payload (E2-17)', () => {
      const res = runCompiledCli('kraalctl', ['node', 'status', '--json'], {
        scenario: 'exit-zero-error-payload',
      });

      expect(res.status).toBe(1);
      expect(res.stderr).toBe('');

      const payload = JSON.parse(res.stdout) as NodesStatusError;
      expect(payload.ok).toBe(false);
      expect(payload.schemaVersion).toBe('1');
      expect(payload.error.code).toBe('HC_ERROR_PAYLOAD');
      // Privacy boundary: raw hc error prose (socket path) must not leak
      expect(res.stdout).not.toContain('/run/user/1000/herdr.sock');
    });

    it('exits 2 on excess arguments and invalid --timeout values (E2-03 + W1-A6)', () => {
      const extraArg = runCompiledCli('kraalctl', ['node', 'status', 'extra-arg']);
      expect(extraArg.status).toBe(2);
      expect(extraArg.stderr).not.toContain('at ');

      const badTimeout = runCompiledCli('kraalctl', ['node', 'status', '--timeout', 'abc']);
      expect(badTimeout.status).toBe(2);
      expect(badTimeout.stderr).not.toContain('at ');
    });
  });

  describe('compiled CLI seam: kraalctl node check -> Commander (l010) -> modular checks (l020)', () => {
    it('exits 2 without stack trace on whitespace in node name (E2-03 + D-W2-A7)', () => {
      const res = runCompiledCli('kraalctl', ['node', 'check', 'bad node']);

      expect(res.status).toBe(2);
      expect(res.stdout).toBe('');
      expect(res.stderr).toMatch(/Invalid node name/i);
      expect(res.stderr).not.toContain('    at ');
    });

    it.each(['hardening-disk', 'hardening-libvirt'] as const)(
      'exercises E2-04 (%s), E2-07 (~-normalized PATH), E2-08 (Node <26), E2-09 (3-state auth), E2-10 (github_pat_ redaction) & E2-02 schema via compiled CLI',
      (scenario) => {
        const res = runCompiledCli('kraalctl', ['node', 'check', 'hardening-node-1', '--json'], {
          scenario,
        });

        // least-privilege fails due to disk/libvirt -> exit 1
        expect(res.status).toBe(1);
        expect(res.stderr).toBe('');

        const report = JSON.parse(res.stdout) as NodeCheckReport;

        // E2-02: M2-E1 JSON fields intact
        expect(report.node).toBe('hardening-node-1');
        expect(report.overallStatus).toBe('fail');
        expect(Number.isNaN(Date.parse(report.checkedAt))).toBe(false);
        expect(typeof report.durationMs).toBe('number');
        expect(report.checks).toHaveLength(8);
        for (const c of report.checks) {
          expect(typeof c.id).toBe('string');
          expect(typeof c.name).toBe('string');
          expect(typeof c.status).toBe('string');
          expect(typeof c.summary).toBe('string');
          expect(typeof c.durationMs).toBe('number');
        }

        const byId = (id: string): CheckResult => {
          const found = report.checks.find((c) => c.id === id);
          if (!found) {
            throw new Error(`Missing check "${id}"`);
          }
          return found;
        };

        // E2-04: disk / libvirt group -> FAIL
        const leastPriv = byId('least-privilege');
        expect(leastPriv.status).toBe('fail');
        expect(leastPriv.reasonCode).toBe('PRIVILEGED_USER');
        const expectedGroup = scenario === 'hardening-disk' ? 'disk' : 'libvirt';
        expect(leastPriv.details?.join(' ')).toContain(expectedGroup);
        expect(
          (leastPriv.value as { privilegedGroups?: string[] } | undefined)?.privilegedGroups,
        ).toContain(expectedGroup);

        // E2-07: ~-normalized interactive PATH warn with zero /home/<user> leakage
        const hcInternal = byId('hc-internal');
        expect(hcInternal.status).toBe('warn');
        expect(hcInternal.reasonCode).toBe('HC_INTERACTIVE_PATH_ONLY');
        expect(hcInternal.details?.join(' ') ?? hcInternal.summary).toContain('~/.local/bin/hc');

        const binaries = byId('binaries-launchers');
        expect(binaries.status).toBe('warn');
        expect(binaries.reasonCode).toBe('BINARY_INTERACTIVE_PATH_ONLY');
        expect(binaries.details?.join(' ') ?? binaries.summary).toContain(
          '~/.local/share/pnpm/pnpm',
        );

        expect(res.stdout).not.toContain('/home/alice');
        expect(res.stderr).not.toContain('/home/alice');

        // E2-08: Node <26 -> warn
        const shellNet = byId('shell-network');
        expect(shellNet.status).toBe('warn');
        expect(shellNet.reasonCode).toBe('NODE_VERSION_BELOW_MIN');

        // E2-09 (3-state harness auth) + E2-10 (github_pat_ detected without token leak)
        const operatorAuth = byId('operator-auth');
        expect(operatorAuth.reasonCode).toBe('GH_FINE_GRAINED');
        const harnesses = (operatorAuth.value as Record<string, unknown> | undefined)?.[
          'harnesses'
        ] as Record<string, string> | undefined;
        expect(harnesses).toEqual({
          agy: 'authenticated',
          claude: 'unauthenticated',
          codex: 'unknown',
        });
        expect(res.stdout).not.toContain('github_pat_11FAKEEXAMPLETOKEN0123456789');
        expect(res.stderr).not.toContain('github_pat_11FAKEEXAMPLETOKEN0123456789');
      },
    );
  });

  describe('package exports seam (l010 + l020 + l030 compiled dist modules)', () => {
    it('exports and interoperates getNodesStatus, runNodeChecks, createHcRunner, assertValidNodeName, reason codes, and runCli', async () => {
      expect(pkg.exports['./node']?.default).toBe('./dist/node/index.js');
      expect(pkg.exports['./hc']?.default).toBe('./dist/hc/index.js');
      expect(pkg.exports['./cli']?.default).toBe('./dist/cli/run.js');

      const nodeMod = (await import(
        pathToFileURL(resolve(repoRoot, 'dist/node/index.js')).href
      )) as typeof import('../src/node/index.js');
      const hcMod = (await import(
        pathToFileURL(resolve(repoRoot, 'dist/hc/index.js')).href
      )) as typeof import('../src/hc/index.js');
      const cliMod = (await import(
        pathToFileURL(resolve(repoRoot, 'dist/cli/run.js')).href
      )) as typeof import('../src/cli/run.js');

      expect(typeof nodeMod.getNodesStatus).toBe('function');
      expect(typeof nodeMod.runNodeChecks).toBe('function');
      expect(typeof hcMod.createHcRunner).toBe('function');
      expect(typeof hcMod.assertValidNodeName).toBe('function');
      expect(typeof nodeMod.CHECK_REASON_CODES).toBe('object');
      expect(typeof nodeMod.NODE_STATUS_REASON_CODES).toBe('object');
      expect(typeof cliMod.runCli).toBe('function');

      // Assert cross-module interoperability against real stub hc binary
      expect(() => hcMod.assertValidNodeName('seam-node-1')).not.toThrow();
      expect(() => hcMod.assertValidNodeName('bad node')).toThrow(/Invalid node name/);

      const runner = hcMod.createHcRunner({ binary: fakeHcPath });
      const nodesFile = writeNodesRegistry(['seam-node-1'], 'exports-seam');
      const prevNodesFile = process.env['KRAAL_NODES_FILE'];
      process.env['KRAAL_NODES_FILE'] = nodesFile;

      try {
        const statusRes = await nodeMod.getNodesStatus(runner, { nodesFile });
        expect(statusRes.ok).toBe(true);
        if (statusRes.ok) {
          expect(statusRes.nodes).toHaveLength(1);
          expect(statusRes.nodes[0]?.name).toBe('seam-node-1');
          expect(statusRes.nodes[0]?.status).toBe('online');
          expect(statusRes.nodes[0]?.reasonCode).toBe(nodeMod.NODE_STATUS_REASON_CODES.ONLINE);
        }

        const checkReport = await nodeMod.runNodeChecks('seam-node-1', runner);
        expect(checkReport.node).toBe('seam-node-1');
        expect(checkReport.overallStatus).toBe('pass');
        expect(checkReport.checks[0]?.reasonCode).toBe(nodeMod.CHECK_REASON_CODES.OK);

        let capturedOut = '';
        let capturedErr = '';
        const cliExit = await cliMod.runCli(['node', 'status', '--json'], {
          hc: runner,
          io: {
            stdout: (chunk: string) => {
              capturedOut += chunk;
            },
            stderr: (chunk: string) => {
              capturedErr += chunk;
            },
          },
        });
        expect(cliExit).toBe(0);
        expect(capturedErr).toBe('');
        const parsedCliStatus = JSON.parse(capturedOut) as NodesStatusReport;
        expect(parsedCliStatus.ok).toBe(true);
        expect(parsedCliStatus.nodes[0]?.reasonCode).toBe(nodeMod.NODE_STATUS_REASON_CODES.ONLINE);
      } finally {
        if (prevNodesFile === undefined) {
          delete process.env['KRAAL_NODES_FILE'];
        } else {
          process.env['KRAAL_NODES_FILE'] = prevNodesFile;
        }
      }
    });
  });
});

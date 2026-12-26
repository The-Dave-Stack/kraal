import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { describe, expect, it, vi } from 'vitest';

import { createHcRunner } from '../src/hc/runner.js';
import type { HcExecOptions, HcExecResult, HcRunner } from '../src/hc/runner.js';
import {
  NODE_STATUS_ERROR_CODES,
  NODE_STATUS_REASON_CODES,
  NODE_STATUS_SCHEMA_VERSION,
  exitCodeForNodesStatus,
  formatNodesStatusJson,
  formatNodesStatusTable,
  getNodesStatus,
} from '../src/node/index.js';
import type { NodeRegistry } from '../src/node/index.js';

function makeRegistry(names: string[]): NodeRegistry {
  return {
    schemaVersion: '1',
    nodes: names.map((name) => ({ name })),
  };
}

function okExec(stdout: string, durationMs = 15): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

describe('getNodesStatus', () => {
  const fixedNow = () => new Date('2026-04-01T12:00:00.000Z');

  it('returns empty nodes list with ok=true when hc has 0 registered nodes', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(JSON.stringify({ machines: [] }))),
      execOnNode: vi.fn(),
    };

    const result = await getNodesStatus(hc, { now: fixedNow, registry: makeRegistry([]) });

    expect(hc.machineLs).toHaveBeenCalledTimes(1);
    expect(hc.execOnNode).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: true,
      schemaVersion: NODE_STATUS_SCHEMA_VERSION,
      checkedAt: '2026-04-01T12:00:00.000Z',
      nodes: [],
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(exitCodeForNodesStatus(result)).toBe(0);

    const table = formatNodesStatusTable(result);
    expect(table).toContain('0 registered');
    expect(table).toContain('No nodes registered');
  });

  it('lists fleet in a single machineLs call and probes connected nodes', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              {
                name: 'node-alpha',
                state: 'connected',
                keeps_running_after_logout: true,
              },
              {
                name: 'node-beta',
                state: 'connected',
                keeps_running_after_logout: false,
              },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn(async (node: string) => okExec('', node === 'node-alpha' ? 24 : 88)),
    };

    const result = await getNodesStatus(hc, {
      now: fixedNow,
      registry: makeRegistry(['node-alpha', 'node-beta']),
    });

    expect(hc.machineLs).toHaveBeenCalledTimes(1);
    expect(hc.execOnNode).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok result');

    expect(result.schemaVersion).toBe('1');
    expect(result.checkedAt).toBe('2026-04-01T12:00:00.000Z');
    expect(result.nodes).toEqual([
      {
        name: 'node-alpha',
        status: 'online',
        reasonCode: NODE_STATUS_REASON_CODES.ONLINE,
        hcState: 'connected',
        keepsRunningAfterLogout: true,
        latencyMs: 24,
      },
      {
        name: 'node-beta',
        status: 'online',
        reasonCode: NODE_STATUS_REASON_CODES.ONLINE,
        hcState: 'connected',
        keepsRunningAfterLogout: false,
        latencyMs: 88,
      },
    ]);

    const table = formatNodesStatusTable(result);
    expect(table).toContain('ONLINE');
    expect(table).toContain('node-alpha');
    expect(table).toContain('node-beta');
    expect(table).toContain('24ms');
    expect(table).toContain('88ms');
    expect(table).toContain('Total: 2 nodes (2 online, 0 offline');
  });

  it('treats offline, disconnected, and probe-failing nodes as data without failing the fleet', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              { name: 'node-ok', state: 'connected', keeps_running_after_logout: true },
              { name: 'node-down', state: 'disconnected', keeps_running_after_logout: false },
              { name: 'node-dropped', state: 'connected' },
              { name: 'node-err', state: 'connected' },
              { name: 'node-throw', state: 'connected' },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn(async (node: string): Promise<HcExecResult> => {
        if (node === 'node-ok') return okExec('', 12);
        if (node === 'node-dropped') {
          return okExec(
            JSON.stringify({
              error: { kind: 'machine_disconnected', message: 'peer closed' },
            }),
          );
        }
        if (node === 'node-err') {
          return { stdout: '', stderr: 'remote error', exitCode: 1, durationMs: 30 };
        }
        throw new Error('unexpected runner throw');
      }),
    };

    const result = await getNodesStatus(hc, {
      now: fixedNow,
      registry: makeRegistry(['node-ok', 'node-down', 'node-dropped', 'node-err', 'node-throw']),
    });

    expect(result.ok).toBe(true);
    expect(exitCodeForNodesStatus(result)).toBe(0);
    if (!result.ok) throw new Error('Expected ok result');

    // Disconnected node is not probed unnecessarily.
    expect(hc.execOnNode).toHaveBeenCalledTimes(4);
    expect(hc.execOnNode).not.toHaveBeenCalledWith(
      'node-down',
      expect.anything(),
      expect.anything(),
    );

    expect(result.nodes).toEqual([
      {
        name: 'node-ok',
        status: 'online',
        reasonCode: NODE_STATUS_REASON_CODES.ONLINE,
        hcState: 'connected',
        keepsRunningAfterLogout: true,
        latencyMs: 12,
      },
      {
        name: 'node-down',
        status: 'offline',
        reasonCode: NODE_STATUS_REASON_CODES.OFFLINE,
        hcState: 'disconnected',
        keepsRunningAfterLogout: false,
      },
      {
        name: 'node-dropped',
        status: 'offline',
        reasonCode: NODE_STATUS_REASON_CODES.OFFLINE,
        hcState: 'connected',
      },
      {
        name: 'node-err',
        status: 'degraded',
        reasonCode: NODE_STATUS_REASON_CODES.PROBE_ERROR,
        hcState: 'connected',
      },
      {
        name: 'node-throw',
        status: 'degraded',
        reasonCode: NODE_STATUS_REASON_CODES.PROBE_ERROR,
        hcState: 'connected',
      },
    ]);
  });

  it('probes two hung nodes in parallel within per-node timeout budget and aborts both signals', async () => {
    let activeProbes = 0;
    let maxConcurrentProbes = 0;
    const abortedNodes: string[] = [];

    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              { name: 'hung-1', state: 'connected' },
              { name: 'hung-2', state: 'connected' },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn((node: string, _args: readonly string[], opts?: HcExecOptions) => {
        activeProbes += 1;
        maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);

        return new Promise<HcExecResult>((resolve) => {
          const onAbort = () => {
            activeProbes -= 1;
            abortedNodes.push(node);
            resolve({
              stdout: '',
              stderr: 'aborted',
              exitCode: 124,
              durationMs: 120,
              timedOut: true,
              aborted: true,
            });
          };
          if (opts?.signal?.aborted) {
            onAbort();
          } else {
            opts?.signal?.addEventListener('abort', onAbort, { once: true });
          }
        });
      }),
    };

    const startedAt = performance.now();
    const result = await getNodesStatus(hc, {
      registry: makeRegistry(['hung-1', 'hung-2']),
      perNodeTimeoutMs: 120,
      totalTimeoutMs: 1_000,
      now: fixedNow,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(maxConcurrentProbes).toBe(2);
    expect(abortedNodes.sort()).toEqual(['hung-1', 'hung-2']);
    // Parallel execution: both hung nodes finish around 1x perNodeTimeoutMs, not 2x.
    expect(elapsedMs).toBeLessThan(230);
    expect(result.ok).toBe(true);
    expect(exitCodeForNodesStatus(result)).toBe(0);
    if (!result.ok) throw new Error('Expected ok result');

    expect(result.nodes).toEqual([
      {
        name: 'hung-1',
        status: 'timeout',
        reasonCode: NODE_STATUS_REASON_CODES.TIMEOUT,
        hcState: 'connected',
      },
      {
        name: 'hung-2',
        status: 'timeout',
        reasonCode: NODE_STATUS_REASON_CODES.TIMEOUT,
        hcState: 'connected',
      },
    ]);
  });

  it('leaves zero orphan child processes when two real hung hc probes time out in parallel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kraal-status-hung-'));
    const pidFile = join(dir, 'pids.log');
    const fakeHc = join(dir, 'fake-hc');

    try {
      const script = [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "machine" && args[1] === "ls") {',
        '  process.stdout.write(JSON.stringify({ machines: [{ name: "hung-a", state: "connected" }, { name: "hung-b", state: "connected" }] }));',
        '  process.exit(0);',
        '}',
        `fs.appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + "\\n");`,
        'setTimeout(() => {}, 30000);',
      ].join('\n');
      writeFileSync(fakeHc, script, 'utf8');
      chmodSync(fakeHc, 0o755);

      const runner = createHcRunner({ binary: fakeHc });
      const startedAt = performance.now();
      const result = await getNodesStatus(runner, {
        registry: makeRegistry(['hung-a', 'hung-b']),
        perNodeTimeoutMs: 500,
        totalTimeoutMs: 2_500,
        now: fixedNow,
      });
      const elapsedMs = performance.now() - startedAt;

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('Expected ok result');
      expect(result.nodes).toHaveLength(2);
      expect(result.nodes.every((n) => n.status === 'timeout')).toBe(true);
      expect(result.nodes.every((n) => n.reasonCode === NODE_STATUS_REASON_CODES.TIMEOUT)).toBe(
        true,
      );
      // Should complete in ~1x perNodeTimeoutMs (parallel), well under totalTimeoutMs.
      expect(elapsedMs).toBeLessThan(2_000);

      // Give OS a brief tick to reap terminated children, then assert 0 orphans remain.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const pids = readFileSync(pidFile, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => Number.parseInt(line, 10));

      expect(pids).toHaveLength(2);
      for (const pid of pids) {
        expect(isPidAlive(pid)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never leaks private host, target, user, IP, SSH command, or key paths in JSON, table, or error output', async () => {
    const sensitiveValues = [
      '192.168.55.42',
      'fe80::1234:abcd',
      'alice@192.168.55.42',
      'alice-linger',
      '2222',
      '/home/alice/.ssh/id_ed25519',
      '~/.ssh/kraal_prod_key',
      'ssh -i /home/alice/.ssh/id_ed25519 -p 2222 alice@192.168.55.42',
      'secret-machine-id-9988',
      'internal.corp.example',
    ];

    const hcSuccess: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              {
                id: 'secret-machine-id-9988',
                name: 'public-node-name',
                host: '192.168.55.42',
                target: 'ssh -i /home/alice/.ssh/id_ed25519 -p 2222 alice@192.168.55.42',
                logout_linger_user: 'alice-linger',
                state: 'connected',
                keeps_running_after_logout: true,
              },
              {
                id: 'secret-machine-id-9988',
                name: 'bad-state-node',
                host: 'fe80::1234:abcd',
                target: 'internal.corp.example:2222',
                state: 'ssh -i ~/.ssh/kraal_prod_key alice@192.168.55.42',
              },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn(async (node: string): Promise<HcExecResult> => {
        if (node === 'public-node-name') return okExec('', 10);
        return {
          stdout: '',
          stderr: 'ssh -i /home/alice/.ssh/id_ed25519 -p 2222 alice@192.168.55.42 failed',
          exitCode: 255,
          durationMs: 25,
        };
      }),
    };

    const okResult = await getNodesStatus(hcSuccess, {
      now: fixedNow,
      registry: makeRegistry(['public-node-name', 'bad-state-node']),
    });
    expect(okResult.ok).toBe(true);
    const jsonOut = formatNodesStatusJson(okResult);
    const tableOut = formatNodesStatusTable(okResult);

    expect(jsonOut).toContain('public-node-name');
    expect(jsonOut).toContain('bad-state-node');
    for (const secret of sensitiveValues) {
      expect(jsonOut).not.toContain(secret);
      expect(tableOut).not.toContain(secret);
    }

    const hcErrorPayload: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            error: {
              kind: 'ssh_failed',
              message:
                'ssh -i /home/alice/.ssh/id_ed25519 -p 2222 alice@192.168.55.42 internal.corp.example',
            },
          }),
        ),
      ),
      execOnNode: vi.fn(),
    };

    const errResult = await getNodesStatus(hcErrorPayload, {
      now: fixedNow,
      registry: makeRegistry(['public-node-name']),
    });
    expect(errResult.ok).toBe(false);
    const errJson = formatNodesStatusJson(errResult);
    const errTable = formatNodesStatusTable(errResult);
    for (const secret of sensitiveValues) {
      expect(errJson).not.toContain(secret);
      expect(errTable).not.toContain(secret);
    }

    const hcStderrFail: HcRunner = {
      machineLs: vi.fn(async () => ({
        stdout: '',
        stderr:
          'Permission denied: ssh -i ~/.ssh/kraal_prod_key alice@192.168.55.42 fe80::1234:abcd',
        exitCode: 1,
        durationMs: 5,
      })),
      execOnNode: vi.fn(),
    };

    const stderrErrResult = await getNodesStatus(hcStderrFail, {
      now: fixedNow,
      registry: makeRegistry(['public-node-name']),
    });
    expect(stderrErrResult.ok).toBe(false);
    const stderrErrJson = formatNodesStatusJson(stderrErrResult);
    const stderrErrTable = formatNodesStatusTable(stderrErrResult);
    for (const secret of sensitiveValues) {
      expect(stderrErrJson).not.toContain(secret);
      expect(stderrErrTable).not.toContain(secret);
    }
  });

  it.each([
    {
      name: 'hc binary missing (exit 127)',
      lsResult: { stdout: '', stderr: 'spawn hc ENOENT', exitCode: 127, durationMs: 2 },
      expectedCode: NODE_STATUS_ERROR_CODES.HC_MISSING,
    },
    {
      name: 'hc non-zero exit code',
      lsResult: { stdout: '', stderr: 'daemon error', exitCode: 2, durationMs: 5 },
      expectedCode: NODE_STATUS_ERROR_CODES.HC_EXEC_FAILED,
    },
    {
      name: 'hc empty stdout',
      lsResult: okExec('   '),
      expectedCode: NODE_STATUS_ERROR_CODES.HC_INVALID_OUTPUT,
    },
    {
      name: 'hc invalid JSON',
      lsResult: okExec('{not-valid-json'),
      expectedCode: NODE_STATUS_ERROR_CODES.HC_INVALID_OUTPUT,
    },
    {
      name: 'hc structured error payload with exit 0',
      lsResult: okExec(
        JSON.stringify({
          error: { kind: 'daemon_unavailable', message: 'herdr-core socket missing' },
        }),
      ),
      expectedCode: NODE_STATUS_ERROR_CODES.HC_ERROR_PAYLOAD,
    },
    {
      name: 'hc machineLs timeout',
      lsResult: { stdout: '', stderr: 'timeout', exitCode: 124, durationMs: 100, timedOut: true },
      expectedCode: NODE_STATUS_ERROR_CODES.STATUS_TIMEOUT,
    },
  ])('returns structured error and exit code 1 on $name', async ({ lsResult, expectedCode }) => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () => lsResult),
      execOnNode: vi.fn(),
    };

    const result = await getNodesStatus(hc, {
      now: fixedNow,
      registry: makeRegistry(['node-alpha']),
    });

    expect(result.ok).toBe(false);
    expect(exitCodeForNodesStatus(result)).toBe(1);
    if (result.ok) throw new Error('Expected error result');
    expect(result.schemaVersion).toBe('1');
    expect(result.checkedAt).toBe('2026-04-01T12:00:00.000Z');
    expect(result.error.code).toBe(expectedCode);
    expect(result.error.message.length).toBeGreaterThan(0);
    expect(formatNodesStatusTable(result)).toContain(`Error [${expectedCode}]:`);
  });

  it('respects an already-aborted caller signal without calling hc', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    const hc: HcRunner = {
      machineLs: vi.fn(),
      execOnNode: vi.fn(),
    };

    const result = await getNodesStatus(hc, { signal: controller.signal, now: fixedNow });

    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected error result');
    expect(result.error.code).toBe(NODE_STATUS_ERROR_CODES.STATUS_TIMEOUT);
  });

  it('excludes unregistered hc machines (such as a hypervisor host) and surfaces registered-but-absent nodes with NODE_NOT_IN_HC', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              { name: 'hypervisor-host', state: 'connected', keeps_running_after_logout: true },
              { name: 'kraal-vm-1', state: 'connected', keeps_running_after_logout: true },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn(async () => okExec('', 14)),
    };

    const result = await getNodesStatus(hc, {
      now: fixedNow,
      registry: makeRegistry(['kraal-vm-1', 'kraal-vm-missing']),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok result');

    expect(hc.execOnNode).toHaveBeenCalledTimes(1);
    expect(hc.execOnNode).toHaveBeenCalledWith('kraal-vm-1', ['true'], expect.anything());
    expect(hc.execOnNode).not.toHaveBeenCalledWith(
      'hypervisor-host',
      expect.anything(),
      expect.anything(),
    );

    expect(result.nodes).toEqual([
      {
        name: 'kraal-vm-1',
        status: 'online',
        reasonCode: NODE_STATUS_REASON_CODES.ONLINE,
        hcState: 'connected',
        keepsRunningAfterLogout: true,
        latencyMs: 14,
      },
      {
        name: 'kraal-vm-missing',
        status: 'offline',
        reasonCode: NODE_STATUS_REASON_CODES.NOT_IN_HC,
      },
    ]);
    expect(formatNodesStatusJson(result)).not.toContain('hypervisor-host');
  });

  it('returns NODE_REGISTRY_MISSING with exit code 1 and no /home/<user> leak when nodes.json is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kraal-status-missing-reg-'));
    try {
      const missingPath = join(dir, 'home', 'synthetic-user', '.config', 'kraal', 'nodes.json');
      const hc: HcRunner = {
        machineLs: vi.fn(),
        execOnNode: vi.fn(),
      };

      const result = await getNodesStatus(hc, { nodesFile: missingPath, now: fixedNow });

      expect(hc.machineLs).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      expect(exitCodeForNodesStatus(result)).toBe(1);
      if (result.ok) throw new Error('Expected error result');
      expect(result.error.code).toBe(NODE_STATUS_ERROR_CODES.NODE_REGISTRY_MISSING);
      expect(result.error.message).toContain('~/.config/kraal/nodes.json');
      expect(result.error.message).not.toContain('/home/synthetic-user');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns NODE_REGISTRY_INVALID with exit code 1 when nodes.json is malformed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kraal-status-bad-reg-'));
    try {
      const badFile = join(dir, 'nodes.json');
      writeFileSync(badFile, '{bad-json', 'utf8');
      const hc: HcRunner = {
        machineLs: vi.fn(),
        execOnNode: vi.fn(),
      };

      const result = await getNodesStatus(hc, { nodesFile: badFile, now: fixedNow });

      expect(hc.machineLs).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      expect(exitCodeForNodesStatus(result)).toBe(1);
      if (result.ok) throw new Error('Expected error result');
      expect(result.error.code).toBe(NODE_STATUS_ERROR_CODES.NODE_REGISTRY_INVALID);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies a custom HcRunner rejecting with AbortError as timeout (STATUS_TIMEOUT)', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(JSON.stringify({ machines: [{ name: 'abort-node', state: 'connected' }] })),
      ),
      execOnNode: vi.fn(async () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }),
    };

    const result = await getNodesStatus(hc, {
      registry: makeRegistry(['abort-node']),
      now: fixedNow,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok result');
    expect(result.nodes).toEqual([
      {
        name: 'abort-node',
        status: 'timeout',
        reasonCode: NODE_STATUS_REASON_CODES.TIMEOUT,
        hcState: 'connected',
      },
    ]);
  });
});

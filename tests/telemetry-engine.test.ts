import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';

import { createHcRunner } from '../src/hc/runner.js';
import type { HcExecResult, HcRunner } from '../src/hc/runner.js';
import type { NodeRegistry } from '../src/node/registry.js';
import {
  TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS,
  TELEMETRY_DEFAULT_TOTAL_TIMEOUT_MS,
  TELEMETRY_ERROR_CODES,
  TELEMETRY_REASON_CODES,
  TELEMETRY_SCHEMA_VERSION,
  collectFleetTelemetry,
  createTelemetryEngine,
} from '../src/telemetry/index.js';
import type { TelemetryNodeOutcome, TelemetrySource } from '../src/telemetry/index.js';

function okExec(stdout: string, durationMs = 10): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

function makeRegistry(names: string[]): NodeRegistry {
  return {
    schemaVersion: '1',
    nodes: names.map((name) => ({ name })),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe('Pluggable Telemetry Engine (src/telemetry/engine.ts)', () => {
  const fixedNow = () => new Date('2026-12-26T12:00:00.000Z');

  it('exposes bounded default timeout constants (5s per-node, 10s total)', () => {
    expect(TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS).toBe(5_000);
    expect(TELEMETRY_DEFAULT_TOTAL_TIMEOUT_MS).toBe(10_000);
    expect(TELEMETRY_SCHEMA_VERSION).toBe('1');
  });

  it('fans out in parallel across registered Kraal VM nodes only, excluding hypervisor hosts and surfacing missing-in-hc nodes', async () => {
    let activeCalls = 0;
    let maxConcurrent = 0;

    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              { name: 'hypervisor-host', state: 'connected', host: '198.51.100.1' },
              { name: 'vm-alpha', state: 'connected', host: '198.51.100.2' },
              { name: 'vm-beta', state: 'connected', host: '198.51.100.3' },
              { name: 'vm-offline', state: 'disconnected' },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn(),
    };

    const source: TelemetrySource<{ agents: number }> = {
      id: 'agents',
      collectOnNode: vi.fn(async ({ node }) => {
        activeCalls += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCalls);
        await new Promise((r) => setTimeout(r, 40));
        activeCalls -= 1;
        return {
          status: 'ok' as const,
          reasonCode: TELEMETRY_REASON_CODES.OK,
          data: { agents: node === 'vm-alpha' ? 2 : 1 },
        };
      }),
    };

    const engine = createTelemetryEngine(hc);
    const result = await engine.collect(source, {
      registry: makeRegistry(['vm-alpha', 'vm-beta', 'vm-offline', 'vm-missing']),
      now: fixedNow,
    });

    expect(hc.machineLs).toHaveBeenCalledTimes(1);
    expect(source.collectOnNode).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(2);

    // Unregistered hypervisor host must NEVER be collected.
    const calledNodes = (source.collectOnNode as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => (call[0] as { node: string }).node,
    );
    expect(calledNodes.sort()).toEqual(['vm-alpha', 'vm-beta']);
    expect(calledNodes).not.toContain('hypervisor-host');

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok telemetry report');

    expect(result.schemaVersion).toBe('1');
    expect(result.checkedAt).toBe('2026-12-26T12:00:00.000Z');
    expect(result.source).toBe('agents');
    expect(result.nodes).toHaveLength(4);

    expect(result.nodes[0]).toMatchObject({
      node: 'vm-alpha',
      status: 'ok',
      reasonCode: TELEMETRY_REASON_CODES.OK,
      data: { agents: 2 },
    });
    expect(typeof result.nodes[0]?.latencyMs).toBe('number');
    expect(result.nodes[1]).toMatchObject({
      node: 'vm-beta',
      status: 'ok',
      reasonCode: TELEMETRY_REASON_CODES.OK,
      data: { agents: 1 },
    });
    expect(result.nodes[2]).toEqual({
      node: 'vm-offline',
      status: 'offline',
      reasonCode: TELEMETRY_REASON_CODES.OFFLINE,
      data: null,
    });
    expect(result.nodes[3]).toEqual({
      node: 'vm-missing',
      status: 'offline',
      reasonCode: TELEMETRY_REASON_CODES.NOT_IN_HC,
      data: null,
    });

    // Closed allow-list: zero raw hc fields leak.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('hypervisor-host');
    expect(serialized).not.toContain('198.51.100');
  });

  it('isolates per-node failures and enforces per-node timeout without failing healthy nodes', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              { name: 'vm-ok', state: 'connected' },
              { name: 'vm-throw', state: 'connected' },
              { name: 'vm-hung', state: 'connected' },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn(),
    };

    const source: TelemetrySource<{ load: number }> = {
      id: 'host-load',
      collectOnNode: vi.fn(async ({ node, signal }) => {
        if (node === 'vm-ok') {
          return {
            status: 'ok' as const,
            reasonCode: TELEMETRY_REASON_CODES.OK,
            data: { load: 0.4 },
          };
        }
        if (node === 'vm-throw') {
          throw new Error('sensitive internal failure');
        }
        return await new Promise<TelemetryNodeOutcome<{ load: number }>>((_, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      }),
    };

    const startedAt = performance.now();
    const result = await collectFleetTelemetry(source, hc, {
      registry: makeRegistry(['vm-ok', 'vm-throw', 'vm-hung']),
      perNodeTimeoutMs: 100,
      totalTimeoutMs: 1_000,
      now: fixedNow,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok result');

    expect(result.nodes[0]).toMatchObject({
      node: 'vm-ok',
      status: 'ok',
      reasonCode: TELEMETRY_REASON_CODES.OK,
      data: { load: 0.4 },
    });
    expect(result.nodes[1]).toEqual({
      node: 'vm-throw',
      status: 'error',
      reasonCode: TELEMETRY_REASON_CODES.COLLECTION_ERROR,
      data: null,
    });
    expect(result.nodes[2]).toEqual({
      node: 'vm-hung',
      status: 'timeout',
      reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
      data: null,
    });
    expect(JSON.stringify(result)).not.toContain('sensitive internal failure');
  });

  it('enforces total timeout budget across nodes when totalTimeoutMs < perNodeTimeoutMs', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(JSON.stringify({ machines: [{ name: 'vm-slow', state: 'connected' }] })),
      ),
      execOnNode: vi.fn(),
    };

    const source: TelemetrySource<string> = {
      id: 'slow',
      collectOnNode: vi.fn(
        ({ signal }) =>
          new Promise<TelemetryNodeOutcome<string>>((_, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          }),
      ),
    };

    const startedAt = performance.now();
    const result = await collectFleetTelemetry(source, hc, {
      registry: makeRegistry(['vm-slow']),
      perNodeTimeoutMs: 5_000,
      totalTimeoutMs: 100,
      now: fixedNow,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok result');
    expect(result.nodes).toEqual([
      {
        node: 'vm-slow',
        status: 'timeout',
        reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
        data: null,
      },
    ]);
  });

  it('tears down hung real hc child processes with zero orphans on timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kraal-telemetry-hung-'));
    const pidFile = join(dir, 'pids.log');
    const fakeHc = join(dir, 'fake-hc');

    try {
      const script = [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "machine" && args[1] === "ls") {',
        '  process.stdout.write(JSON.stringify({ machines: [{ name: "vm-hung-1", state: "connected" }, { name: "vm-hung-2", state: "connected" }] }));',
        '  process.exit(0);',
        '}',
        `fs.appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + "\\n");`,
        'setTimeout(() => {}, 30000);',
      ].join('\n');
      writeFileSync(fakeHc, script, 'utf8');
      chmodSync(fakeHc, 0o755);

      const runner = createHcRunner({ binary: fakeHc });
      const source: TelemetrySource<string> = {
        id: 'agents',
        async collectOnNode({ node, hc, signal, timeoutMs }) {
          const res = await hc.execOnNode(node, ['sleep', '30'], { signal, timeoutMs });
          if (res.timedOut || res.aborted) {
            return { status: 'timeout', reasonCode: TELEMETRY_REASON_CODES.TIMEOUT, data: null };
          }
          return { status: 'ok', reasonCode: TELEMETRY_REASON_CODES.OK, data: res.stdout };
        },
      };

      const result = await collectFleetTelemetry(source, runner, {
        registry: makeRegistry(['vm-hung-1', 'vm-hung-2']),
        perNodeTimeoutMs: 250,
        totalTimeoutMs: 2_000,
        now: fixedNow,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('Expected ok result');
      expect(result.nodes.every((n) => n.status === 'timeout')).toBe(true);

      await new Promise((r) => setTimeout(r, 50));
      const pids = readFileSync(pidFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => Number.parseInt(line, 10));
      expect(pids).toHaveLength(2);
      for (const pid of pids) {
        expect(isPidAlive(pid)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports --local mode without nodes.json and without calling hc.machineLs', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(),
      execOnNode: vi.fn(),
    };

    const source: TelemetrySource<{ active: number }> = {
      id: 'agents',
      collectOnNode: vi.fn(),
      collectLocal: vi.fn(async () => ({
        status: 'ok' as const,
        reasonCode: TELEMETRY_REASON_CODES.OK,
        data: { active: 3 },
      })),
    };

    const result = await collectFleetTelemetry(source, hc, {
      local: true,
      nodesFile: '/nonexistent/path/that/must/not/be/read/nodes.json',
      now: fixedNow,
    });

    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(source.collectOnNode).not.toHaveBeenCalled();
    expect(source.collectLocal).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok result');
    expect(result.schemaVersion).toBe('1');
    expect(result.source).toBe('agents');
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]).toMatchObject({
      node: 'local',
      status: 'ok',
      reasonCode: TELEMETRY_REASON_CODES.OK,
      data: { active: 3 },
    });
  });

  it('returns TELEMETRY_LOCAL_NOT_SUPPORTED when local=true and source lacks collectLocal', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(),
      execOnNode: vi.fn(),
    };
    const source: TelemetrySource<null> = {
      id: 'remote-only',
      collectOnNode: vi.fn(),
    };

    const result = await collectFleetTelemetry(source, hc, { local: true, now: fixedNow });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected error');
    expect(result.error.code).toBe(TELEMETRY_ERROR_CODES.LOCAL_NOT_SUPPORTED);
    expect(hc.machineLs).not.toHaveBeenCalled();
  });

  it('returns NODE_REGISTRY_MISSING without calling hc when nodes.json is missing in fleet mode', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(),
      execOnNode: vi.fn(),
    };
    const source: TelemetrySource<null> = {
      id: 'agents',
      collectOnNode: vi.fn(),
    };

    const result = await collectFleetTelemetry(source, hc, {
      nodesFile: '/tmp/definitely-missing-kraal-nodes-file-12345.json',
      now: fixedNow,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected error');
    expect(result.error.code).toBe(TELEMETRY_ERROR_CODES.NODE_REGISTRY_MISSING);
    expect(hc.machineLs).not.toHaveBeenCalled();
  });

  it('respects an already-aborted caller AbortSignal without touching registry or hc', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    const hc: HcRunner = {
      machineLs: vi.fn(),
      execOnNode: vi.fn(),
    };
    const source: TelemetrySource<null> = {
      id: 'agents',
      collectOnNode: vi.fn(),
    };

    const result = await collectFleetTelemetry(source, hc, {
      signal: controller.signal,
      now: fixedNow,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected error');
    expect(result.error.code).toBe(TELEMETRY_ERROR_CODES.STATUS_TIMEOUT);
    expect(hc.machineLs).not.toHaveBeenCalled();
  });
});

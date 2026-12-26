import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHcRunner } from '../src/hc/runner.js';
import type { HcExecResult, HcRunner } from '../src/hc/runner.js';
import type { NodeRegistry } from '../src/node/registry.js';
import {
  AGENTS_TELEMETRY_SOURCE_ID,
  AGENT_TELEMETRY_STATUSES,
  TELEMETRY_ERROR_CODES,
  TELEMETRY_REASON_CODES,
  TELEMETRY_SCHEMA_VERSION,
  exitCodeForAgentsStatus,
  findLiveAgentInProcTable,
  formatAgentsStatusJson,
  formatAgentsStatusTable,
  getAgentsStatus,
  normalizeAgentTelemetryEntries,
  parseProcStat,
  stripSensitiveAgentFieldsForMcp,
} from '../src/telemetry/index.js';
import type { LocalProcInfo, RawNodeAgentsProbePayload } from '../src/telemetry/index.js';

function okExec(stdout: string, durationMs = 15): HcExecResult {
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

async function waitForFileLines(
  filePath: string,
  expectedLines: number,
  timeoutMs: number,
): Promise<number[]> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      const lines = readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
      if (lines.length >= expectedLines) {
        return lines.map((line) => Number.parseInt(line, 10));
      }
    } catch {
      // File not yet created.
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return [];
}

describe('agents telemetry source and getAgentsStatus', () => {
  const fixedNow = () => new Date('2026-12-26T15:00:00.000Z');
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('E3-07: queries all registered nodes in one fleet call grouped by node with exact <node>/<terminal> addresses', async () => {
    const nodePayloads: Record<string, RawNodeAgentsProbePayload> = {
      'kraal-dev-1': {
        collectorConfigured: { claude: true, agy: true },
        terminals: [
          {
            terminal: 't15',
            state: 'live',
            engine: 'claude',
            pid: 4101,
            pidStartTicks: 900111,
            hcStatusState: 'working',
            telemetryFile: {
              schemaVersion: '1',
              terminal: 't15',
              engine: 'claude',
              pid: 4101,
              pidStartTicks: 900111,
              sessionId: 'abcdef12-3456',
              model: 'claude-opus-4-6',
              state: 'working',
              measuredAt: '2026-12-26T14:59:10Z',
              usedTokens: 42000,
              windowTokens: 200000,
              windowPercent: 21.0,
              compactPercent: 46.2,
            },
          },
        ],
      },
      'kraal-dev-2': {
        collectorConfigured: { claude: true, agy: true },
        terminals: [
          {
            terminal: 't9',
            state: 'live',
            engine: 'agy',
            pid: 5202,
            pidStartTicks: 800222,
            hcStatusState: 'working',
            telemetryFile: {
              schemaVersion: '1',
              terminal: 't9',
              engine: 'agy',
              pid: 5202,
              pidStartTicks: 800222,
              sessionId: '99887766-abcd',
              model: 'Gemini Neon (Medium)',
              state: 'working',
              measuredAt: '2026-12-26T14:59:30Z',
              usedTokens: 50000,
              windowTokens: 1000000,
              windowPercent: 5.0,
              compactPercent: null,
            },
          },
        ],
      },
    };

    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              { name: 'kraal-dev-1', state: 'connected' },
              { name: 'kraal-dev-2', state: 'connected' },
              { name: 'unregistered-host', state: 'connected' },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn(async (node) => okExec(JSON.stringify(nodePayloads[node]))),
    };

    const result = await getAgentsStatus(hc, {
      registry: makeRegistry(['kraal-dev-1', 'kraal-dev-2']),
      now: fixedNow,
    });

    expect(hc.machineLs).toHaveBeenCalledTimes(1);
    expect(hc.execOnNode).toHaveBeenCalledTimes(2);
    expect(exitCodeForAgentsStatus(result)).toBe(0);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok');

    expect(result.schemaVersion).toBe(TELEMETRY_SCHEMA_VERSION);
    expect(result.checkedAt).toBe('2026-12-26T15:00:00.000Z');
    expect(result.source).toBe(AGENTS_TELEMETRY_SOURCE_ID);
    expect(result.nodes).toHaveLength(2);

    const node1 = result.nodes[0]!;
    expect(node1.node).toBe('kraal-dev-1');
    expect(node1.status).toBe('ok');
    expect(node1.data?.agents).toEqual([
      {
        address: 'kraal-dev-1/t15',
        terminal: 't15',
        engine: 'claude',
        model: 'claude-opus-4-6',
        state: 'working',
        telemetryStatus: AGENT_TELEMETRY_STATUSES.MEASURED,
        usedTokens: 42000,
        windowTokens: 200000,
        windowPercent: 21,
        compactPercent: 46.2,
        measuredAt: '2026-12-26T14:59:10Z',
        pid: 4101,
        sessionId: 'abcdef12-3456',
      },
    ]);

    const node2 = result.nodes[1]!;
    expect(node2.node).toBe('kraal-dev-2');
    expect(node2.data?.agents[0]?.address).toBe('kraal-dev-2/t9');
    expect(node2.data?.agents[0]?.compactPercent).toBeNull();
  });

  it('E3-08: preserves exact windowPercent, compactPercent (% spent), tokens, and returns null (never 0) when compactPercent is unknown', () => {
    const entries = normalizeAgentTelemetryEntries(
      {
        collectorConfigured: { claude: true, agy: true },
        terminals: [
          {
            terminal: 't1',
            state: 'live',
            engine: 'agy',
            pid: 1001,
            pidStartTicks: 50001,
            telemetryFile: {
              terminal: 't1',
              engine: 'agy',
              pid: 1001,
              pidStartTicks: 50001,
              model: 'Gemini Neon (Medium)',
              state: 'working',
              measuredAt: '2026-12-26T14:00:00Z',
              usedTokens: 125000,
              windowTokens: 1000000,
              windowPercent: 12.5,
              compactPercent: null,
            },
          },
          {
            terminal: 't2',
            state: 'live',
            engine: 'claude',
            pid: 1002,
            pidStartTicks: 50002,
            telemetryFile: {
              terminal: 't2',
              engine: 'claude',
              pid: 1002,
              pidStartTicks: 50002,
              model: 'claude-sonnet-4-6',
              state: 'working',
              measuredAt: '2026-12-26T14:01:00Z',
              usedTokens: 70000,
              windowTokens: 200000,
              compactPercent: 52.4,
            },
          },
        ],
      },
      { nodePrefix: 'vm-1', includeProcessIdentity: true },
    );

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      address: 'vm-1/t1',
      usedTokens: 125000,
      windowTokens: 1000000,
      windowPercent: 12.5,
      compactPercent: null,
      telemetryStatus: 'MEASURED',
    });
    expect(entries[1]).toMatchObject({
      address: 'vm-1/t2',
      usedTokens: 70000,
      windowTokens: 200000,
      windowPercent: 35,
      compactPercent: 52.4,
      telemetryStatus: 'MEASURED',
    });
  });

  it('E3-09: maps false 0 tokens to null/NOT_YET_MEASURED and distinguishes NO_COLLECTOR vs NOT_YET_MEASURED', () => {
    const entries = normalizeAgentTelemetryEntries(
      {
        collectorConfigured: { claude: true, agy: false },
        terminals: [
          {
            terminal: 't1',
            state: 'live',
            engine: 'claude',
            pid: 2001,
            pidStartTicks: 70001,
            hcStatusState: 'idle',
            telemetryFile: {
              terminal: 't1',
              engine: 'claude',
              pid: 2001,
              pidStartTicks: 70001,
              usedTokens: 0,
              windowTokens: 200000,
              windowPercent: 0,
              compactPercent: 0,
              measuredAt: '2026-12-26T14:00:00Z',
            },
          },
          {
            terminal: 't2',
            state: 'live',
            engine: 'claude',
            pid: 2002,
            pidStartTicks: 70002,
            hcStatusState: 'working',
            telemetryFile: null,
          },
          {
            terminal: 't3',
            state: 'live',
            engine: 'agy',
            pid: 2003,
            pidStartTicks: 70003,
            hcStatusState: 'working',
            telemetryFile: null,
          },
        ],
      },
      { nodePrefix: 'vm-1', includeProcessIdentity: true },
    );

    expect(entries).toHaveLength(3);
    // False zero tokens -> null + NOT_YET_MEASURED (never 0)
    expect(entries[0]).toMatchObject({
      terminal: 't1',
      telemetryStatus: AGENT_TELEMETRY_STATUSES.NOT_YET_MEASURED,
      usedTokens: null,
      windowPercent: null,
      compactPercent: null,
      measuredAt: null,
    });
    // Collector configured, no file yet -> NOT_YET_MEASURED
    expect(entries[1]).toMatchObject({
      terminal: 't2',
      telemetryStatus: AGENT_TELEMETRY_STATUSES.NOT_YET_MEASURED,
      usedTokens: null,
      windowTokens: null,
      windowPercent: null,
      compactPercent: null,
    });
    // Collector NOT configured -> NO_COLLECTOR
    expect(entries[2]).toMatchObject({
      terminal: 't3',
      telemetryStatus: AGENT_TELEMETRY_STATUSES.NO_COLLECTOR,
      usedTokens: null,
      windowTokens: null,
      windowPercent: null,
      compactPercent: null,
    });
  });

  it('E3-10: idle and done live agents retain their last valid measurement and original measuredAt', () => {
    const entries = normalizeAgentTelemetryEntries(
      {
        collectorConfigured: { claude: true, agy: true },
        terminals: [
          {
            terminal: 't10',
            state: 'live',
            engine: 'claude',
            pid: 3001,
            pidStartTicks: 88001,
            hcStatusState: 'idle',
            telemetryFile: {
              terminal: 't10',
              engine: 'claude',
              pid: 3001,
              pidStartTicks: 88001,
              model: 'claude-opus-4-6',
              state: 'idle',
              measuredAt: '2026-12-26T12:34:56Z',
              usedTokens: 64000,
              windowTokens: 200000,
              windowPercent: 32.0,
              compactPercent: 58.0,
            },
          },
          {
            terminal: 't11',
            state: 'live',
            engine: 'agy',
            pid: 3002,
            pidStartTicks: 88002,
            hcStatusState: 'done',
            telemetryFile: {
              terminal: 't11',
              engine: 'agy',
              pid: 3002,
              pidStartTicks: 88002,
              model: 'Gemini Neon (Medium)',
              state: 'done',
              measuredAt: '2026-12-26T11:15:00Z',
              usedTokens: 91000,
              windowTokens: 1000000,
              windowPercent: 9.1,
              compactPercent: null,
            },
          },
        ],
      },
      { nodePrefix: 'vm-1', includeProcessIdentity: true },
    );

    expect(entries[0]).toMatchObject({
      terminal: 't10',
      state: 'idle',
      telemetryStatus: 'MEASURED',
      usedTokens: 64000,
      windowPercent: 32,
      compactPercent: 58,
      measuredAt: '2026-12-26T12:34:56Z',
    });
    expect(entries[1]).toMatchObject({
      terminal: 't11',
      state: 'done',
      telemetryStatus: 'MEASURED',
      usedTokens: 91000,
      windowPercent: 9.1,
      compactPercent: null,
      measuredAt: '2026-12-26T11:15:00Z',
    });
  });

  it('E3-11: enforces strict terminal + pid + pidStartTicks identity and discards stale/reused/replaced files', () => {
    const entries = normalizeAgentTelemetryEntries(
      {
        collectorConfigured: { claude: true, agy: true },
        terminals: [
          // Closed terminal -> must not appear at all
          {
            terminal: 't0',
            state: 'finished',
            engine: 'claude',
            pid: 4000,
            pidStartTicks: 10000,
            telemetryFile: {
              terminal: 't0',
              engine: 'claude',
              pid: 4000,
              pidStartTicks: 10000,
              usedTokens: 50000,
            },
          },
          // Dead / replaced agent PID mismatch in same terminal
          {
            terminal: 't1',
            state: 'live',
            engine: 'claude',
            pid: 4002,
            pidStartTicks: 20002,
            telemetryFile: {
              terminal: 't1',
              engine: 'claude',
              pid: 4001,
              pidStartTicks: 20001,
              model: 'stale-model',
              sessionId: 'stale12345678',
              measuredAt: '2026-12-26T10:00:00Z',
              usedTokens: 88000,
              windowTokens: 200000,
              windowPercent: 44.0,
              compactPercent: 75.0,
            },
          },
          // Reused PID with different pidStartTicks
          {
            terminal: 't2',
            state: 'live',
            engine: 'agy',
            pid: 4003,
            pidStartTicks: 99999,
            telemetryFile: {
              terminal: 't2',
              engine: 'agy',
              pid: 4003,
              pidStartTicks: 11111,
              model: 'old-reused-model',
              sessionId: 'reused12345678',
              measuredAt: '2026-12-26T09:00:00Z',
              usedTokens: 77000,
              windowTokens: 1000000,
              windowPercent: 7.7,
            },
          },
          // Accepts pidStartTime alias when matching
          {
            terminal: 't3',
            state: 'live',
            engine: 'claude',
            pid: 4004,
            pidStartTime: 33333,
            telemetryFile: {
              terminal: 't3',
              engine: 'claude',
              pid: 4004,
              pidStartTime: 33333,
              model: 'claude-opus-4-6',
              usedTokens: 25000,
              windowTokens: 200000,
              windowPercent: 12.5,
              compactPercent: 25.0,
              measuredAt: '2026-12-26T14:55:00Z',
            },
          },
        ],
      },
      { nodePrefix: 'vm-1', includeProcessIdentity: true },
    );

    expect(entries.map((e) => e.terminal)).toEqual(['t1', 't2', 't3']);

    // t1 discarded stale file completely
    expect(entries[0]).toMatchObject({
      terminal: 't1',
      telemetryStatus: 'NOT_YET_MEASURED',
      model: null,
      sessionId: null,
      usedTokens: null,
      windowTokens: null,
      windowPercent: null,
      compactPercent: null,
      measuredAt: null,
      pid: 4002,
    });

    // t2 discarded reused-PID file completely
    expect(entries[1]).toMatchObject({
      terminal: 't2',
      telemetryStatus: 'NOT_YET_MEASURED',
      model: null,
      sessionId: null,
      usedTokens: null,
      windowPercent: null,
      measuredAt: null,
      pid: 4003,
    });

    // t3 matched via pidStartTime alias
    expect(entries[2]).toMatchObject({
      terminal: 't3',
      telemetryStatus: 'MEASURED',
      usedTokens: 25000,
      windowPercent: 12.5,
      compactPercent: 25,
    });
  });

  it('E3-12: offline node reports NODE_OFFLINE while remaining nodes succeed with exit 0', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              { name: 'vm-online', state: 'connected' },
              { name: 'vm-offline', state: 'disconnected' },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn(async () =>
        okExec(
          JSON.stringify({
            collectorConfigured: { claude: true, agy: true },
            terminals: [
              {
                terminal: 't5',
                state: 'live',
                engine: 'claude',
                pid: 7001,
                pidStartTicks: 12345,
                telemetryFile: {
                  terminal: 't5',
                  engine: 'claude',
                  pid: 7001,
                  pidStartTicks: 12345,
                  usedTokens: 12000,
                  windowTokens: 200000,
                  windowPercent: 6.0,
                  compactPercent: 12.0,
                  measuredAt: '2026-12-26T14:58:00Z',
                },
              },
            ],
          }),
        ),
      ),
    };

    const result = await getAgentsStatus(hc, {
      registry: makeRegistry(['vm-online', 'vm-offline']),
      now: fixedNow,
    });

    expect(exitCodeForAgentsStatus(result)).toBe(0);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok');
    expect(result.nodes[0]?.status).toBe('ok');
    expect(result.nodes[0]?.data?.agents).toHaveLength(1);
    expect(result.nodes[1]).toEqual({
      node: 'vm-offline',
      status: 'offline',
      reasonCode: TELEMETRY_REASON_CODES.OFFLINE,
      data: null,
    });
  });

  it('E3-13: two hung nodes resolve to timeout within bounded budget leaving 0 orphan hc processes', async () => {
    const dir = makeTempDir('kraal-agents-hung-');
    const pidFile = join(dir, 'pids.log');
    const fakeHc = join(dir, 'fake-hc');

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
    const startedAt = performance.now();
    const result = await getAgentsStatus(runner, {
      registry: makeRegistry(['vm-hung-1', 'vm-hung-2']),
      perNodeTimeoutMs: 300,
      totalTimeoutMs: 1_500,
      now: fixedNow,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1_500);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok');
    expect(result.nodes).toHaveLength(2);
    expect(result.nodes.every((n) => n.status === 'timeout')).toBe(true);
    expect(result.nodes.every((n) => n.reasonCode === TELEMETRY_REASON_CODES.TIMEOUT)).toBe(true);

    await new Promise((r) => setTimeout(r, 60));
    const pids = readFileSync(pidFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => Number.parseInt(line, 10));
    expect(pids).toHaveLength(2);
    for (const pid of pids) {
      expect(isPidAlive(pid)).toBe(false);
    }
  });

  it('E3-14: SIGTERM/SIGINT cancellation during hung collection leaves 0 orphan hc child processes', async () => {
    const dir = makeTempDir('kraal-agents-sigterm-');
    const pidFile = join(dir, 'pids.log');
    const fakeHc = join(dir, 'fake-hc');

    const hcScript = [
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
    writeFileSync(fakeHc, hcScript, 'utf8');
    chmodSync(fakeHc, 0o755);

    const nodesFile = join(dir, 'nodes.json');
    writeFileSync(
      nodesFile,
      JSON.stringify({ schemaVersion: '1', nodes: [{ name: 'vm-hung-1' }, { name: 'vm-hung-2' }] }),
      'utf8',
    );

    const runnerScript = join(dir, 'run-cancel.mjs');
    const distIndex = join(process.cwd(), 'dist', 'index.js');
    writeFileSync(
      runnerScript,
      [
        `import { createHcRunner, getAgentsStatus } from ${JSON.stringify(distIndex)};`,
        `const hc = createHcRunner({ binary: ${JSON.stringify(fakeHc)} });`,
        `await getAgentsStatus(hc, { nodesFile: ${JSON.stringify(nodesFile)}, perNodeTimeoutMs: 5000, totalTimeoutMs: 10000 });`,
      ].join('\n'),
      'utf8',
    );

    // Also test AbortSignal cancellation directly without needing dist build
    const controller = new AbortController();
    const abortPidFile = join(dir, 'abort-pids.log');
    const abortFakeHc = join(dir, 'abort-fake-hc');
    writeFileSync(
      abortFakeHc,
      hcScript.replace(JSON.stringify(pidFile), JSON.stringify(abortPidFile)),
      'utf8',
    );
    chmodSync(abortFakeHc, 0o755);

    const runner = createHcRunner({ binary: abortFakeHc });
    const pending = getAgentsStatus(runner, {
      registry: makeRegistry(['vm-hung-1', 'vm-hung-2']),
      perNodeTimeoutMs: 5_000,
      totalTimeoutMs: 10_000,
      signal: controller.signal,
      now: fixedNow,
    });

    const spawnedPids = await waitForFileLines(abortPidFile, 2, 2_000);
    expect(spawnedPids).toHaveLength(2);

    controller.abort(new Error('SIGINT'));
    const abortResult = await pending;
    expect(abortResult.ok).toBe(true);
    if (abortResult.ok) {
      expect(abortResult.nodes.every((n) => n.status === 'timeout')).toBe(true);
    }

    await new Promise((r) => setTimeout(r, 80));
    for (const pid of spawnedPids) {
      expect(isPidAlive(pid)).toBe(false);
    }

    // Real SIGTERM sent to a child node process running createHcRunner + getAgentsStatus
    // (runs whenever dist/index.js is built, including during pnpm check).
    if (existsSync(distIndex)) {
      const child = spawn(process.execPath, [runnerScript], { stdio: 'ignore' });
      const childHcPids = await waitForFileLines(pidFile, 2, 3_000);
      expect(childHcPids).toHaveLength(2);
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('close', () => resolve());
      });
      await new Promise((r) => setTimeout(r, 80));
      for (const pid of childHcPids) {
        expect(isPidAlive(pid)).toBe(false);
      }
    }
  });

  it('E3-15: --local mode reads local telemetry + local hc ls without nodes.json', async () => {
    const dir = makeTempDir('kraal-agents-local-');
    const homeDir = join(dir, 'home');
    const stateDir = join(dir, 'state');
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    writeFileSync(
      join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        statusLine: { command: '/usr/local/bin/kraal-telemetry-statusline claude' },
      }),
      'utf8',
    );
    writeFileSync(
      join(stateDir, 't15.json'),
      JSON.stringify({
        schemaVersion: '1',
        terminal: 't15',
        engine: 'claude',
        pid: 9100,
        pidStartTicks: 777001,
        sessionId: 'local123-4567',
        model: 'claude-opus-4-6',
        state: 'working',
        measuredAt: '2026-12-26T14:59:00Z',
        usedTokens: 30000,
        windowTokens: 200000,
        windowPercent: 15.0,
        compactPercent: 30.0,
      }),
      'utf8',
    );

    const procTable = new Map<number, LocalProcInfo>([
      [9000, { pid: 9000, comm: 'zsh', ppid: 100, startTicks: 777000 }],
      [9100, { pid: 9100, comm: 'claude', ppid: 9000, startTicks: 777001 }],
    ]);

    const hc: HcRunner = {
      machineLs: vi.fn(),
      execOnNode: vi.fn(),
      terminalLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            terminals: [
              { address: 't15', state: 'live', status: { state: 'working' } },
              { address: 't99', state: 'finished', status: { state: 'done' } },
            ],
          }),
        ),
      ),
    };

    const result = await getAgentsStatus(hc, {
      local: true,
      nodesFile: '/nonexistent/must/not/be/read/nodes.json',
      homeDir,
      stateDir,
      localTerminalInspect: vi.fn(async () => ({ pid: 9000, foregroundPid: 9100 })),
      readLocalProcTable: async () => procTable,
      now: fixedNow,
    });

    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(hc.execOnNode).not.toHaveBeenCalled();
    expect(hc.terminalLs).toHaveBeenCalledTimes(1);
    expect(exitCodeForAgentsStatus(result)).toBe(0);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected ok');

    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]?.node).toBe('local');
    expect(result.nodes[0]?.data?.agents).toEqual([
      {
        address: 't15',
        terminal: 't15',
        engine: 'claude',
        model: 'claude-opus-4-6',
        state: 'working',
        telemetryStatus: 'MEASURED',
        usedTokens: 30000,
        windowTokens: 200000,
        windowPercent: 15,
        compactPercent: 30,
        measuredAt: '2026-12-26T14:59:00Z',
        pid: 9100,
        sessionId: 'local123-4567',
      },
    ]);
  });

  it('E3-15 + D-A1-3: --local returns top-level HC_MISSING error (exit 1) when hc is missing and sanitizes invalid localNodeName', async () => {
    const hcMissing: HcRunner = {
      machineLs: vi.fn(),
      execOnNode: vi.fn(),
      terminalLs: vi.fn(async () => ({
        stdout: '',
        stderr: 'spawn hc ENOENT',
        exitCode: 127,
        durationMs: 1,
      })),
    };

    const missingResult = await getAgentsStatus(hcMissing, { local: true, now: fixedNow });
    expect(missingResult.ok).toBe(false);
    expect(exitCodeForAgentsStatus(missingResult)).toBe(1);
    if (missingResult.ok) throw new Error('Expected error');
    expect(missingResult.error.code).toBe(TELEMETRY_ERROR_CODES.HC_MISSING);

    const hcOk: HcRunner = {
      machineLs: vi.fn(),
      execOnNode: vi.fn(),
      terminalLs: vi.fn(async () => okExec(JSON.stringify({ terminals: [] }))),
    };
    const sanitizedNodeResult = await getAgentsStatus(hcOk, {
      local: true,
      localNodeName: 'bad node/name with spaces',
      now: fixedNow,
    });
    expect(sanitizedNodeResult.ok).toBe(true);
    if (!sanitizedNodeResult.ok) throw new Error('Expected ok');
    expect(sanitizedNodeResult.nodes[0]?.node).toBe('local');
  });

  it('E3-14 (--local): real hung hc get resolves on timeout and SIGTERM leaving 0 orphan hc processes', async () => {
    const dir = makeTempDir('kraal-agents-local-hung-');
    const timeoutPidFile = join(dir, 'timeout-pids.log');
    const sigtermPidFile = join(dir, 'sigterm-pids.log');
    const fakeHcTimeout = join(dir, 'fake-hc-timeout');
    const fakeHcSigterm = join(dir, 'fake-hc-sigterm');

    const makeFakeHcScript = (pidLogPath: string) =>
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "ls") {',
        '  process.stdout.write(JSON.stringify({ terminals: [{ address: "t15", state: "live", status: { state: "working" } }] }));',
        '  process.exit(0);',
        '}',
        'if (args[0] === "get") {',
        '  process.on("SIGTERM", () => {});',
        `  fs.appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + "\\n");`,
        '  setTimeout(() => {}, 30000);',
        '}',
      ].join('\n');

    writeFileSync(fakeHcTimeout, makeFakeHcScript(timeoutPidFile), 'utf8');
    chmodSync(fakeHcTimeout, 0o755);
    writeFileSync(fakeHcSigterm, makeFakeHcScript(sigtermPidFile), 'utf8');
    chmodSync(fakeHcSigterm, 0o755);

    // 1. Timeout path using real createDefaultLocalTerminalInspect (no mock)
    const runner = createHcRunner({ binary: fakeHcTimeout });
    const startedAt = performance.now();
    const timeoutResult = await getAgentsStatus(runner, {
      local: true,
      hcBinary: fakeHcTimeout,
      perNodeTimeoutMs: 300,
      totalTimeoutMs: 1_500,
      readLocalProcTable: async () => new Map(),
      now: fixedNow,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1_500);
    expect(timeoutResult.ok).toBe(false);
    if (!timeoutResult.ok) {
      expect(timeoutResult.error.code).toBe(TELEMETRY_ERROR_CODES.STATUS_TIMEOUT);
    }

    await new Promise((r) => setTimeout(r, 80));
    const timeoutPids = readFileSync(timeoutPidFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => Number.parseInt(line, 10));
    expect(timeoutPids).toHaveLength(1);
    expect(isPidAlive(timeoutPids[0]!)).toBe(false);

    // 2. Real SIGTERM path sent to child process while detached hc get is hung
    const distIndex = join(process.cwd(), 'dist', 'index.js');
    if (existsSync(distIndex)) {
      const childScript = join(dir, 'run-local-sigterm.mjs');
      writeFileSync(
        childScript,
        [
          `import { createHcRunner, getAgentsStatus } from ${JSON.stringify(distIndex)};`,
          `const hc = createHcRunner({ binary: ${JSON.stringify(fakeHcSigterm)} });`,
          `await getAgentsStatus(hc, { local: true, hcBinary: ${JSON.stringify(fakeHcSigterm)}, perNodeTimeoutMs: 5000, totalTimeoutMs: 10000 });`,
        ].join('\n'),
        'utf8',
      );

      const child = spawn(process.execPath, [childScript], { stdio: 'ignore' });
      const hcGetPids = await waitForFileLines(sigtermPidFile, 1, 3_000);
      expect(hcGetPids).toHaveLength(1);

      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('close', () => resolve());
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(isPidAlive(hcGetPids[0]!)).toBe(false);
    }
  });

  it('E3-16: closed allow-list strips raw hc/private fields and MCP projection omits pid and sessionId', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [
              {
                name: 'kraal-vm-1',
                state: 'connected',
                host: '198.51.100.42',
                logout_linger_user: 'alice',
              },
            ],
          }),
        ),
      ),
      execOnNode: vi.fn(async () =>
        okExec(
          JSON.stringify({
            collectorConfigured: { claude: true, agy: true },
            terminals: [
              {
                terminal: 't7',
                state: 'live',
                engine: 'claude',
                pid: 8888,
                pidStartTicks: 55555,
                cwd: '/home/alice/secret-project',
                where: 'ssh://alice@198.51.100.42:2222',
                name: 'secret-tab-name',
                telemetryFile: {
                  terminal: 't7',
                  engine: 'claude',
                  pid: 8888,
                  pidStartTicks: 55555,
                  sessionId: 'sess-12345678',
                  model: 'ssh alice@198.51.100.42 /home/alice/.ssh/id_ed25519',
                  state: 'working',
                  measuredAt: '2026-12-26T14:50:00Z',
                  usedTokens: 15000,
                  windowTokens: 200000,
                  windowPercent: 7.5,
                  compactPercent: 18.0,
                  cwd: '/home/alice/private',
                  email: 'alice@example.com',
                  quota: { '5h': { usedPercent: 10 } },
                },
              },
            ],
          }),
        ),
      ),
    };

    const cliResult = await getAgentsStatus(hc, {
      registry: makeRegistry(['kraal-vm-1']),
      now: fixedNow,
    });
    expect(cliResult.ok).toBe(true);
    if (!cliResult.ok) throw new Error('Expected ok');

    const cliJson = formatAgentsStatusJson(cliResult);
    const cliTable = formatAgentsStatusTable(cliResult);
    for (const output of [cliJson, cliTable]) {
      expect(output).not.toContain('/home/alice');
      expect(output).not.toContain('198.51.100.42');
      expect(output).not.toContain('alice@example.com');
      expect(output).not.toContain('secret-project');
      expect(output).not.toContain('secret-tab-name');
      expect(output).not.toContain('id_ed25519');
      expect(output).not.toContain('quota');
      expect(output).not.toContain('where');
    }

    // CLI includes pid & sessionId, rejects poisoned model to null
    const cliAgent = cliResult.nodes[0]!.data!.agents[0]!;
    expect(cliAgent.model).toBeNull();
    expect(cliAgent.pid).toBe(8888);
    expect(cliAgent.sessionId).toBe('sess-12345678');

    // MCP projection omits pid and sessionId completely
    const mcpFromStrip = stripSensitiveAgentFieldsForMcp(cliResult);
    expect(mcpFromStrip.ok).toBe(true);
    if (!mcpFromStrip.ok) throw new Error('Expected ok');
    const mcpAgent = mcpFromStrip.nodes[0]!.data!.agents[0]!;
    expect('pid' in mcpAgent).toBe(false);
    expect('sessionId' in mcpAgent).toBe(false);
    expect(JSON.stringify(mcpFromStrip)).not.toContain('sess-12345678');

    // includeProcessIdentity: false option also omits pid and sessionId
    const mcpDirect = await getAgentsStatus(hc, {
      registry: makeRegistry(['kraal-vm-1']),
      includeProcessIdentity: false,
      now: fixedNow,
    });
    expect(mcpDirect.ok).toBe(true);
    if (!mcpDirect.ok) throw new Error('Expected ok');
    const directAgent = mcpDirect.nodes[0]!.data!.agents[0]!;
    expect('pid' in directAgent).toBe(false);
    expect('sessionId' in directAgent).toBe(false);
  });

  it('parses Linux /proc/<pid>/stat with spaces/parentheses in comm and locates live agents in process trees', () => {
    const parsed = parseProcStat(
      '12345 (my (weird) proc) S 1000 12345 1000 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 9876543 100 50',
    );
    expect(parsed).toEqual({ comm: 'my (weird) proc', ppid: 1000, startTicks: 9876543 });

    const procTable = new Map<number, LocalProcInfo>([
      [100, { pid: 100, comm: 'bash', ppid: 1, startTicks: 1000 }],
      [200, { pid: 200, comm: 'agy', ppid: 100, startTicks: 2000 }],
      [300, { pid: 300, comm: 'node', ppid: 200, startTicks: 3000 }],
      [400, { pid: 400, comm: 'bash', ppid: 1, startTicks: 4000 }],
    ]);

    expect(findLiveAgentInProcTable(procTable, 100, 300)?.pid).toBe(200);
    expect(findLiveAgentInProcTable(procTable, 100, undefined)?.pid).toBe(200);
    expect(findLiveAgentInProcTable(procTable, 400, undefined)).toBeNull();
  });

  it('formats human table with grouped nodes, dashes for unknown compactPercent, and error output', () => {
    const table = formatAgentsStatusTable({
      ok: true,
      schemaVersion: '1',
      checkedAt: '2026-12-26T15:00:00.000Z',
      durationMs: 42,
      source: 'agents',
      nodes: [
        {
          node: 'vm-1',
          status: 'ok',
          reasonCode: TELEMETRY_REASON_CODES.OK,
          latencyMs: 30,
          data: {
            agents: [
              {
                address: 'vm-1/t9',
                terminal: 't9',
                engine: 'agy',
                model: 'Gemini Neon (Medium)',
                state: 'working',
                telemetryStatus: 'MEASURED',
                usedTokens: 50000,
                windowTokens: 1000000,
                windowPercent: 5.0,
                compactPercent: null,
                measuredAt: '2026-12-26T14:59:00Z',
              },
            ],
          },
        },
        {
          node: 'vm-2',
          status: 'offline',
          reasonCode: TELEMETRY_REASON_CODES.OFFLINE,
          data: null,
        },
      ],
    });

    expect(table).toContain('Node: vm-1 [OK · TELEMETRY_OK] (30ms)');
    expect(table).toContain('vm-1/t9');
    expect(table).toContain('5.0%');
    expect(table).toContain('—');
    expect(table).toContain('Node: vm-2 [OFFLINE · NODE_OFFLINE]');
    expect(table).toContain('Total: 1 agent(s) across 2 node(s) in 42ms');

    const errText = formatAgentsStatusTable({
      ok: false,
      schemaVersion: '1',
      checkedAt: '2026-12-26T15:00:00.000Z',
      durationMs: 5,
      source: 'agents',
      error: {
        code: TELEMETRY_ERROR_CODES.NODE_REGISTRY_MISSING,
        message: 'Missing nodes.json',
      },
    });
    expect(errText).toBe('Error [NODE_REGISTRY_MISSING]: Missing nodes.json\n');
  });
});

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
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

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { HcExecResult, HcRunner } from '../src/hc/index.js';
import { createKraalMcpServer, MCP_TOOL_NAMES } from '../src/mcp/index.js';
import type { NodeCheckReport, NodesStatusReport, NodesStatusResult } from '../src/node/index.js';
import { getAgentsStatus } from '../src/telemetry/index.js';
import type {
  AgentsStatusReport,
  McpAgentsStatusReport,
  McpAgentsStatusResult,
} from '../src/telemetry/index.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binPath = resolve(repoRoot, 'dist/bin/kraalctl.js');

const SENSITIVE_SENTINELS = [
  '198.51.100.42',
  '203.0.113.77',
  'synthetic-user',
  '/home/synthetic-user',
  'id_ed25519',
  'ssh -i',
  '2222',
  'github_pat_SYNTHETIC_SECRET_1234567890',
  'synthetic-dev@example.invalid',
  'secret-project-cwd',
  'secret-where-label',
  'secret-tab-title',
];

const SYNTHETIC_SESSION_ID = 'sess_synthetic_secret_0123456789';
const SYNTHETIC_REMOTE_PID = 424242;

async function waitForLiveProc(
  child: ChildProcess,
  expectedComm: string,
  timeoutMs = 5_000,
): Promise<{ pid: number; startTicks: number }> {
  const pid = child.pid;
  if (pid === undefined) {
    throw new Error('Spawned child process has no pid');
  }
  const deadline = Date.now() + timeoutMs;
  let lastComm = '';
  while (Date.now() <= deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Child process ${pid} exited early with code ${child.exitCode}`);
    }
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const lp = stat.indexOf('(');
      const rp = stat.lastIndexOf(')');
      if (lp >= 0 && rp > lp) {
        lastComm = stat.slice(lp + 1, rp);
        if (lastComm === expectedComm) {
          const rest = stat.slice(rp + 2).split(' ');
          const ticks = Number(rest[19]);
          if (Number.isSafeInteger(ticks) && ticks > 0) {
            return { pid, startTicks: ticks };
          }
        }
      }
    } catch {
      // retry until proc entry settles or deadline expires
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  throw new Error(
    `Timed out waiting for pid ${pid} comm="${expectedComm}" (last comm="${lastComm}")`,
  );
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

function okExec(stdout: string, durationMs = 12): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

function assertNoSensitiveLeak(serialized: string): void {
  for (const sentinel of SENSITIVE_SENTINELS) {
    expect(serialized).not.toContain(sentinel);
  }
}

function createHealthyMockHc(): HcRunner {
  const machinesJson = JSON.stringify({
    machines: [
      {
        name: 'lab-node-1',
        state: 'connected',
        version: '0.10.2',
        keeps_running_after_logout: true,
        host: '198.51.100.42',
        target: 'ssh -i /home/synthetic-user/.ssh/id_ed25519 -p 2222 synthetic-user@198.51.100.42',
        logout_linger_user: 'synthetic-user',
      },
    ],
  });

  return {
    machineLs: vi.fn(async () => okExec(machinesJson)),
    execOnNode: vi.fn(async (_node, command) => {
      const cmd = command.join(' ');
      if (cmd === 'true') {
        return okExec('', 8);
      }
      if (cmd.includes('HC_LS=')) {
        return okExec(
          [
            'UID=1000',
            'HOME_DIR=/home/synthetic-user',
            'XDG_RUNTIME_DIR=/run/user/1000',
            'RUN_USER_SOCK=yes',
            'FALLBACK_SOCK=no',
            'HC_LS=ok',
          ].join('\n') + '\n',
        );
      }
      if (cmd.includes('apparmor_restrict_unprivileged_userns')) {
        return okExec('STATE=present\nVALUE=1\n');
      }
      if (cmd.includes('SUDO=')) {
        return okExec('UID=1000\nSUDO=denied\nGROUPS=synthetic-user users\n');
      }
      if (cmd.includes('NODE_VERSION=')) {
        return okExec(
          [
            'HOME_DIR=/home/synthetic-user',
            'SHELL_BIN=/home/synthetic-user/.local/bin/zsh',
            'SHELL_INTERACTIVE=ok',
            'SHELL_RC=0',
            'DNS=ok',
            'HTTPS=ok',
            'NODE_VERSION=v26.1.0',
            'PNPM_VERSION=12.21.0',
            'GH_VERSION=gh version 2.65.0',
          ].join('\n') + '\n',
        );
      }
      if (cmd.includes('LAUNCHER_PROBE_RC=')) {
        return okExec(
          [
            'HOME_DIR=/home/synthetic-user',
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
            'BIN_codex=ok',
            'SHELL_BIN=/home/synthetic-user/.local/bin/zsh',
            'LAUNCHER_agy-coord=ok',
            'LAUNCHER_agy-build=ok',
            'LAUNCHER_agy-qa=ok',
            'LAUNCHER_PROBE_RC=0',
          ].join('\n') + '\n',
        );
      }
      if (cmd.includes('GH_AUTH=')) {
        return okExec(
          [
            'GH_AUTH=ok',
            'GH_TOKEN_CLASS=fine_grained',
            'AUTH_claude=authenticated',
            'AUTH_codex=authenticated',
            'AUTH_agy=authenticated',
          ].join('\n') + '\n',
        );
      }
      if (cmd.includes('TELEMETRY_%s')) {
        return okExec('TELEMETRY_CLAUDE=configured\nTELEMETRY_AGY=absent\n');
      }
      if (cmd.includes('collectorConfigured')) {
        return okExec(
          JSON.stringify({
            collectorConfigured: { claude: true, agy: false },
            terminals: [
              {
                terminal: 't10',
                state: 'live',
                engine: 'claude',
                pid: SYNTHETIC_REMOTE_PID,
                pidStartTicks: 987654,
                hcStatusState: 'working',
                cwd: '/home/synthetic-user/secret-project-cwd',
                where: 'secret-where-label',
                name: 'secret-tab-title',
                telemetryFile: {
                  schemaVersion: 1,
                  terminal: 't10',
                  engine: 'claude',
                  pid: SYNTHETIC_REMOTE_PID,
                  pidStartTicks: 987654,
                  sessionId: SYNTHETIC_SESSION_ID,
                  model: 'claude-sonnet-4-6',
                  state: 'working',
                  usedTokens: 64_000,
                  windowTokens: 200_000,
                  windowPercent: 32,
                  compactPercent: 40,
                  measuredAt: '2026-12-26T16:00:00Z',
                  cwd: '/home/synthetic-user/secret-project-cwd',
                  where: 'secret-where-label',
                  name: 'secret-tab-title',
                  email: 'synthetic-dev@example.invalid',
                  ssh: 'ssh -i /home/synthetic-user/.ssh/id_ed25519 -p 2222 synthetic-user@198.51.100.42',
                },
              },
            ],
          }),
        );
      }
      return okExec('');
    }),
    terminalLs: vi.fn(async () => okExec(JSON.stringify({ terminals: [] }))),
  };
}

function extractTextContent(result: { content?: unknown }): string {
  const items = Array.isArray(result.content) ? result.content : [];
  const textItem = items.find(
    (item): item is { type: 'text'; text: string } =>
      typeof item === 'object' &&
      item !== null &&
      (item as { type?: unknown }).type === 'text' &&
      typeof (item as { text?: unknown }).text === 'string',
  );
  if (!textItem) {
    throw new Error('Expected text content in MCP tool result');
  }
  return textItem.text;
}

describe('Kraal read-only MCP server (InMemoryTransport)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];
  const spawnedChildren: ChildProcess[] = [];
  const originalNodesFile = process.env['KRAAL_NODES_FILE'];
  const originalXdgStateHome = process.env['XDG_STATE_HOME'];
  const originalHome = process.env['HOME'];

  function setTempNodesRegistry(names: string[]): void {
    const dir = mkdtempSync(join(tmpdir(), 'kraal-mcp-nodes-'));
    tempDirs.push(dir);
    const file = join(dir, 'nodes.json');
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: '1', nodes: names.map((name) => ({ name })) }),
      'utf8',
    );
    process.env['KRAAL_NODES_FILE'] = file;
  }

  afterEach(async () => {
    if (originalNodesFile === undefined) {
      delete process.env['KRAAL_NODES_FILE'];
    } else {
      process.env['KRAAL_NODES_FILE'] = originalNodesFile;
    }
    if (originalXdgStateHome === undefined) {
      delete process.env['XDG_STATE_HOME'];
    } else {
      process.env['XDG_STATE_HOME'] = originalXdgStateHome;
    }
    if (originalHome === undefined) {
      delete process.env['HOME'];
    } else {
      process.env['HOME'] = originalHome;
    }
    while (spawnedChildren.length > 0) {
      const child = spawnedChildren.pop()!;
      try {
        if (child.pid !== undefined) {
          process.kill(-child.pid, 'SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
      }
    }
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function connectClient(hc: HcRunner): Promise<Client> {
    const server = createKraalMcpServer({ hc, version: '0.1.0-test' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'kraal-test-client', version: '1.0.0' });

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    cleanups.push(async () => {
      await client.close();
      await server.close();
    });

    return client;
  }

  it('exposes ONLY kraal_agent_status, kraal_node_status, and kraal_node_check with strict read-only annotations', async () => {
    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual([
      MCP_TOOL_NAMES.AGENT_STATUS,
      MCP_TOOL_NAMES.NODE_CHECK,
      MCP_TOOL_NAMES.NODE_STATUS,
    ]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    }

    const nodeStatusTool = tools.find((t) => t.name === MCP_TOOL_NAMES.NODE_STATUS);
    expect(nodeStatusTool?.description).toBe(
      'Read-only reachability status for all registered Kraal nodes.',
    );
  });

  it.each([
    { label: 'whitespace inside node name', args: { node: 'bad node' } },
    { label: 'leading hyphen flag', args: { node: '--flag' } },
    { label: 'short hyphen flag', args: { node: '-n' } },
    { label: 'empty string', args: { node: '' } },
    { label: 'leading whitespace', args: { node: ' lab-node-1' } },
    { label: 'trailing whitespace', args: { node: 'lab-node-1 ' } },
    { label: 'unexpected extra field', args: { node: 'lab-node-1', extra: 'nope' } },
  ])('rejects invalid kraal_node_check input ($label) before touching hc', async ({ args }) => {
    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.NODE_CHECK,
      arguments: args,
    });

    expect(result.isError).toBe(true);
    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(hc.execOnNode).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'timeout below min', args: { timeoutMs: 50 } },
    { label: 'timeout above max', args: { timeoutMs: 700_000 } },
    { label: 'non-integer timeout', args: { timeoutMs: 250.5 } },
    { label: 'unexpected extra field', args: { timeoutMs: 1000, cmd: 'rm -rf /' } },
  ])('rejects invalid kraal_node_status input ($label) before touching hc', async ({ args }) => {
    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.NODE_STATUS,
      arguments: args,
    });

    expect(result.isError).toBe(true);
    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(hc.execOnNode).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'timeout below min', args: { timeoutMs: 50 } },
    { label: 'timeout above max', args: { timeoutMs: 700_000 } },
    { label: 'non-integer timeout', args: { timeoutMs: 250.5 } },
    { label: 'perNodeTimeoutMs below min', args: { perNodeTimeoutMs: 10 } },
    { label: 'totalTimeoutMs above max', args: { totalTimeoutMs: 900_000 } },
    { label: 'non-boolean local flag', args: { local: 'true' } },
    { label: 'unexpected extra field', args: { local: true, cmd: 'rm -rf /' } },
  ])('rejects invalid kraal_agent_status input ($label) before touching hc', async ({ args }) => {
    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.AGENT_STATUS,
      arguments: args,
    });

    expect(result.isError).toBe(true);
    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(hc.execOnNode).not.toHaveBeenCalled();
    expect(hc.terminalLs).not.toHaveBeenCalled();
  });

  it('returns fleet kraal_agent_status with pid and sessionId strictly omitted (unlike CLI) and zero private leakage', async () => {
    setTempNodesRegistry(['lab-node-1']);
    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const mcpResult = await client.callTool({
      name: MCP_TOOL_NAMES.AGENT_STATUS,
      arguments: {},
    });
    expect(mcpResult.isError).toBeFalsy();
    const mcpText = extractTextContent(mcpResult);
    assertNoSensitiveLeak(mcpText);
    expect(mcpText).not.toContain(SYNTHETIC_SESSION_ID);
    expect(mcpText).not.toContain(String(SYNTHETIC_REMOTE_PID));

    const mcpPayload = JSON.parse(mcpText) as McpAgentsStatusReport;
    expect(mcpPayload.ok).toBe(true);
    expect(mcpPayload.source).toBe('agents');
    expect(mcpPayload.nodes).toHaveLength(1);
    const nodeEntry = mcpPayload.nodes[0]!;
    expect(nodeEntry.node).toBe('lab-node-1');
    expect(nodeEntry.status).toBe('ok');
    expect(nodeEntry.data?.agents).toHaveLength(1);

    const mcpAgent = nodeEntry.data!.agents[0]! as Record<string, unknown>;
    expect(mcpAgent['address']).toBe('lab-node-1/t10');
    expect(mcpAgent['terminal']).toBe('t10');
    expect(mcpAgent['engine']).toBe('claude');
    expect(mcpAgent['model']).toBe('claude-sonnet-4-6');
    expect(mcpAgent['state']).toBe('working');
    expect(mcpAgent['telemetryStatus']).toBe('MEASURED');
    expect(mcpAgent['usedTokens']).toBe(64_000);
    expect(mcpAgent['windowTokens']).toBe(200_000);
    expect(mcpAgent['windowPercent']).toBe(32);
    expect(mcpAgent['compactPercent']).toBe(40);
    expect('pid' in mcpAgent).toBe(false);
    expect('sessionId' in mcpAgent).toBe(false);
    expect('cwd' in mcpAgent).toBe(false);
    expect('where' in mcpAgent).toBe(false);
    expect('name' in mcpAgent).toBe(false);

    // Confirm CLI core default includes pid and sessionId for the same probe
    const cliResult = await getAgentsStatus(hc);
    expect(cliResult.ok).toBe(true);
    if (cliResult.ok) {
      const cliAgent = cliResult.nodes[0]!.data!.agents[0]!;
      expect(cliAgent.pid).toBe(SYNTHETIC_REMOTE_PID);
      expect(cliAgent.sessionId).toBe(SYNTHETIC_SESSION_ID);
    }
  });

  it('supports kraal_agent_status with local: true without nodes.json, omitting pid and sessionId and leaking zero private fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kraal-mcp-local-agents-'));
    tempDirs.push(dir);
    process.env['KRAAL_NODES_FILE'] = join(dir, 'nonexistent', 'nodes.json');
    process.env['HOME'] = join(dir, 'home');
    process.env['XDG_STATE_HOME'] = join(dir, 'state');

    const agentBinDir = join(dir, 'bin');
    const telemetryDir = join(dir, 'state', 'kraal', 'telemetry', 'agents');
    mkdirSync(agentBinDir, { recursive: true });
    mkdirSync(telemetryDir, { recursive: true });

    const fakeClaudePath = join(agentBinDir, 'claude');
    writeFileSync(fakeClaudePath, '#!/bin/sh\nsleep 30\n', 'utf8');
    chmodSync(fakeClaudePath, 0o755);
    const child = spawn(fakeClaudePath, [], { detached: true, stdio: 'ignore' });
    spawnedChildren.push(child);
    const { pid: childPid, startTicks } = await waitForLiveProc(child, 'claude');

    writeFileSync(
      join(telemetryDir, 't01.json'),
      JSON.stringify({
        schemaVersion: 1,
        terminal: 't01',
        engine: 'claude',
        pid: childPid,
        pidStartTicks: startTicks,
        sessionId: SYNTHETIC_SESSION_ID,
        model: 'claude-opus-4-7',
        state: 'working',
        usedTokens: 50_000,
        windowTokens: 200_000,
        windowPercent: 25,
        compactPercent: 31.3,
        measuredAt: '2026-12-26T16:10:00Z',
        cwd: '/home/synthetic-user/secret-project-cwd',
        email: 'synthetic-dev@example.invalid',
      }),
      'utf8',
    );

    const hc: HcRunner = {
      machineLs: vi.fn(async () => {
        throw new Error('machineLs must not be called in local mode');
      }),
      execOnNode: vi.fn(async () => {
        throw new Error('execOnNode must not be called in local mode');
      }),
      terminalLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            terminals: [
              {
                address: 't01',
                state: 'live',
                pid: childPid,
                status: { state: 'working' },
                cwd: '/home/synthetic-user/secret-project-cwd',
                where: 'secret-where-label',
                name: 'secret-tab-title',
              },
            ],
          }),
        ),
      ),
    };
    const client = await connectClient(hc);

    const mcpResult = await client.callTool({
      name: MCP_TOOL_NAMES.AGENT_STATUS,
      arguments: { local: true },
    });
    expect(mcpResult.isError).toBeFalsy();
    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(hc.execOnNode).not.toHaveBeenCalled();
    expect(hc.terminalLs).toHaveBeenCalledTimes(1);

    const mcpText = extractTextContent(mcpResult);
    assertNoSensitiveLeak(mcpText);
    expect(mcpText).not.toContain(SYNTHETIC_SESSION_ID);

    const mcpPayload = JSON.parse(mcpText) as McpAgentsStatusReport;
    expect(mcpPayload.ok).toBe(true);
    expect(mcpPayload.nodes).toHaveLength(1);
    expect(mcpPayload.nodes[0]?.node).toBe('local');
    expect(mcpPayload.nodes[0]?.data?.agents).toHaveLength(1);

    const mcpAgent = mcpPayload.nodes[0]!.data!.agents[0]! as Record<string, unknown>;
    expect(mcpAgent['terminal']).toBe('t01');
    expect(mcpAgent['engine']).toBe('claude');
    expect(mcpAgent['telemetryStatus']).toBe('MEASURED');
    expect(mcpAgent['usedTokens']).toBe(50_000);
    expect(mcpAgent['compactPercent']).toBe(31.3);
    expect('pid' in mcpAgent).toBe(false);
    expect('sessionId' in mcpAgent).toBe(false);
    expect('cwd' in mcpAgent).toBe(false);
    expect('where' in mcpAgent).toBe(false);
    expect('name' in mcpAgent).toBe(false);

    // Confirm CLI core default includes pid and sessionId in local mode
    const cliResult = await getAgentsStatus(hc, { local: true });
    expect(cliResult.ok).toBe(true);
    if (cliResult.ok) {
      const cliAgent = cliResult.nodes[0]!.data!.agents[0]!;
      expect(cliAgent.pid).toBe(childPid);
      expect(cliAgent.sessionId).toBe(SYNTHETIC_SESSION_ID);
    }
  });

  it('returns isError=true with NODE_REGISTRY_MISSING and zero path leakage when nodes.json is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kraal-mcp-missing-synthetic-user-'));
    tempDirs.push(dir);
    process.env['KRAAL_NODES_FILE'] = join(dir, 'home', 'synthetic-user', 'nodes.json');

    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.AGENT_STATUS,
      arguments: {},
    });

    expect(result.isError).toBe(true);
    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(hc.execOnNode).not.toHaveBeenCalled();
    const text = extractTextContent(result);
    assertNoSensitiveLeak(text);

    const payload = JSON.parse(text) as McpAgentsStatusResult;
    expect(payload.ok).toBe(false);
    if (!payload.ok) {
      expect(payload.error.code).toBe('NODE_REGISTRY_MISSING');
    }
  });

  it('returns isError=true with NODE_REGISTRY_INVALID and zero private leakage when nodes.json is malformed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kraal-mcp-bad-registry-'));
    tempDirs.push(dir);
    const badFile = join(dir, 'nodes.json');
    writeFileSync(
      badFile,
      '{ bad json /home/synthetic-user 198.51.100.42 synthetic-dev@example.invalid',
      'utf8',
    );
    process.env['KRAAL_NODES_FILE'] = badFile;

    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.AGENT_STATUS,
      arguments: {},
    });

    expect(result.isError).toBe(true);
    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(hc.execOnNode).not.toHaveBeenCalled();
    const text = extractTextContent(result);
    assertNoSensitiveLeak(text);

    const payload = JSON.parse(text) as McpAgentsStatusResult;
    expect(payload.ok).toBe(false);
    if (!payload.ok) {
      expect(payload.error.code).toBe('NODE_REGISTRY_INVALID');
    }
  });

  it('rejects unknown node with clean structured isError payload and zero private leakage', async () => {
    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.NODE_CHECK,
      arguments: { node: 'nonexistent-node' },
    });

    expect(result.isError).toBe(true);
    const text = extractTextContent(result);
    assertNoSensitiveLeak(text);

    const parsed = JSON.parse(text) as {
      ok: boolean;
      error: { code: string; message: string };
      report: NodeCheckReport;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe('NODE_NOT_FOUND');
    expect(parsed.report.node).toBe('nonexistent-node');
    expect(parsed.report.overallStatus).toBe('fail');
    expect(hc.execOnNode).not.toHaveBeenCalled();
  });

  it('returns structured node status and node check results with zero private leakage', async () => {
    setTempNodesRegistry(['lab-node-1']);
    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const statusResult = await client.callTool({
      name: MCP_TOOL_NAMES.NODE_STATUS,
      arguments: {},
    });
    expect(statusResult.isError).toBeFalsy();
    const statusText = extractTextContent(statusResult);
    assertNoSensitiveLeak(statusText);

    const statusPayload = JSON.parse(statusText) as NodesStatusReport;
    expect(statusPayload.ok).toBe(true);
    expect(statusPayload.schemaVersion).toBe('1');
    expect(statusPayload.nodes).toHaveLength(1);
    expect(statusPayload.nodes[0]?.name).toBe('lab-node-1');
    expect(statusPayload.nodes[0]?.status).toBe('online');

    const checkResult = await client.callTool({
      name: MCP_TOOL_NAMES.NODE_CHECK,
      arguments: { node: 'lab-node-1' },
    });
    expect(checkResult.isError).toBeFalsy();
    const checkText = extractTextContent(checkResult);
    assertNoSensitiveLeak(checkText);

    const checkPayload = JSON.parse(checkText) as NodeCheckReport;
    expect(checkPayload.node).toBe('lab-node-1');
    expect(checkPayload.overallStatus).toBe('pass');
    expect(checkPayload.checks).toHaveLength(8);
  });

  it('returns isError=true when kraal_node_status reports hc error', async () => {
    setTempNodesRegistry(['lab-node-1']);
    const hc: HcRunner = {
      machineLs: vi.fn(async () => ({
        stdout: '',
        stderr:
          'ssh -i /home/synthetic-user/.ssh/id_ed25519 -p 2222 synthetic-user@198.51.100.42: github_pat_SYNTHETIC_SECRET_1234567890',
        exitCode: 127,
        durationMs: 5,
      })),
      execOnNode: vi.fn(),
    };
    const client = await connectClient(hc);

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.NODE_STATUS,
      arguments: {},
    });

    expect(result.isError).toBe(true);
    const text = extractTextContent(result);
    assertNoSensitiveLeak(text);

    const payload = JSON.parse(text) as NodesStatusResult;
    expect(payload.ok).toBe(false);
    if (!payload.ok) {
      expect(payload.error.code).toBe('HC_MISSING');
    }
  });

  it('sanitizes unexpected exceptions thrown by hc runner without leaking private data', async () => {
    setTempNodesRegistry(['lab-node-1']);
    const secretError = new Error(
      'boom ssh -i /home/synthetic-user/.ssh/id_ed25519 -p 2222 synthetic-user@198.51.100.42 github_pat_SYNTHETIC_SECRET_1234567890',
    );
    const hc: HcRunner = {
      machineLs: vi.fn(async () => {
        throw secretError;
      }),
      execOnNode: vi.fn(async () => {
        throw secretError;
      }),
    };
    const client = await connectClient(hc);

    const statusResult = await client.callTool({
      name: MCP_TOOL_NAMES.NODE_STATUS,
      arguments: {},
    });
    expect(statusResult.isError).toBe(true);
    const statusText = extractTextContent(statusResult);
    assertNoSensitiveLeak(statusText);
    expect(JSON.parse(statusText)).toMatchObject({
      ok: false,
      error: { code: 'HC_EXEC_FAILED' },
    });

    const checkResult = await client.callTool({
      name: MCP_TOOL_NAMES.NODE_CHECK,
      arguments: { node: 'lab-node-1' },
    });
    expect(checkResult.isError).toBe(true);
    const checkText = extractTextContent(checkResult);
    assertNoSensitiveLeak(checkText);
    expect(JSON.parse(checkText)).toMatchObject({
      ok: false,
      error: { code: 'MCP_TOOL_ERROR' },
    });

    const agentResult = await client.callTool({
      name: MCP_TOOL_NAMES.AGENT_STATUS,
      arguments: {},
    });
    expect(agentResult.isError).toBe(true);
    const agentText = extractTextContent(agentResult);
    assertNoSensitiveLeak(agentText);
    expect(JSON.parse(agentText)).toMatchObject({
      ok: false,
      error: { code: 'HC_EXEC_FAILED' },
    });
  });
});

describe('kraalctl mcp end-to-end over stdio (real compiled binary + stub hc)', () => {
  const tempDirs: string[] = [];

  beforeAll(() => {
    if (isDistMissingOrStale(binPath)) {
      execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'pipe' });
    }
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createStubHcEnv(): { stubDir: string; logFile: string; env: Record<string, string> } {
    const stubDir = mkdtempSync(join(tmpdir(), 'kraal-mcp-stub-hc-'));
    tempDirs.push(stubDir);
    const logFile = join(stubDir, 'hc-invocations.log');
    const stubScript = join(stubDir, 'hc');

    const scriptContent = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');

if (args[0] === 'ls' && args[1] === '--json') {
  process.stdout.write(JSON.stringify({ terminals: [] }) + '\\n');
  process.exit(0);
}

if (args[0] === 'machine' && args[1] === 'ls') {
  process.stdout.write(JSON.stringify({
    machines: [
      {
        name: 'lab-node-1',
        state: 'connected',
        version: '0.10.2',
        keeps_running_after_logout: true,
        host: '198.51.100.42',
        target: 'ssh -i /home/synthetic-user/.ssh/id_ed25519 -p 2222 synthetic-user@198.51.100.42',
        logout_linger_user: 'synthetic-user'
      }
    ]
  }));
  process.exit(0);
}

if (args[0] === 'exec') {
  const cmd = args.join(' ');
  if (args[args.length - 1] === 'true') {
    process.exit(0);
  }
  if (cmd.includes('HC_LS=')) {
    process.stdout.write([
      'UID=1000',
      'HOME_DIR=/home/synthetic-user',
      'XDG_RUNTIME_DIR=/run/user/1000',
      'RUN_USER_SOCK=yes',
      'FALLBACK_SOCK=no',
      'HC_LS=ok'
    ].join('\\n') + '\\n');
    process.exit(0);
  }
  if (cmd.includes('apparmor_restrict_unprivileged_userns')) {
    process.stdout.write('STATE=present\\nVALUE=1\\n');
    process.exit(0);
  }
  if (cmd.includes('SUDO=')) {
    process.stdout.write('UID=1000\\nSUDO=denied\\nGROUPS=synthetic-user users\\n');
    process.exit(0);
  }
  if (cmd.includes('NODE_VERSION=')) {
    process.stdout.write([
      'HOME_DIR=/home/synthetic-user',
      'SHELL_BIN=/home/synthetic-user/.local/bin/zsh',
      'SHELL_INTERACTIVE=ok',
      'SHELL_RC=0',
      'DNS=ok',
      'HTTPS=ok',
      'NODE_VERSION=v26.1.0',
      'PNPM_VERSION=12.21.0',
      'GH_VERSION=gh version 2.65.0'
    ].join('\\n') + '\\n');
    process.exit(0);
  }
  if (cmd.includes('LAUNCHER_PROBE_RC=')) {
    process.stdout.write([
      'HOME_DIR=/home/synthetic-user',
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
      'BIN_codex=ok',
      'SHELL_BIN=/home/synthetic-user/.local/bin/zsh',
      'LAUNCHER_agy-coord=ok',
      'LAUNCHER_agy-build=ok',
      'LAUNCHER_agy-qa=ok',
      'LAUNCHER_PROBE_RC=0'
    ].join('\\n') + '\\n');
    process.exit(0);
  }
  if (cmd.includes('GH_AUTH=')) {
    process.stdout.write([
      'GH_AUTH=ok',
      'GH_TOKEN_CLASS=fine_grained',
      'AUTH_claude=authenticated',
      'AUTH_codex=authenticated',
      'AUTH_agy=authenticated'
    ].join('\\n') + '\\n');
    process.exit(0);
  }
  if (cmd.includes('TELEMETRY_%s')) {
    process.stdout.write('TELEMETRY_CLAUDE=configured\\nTELEMETRY_AGY=absent\\n');
    process.exit(0);
  }
  if (cmd.includes('collectorConfigured')) {
    process.stdout.write(JSON.stringify({
      collectorConfigured: { claude: true, agy: false },
      terminals: [
        {
          terminal: 't10',
          state: 'live',
          engine: 'claude',
          pid: ${SYNTHETIC_REMOTE_PID},
          pidStartTicks: 987654,
          hcStatusState: 'working',
          cwd: '/home/synthetic-user/secret-project-cwd',
          where: 'secret-where-label',
          name: 'secret-tab-title',
          telemetryFile: {
            schemaVersion: 1,
            terminal: 't10',
            engine: 'claude',
            pid: ${SYNTHETIC_REMOTE_PID},
            pidStartTicks: 987654,
            sessionId: ${JSON.stringify(SYNTHETIC_SESSION_ID)},
            model: 'claude-sonnet-4-6',
            state: 'working',
            usedTokens: 64000,
            windowTokens: 200000,
            windowPercent: 32,
            compactPercent: 40,
            measuredAt: '2026-12-26T16:00:00Z',
            cwd: '/home/synthetic-user/secret-project-cwd',
            email: 'synthetic-dev@example.invalid'
          }
        }
      ]
    }) + '\\n');
    process.exit(0);
  }
  process.exit(0);
}

process.stderr.write('unexpected hc command: ' + args.join(' '));
process.exit(1);
`;

    writeFileSync(stubScript, scriptContent, 'utf8');
    chmodSync(stubScript, 0o755);

    const nodesFile = join(stubDir, 'nodes.json');
    writeFileSync(
      nodesFile,
      JSON.stringify({ schemaVersion: '1', nodes: [{ name: 'lab-node-1' }] }),
      'utf8',
    );

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) {
        env[k] = v;
      }
    }
    env['PATH'] = `${stubDir}:${process.env['PATH'] ?? ''}`;
    env['KRAAL_NODES_FILE'] = nodesFile;

    return { stubDir, logFile, env };
  }

  it('lists read-only tools, returns core-identical status/check JSON, rejects invalid/unknown nodes, and makes zero mutations', async () => {
    const { logFile, env } = createStubHcEnv();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [binPath, 'mcp'],
      env,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'kraal-stdio-e2e-client', version: '1.0.0' });

    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        MCP_TOOL_NAMES.AGENT_STATUS,
        MCP_TOOL_NAMES.NODE_CHECK,
        MCP_TOOL_NAMES.NODE_STATUS,
      ]);
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
        expect(tool.annotations?.idempotentHint).toBe(true);
      }

      const invalidResult = await client.callTool({
        name: MCP_TOOL_NAMES.NODE_CHECK,
        arguments: { node: 'bad node' },
      });
      expect(invalidResult.isError).toBe(true);
      expect(existsSync(logFile)).toBe(false);

      const unknownResult = await client.callTool({
        name: MCP_TOOL_NAMES.NODE_CHECK,
        arguments: { node: 'unknown-node' },
      });
      expect(unknownResult.isError).toBe(true);
      const unknownText = extractTextContent(unknownResult);
      assertNoSensitiveLeak(unknownText);
      expect(JSON.parse(unknownText)).toMatchObject({
        ok: false,
        error: { code: 'NODE_NOT_FOUND' },
      });

      const statusResult = await client.callTool({
        name: MCP_TOOL_NAMES.NODE_STATUS,
        arguments: {},
      });
      expect(statusResult.isError).toBeFalsy();
      const mcpStatusText = extractTextContent(statusResult);
      assertNoSensitiveLeak(mcpStatusText);
      const mcpStatus = JSON.parse(mcpStatusText) as NodesStatusReport;

      const cliStatusRaw = execFileSync(process.execPath, [binPath, 'node', 'status', '--json'], {
        encoding: 'utf8',
        env,
      });
      const cliStatus = JSON.parse(cliStatusRaw) as NodesStatusReport;

      expect(mcpStatus.ok).toBe(cliStatus.ok);
      expect(mcpStatus.schemaVersion).toBe(cliStatus.schemaVersion);
      expect(mcpStatus.nodes.map(({ latencyMs: _l, ...rest }) => rest)).toEqual(
        cliStatus.nodes.map(({ latencyMs: _l, ...rest }) => rest),
      );

      const checkResult = await client.callTool({
        name: MCP_TOOL_NAMES.NODE_CHECK,
        arguments: { node: 'lab-node-1' },
      });
      expect(checkResult.isError).toBeFalsy();
      const mcpCheckText = extractTextContent(checkResult);
      assertNoSensitiveLeak(mcpCheckText);
      const mcpCheck = JSON.parse(mcpCheckText) as NodeCheckReport;

      const cliCheckRaw = execFileSync(
        process.execPath,
        [binPath, 'node', 'check', 'lab-node-1', '--json'],
        { encoding: 'utf8', env },
      );
      const cliCheck = JSON.parse(cliCheckRaw) as NodeCheckReport;

      const normalizeTiming = (checks: NodeCheckReport['checks']) =>
        checks.map(({ durationMs: _d, summary, details, value, ...rest }) => {
          const normalizedValue =
            value && typeof value === 'object' && !Array.isArray(value)
              ? { ...value, ...('rttMs' in value ? { rttMs: 0 } : {}) }
              : value;
          return {
            ...rest,
            summary: summary.replace(/latency \d+ms/, 'latency <ms>'),
            ...(details ? { details: details.map((d) => d.replace(/rtt=\d+ms/, 'rtt=<ms>')) } : {}),
            ...(normalizedValue !== undefined ? { value: normalizedValue } : {}),
          };
        });

      expect(mcpCheck.node).toBe(cliCheck.node);
      expect(mcpCheck.overallStatus).toBe(cliCheck.overallStatus);
      expect(normalizeTiming(mcpCheck.checks)).toEqual(normalizeTiming(cliCheck.checks));

      const agentResult = await client.callTool({
        name: MCP_TOOL_NAMES.AGENT_STATUS,
        arguments: {},
      });
      expect(agentResult.isError).toBeFalsy();
      const mcpAgentText = extractTextContent(agentResult);
      assertNoSensitiveLeak(mcpAgentText);
      expect(mcpAgentText).not.toContain(SYNTHETIC_SESSION_ID);
      expect(mcpAgentText).not.toContain(String(SYNTHETIC_REMOTE_PID));
      const mcpAgentStatus = JSON.parse(mcpAgentText) as McpAgentsStatusReport;

      const cliAgentRaw = execFileSync(process.execPath, [binPath, 'agent', 'status', '--json'], {
        encoding: 'utf8',
        env,
      });
      assertNoSensitiveLeak(cliAgentRaw);
      const cliAgentStatus = JSON.parse(cliAgentRaw) as AgentsStatusReport;

      expect(mcpAgentStatus.ok).toBe(true);
      expect(cliAgentStatus.ok).toBe(true);
      expect(cliAgentStatus.nodes[0]?.data?.agents[0]?.pid).toBe(SYNTHETIC_REMOTE_PID);
      expect(cliAgentStatus.nodes[0]?.data?.agents[0]?.sessionId).toBe(SYNTHETIC_SESSION_ID);
      expect(mcpAgentStatus.nodes[0]?.data?.agents).toEqual(
        cliAgentStatus.nodes[0]?.data?.agents.map(({ pid: _p, sessionId: _s, ...rest }) => rest),
      );

      const localAgentResult = await client.callTool({
        name: MCP_TOOL_NAMES.AGENT_STATUS,
        arguments: { local: true },
      });
      expect(localAgentResult.isError).toBeFalsy();
      const localAgentPayload = JSON.parse(
        extractTextContent(localAgentResult),
      ) as McpAgentsStatusReport;
      expect(localAgentPayload.ok).toBe(true);
      expect(localAgentPayload.nodes[0]?.node).toBe('local');

      const invocations = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]);
      expect(invocations.length).toBeGreaterThan(0);
      for (const args of invocations) {
        const subcommand = args[0];
        expect(['machine', 'exec', 'ls']).toContain(subcommand);
        if (subcommand === 'machine') {
          expect(args[1]).toBe('ls');
        }
      }
    } finally {
      await client.close();
    }
  });
});

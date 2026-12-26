import { execFileSync } from 'node:child_process';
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

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { HcExecResult, HcRunner } from '../src/hc/index.js';
import { createKraalMcpServer, MCP_TOOL_NAMES } from '../src/mcp/index.js';
import type { NodeCheckReport, NodesStatusReport, NodesStatusResult } from '../src/node/index.js';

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
];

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
      return okExec('');
    }),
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
  const originalNodesFile = process.env['KRAAL_NODES_FILE'];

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

  it('exposes ONLY kraal_node_status and kraal_node_check with strict read-only annotations', async () => {
    const hc = createHealthyMockHc();
    const client = await connectClient(hc);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual([MCP_TOOL_NAMES.NODE_CHECK, MCP_TOOL_NAMES.NODE_STATUS]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    }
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

      const invocations = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]);
      expect(invocations.length).toBeGreaterThan(0);
      for (const args of invocations) {
        const subcommand = args[0];
        expect(['machine', 'exec']).toContain(subcommand);
        if (subcommand === 'machine') {
          expect(args[1]).toBe('ls');
        }
      }
    } finally {
      await client.close();
    }
  });
});

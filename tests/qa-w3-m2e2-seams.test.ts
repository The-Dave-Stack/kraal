import { execFileSync } from 'node:child_process';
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
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { NodeCheckReport, NodesStatusError, NodesStatusReport } from '../src/node/index.js';

interface PackageJson {
  name: string;
  version: string;
  bin: Record<string, string>;
  exports: Record<string, { types: string; default: string }>;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as PackageJson;
const readme = readFileSync(resolve(repoRoot, 'README.md'), 'utf8');

const SENSITIVE_SENTINELS = [
  '198.51.100.88',
  '203.0.113.99',
  'secret-w3-host.internal',
  'synthetic-op',
  '/home/synthetic-op',
  'id_ed25519',
  'ssh -i',
  '2222',
  'github_pat_11SYNTHETICW3TOKEN0000000000',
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

function assertNoSensitiveLeak(serialized: string): void {
  expect(serialized.length).toBeGreaterThan(0);
  for (const sentinel of SENSITIVE_SENTINELS) {
    expect(serialized).not.toContain(sentinel);
  }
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

function normalizeCheckTiming(checks: NodeCheckReport['checks']) {
  return checks.map(({ durationMs: _d, summary, details, value, ...rest }) => {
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
}

function extractJsonBlocks(markdown: string): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  for (const match of markdown.matchAll(/```json\n([\s\S]*?)\n```/g)) {
    const raw = match[1];
    if (raw) {
      blocks.push(JSON.parse(raw) as Record<string, unknown>);
    }
  }
  return blocks;
}

const STUB_HC_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');

const args = process.argv.slice(2);
const logFile = process.env.KRAAL_W3_HC_LOG || '';
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify(args) + '\\n', 'utf8');
}

if (args[0] === 'machine' && args[1] === 'ls' && args[2] === '--json') {
  process.stdout.write(JSON.stringify({
    machines: [
      {
        name: 'w3-online-node',
        state: 'connected',
        version: '0.1.23',
        keeps_running_after_logout: true,
        host: 'secret-w3-host.internal',
        target: 'ssh -i /home/synthetic-op/.ssh/id_ed25519 -p 2222 synthetic-op@198.51.100.88',
        logout_linger_user: 'synthetic-op',
      },
      {
        name: 'w3-offline-node',
        state: 'disconnected',
        version: '0.1.23',
        keeps_running_after_logout: false,
        host: '203.0.113.99',
        logout_linger_user: 'synthetic-op',
      },
    ],
  }) + '\\n');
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
    process.stdout.write([
      'UID=1000',
      'HOME_DIR=/home/synthetic-op',
      'XDG_RUNTIME_DIR=/run/user/1000',
      'RUN_USER_SOCK=yes',
      'FALLBACK_SOCK=no',
      'HC_LS=ok',
    ].join('\\n') + '\\n');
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
    process.stdout.write([
      'HOME_DIR=/home/synthetic-op',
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
      'SHELL_BIN=/bin/bash',
      'LAUNCHER_agy-coord=ok',
      'LAUNCHER_agy-build=ok',
      'LAUNCHER_agy-qa=ok',
      'LAUNCHER_PROBE_RC=0',
    ].join('\\n') + '\\n');
    process.exit(0);
  }

  if (script.includes('SHELL_INTERACTIVE=ok')) {
    process.stdout.write([
      'HOME_DIR=/home/synthetic-op',
      'SHELL_BIN=/bin/bash',
      'SHELL_INTERACTIVE=ok',
      'SHELL_RC=0',
      'DNS=ok',
      'HTTPS=ok',
      'NODE_VERSION=v26.15.1',
      'PNPM_VERSION=12.21.0',
      'HC_VERSION=hc 0.1.23',
    ].join('\\n') + '\\n');
    process.exit(0);
  }

  if (script.includes('GH_STATUS_BEGIN')) {
    process.stdout.write([
      'GH_PRESENT=yes',
      'GH_RC=0',
      'GH_STATUS_BEGIN',
      'github.com',
      '  ✓ Logged in to github.com account synthetic-op (keyring)',
      '  - Token: github_pat_11SYNTHETICW3TOKEN0000000000',
      'GH_STATUS_END',
      'HARNESS_AUTH_agy=authenticated',
      'HARNESS_AUTH_claude=authenticated',
      'HARNESS_AUTH_codex=unknown',
      'HARNESSES=agy claude codex',
    ].join('\\n') + '\\n');
    process.exit(0);
  }

  if (script.includes('TELEMETRY_%s')) {
    process.stdout.write('TELEMETRY_CLAUDE=configured\\nTELEMETRY_AGY=absent\\n');
    process.exit(0);
  }

  process.stderr.write('unexpected stub hc exec: ' + args.join(' ') + '\\n');
  process.exit(2);
}

process.stderr.write('unexpected stub hc args: ' + args.join(' ') + '\\n');
process.exit(2);
`;

describe('M2-E2 Wave 3 cross-lane seams (MCP stdio E2E, 5 package exports, Docs <-> CLI/MCP contract)', () => {
  let tempRoot = '';
  let stubBinDir = '';
  let stubHcPath = '';
  let emptyBinDir = '';
  let stubNodesFile = '';

  beforeAll(() => {
    const entryPath = resolve(repoRoot, pkg.bin['kraalctl'] ?? '');
    if (isDistMissingOrStale(entryPath)) {
      execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'pipe' });
    }

    tempRoot = mkdtempSync(join(tmpdir(), 'kraal-m2e2-qa-w3-'));
    stubBinDir = join(tempRoot, 'bin');
    emptyBinDir = join(tempRoot, 'empty-bin');
    mkdirSync(stubBinDir, { recursive: true });
    mkdirSync(emptyBinDir, { recursive: true });

    stubHcPath = join(stubBinDir, 'hc');
    writeFileSync(stubHcPath, STUB_HC_SCRIPT, 'utf8');
    chmodSync(stubHcPath, 0o755);

    stubNodesFile = join(tempRoot, 'nodes.json');
    writeFileSync(
      stubNodesFile,
      JSON.stringify({
        schemaVersion: '1',
        nodes: [{ name: 'w3-online-node' }, { name: 'w3-offline-node' }],
      }),
      'utf8',
    );
  });

  afterAll(() => {
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  function buildStubEnv(logFile: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) {
        env[k] = v;
      }
    }
    env['PATH'] = `${stubBinDir}:${process.env['PATH'] ?? ''}`;
    env['KRAAL_W3_HC_LOG'] = logFile;
    env['KRAAL_NODES_FILE'] = stubNodesFile;
    return env;
  }

  describe('1. Compiled kraalctl mcp & krl mcp over real StdioClientTransport (E2-18, E2-19, E2-20, E2-16)', () => {
    it.each(['kraalctl', 'krl'] as const)(
      'runs "%s mcp" over StdioClientTransport, lists ONLY read-only tools, matches CLI JSON, leaks zero secrets, and invokes zero mutating hc commands',
      async (binName) => {
        const binRel = pkg.bin[binName];
        expect(binRel).toBeTruthy();
        const binPath = resolve(repoRoot, binRel!);
        expect(existsSync(binPath)).toBe(true);

        const mcpLogFile = join(tempRoot, `hc-mcp-${binName}.log`);
        const cliLogFile = join(tempRoot, `hc-cli-${binName}.log`);
        const mcpEnv = buildStubEnv(mcpLogFile);
        const cliEnv = buildStubEnv(cliLogFile);

        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [binPath, 'mcp'],
          env: mcpEnv,
          stderr: 'pipe',
        });
        const client = new Client({ name: `kraal-qa-w3-${binName}`, version: '1.0.0' });

        await client.connect(transport);
        try {
          // E2-18: strictly read-only toolset
          const { tools } = await client.listTools();
          expect(tools.map((t) => t.name).sort()).toEqual([
            'kraal_agent_status',
            'kraal_node_check',
            'kraal_node_status',
          ]);
          for (const tool of tools) {
            expect(tool.annotations?.readOnlyHint).toBe(true);
            expect(tool.annotations?.destructiveHint).toBe(false);
            expect(tool.annotations?.idempotentHint).toBe(true);
          }

          // Compare kraal_node_status against compiled `kraalctl node status --json`
          const statusRes = await client.callTool({
            name: 'kraal_node_status',
            arguments: {},
          });
          expect(statusRes.isError).toBeFalsy();
          const mcpStatusText = extractTextContent(statusRes);
          assertNoSensitiveLeak(mcpStatusText);
          const mcpStatus = JSON.parse(mcpStatusText) as NodesStatusReport;

          const cliStatusRaw = execFileSync(
            process.execPath,
            [binPath, 'node', 'status', '--json'],
            { encoding: 'utf8', env: cliEnv },
          );
          assertNoSensitiveLeak(cliStatusRaw);
          const cliStatus = JSON.parse(cliStatusRaw) as NodesStatusReport;

          expect(mcpStatus.ok).toBe(true);
          expect(cliStatus.ok).toBe(true);
          expect(mcpStatus.nodes.length).toBe(2);
          expect(cliStatus.nodes.length).toBe(2);
          expect(mcpStatus.schemaVersion).toBe(cliStatus.schemaVersion);
          expect(mcpStatus.nodes.map(({ latencyMs: _l, ...rest }) => rest)).toEqual(
            cliStatus.nodes.map(({ latencyMs: _l, ...rest }) => rest),
          );

          // Compare kraal_node_check against compiled `kraalctl node check <node> --json`
          const checkRes = await client.callTool({
            name: 'kraal_node_check',
            arguments: { node: 'w3-online-node' },
          });
          expect(checkRes.isError).toBeFalsy();
          const mcpCheckText = extractTextContent(checkRes);
          assertNoSensitiveLeak(mcpCheckText);
          const mcpCheck = JSON.parse(mcpCheckText) as NodeCheckReport;

          const cliCheckRaw = execFileSync(
            process.execPath,
            [binPath, 'node', 'check', 'w3-online-node', '--json'],
            { encoding: 'utf8', env: cliEnv },
          );
          assertNoSensitiveLeak(cliCheckRaw);
          const cliCheck = JSON.parse(cliCheckRaw) as NodeCheckReport;

          expect(mcpCheck.checks.length).toBe(8);
          expect(cliCheck.checks.length).toBe(8);
          expect(mcpCheck.node).toBe(cliCheck.node);
          expect(mcpCheck.overallStatus).toBe(cliCheck.overallStatus);
          expect(normalizeCheckTiming(mcpCheck.checks)).toEqual(
            normalizeCheckTiming(cliCheck.checks),
          );

          // Verify zero mutating hc commands were invoked during MCP calls
          expect(existsSync(mcpLogFile)).toBe(true);
          const mcpInvocations = readFileSync(mcpLogFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string[]);
          expect(mcpInvocations.length).toBeGreaterThan(0);
          for (const args of mcpInvocations) {
            expect(['machine', 'exec']).toContain(args[0]);
            if (args[0] === 'machine') {
              expect(args[1]).toBe('ls');
            }
          }
        } finally {
          await client.close();
        }
      },
    );
  });

  describe('2. Package exports seam (., ./hc, ./node, ./telemetry, ./cli, ./mcp compiled dist modules)', () => {
    it('declares all 6 exports with existing dist files and interoperates createKraalMcpServer with createHcRunner', async () => {
      const expectedExports = ['.', './hc', './node', './telemetry', './cli', './mcp'] as const;
      expect(Object.keys(pkg.exports).sort()).toEqual([...expectedExports].sort());

      for (const subpath of expectedExports) {
        const entry = pkg.exports[subpath];
        expect(entry, `Missing export "${subpath}"`).toBeDefined();
        expect(existsSync(resolve(repoRoot, entry!.default))).toBe(true);
        expect(existsSync(resolve(repoRoot, entry!.types))).toBe(true);
      }

      const rootMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['.']!.default)).href
      )) as typeof import('../src/index.js');
      const hcMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['./hc']!.default)).href
      )) as typeof import('../src/hc/index.js');
      const nodeMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['./node']!.default)).href
      )) as typeof import('../src/node/index.js');
      const cliMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['./cli']!.default)).href
      )) as typeof import('../src/cli/run.js');
      const mcpMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['./mcp']!.default)).href
      )) as typeof import('../src/mcp/index.js');

      expect(typeof rootMod.createKraalMcpServer).toBe('function');
      expect(typeof rootMod.createHcRunner).toBe('function');
      expect(typeof rootMod.assertValidNodeName).toBe('function');
      expect(typeof rootMod.getNodesStatus).toBe('function');
      expect(typeof rootMod.runNodeChecks).toBe('function');
      expect(typeof cliMod.runCli).toBe('function');
      expect(typeof mcpMod.createKraalMcpServer).toBe('function');
      expect(typeof mcpMod.startKraalMcpStdioServer).toBe('function');

      const runner = hcMod.createHcRunner({ binary: stubHcPath });
      const prevNodesFile = process.env['KRAAL_NODES_FILE'];
      process.env['KRAAL_NODES_FILE'] = stubNodesFile;
      try {
        const directStatus = await nodeMod.getNodesStatus(runner, { nodesFile: stubNodesFile });
        expect(directStatus.ok).toBe(true);

        const server = mcpMod.createKraalMcpServer({ hc: runner, version: pkg.version });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'kraal-qa-w3-exports', version: '1.0.0' });

        await server.connect(serverTransport);
        await client.connect(clientTransport);
        try {
          const res = await client.callTool({
            name: mcpMod.MCP_TOOL_NAMES.NODE_STATUS,
            arguments: {},
          });
          expect(res.isError).toBeFalsy();
          const mcpStatus = JSON.parse(extractTextContent(res)) as NodesStatusReport;
          expect(mcpStatus.ok).toBe(true);
          if (directStatus.ok) {
            expect(mcpStatus.nodes.map(({ latencyMs: _l, ...rest }) => rest)).toEqual(
              directStatus.nodes.map(({ latencyMs: _l, ...rest }) => rest),
            );
          }
        } finally {
          await client.close();
          await server.close();
        }
      } finally {
        if (prevNodesFile === undefined) {
          delete process.env['KRAAL_NODES_FILE'];
        } else {
          process.env['KRAAL_NODES_FILE'] = prevNodesFile;
        }
      }
    });
  });

  describe('3. Docs <-> CLI/MCP contract seam (l040 + l050)', () => {
    it('verifies README.md documents kraalctl node status, kraalctl mcp, MCP tools, pnpm setup, and ADR 0011', () => {
      expect(readme).toContain('kraalctl node status');
      expect(readme).toContain('kraalctl node status --json');
      expect(readme).toContain('kraalctl mcp');
      expect(readme).toContain('kraal_node_status');
      expect(readme).toContain('kraal_node_check');
      expect(readme).toContain('pnpm setup');
      expect(readme).toContain('docs/decisions/0011-core-first-cli-mcp-ui.md');
      expect(existsSync(resolve(repoRoot, 'docs/decisions/0011-core-first-cli-mcp-ui.md'))).toBe(
        true,
      );

      const jsonBlocks = extractJsonBlocks(readme);
      const mcpConfigBlock = jsonBlocks.find((b) => 'mcpServers' in b) as
        { mcpServers?: { kraal?: { command?: string; args?: string[] } } } | undefined;
      expect(mcpConfigBlock?.mcpServers?.kraal).toEqual({
        command: 'kraalctl',
        args: ['mcp'],
      });
    });

    it('matches the NodesStatusReport and NodesStatusError JSON keys in README.md against real getNodesStatus output', async () => {
      const jsonBlocks = extractJsonBlocks(readme);
      expect(jsonBlocks.length).toBeGreaterThanOrEqual(4);

      const docStatusReport = jsonBlocks.find((b) => b['ok'] === true && 'nodes' in b);
      const docStatusError = jsonBlocks.find((b) => b['ok'] === false && 'error' in b);
      expect(docStatusReport).toBeDefined();
      expect(docStatusError).toBeDefined();

      const hcMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['./hc']!.default)).href
      )) as typeof import('../src/hc/index.js');
      const nodeMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['./node']!.default)).href
      )) as typeof import('../src/node/index.js');

      // Compare live ok:true report keys against README NodesStatusReport example
      const runner = hcMod.createHcRunner({ binary: stubHcPath });
      const liveStatus = await nodeMod.getNodesStatus(runner, { nodesFile: stubNodesFile });
      expect(liveStatus.ok).toBe(true);
      const liveReport = liveStatus as NodesStatusReport;
      expect(liveReport.nodes.length).toBeGreaterThan(0);

      const docTopKeys = Object.keys(docStatusReport!).sort();
      const liveTopKeys = Object.keys(liveReport).sort();
      expect(docTopKeys.length).toBeGreaterThan(0);
      expect(liveTopKeys).toEqual(docTopKeys);

      const docNodes = docStatusReport!['nodes'] as Array<Record<string, unknown>>;
      expect(docNodes.length).toBeGreaterThan(0);
      const docNodeKeys = Object.keys(docNodes[0]!).sort();
      const onlineLiveNode = liveReport.nodes.find((n) => n.status === 'online');
      expect(onlineLiveNode).toBeDefined();
      expect(Object.keys(onlineLiveNode!).sort()).toEqual(docNodeKeys);

      // Compare live ok:false error keys against README NodesStatusError example
      const missingRunner = hcMod.createHcRunner({ binary: join(emptyBinDir, 'hc') });
      const liveErr = (await nodeMod.getNodesStatus(missingRunner, {
        nodesFile: stubNodesFile,
      })) as NodesStatusError;
      expect(liveErr.ok).toBe(false);
      expect(Object.keys(liveErr).sort()).toEqual(Object.keys(docStatusError!).sort());
      expect(Object.keys(liveErr.error).sort()).toEqual(
        Object.keys(docStatusError!['error'] as Record<string, unknown>).sort(),
      );
    });
  });
});

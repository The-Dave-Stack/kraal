import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { AgentsStatusReport, McpAgentsStatusReport } from '../src/telemetry/index.js';

interface PackageJson {
  bin: Record<string, string>;
  exports: Record<string, { types: string; default: string }>;
}

interface FakeHcTerminal {
  address: string;
  state: string;
  pid: number;
  foreground?: { pid: number };
  status?: { state: string };
  cwd?: string;
  where?: string;
  name?: string;
}

interface FakeHcConfig {
  terminals?: FakeHcTerminal[];
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as PackageJson;
const readme = readFileSync(resolve(repoRoot, 'README.md'), 'utf8');
const cliEntry = resolve(repoRoot, pkg.bin['kraalctl'] ?? './dist/bin/kraalctl.js');
const statuslineScript = resolve(repoRoot, 'scripts/telemetry/kraal-telemetry-statusline');

const SYNTHETIC_SESSION_ID = 'sess_qa_w3_claude_987654321';
const SENSITIVE_SENTINELS = [
  'qa-w3-operator@example.invalid',
  'TOP_SECRET_W3_CONVERSATION',
  '/home/qa-w3-secretuser',
  'secret-w3-hc-cwd',
  'secret-w3-hc-where',
  'secret-w3-tab-title',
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
      // Retry until /proc/<pid>/stat is readable and comm matches.
    }
    await new Promise((r) => setTimeout(r, 20));
  }

  throw new Error(
    `Timed out waiting for pid ${pid} comm="${expectedComm}" (last comm="${lastComm}")`,
  );
}

async function waitForFile(filePath: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf8').trim();
      if (content.length > 0) {
        return content;
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for non-empty file: ${filePath}`);
}

async function waitForExit(pid: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
        return;
      }
      throw err;
    }
    await new Promise((r) => setTimeout(r, 20));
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

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

const FAKE_HC_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');

const args = process.argv.slice(2);
const logFile = process.env.FAKE_HC_LOG || '';
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify(args) + '\\n', 'utf8');
}

const configPath = process.env.FAKE_HC_CONFIG;
const config = configPath && fs.existsSync(configPath)
  ? JSON.parse(fs.readFileSync(configPath, 'utf8'))
  : {};

if (args[0] === 'ls' && args[1] === '--json') {
  process.stdout.write(JSON.stringify({ terminals: config.terminals || [] }) + '\\n');
  process.exit(0);
}

if (args[0] === 'get' && args[2] === '--json') {
  const addr = args[1];
  const found = (config.terminals || []).find((t) => t.address === addr);
  if (!found) {
    process.stdout.write(JSON.stringify({ error: { kind: 'not_found', message: 'not found' } }) + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(found) + '\\n');
  process.exit(0);
}

process.stderr.write('unexpected fake hc args: ' + JSON.stringify(args) + '\\n');
process.exit(1);
`;

describe('QA Wave 3 M2-E3 cross-lane seams (l020 collector -> l040 MCP stdio & l050 exports/README)', () => {
  const tempRoots: string[] = [];
  const spawnedChildren: ChildProcess[] = [];

  beforeAll(() => {
    if (isDistMissingOrStale(cliEntry)) {
      execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'pipe' });
    }
  });

  afterEach(async () => {
    while (spawnedChildren.length > 0) {
      const child = spawnedChildren.pop()!;
      if (child.exitCode === null && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already exited.
          }
        }
        await waitForExit(child.pid, 1_000);
      }
    }
  });

  afterAll(() => {
    for (const dir of tempRoots) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('Seam 1: Real l020 collector -> compiled l040 kraalctl mcp over StdioClientTransport vs CLI parity', () => {
    it('collects real telemetry from a live claude process, exposes strictly read-only MCP tools, strips pid/sessionId and sensitive fields in MCP, and preserves pid/sessionId in CLI (E3-16, E3-18)', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kraal-qa-w3-m2e3-'));
      tempRoots.push(root);

      const homeDir = join(root, 'home');
      const xdgConfigHome = join(root, 'xdg-config');
      const xdgStateHome = join(root, 'xdg-state');
      const xdgDataHome = join(root, 'xdg-data');
      const hcBinDir = join(root, 'hc-bin');
      const agentBinDir = join(root, 'agent-bin');
      const hcConfigPath = join(root, 'hc-config.json');
      const hcLogPath = join(root, 'hc-mcp.log');

      mkdirSync(homeDir, { recursive: true });
      mkdirSync(xdgConfigHome, { recursive: true });
      mkdirSync(xdgStateHome, { recursive: true });
      mkdirSync(xdgDataHome, { recursive: true });
      mkdirSync(hcBinDir, { recursive: true });
      mkdirSync(agentBinDir, { recursive: true });

      const fakeHcPath = join(hcBinDir, 'hc');
      writeFileSync(fakeHcPath, FAKE_HC_SCRIPT, 'utf8');
      chmodSync(fakeHcPath, 0o755);

      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        XDG_CONFIG_HOME: xdgConfigHome,
        XDG_STATE_HOME: xdgStateHome,
        XDG_DATA_HOME: xdgDataHome,
        FAKE_HC_CONFIG: hcConfigPath,
        PATH: `${hcBinDir}:${process.env['PATH'] ?? ''}`,
      };
      delete baseEnv['CLAUDE_CONFIG_DIR'];
      delete baseEnv['AGY_CONFIG_DIR'];
      delete baseEnv['KRAAL_NODES_FILE'];
      delete baseEnv['KRAAL_TELEMETRY_BIN_DIR'];
      delete baseEnv['HC_TERMINAL_ID'];

      const terminalId = 't-qa-w3-claude';
      const statuslinePayload = {
        session_id: SYNTHETIC_SESSION_ID,
        model: { display_name: 'Claude Opus' },
        agent_state: 'working',
        email: 'qa-w3-operator@example.invalid',
        conversation_text: 'TOP_SECRET_W3_CONVERSATION',
        cwd: '/home/qa-w3-secretuser/private-repo',
        context_window: {
          total_input_tokens: 72_000,
          context_window_size: 200_000,
          used_percentage: 45,
        },
        quota: {
          'claude-5h': { remaining_fraction: 0.61, reset_time: '2026-12-26T22:00:00Z' },
        },
      };

      // Portable executable script named "claude" so Linux kernel sets /proc/<pid>/comm === "claude".
      const claudeScriptPath = join(agentBinDir, 'claude');
      writeFileSync(
        claudeScriptPath,
        [
          '#!/bin/sh',
          'printf "%s" "$TEST_STATUSLINE_PAYLOAD" | "$TEST_STATUSLINE_SCRIPT" claude >/dev/null 2>&1 || true',
          'sleep 30',
          '',
        ].join('\n'),
        'utf8',
      );
      chmodSync(claudeScriptPath, 0o755);

      const child = spawn(claudeScriptPath, [], {
        env: {
          ...baseEnv,
          HC_TERMINAL_ID: terminalId,
          TEST_STATUSLINE_PAYLOAD: JSON.stringify(statuslinePayload),
          TEST_STATUSLINE_SCRIPT: statuslineScript,
        },
        detached: true,
        stdio: 'ignore',
      });
      spawnedChildren.push(child);

      // Ubuntu-CI-safe polling: wait until /proc/<pid>/stat reports comm === 'claude'.
      const { pid, startTicks } = await waitForLiveProc(child, 'claude');

      // Wait for real l020 collector to write the telemetry JSON file.
      const telFilePath = join(xdgStateHome, 'kraal', 'telemetry', 'agents', `${terminalId}.json`);
      const rawTelFile = await waitForFile(telFilePath);
      const parsedTelFile = JSON.parse(rawTelFile) as Record<string, unknown>;
      expect(parsedTelFile['pid']).toBe(pid);
      expect(parsedTelFile['pidStartTicks']).toBe(startTicks);
      expect(typeof parsedTelFile['measuredAt']).toBe('string');

      const hcConfig: FakeHcConfig = {
        terminals: [
          {
            address: terminalId,
            state: 'live',
            pid,
            foreground: { pid },
            status: { state: 'working' },
            cwd: '/home/qa-w3-secretuser/secret-w3-hc-cwd',
            where: 'secret-w3-hc-where',
            name: 'secret-w3-tab-title',
          },
        ],
      };
      writeFileSync(hcConfigPath, JSON.stringify(hcConfig, null, 2), 'utf8');

      // 1. Query compiled `dist/bin/kraalctl.js mcp` via real StdioClientTransport.
      const mcpEnv = toStringEnv({ ...baseEnv, FAKE_HC_LOG: hcLogPath });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cliEntry, 'mcp'],
        env: mcpEnv,
        stderr: 'pipe',
      });
      const client = new Client({ name: 'kraal-qa-w3-m2e3', version: '1.0.0' });

      let mcpReport: McpAgentsStatusReport;
      await client.connect(transport);
      try {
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

        const toolResult = await client.callTool({
          name: 'kraal_agent_status',
          arguments: { local: true },
        });
        expect(toolResult.isError).toBeFalsy();
        const mcpRawText = extractTextContent(toolResult);
        expect(mcpRawText.length).toBeGreaterThan(0);

        // E3-16 & E3-18: zero sensitive leaks and zero pid/sessionId in MCP payload.
        for (const sentinel of SENSITIVE_SENTINELS) {
          expect(mcpRawText).not.toContain(sentinel);
        }
        expect(mcpRawText).not.toContain(SYNTHETIC_SESSION_ID);
        expect(mcpRawText).not.toContain('"pid"');
        expect(mcpRawText).not.toContain('"sessionId"');
        expect(mcpRawText).not.toContain('"quota"');

        mcpReport = JSON.parse(mcpRawText) as McpAgentsStatusReport;
        expect(mcpReport.ok).toBe(true);
        expect(mcpReport.schemaVersion).toBe('1');
        expect(mcpReport.source).toBe('agents');
        expect(mcpReport.nodes).toHaveLength(1);
        expect(mcpReport.nodes[0]?.status).toBe('ok');
        expect(mcpReport.nodes[0]?.reasonCode).toBe('TELEMETRY_OK');

        const mcpAgents = mcpReport.nodes[0]?.data?.agents ?? [];
        expect(mcpAgents).toHaveLength(1);
        const mcpAgent = mcpAgents[0]!;
        expect(mcpAgent).toEqual({
          address: terminalId,
          terminal: terminalId,
          engine: 'claude',
          model: 'Claude Opus',
          state: 'working',
          telemetryStatus: 'MEASURED',
          usedTokens: 72_000,
          windowTokens: 200_000,
          windowPercent: 36,
          compactPercent: 45,
          measuredAt: parsedTelFile['measuredAt'],
        });
        expect('pid' in mcpAgent).toBe(false);
        expect('sessionId' in mcpAgent).toBe(false);
      } finally {
        await client.close();
      }

      // Verify MCP server invoked only read-only hc subcommands.
      expect(existsSync(hcLogPath)).toBe(true);
      const hcInvocations = readFileSync(hcLogPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
      expect(hcInvocations.length).toBeGreaterThan(0);
      for (const args of hcInvocations) {
        expect(['ls', 'get']).toContain(args[0]);
      }

      // 2. Run compiled `dist/bin/kraalctl.js agent status --local --json` on the exact same temp env.
      const cliRes = spawnSync(
        process.execPath,
        [cliEntry, 'agent', 'status', '--local', '--json'],
        {
          cwd: repoRoot,
          env: baseEnv,
          encoding: 'utf8',
        },
      );
      expect(cliRes.status).toBe(0);
      expect(cliRes.stderr).toBe('');
      expect(cliRes.stdout.length).toBeGreaterThan(0);

      for (const sentinel of SENSITIVE_SENTINELS) {
        expect(cliRes.stdout).not.toContain(sentinel);
      }
      expect(cliRes.stdout).not.toContain('"quota"');

      const cliReport = JSON.parse(cliRes.stdout) as AgentsStatusReport;
      expect(cliReport.ok).toBe(true);
      expect(cliReport.nodes).toHaveLength(1);
      const cliAgents = cliReport.nodes[0]?.data?.agents ?? [];
      expect(cliAgents).toHaveLength(1);
      const cliAgent = cliAgents[0]!;

      // CLI MUST include pid and sessionId (E3-18 parity).
      expect(cliAgent.pid).toBe(pid);
      expect(cliAgent.sessionId).toBe(SYNTHETIC_SESSION_ID);

      // Stripping pid + sessionId from CLI output yields exact equality with MCP output.
      const { pid: _cliPid, sessionId: _cliSessionId, ...cliWithoutIdentity } = cliAgent;
      expect(cliWithoutIdentity).toEqual(mcpReport.nodes[0]?.data?.agents[0]);
    });
  });

  describe('Seam 2: Package exports & README l050 contract verification', () => {
    it('resolves all 6 package.json exports cleanly to built dist files and exposes M2-E3 runtime symbols', async () => {
      const expectedExports = ['.', './hc', './node', './telemetry', './cli', './mcp'] as const;
      expect(Object.keys(pkg.exports).sort()).toEqual([...expectedExports].sort());

      for (const subpath of expectedExports) {
        const entry = pkg.exports[subpath];
        expect(entry, `Missing package.json export "${subpath}"`).toBeDefined();
        expect(entry!.default.startsWith('./dist/')).toBe(true);
        expect(entry!.types.startsWith('./dist/')).toBe(true);
        expect(existsSync(resolve(repoRoot, entry!.default))).toBe(true);
        expect(existsSync(resolve(repoRoot, entry!.types))).toBe(true);
      }

      const rootMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['.']!.default)).href
      )) as typeof import('../src/index.js');
      const telemetryMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['./telemetry']!.default)).href
      )) as typeof import('../src/telemetry/index.js');
      const mcpMod = (await import(
        pathToFileURL(resolve(repoRoot, pkg.exports['./mcp']!.default)).href
      )) as typeof import('../src/mcp/index.js');

      expect(typeof telemetryMod.getAgentsStatus).toBe('function');
      expect(typeof telemetryMod.stripSensitiveAgentFieldsForMcp).toBe('function');
      expect(typeof rootMod.getAgentsStatus).toBe('function');
      expect(typeof rootMod.createKraalMcpServer).toBe('function');
      expect(mcpMod.MCP_TOOL_NAMES.AGENT_STATUS).toBe('kraal_agent_status');
      expect(mcpMod.agentStatusInputSchema).toBeDefined();
    });

    it('verifies README.md documents M2-E3 CLI, MCP, registry, installer, and compactPercent semantics matching shipped code', () => {
      expect(readme.length).toBeGreaterThan(0);

      // Required M2-E3 command, tool, registry, and installer documentation
      expect(readme).toContain('kraalctl agent status');
      expect(readme).toContain('kraalctl agent status --local --json');
      expect(readme).toContain('kraal_agent_status');
      expect(readme).toContain('~/.config/kraal/nodes.json');
      expect(readme).toContain('KRAAL_NODES_FILE');
      expect(readme).toContain('scripts/telemetry/install.sh');
      expect(readme).toContain('scripts/telemetry/uninstall.sh');
      expect(readme).toContain('telemetry-collector');

      // compactPercent semantics: percentage spent toward auto-compact, null when unknown, never 0
      expect(readme).toMatch(/compactPercent.*spent.*auto-compact/i);
      expect(readme).toMatch(/`null` when unknown[\s\S]{0,120}never `0`/i);

      // MCP omits CLI-only pid and sessionId
      expect(readme).toMatch(/sessionId.*pid.*omitted from MCP|pid.*sessionId.*omitted from MCP/i);

      // AgentsStatusReport JSON example in README matches shipped schema keys
      const jsonBlocks = extractJsonBlocks(readme);
      const docAgentsReport = jsonBlocks.find(
        (b) => b['ok'] === true && b['source'] === 'agents' && Array.isArray(b['nodes']),
      );
      expect(docAgentsReport).toBeDefined();
      expect(Object.keys(docAgentsReport!).sort()).toEqual([
        'checkedAt',
        'durationMs',
        'nodes',
        'ok',
        'schemaVersion',
        'source',
      ]);

      const docNodes = docAgentsReport!['nodes'] as Array<Record<string, unknown>>;
      expect(docNodes.length).toBeGreaterThan(0);
      const docNode = docNodes[0]!;
      expect(Object.keys(docNode).sort()).toEqual([
        'data',
        'latencyMs',
        'node',
        'reasonCode',
        'status',
      ]);

      const docAgents = (docNode['data'] as { agents: Array<Record<string, unknown>> }).agents;
      expect(docAgents.length).toBeGreaterThan(0);
      expect(Object.keys(docAgents[0]!).sort()).toEqual([
        'address',
        'compactPercent',
        'engine',
        'measuredAt',
        'model',
        'pid',
        'sessionId',
        'state',
        'telemetryStatus',
        'terminal',
        'usedTokens',
        'windowPercent',
        'windowTokens',
      ]);
    });
  });
});

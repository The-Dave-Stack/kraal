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
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { NodeCheckReport } from '../src/node/check-types.js';
import type { NodesStatusError, NodesStatusReport } from '../src/node/status-types.js';
import type { AgentsStatusError, AgentsStatusReport } from '../src/telemetry/agents-types.js';

interface PackageJson {
  bin: Record<string, string>;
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

interface FakeHcMachine {
  name: string;
  state: string;
  keeps_running_after_logout?: boolean;
  version?: string;
  host?: string;
  target?: string;
  ssh?: string;
}

interface FakeHcConfig {
  terminals?: FakeHcTerminal[];
  machines?: FakeHcMachine[];
  execLocalNodes?: string[];
  nodeStatusNodes?: string[];
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as PackageJson;
const cliEntry = resolve(repoRoot, pkg.bin['kraalctl'] ?? './dist/bin/kraalctl.js');
const statuslineScript = resolve(repoRoot, 'scripts/telemetry/kraal-telemetry-statusline');
const installScript = resolve(repoRoot, 'scripts/telemetry/install.sh');
const uninstallScript = resolve(repoRoot, 'scripts/telemetry/uninstall.sh');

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

function readProcStartTicks(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const rp = stat.lastIndexOf(')');
  const rest = stat.slice(rp + 2).split(' ');
  const ticks = Number(rest[19]);
  if (!Number.isSafeInteger(ticks) || ticks <= 0) {
    throw new Error(`Failed to parse startTicks for pid ${pid}: ${stat}`);
  }
  return ticks;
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
  throw new Error(`Timed out waiting for pid ${pid} to exit`);
}

const FAKE_HC_SCRIPT = `#!/usr/bin/env node
const cp = require('node:child_process');
const fs = require('node:fs');

const args = process.argv.slice(2);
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

if (args[0] === 'machine' && args[1] === 'ls' && args[2] === '--json') {
  process.stdout.write(JSON.stringify({ machines: config.machines || [] }) + '\\n');
  process.exit(0);
}

if (args[0] === 'exec' && args[1] === '--on') {
  const node = args[2];
  const sep = args.indexOf('--');
  const cmd = sep >= 0 ? args.slice(sep + 1) : args.slice(3);
  const scriptText = cmd.join(' ');

  if (Array.isArray(config.nodeStatusNodes) && config.nodeStatusNodes.includes(node) && scriptText.includes('NODE_STATUS_OK')) {
    process.stdout.write('NODE_STATUS_OK=1\\nUPTIME_SEC=120\\n');
    process.exit(0);
  }

  if (Array.isArray(config.execLocalNodes) && config.execLocalNodes.includes(node)) {
    const res = cp.spawnSync(cmd[0], cmd.slice(1), {
      env: process.env,
      encoding: 'utf8',
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    process.exit(typeof res.status === 'number' ? res.status : 1);
  }

  process.stdout.write(JSON.stringify({ error: { kind: 'not_connected', message: 'offline' } }) + '\\n');
  process.exit(1);
}

process.stderr.write('unexpected fake hc args: ' + JSON.stringify(args) + '\\n');
process.exit(1);
`;

interface TestSandbox {
  root: string;
  homeDir: string;
  xdgConfigHome: string;
  xdgStateHome: string;
  xdgDataHome: string;
  hcBinDir: string;
  agentBinDir: string;
  hcConfigPath: string;
  env: NodeJS.ProcessEnv;
  writeHcConfig: (config: FakeHcConfig) => void;
}

describe('QA Wave 2 M2-E3 cross-lane seams (l010 <-> l020 <-> l030)', () => {
  const tempRoots: string[] = [];
  const spawnedChildren: ChildProcess[] = [];

  function createSandbox(): TestSandbox {
    const root = mkdtempSync(join(tmpdir(), 'kraal-qa-w2-m2e3-'));
    tempRoots.push(root);

    const homeDir = join(root, 'home');
    const xdgConfigHome = join(root, 'xdg-config');
    const xdgStateHome = join(root, 'xdg-state');
    const xdgDataHome = join(root, 'xdg-data');
    const hcBinDir = join(root, 'hc-bin');
    const agentBinDir = join(root, 'agent-bin');
    const hcConfigPath = join(root, 'hc-config.json');

    mkdirSync(homeDir, { recursive: true });
    mkdirSync(xdgConfigHome, { recursive: true });
    mkdirSync(xdgStateHome, { recursive: true });
    mkdirSync(xdgDataHome, { recursive: true });
    mkdirSync(hcBinDir, { recursive: true });
    mkdirSync(agentBinDir, { recursive: true });

    const hcPath = join(hcBinDir, 'hc');
    writeFileSync(hcPath, FAKE_HC_SCRIPT, 'utf8');
    chmodSync(hcPath, 0o755);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      XDG_CONFIG_HOME: xdgConfigHome,
      XDG_STATE_HOME: xdgStateHome,
      XDG_DATA_HOME: xdgDataHome,
      FAKE_HC_CONFIG: hcConfigPath,
      PATH: `${hcBinDir}:${process.env['PATH'] ?? ''}`,
    };
    delete env['CLAUDE_CONFIG_DIR'];
    delete env['AGY_CONFIG_DIR'];
    delete env['KRAAL_NODES_FILE'];
    delete env['KRAAL_TELEMETRY_BIN_DIR'];
    delete env['AGY_CLI_AUTO_COMPACT_OVERRIDE'];
    delete env['HC_TERMINAL_ID'];

    const writeHcConfig = (config: FakeHcConfig) => {
      writeFileSync(hcConfigPath, JSON.stringify(config, null, 2), 'utf8');
    };
    writeHcConfig({});

    return {
      root,
      homeDir,
      xdgConfigHome,
      xdgStateHome,
      xdgDataHome,
      hcBinDir,
      agentBinDir,
      hcConfigPath,
      env,
      writeHcConfig,
    };
  }

  /**
   * Spawns a real live child process whose Linux `/proc/<pid>/comm` and
   * `/proc/<pid>/status` `Name:` equal `engine` (`agy` or `claude`).
   * Direct `#!/bin/bash` shebang is used (not `/usr/bin/env`) so the kernel
   * sets `comm` to the script basename.
   */
  async function spawnLiveAgent(
    sandbox: TestSandbox,
    engine: 'agy' | 'claude',
    options: {
      terminalId?: string;
      statuslinePayload?: Record<string, unknown>;
      collectorPath?: string;
    } = {},
  ): Promise<{ child: ChildProcess; pid: number; startTicks: number }> {
    const scriptPath = join(sandbox.agentBinDir, engine);
    const scriptBody = [
      '#!/bin/bash',
      'set -u',
      'if [ -n "${TEST_STATUSLINE_PAYLOAD:-}" ] && [ -n "${TEST_STATUSLINE_SCRIPT:-}" ]; then',
      '  printf "%s" "$TEST_STATUSLINE_PAYLOAD" | "$TEST_STATUSLINE_SCRIPT" "$1" >/dev/null 2>&1 || true',
      'fi',
      'printf "READY\\n"',
      'sleep 30',
      '',
    ].join('\n');
    writeFileSync(scriptPath, scriptBody, 'utf8');
    chmodSync(scriptPath, 0o755);

    const childEnv: NodeJS.ProcessEnv = {
      ...sandbox.env,
      ...(options.terminalId ? { HC_TERMINAL_ID: options.terminalId } : {}),
      ...(options.statuslinePayload
        ? {
            TEST_STATUSLINE_PAYLOAD: JSON.stringify(options.statuslinePayload),
            TEST_STATUSLINE_SCRIPT: options.collectorPath ?? statuslineScript,
          }
        : {}),
    };

    const child = spawn(scriptPath, [engine], {
      env: childEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    spawnedChildren.push(child);

    await new Promise<void>((resolveReady, rejectReady) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        rejectReady(
          new Error(
            `Timed out waiting for live ${engine} process readiness (stderr=${stderr.trim()})`,
          ),
        );
      }, 5_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.includes('READY')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        rejectReady(err);
      });
      child.on('exit', (code) => {
        if (!stdout.includes('READY')) {
          clearTimeout(timer);
          rejectReady(new Error(`Live ${engine} exited early (${code}): ${stderr.trim()}`));
        }
      });
    });

    const pid = child.pid;
    if (typeof pid !== 'number') {
      throw new Error(`Spawned ${engine} has no pid`);
    }
    const startTicks = readProcStartTicks(pid);
    return { child, pid, startTicks };
  }

  function runCliBin(args: string[], env: NodeJS.ProcessEnv) {
    return spawnSync(process.execPath, [cliEntry, ...args], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
    });
  }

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
        try {
          await waitForExit(child.pid, 1_000);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  });

  afterAll(() => {
    for (const dir of tempRoots) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('Seam 1: l020 collector -> l030 kraalctl agent status --local --json', () => {
    it('preserves exact wire compatibility for agy and strips sensitive fields from both file and CLI output (E3-03, E3-16)', async () => {
      const sandbox = createSandbox();
      const terminalId = 't-agy-seam-1';

      const { pid, startTicks } = await spawnLiveAgent(sandbox, 'agy', {
        terminalId,
        statuslinePayload: {
          session_id: 'sess_agy_12345678',
          model: { display_name: 'Gemini Neon' },
          agent_state: 'working',
          email: 'private-operator@corp.invalid',
          conversation_text: 'TOP_SECRET_CONVERSATION_TEXT',
          cwd: '/home/secretuser/private-project',
          context_window: {
            total_input_tokens: 45_000,
            context_window_size: 200_000,
            used_percentage: 22.5,
          },
          quota: {
            'gemini-5h': { remaining_fraction: 0.72, reset_time: '2026-12-26T20:00:00Z' },
          },
        },
      });

      const telFilePath = join(
        sandbox.xdgStateHome,
        'kraal',
        'telemetry',
        'agents',
        `${terminalId}.json`,
      );
      const rawFileContent = await waitForFile(telFilePath);

      // Verify mode 600 and strict privacy on telemetry file (E3-03).
      expect(statSync(telFilePath).mode & 0o777).toBe(0o600);
      expect(rawFileContent).not.toContain('private-operator@corp.invalid');
      expect(rawFileContent).not.toContain('TOP_SECRET_CONVERSATION_TEXT');
      expect(rawFileContent).not.toContain('/home/secretuser');

      const parsedFile = JSON.parse(rawFileContent) as Record<string, unknown>;
      expect(parsedFile['pid']).toBe(pid);
      expect(parsedFile['pidStartTicks']).toBe(startTicks);
      expect(parsedFile['windowPercent']).toBe(22.5);
      expect(parsedFile['compactPercent']).toBeNull();
      expect(parsedFile['usedTokens']).toBe(45_000);
      expect(parsedFile['windowTokens']).toBe(200_000);
      expect(typeof parsedFile['measuredAt']).toBe('string');

      // Configure fake hc with noisy/sensitive fields that MUST be stripped by l030 (E3-16).
      sandbox.writeHcConfig({
        terminals: [
          {
            address: terminalId,
            state: 'live',
            pid,
            foreground: { pid },
            status: { state: 'working' },
            cwd: '/home/secretuser/hc-leaked-cwd',
            where: '/home/secretuser/hc-leaked-where',
            name: 'secret-terminal-tab-name',
          },
        ],
      });

      const res = runCliBin(['agent', 'status', '--local', '--json'], sandbox.env);
      expect(res.status).toBe(0);
      expect(res.stderr).toBe('');

      // Privacy assertions on raw CLI JSON stdout.
      expect(res.stdout).not.toContain('private-operator@corp.invalid');
      expect(res.stdout).not.toContain('TOP_SECRET_CONVERSATION_TEXT');
      expect(res.stdout).not.toContain('/home/secretuser');
      expect(res.stdout).not.toContain('secret-terminal-tab-name');
      expect(res.stdout).not.toContain('"quota"');

      const report = JSON.parse(res.stdout) as AgentsStatusReport;
      expect(report.ok).toBe(true);
      expect(report.schemaVersion).toBe('1');
      expect(report.nodes).toHaveLength(1);
      const agents = report.nodes[0]?.data?.agents ?? [];
      expect(agents).toHaveLength(1);
      expect(agents[0]).toEqual({
        address: terminalId,
        terminal: terminalId,
        engine: 'agy',
        model: 'Gemini Neon',
        state: 'working',
        telemetryStatus: 'MEASURED',
        usedTokens: 45_000,
        windowTokens: 200_000,
        windowPercent: 22.5,
        compactPercent: null,
        measuredAt: parsedFile['measuredAt'],
        pid,
        sessionId: 'sess_agy_12345678',
      });
    });

    it('preserves compactPercent as spent percentage when compact threshold < 95% of window for both claude and agy', async () => {
      const sandbox = createSandbox();
      const claudeTerminalId = 't-claude-seam-1';
      const agyTerminalId = 't-agy-seam-2';

      // 60k used out of 200k window (30% windowPercent), with Claude reporting 40% spent
      // toward auto-compact (~150k compact point, < 95% of 200k so compactPercent = 40).
      const claudeAgent = await spawnLiveAgent(sandbox, 'claude', {
        terminalId: claudeTerminalId,
        statuslinePayload: {
          session_id: 'sess_claude_87654321',
          model: { display_name: 'Claude Sonnet' },
          agent_state: 'idle',
          context_window: {
            total_input_tokens: 60_000,
            context_window_size: 200_000,
            used_percentage: 40,
          },
        },
      });

      // 50k used out of 200k window (25% windowPercent), with agy >= 1.5.30 reporting 50% spent
      // toward auto-compact (~100k compact point, < 95% of 200k so compactPercent = 50).
      const agyAgent = await spawnLiveAgent(sandbox, 'agy', {
        terminalId: agyTerminalId,
        statuslinePayload: {
          conversation_id: 'sess_agy_compact_1',
          model: { display_name: 'Gemini Neon' },
          agent_state: 'working',
          context_window: {
            total_input_tokens: 50_000,
            context_window_size: 200_000,
            used_percentage: 50,
          },
        },
      });

      const claudeTelFile = join(
        sandbox.xdgStateHome,
        'kraal',
        'telemetry',
        'agents',
        `${claudeTerminalId}.json`,
      );
      const agyTelFile = join(
        sandbox.xdgStateHome,
        'kraal',
        'telemetry',
        'agents',
        `${agyTerminalId}.json`,
      );
      const parsedClaude = JSON.parse(await waitForFile(claudeTelFile)) as Record<string, unknown>;
      const parsedAgy = JSON.parse(await waitForFile(agyTelFile)) as Record<string, unknown>;
      expect(parsedClaude['pid']).toBe(claudeAgent.pid);
      expect(parsedClaude['pidStartTicks']).toBe(claudeAgent.startTicks);
      expect(parsedClaude['compactPercent']).toBe(40);
      expect(parsedClaude['windowPercent']).toBe(30);
      expect(parsedAgy['pid']).toBe(agyAgent.pid);
      expect(parsedAgy['pidStartTicks']).toBe(agyAgent.startTicks);
      expect(parsedAgy['compactPercent']).toBe(50);
      expect(parsedAgy['windowPercent']).toBe(25);

      sandbox.writeHcConfig({
        terminals: [
          {
            address: claudeTerminalId,
            state: 'live',
            pid: claudeAgent.pid,
            foreground: { pid: claudeAgent.pid },
            status: { state: 'idle' },
          },
          {
            address: agyTerminalId,
            state: 'live',
            pid: agyAgent.pid,
            foreground: { pid: agyAgent.pid },
            status: { state: 'working' },
          },
        ],
      });

      const res = runCliBin(['agent', 'status', '--local', '--json'], sandbox.env);
      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout) as AgentsStatusReport;
      const agents = report.nodes[0]?.data?.agents ?? [];
      expect(agents).toHaveLength(2);
      expect(agents.find((a) => a.terminal === claudeTerminalId)).toMatchObject({
        address: claudeTerminalId,
        terminal: claudeTerminalId,
        engine: 'claude',
        model: 'Claude Sonnet',
        state: 'idle',
        telemetryStatus: 'MEASURED',
        usedTokens: 60_000,
        windowTokens: 200_000,
        windowPercent: 30,
        compactPercent: 40,
        pid: claudeAgent.pid,
        sessionId: 'sess_claude_87654321',
      });
      expect(agents.find((a) => a.terminal === agyTerminalId)).toMatchObject({
        address: agyTerminalId,
        terminal: agyTerminalId,
        engine: 'agy',
        model: 'Gemini Neon',
        state: 'working',
        telemetryStatus: 'MEASURED',
        usedTokens: 50_000,
        windowTokens: 200_000,
        windowPercent: 25,
        compactPercent: 50,
        pid: agyAgent.pid,
        sessionId: 'sess_agy_compact_1',
      });
    });

    it('maps false 0 tokens from collector to null and NOT_YET_MEASURED in CLI (E3-09)', async () => {
      const sandbox = createSandbox();
      const terminalId = 't-claude-zero';

      // Install collector so unmeasured status is NOT_YET_MEASURED (not NO_COLLECTOR).
      const installRes = spawnSync('bash', [installScript, '--claude'], {
        env: sandbox.env,
        encoding: 'utf8',
      });
      expect(installRes.status).toBe(0);

      const { pid } = await spawnLiveAgent(sandbox, 'claude', {
        terminalId,
        statuslinePayload: {
          session_id: 'sess_zero_12345678',
          model: { display_name: 'Claude Sonnet' },
          context_window: {
            total_input_tokens: 0,
            context_window_size: 200_000,
            used_percentage: 0,
          },
        },
      });

      const telFilePath = join(
        sandbox.xdgStateHome,
        'kraal',
        'telemetry',
        'agents',
        `${terminalId}.json`,
      );
      const rawFileContent = await waitForFile(telFilePath);
      const parsedFile = JSON.parse(rawFileContent) as Record<string, unknown>;
      expect(parsedFile['usedTokens']).toBeNull();
      expect(parsedFile['windowPercent']).toBeNull();
      expect(parsedFile['compactPercent']).toBeNull();

      sandbox.writeHcConfig({
        terminals: [{ address: terminalId, state: 'live', pid, foreground: { pid } }],
      });

      const res = runCliBin(['agent', 'status', '--local', '--json'], sandbox.env);
      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout) as AgentsStatusReport;
      const entry = report.nodes[0]?.data?.agents[0];
      expect(entry).toMatchObject({
        terminal: terminalId,
        engine: 'claude',
        telemetryStatus: 'NOT_YET_MEASURED',
        usedTokens: null,
        windowPercent: null,
        compactPercent: null,
        measuredAt: null,
        pid,
      });
    });

    it('discards stale telemetry file when process in the same terminal is killed and replaced (E3-11)', async () => {
      const sandbox = createSandbox();
      const terminalId = 't-replaced-1';

      const installRes = spawnSync('bash', [installScript, '--agy'], {
        env: sandbox.env,
        encoding: 'utf8',
      });
      expect(installRes.status).toBe(0);

      // 1. Spawn first agy process and collect MEASURED telemetry (positive control).
      const first = await spawnLiveAgent(sandbox, 'agy', {
        terminalId,
        statuslinePayload: {
          session_id: 'sess_first_12345678',
          model: { display_name: 'Gemini Neon' },
          context_window: {
            total_input_tokens: 50_000,
            context_window_size: 200_000,
            used_percentage: 25,
          },
        },
      });

      const telFilePath = join(
        sandbox.xdgStateHome,
        'kraal',
        'telemetry',
        'agents',
        `${terminalId}.json`,
      );
      await waitForFile(telFilePath);

      sandbox.writeHcConfig({
        terminals: [
          { address: terminalId, state: 'live', pid: first.pid, foreground: { pid: first.pid } },
        ],
      });

      const beforeRes = runCliBin(['agent', 'status', '--local', '--json'], sandbox.env);
      expect(beforeRes.status).toBe(0);
      const beforeReport = JSON.parse(beforeRes.stdout) as AgentsStatusReport;
      expect(beforeReport.nodes[0]?.data?.agents[0]).toMatchObject({
        terminal: terminalId,
        telemetryStatus: 'MEASURED',
        usedTokens: 50_000,
        pid: first.pid,
      });

      // 2. Kill first process (and its sleep child) and spawn a fresh agy process in the same terminal WITHOUT collecting.
      try {
        process.kill(-first.pid, 'SIGKILL');
      } catch {
        first.child.kill('SIGKILL');
      }
      await waitForExit(first.pid);

      const second = await spawnLiveAgent(sandbox, 'agy', { terminalId });
      expect(second.pid !== first.pid || second.startTicks !== first.startTicks).toBe(true);

      sandbox.writeHcConfig({
        terminals: [
          {
            address: terminalId,
            state: 'live',
            pid: second.pid,
            foreground: { pid: second.pid },
          },
        ],
      });

      // 3. Stale telemetry file from first.pid must be discarded.
      const afterRes = runCliBin(['agent', 'status', '--local', '--json'], sandbox.env);
      expect(afterRes.status).toBe(0);
      const afterReport = JSON.parse(afterRes.stdout) as AgentsStatusReport;
      expect(afterReport.nodes[0]?.data?.agents[0]).toMatchObject({
        terminal: terminalId,
        engine: 'agy',
        telemetryStatus: 'NOT_YET_MEASURED',
        usedTokens: null,
        windowPercent: null,
        compactPercent: null,
        measuredAt: null,
        pid: second.pid,
      });
    });
  });

  describe('Seam 2: l020 install.sh / uninstall.sh <-> node check <-> l030 NO_COLLECTOR vs NOT_YET_MEASURED', () => {
    it('transitions node check and agent status --local cleanly across install and uninstall (E3-09, E3-17)', async () => {
      const sandbox = createSandbox();
      const terminalId = 't-install-seam';

      const { pid } = await spawnLiveAgent(sandbox, 'agy', { terminalId });
      sandbox.writeHcConfig({
        terminals: [{ address: terminalId, state: 'live', pid, foreground: { pid } }],
        machines: [{ name: 'vm-local', state: 'connected', keeps_running_after_logout: true }],
        execLocalNodes: ['vm-local'],
      });

      // Before install: NO_COLLECTOR in agent status, warn/TELEMETRY_NOT_CONFIGURED in node check.
      const beforeAgentRes = runCliBin(['agent', 'status', '--local', '--json'], sandbox.env);
      expect(beforeAgentRes.status).toBe(0);
      const beforeAgentReport = JSON.parse(beforeAgentRes.stdout) as AgentsStatusReport;
      expect(beforeAgentReport.nodes[0]?.data?.agents[0]?.telemetryStatus).toBe('NO_COLLECTOR');

      const beforeCheckRes = runCliBin(['node', 'check', 'vm-local', '--json'], sandbox.env);
      const beforeCheckReport = JSON.parse(beforeCheckRes.stdout) as NodeCheckReport;
      const beforeTelCheck = beforeCheckReport.checks.find((c) => c.id === 'telemetry-collector');
      expect(beforeTelCheck).toMatchObject({
        id: 'telemetry-collector',
        status: 'warn',
        reasonCode: 'TELEMETRY_NOT_CONFIGURED',
      });

      // Run real install.sh --all against temp HOME.
      const installRes = spawnSync('bash', [installScript, '--all'], {
        env: sandbox.env,
        encoding: 'utf8',
      });
      expect(installRes.status).toBe(0);

      // After install: NOT_YET_MEASURED in agent status, pass/TELEMETRY_CONFIGURED in node check.
      const installedAgentRes = runCliBin(['agent', 'status', '--local', '--json'], sandbox.env);
      expect(installedAgentRes.status).toBe(0);
      const installedAgentReport = JSON.parse(installedAgentRes.stdout) as AgentsStatusReport;
      expect(installedAgentReport.nodes[0]?.data?.agents[0]?.telemetryStatus).toBe(
        'NOT_YET_MEASURED',
      );

      const installedCheckRes = runCliBin(['node', 'check', 'vm-local', '--json'], sandbox.env);
      const installedCheckReport = JSON.parse(installedCheckRes.stdout) as NodeCheckReport;
      const installedTelCheck = installedCheckReport.checks.find(
        (c) => c.id === 'telemetry-collector',
      );
      expect(installedTelCheck).toMatchObject({
        id: 'telemetry-collector',
        status: 'pass',
        reasonCode: 'TELEMETRY_CONFIGURED',
      });

      // Run real uninstall.sh --all against temp HOME.
      const uninstallRes = spawnSync('bash', [uninstallScript, '--all'], {
        env: sandbox.env,
        encoding: 'utf8',
      });
      expect(uninstallRes.status).toBe(0);

      // After uninstall: reverts to NO_COLLECTOR and warn/TELEMETRY_NOT_CONFIGURED.
      const afterAgentRes = runCliBin(['agent', 'status', '--local', '--json'], sandbox.env);
      expect(afterAgentRes.status).toBe(0);
      const afterAgentReport = JSON.parse(afterAgentRes.stdout) as AgentsStatusReport;
      expect(afterAgentReport.nodes[0]?.data?.agents[0]?.telemetryStatus).toBe('NO_COLLECTOR');

      const afterCheckRes = runCliBin(['node', 'check', 'vm-local', '--json'], sandbox.env);
      const afterCheckReport = JSON.parse(afterCheckRes.stdout) as NodeCheckReport;
      const afterTelCheck = afterCheckReport.checks.find((c) => c.id === 'telemetry-collector');
      expect(afterTelCheck).toMatchObject({
        id: 'telemetry-collector',
        status: 'warn',
        reasonCode: 'TELEMETRY_NOT_CONFIGURED',
      });
    });
  });

  describe('Seam 3: l010 nodes.json registry <-> l010 node status <-> l030 agent status', () => {
    it('includes registered nodes, marks missing nodes NODE_NOT_IN_HC, and excludes unregistered hypervisor-host in both commands (E3-01)', async () => {
      const sandbox = createSandbox();
      const terminalId = 't-fleet-1';
      const nodesFile = join(sandbox.root, 'nodes.json');
      writeFileSync(
        nodesFile,
        JSON.stringify(
          { schemaVersion: '1', nodes: [{ name: 'vm-alpha' }, { name: 'vm-missing' }] },
          null,
          2,
        ),
        'utf8',
      );

      const { pid } = await spawnLiveAgent(sandbox, 'agy', {
        terminalId,
        statuslinePayload: {
          session_id: 'sess_fleet_12345678',
          model: { display_name: 'Gemini Neon' },
          context_window: {
            total_input_tokens: 30_000,
            context_window_size: 200_000,
            used_percentage: 15,
          },
        },
      });
      await waitForFile(
        join(sandbox.xdgStateHome, 'kraal', 'telemetry', 'agents', `${terminalId}.json`),
      );

      sandbox.writeHcConfig({
        terminals: [{ address: terminalId, state: 'live', pid, foreground: { pid } }],
        machines: [
          {
            name: 'vm-alpha',
            state: 'connected',
            keeps_running_after_logout: true,
            version: '0.1.24',
          },
          {
            name: 'hypervisor-host',
            state: 'connected',
            keeps_running_after_logout: true,
            host: 'hypervisor.lan.invalid',
            target: '198.51.100.99',
            ssh: 'ssh -i /home/operator/.ssh/id_ed25519 root@198.51.100.99',
          },
        ],
        execLocalNodes: ['vm-alpha'],
        nodeStatusNodes: ['vm-alpha'],
      });

      const fleetEnv: NodeJS.ProcessEnv = {
        ...sandbox.env,
        KRAAL_NODES_FILE: nodesFile,
      };

      const nodeStatusRes = runCliBin(['node', 'status', '--json'], fleetEnv);
      expect(nodeStatusRes.status).toBe(0);
      expect(nodeStatusRes.stdout).not.toContain('hypervisor-host');
      expect(nodeStatusRes.stdout).not.toContain('198.51.100.99');
      const nodeStatusReport = JSON.parse(nodeStatusRes.stdout) as NodesStatusReport;
      expect(nodeStatusReport.ok).toBe(true);
      expect(nodeStatusReport.nodes.map((n) => n.name)).toEqual(['vm-alpha', 'vm-missing']);
      expect(nodeStatusReport.nodes.find((n) => n.name === 'vm-alpha')?.status).toBe('online');
      expect(nodeStatusReport.nodes.find((n) => n.name === 'vm-missing')?.reasonCode).toBe(
        'NODE_NOT_IN_HC',
      );

      const agentStatusRes = runCliBin(['agent', 'status', '--json'], fleetEnv);
      expect(agentStatusRes.status).toBe(0);
      expect(agentStatusRes.stdout).not.toContain('hypervisor-host');
      expect(agentStatusRes.stdout).not.toContain('198.51.100.99');
      const agentStatusReport = JSON.parse(agentStatusRes.stdout) as AgentsStatusReport;
      expect(agentStatusReport.ok).toBe(true);
      expect(agentStatusReport.nodes.map((n) => n.node)).toEqual(['vm-alpha', 'vm-missing']);

      const alphaNode = agentStatusReport.nodes.find((n) => n.node === 'vm-alpha');
      expect(alphaNode?.status).toBe('ok');
      expect(alphaNode?.data?.agents).toHaveLength(1);
      expect(alphaNode?.data?.agents[0]).toMatchObject({
        address: `vm-alpha/${terminalId}`,
        terminal: terminalId,
        engine: 'agy',
        telemetryStatus: 'MEASURED',
        usedTokens: 30_000,
        windowPercent: 15,
        compactPercent: null,
        pid,
      });

      const missingNode = agentStatusReport.nodes.find((n) => n.node === 'vm-missing');
      expect(missingNode?.reasonCode).toBe('NODE_NOT_IN_HC');
    });

    it('returns exit 1 and NODE_REGISTRY_MISSING without leaking /home/<user> when KRAAL_NODES_FILE is missing (E3-02)', () => {
      const sandbox = createSandbox();
      const missingPath = '/home/secretuser/nonexistent-kraal/nodes.json';
      const missingEnv: NodeJS.ProcessEnv = {
        ...sandbox.env,
        KRAAL_NODES_FILE: missingPath,
      };

      const nodeStatusRes = runCliBin(['node', 'status', '--json'], missingEnv);
      expect(nodeStatusRes.status).toBe(1);
      expect(nodeStatusRes.stdout).not.toContain('/home/secretuser');
      expect(nodeStatusRes.stderr).not.toContain('/home/secretuser');
      const nodeErr = JSON.parse(nodeStatusRes.stdout) as NodesStatusError;
      expect(nodeErr.ok).toBe(false);
      expect(nodeErr.error.code).toBe('NODE_REGISTRY_MISSING');
      expect(nodeErr.error.message).toMatch(/nodes\.json/i);

      const agentStatusRes = runCliBin(['agent', 'status', '--json'], missingEnv);
      expect(agentStatusRes.status).toBe(1);
      expect(agentStatusRes.stdout).not.toContain('/home/secretuser');
      expect(agentStatusRes.stderr).not.toContain('/home/secretuser');
      const agentErr = JSON.parse(agentStatusRes.stdout) as AgentsStatusError;
      expect(agentErr.ok).toBe(false);
      expect(agentErr.error.code).toBe('NODE_REGISTRY_MISSING');
      expect(agentErr.error.message).toMatch(/nodes\.json/i);
    });
  });

  describe('Seam 4: Compiled kraalctl & krl agent status CLI usage & exit codes', () => {
    it('wires both kraalctl and krl bins, prints agent help, and exits 2 on invalid --timeout', () => {
      const sandbox = createSandbox();
      expect(pkg.bin['kraalctl']).toBe('./dist/bin/kraalctl.js');
      expect(pkg.bin['krl']).toBe('./dist/bin/kraalctl.js');

      const agentHelp = runCliBin(['agent', '--help'], sandbox.env);
      expect(agentHelp.status).toBe(0);
      expect(agentHelp.stdout).toContain('status');

      const agentStatusHelp = runCliBin(['agent', 'status', '--help'], sandbox.env);
      expect(agentStatusHelp.status).toBe(0);
      expect(agentStatusHelp.stdout).toContain('--json');
      expect(agentStatusHelp.stdout).toContain('--local');
      expect(agentStatusHelp.stdout).toContain('--timeout');

      for (const badTimeout of ['0', 'abc', '999999']) {
        const res = runCliBin(['agent', 'status', '--timeout', badTimeout], sandbox.env);
        expect(res.status).toBe(2);
        expect(res.stderr.length).toBeGreaterThan(0);
      }
    });
  });
});

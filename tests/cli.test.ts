import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/cli/run.js';
import type {
  AgentStatusHandler,
  CliIo,
  McpHandler,
  NodeCheckHandler,
  NodeStatusHandler,
} from '../src/cli/run.js';
import { getPackageVersion } from '../src/cli/version.js';
import type { HcExecResult, HcRunner } from '../src/hc/runner.js';
import type { NodeCheckReport } from '../src/node/check-types.js';
import type { NodesStatusResult } from '../src/node/status-types.js';
import type { AgentsStatusResult } from '../src/telemetry/index.js';

function createCapturedIo(): { io: CliIo; stdout: () => string; stderr: () => string } {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        err += text;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

function createDummyHc(): HcRunner {
  return {
    machineLs: vi.fn(),
    execOnNode: vi.fn(),
  };
}

function okExec(stdout: string, durationMs = 20): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

describe('runCli', () => {
  const tempDirs: string[] = [];
  const originalNodesFile = process.env['KRAAL_NODES_FILE'];

  function setTempNodesRegistry(names: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'kraal-cli-nodes-'));
    tempDirs.push(dir);
    const file = join(dir, 'nodes.json');
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: '1', nodes: names.map((name) => ({ name })) }),
      'utf8',
    );
    process.env['KRAAL_NODES_FILE'] = file;
    return file;
  }

  afterEach(() => {
    if (originalNodesFile === undefined) {
      delete process.env['KRAAL_NODES_FILE'];
    } else {
      process.env['KRAAL_NODES_FILE'] = originalNodesFile;
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });
  it.each([{ argv: ['--help'] }, { argv: ['-h'] }, { argv: [] }])(
    'prints root help and exits 0 for $argv',
    async ({ argv }) => {
      const capture = createCapturedIo();
      const code = await runCli(argv, { io: capture.io });

      expect(code).toBe(0);
      expect(capture.stdout()).toContain('kraalctl');
      expect(capture.stdout()).toContain('node check <node>');
      expect(capture.stderr()).toBe('');
    },
  );

  it.each([{ argv: ['--version'] }, { argv: ['-v'] }, { argv: ['-V'] }])(
    'prints package version and exits 0 for $argv',
    async ({ argv }) => {
      const capture = createCapturedIo();
      const code = await runCli(argv, { io: capture.io });

      expect(code).toBe(0);
      expect(capture.stdout()).toBe(`${getPackageVersion()}\n`);
      expect(capture.stderr()).toBe('');
    },
  );

  it.each([{ argv: ['node', '--help'] }, { argv: ['node', '-h'] }])(
    'prints node subcommand help and exits 0 for $argv',
    async ({ argv }) => {
      const capture = createCapturedIo();
      const code = await runCli(argv, { io: capture.io });

      expect(code).toBe(0);
      expect(capture.stdout()).toContain('kraalctl node');
      expect(capture.stdout()).toContain('check <node>');
      expect(capture.stderr()).toBe('');
    },
  );

  it.each([
    { argv: ['node', 'check', '--help'] },
    { argv: ['node', 'check', '-h'] },
    { argv: ['node', 'check', 'node-1', '--help'] },
  ])('prints node check help and exits 0 for $argv', async ({ argv }) => {
    const capture = createCapturedIo();
    const code = await runCli(argv, { io: capture.io });

    expect(code).toBe(0);
    expect(capture.stdout()).toContain('kraalctl node check <node> [--json]');
    expect(capture.stdout()).toContain('--json');
    expect(capture.stderr()).toBe('');
  });

  it('runs default node check handler and emits JSON + exit 1 when node is unreachable', async () => {
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(JSON.stringify({ machines: [] }))),
      execOnNode: vi.fn(),
    };

    const code = await runCli(['node', 'check', 'node-1', '--json'], {
      io: capture.io,
      hc,
    });

    expect(code).toBe(1);
    expect(capture.stderr()).toBe('');
    const report = JSON.parse(capture.stdout()) as NodeCheckReport;
    expect(report.node).toBe('node-1');
    expect(report.overallStatus).toBe('fail');
    expect(report.checks).toHaveLength(7);
    expect(report.checks[0]?.id).toBe('transport');
    expect(report.checks[0]?.status).toBe('fail');
    expect(hc.execOnNode).not.toHaveBeenCalled();
  });

  it('runs default node check handler and emits human table + exit 1 on failure', async () => {
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(JSON.stringify({ machines: [] }))),
      execOnNode: vi.fn(),
    };

    const code = await runCli(['node', 'check', 'node-1'], {
      io: capture.io,
      hc,
    });

    expect(code).toBe(1);
    expect(capture.stderr()).toBe('');
    expect(capture.stdout()).toContain('Node check: node-1');
    expect(capture.stdout()).toContain('FAIL');
    expect(capture.stdout()).toContain('Overall: FAIL');
  });

  it('delegates node check <node> [--json] to injected nodeCheckHandler', async () => {
    const capture = createCapturedIo();
    const hc = createDummyHc();
    const handler = vi.fn<NodeCheckHandler>(async (node, options, ctx) => {
      ctx.io.stdout(`checked:${node}:json=${String(options.json)}\n`);
      return 0;
    });

    const code = await runCli(['node', 'check', 'node-1', '--json'], {
      io: capture.io,
      hc,
      nodeCheckHandler: handler,
    });

    expect(code).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith('node-1', { json: true }, { hc, io: capture.io });
    expect(capture.stdout()).toBe('checked:node-1:json=true\n');
    expect(capture.stderr()).toBe('');
  });

  it('accepts --json before <node> in node check', async () => {
    const capture = createCapturedIo();
    const hc = createDummyHc();
    const handler = vi.fn<NodeCheckHandler>(async () => 0);

    const code = await runCli(['node', 'check', '--json', 'node-2'], {
      io: capture.io,
      hc,
      nodeCheckHandler: handler,
    });

    expect(code).toBe(0);
    expect(handler).toHaveBeenCalledWith('node-2', { json: true }, { hc, io: capture.io });
  });

  it.each([{ argv: ['node', 'status', '--help'] }, { argv: ['node', 'status', '-h'] }])(
    'prints node status help and exits 0 for $argv',
    async ({ argv }) => {
      const capture = createCapturedIo();
      const code = await runCli(argv, { io: capture.io });

      expect(code).toBe(0);
      expect(capture.stdout()).toContain('kraalctl node status [--json] [--timeout <ms>]');
      expect(capture.stdout()).toContain('--json');
      expect(capture.stdout()).toContain('--timeout');
      expect(capture.stderr()).toBe('');
    },
  );

  it('runs default node status handler with --json and exits 0 on empty fleet', async () => {
    setTempNodesRegistry([]);
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(JSON.stringify({ machines: [] }))),
      execOnNode: vi.fn(),
    };

    const code = await runCli(['node', 'status', '--json'], { io: capture.io, hc });

    expect(code).toBe(0);
    expect(capture.stderr()).toBe('');
    const parsed = JSON.parse(capture.stdout()) as NodesStatusResult;
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('Expected ok');
    expect(parsed.schemaVersion).toBe('1');
    expect(parsed.nodes).toEqual([]);
  });

  it('runs default node status handler in human mode and exits 0', async () => {
    setTempNodesRegistry(['node-1']);
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          JSON.stringify({
            machines: [{ name: 'node-1', state: 'connected', keeps_running_after_logout: true }],
          }),
        ),
      ),
      execOnNode: vi.fn(async () => okExec('', 18)),
    };

    const code = await runCli(['node', 'status'], { io: capture.io, hc });

    expect(code).toBe(0);
    expect(capture.stderr()).toBe('');
    expect(capture.stdout()).toContain('ONLINE');
    expect(capture.stdout()).toContain('node-1');
  });

  it('runs default node status handler and exits 1 with structured JSON error when hc fails', async () => {
    setTempNodesRegistry(['node-1']);
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () => ({
        stdout: '',
        stderr: 'spawn hc ENOENT',
        exitCode: 127,
        durationMs: 1,
      })),
      execOnNode: vi.fn(),
    };

    const code = await runCli(['node', 'status', '--json'], { io: capture.io, hc });

    expect(code).toBe(1);
    expect(capture.stderr()).toBe('');
    const parsed = JSON.parse(capture.stdout()) as NodesStatusResult;
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error('Expected error');
    expect(parsed.error.code).toBe('HC_MISSING');
  });

  it('runs default node status handler in human mode and writes error to stderr with exit 1 when hc fails', async () => {
    setTempNodesRegistry(['node-1']);
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec('not-json')),
      execOnNode: vi.fn(),
    };

    const code = await runCli(['node', 'status'], { io: capture.io, hc });

    expect(code).toBe(1);
    expect(capture.stdout()).toBe('');
    expect(capture.stderr()).toContain('Error [HC_INVALID_OUTPUT]:');
  });

  it('delegates node status [--json] [--timeout <ms>] to injected nodeStatusHandler', async () => {
    const capture = createCapturedIo();
    const hc = createDummyHc();
    const handler = vi.fn<NodeStatusHandler>(async (options, ctx) => {
      ctx.io.stdout(`status:json=${String(options.json)}:timeout=${String(options.timeoutMs)}\n`);
      return 0;
    });

    const code = await runCli(['node', 'status', '--json', '--timeout', '2500'], {
      io: capture.io,
      hc,
      nodeStatusHandler: handler,
    });

    expect(code).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ json: true, timeoutMs: 2500 }, { hc, io: capture.io });
    expect(capture.stdout()).toBe('status:json=true:timeout=2500\n');
    expect(capture.stderr()).toBe('');
  });

  it.each([{ argv: ['agent', '--help'] }, { argv: ['agent', '-h'] }])(
    'prints agent subcommand help and exits 0 for $argv',
    async ({ argv }) => {
      const capture = createCapturedIo();
      const code = await runCli(argv, { io: capture.io });

      expect(code).toBe(0);
      expect(capture.stdout()).toContain('kraalctl agent');
      expect(capture.stdout()).toContain('status');
      expect(capture.stderr()).toBe('');
    },
  );

  it.each([{ argv: ['agent', 'status', '--help'] }, { argv: ['agent', 'status', '-h'] }])(
    'prints agent status help and exits 0 for $argv',
    async ({ argv }) => {
      const capture = createCapturedIo();
      const code = await runCli(argv, { io: capture.io });

      expect(code).toBe(0);
      expect(capture.stdout()).toContain(
        'kraalctl agent status [--json] [--local] [--timeout <ms>]',
      );
      expect(capture.stdout()).toContain('--json');
      expect(capture.stdout()).toContain('--local');
      expect(capture.stdout()).toContain('--timeout');
      expect(capture.stderr()).toBe('');
    },
  );

  it('runs default agent status handler with --json in fleet mode and exits 0', async () => {
    setTempNodesRegistry(['node-1']);
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(JSON.stringify({ machines: [{ name: 'node-1', state: 'connected' }] })),
      ),
      execOnNode: vi.fn(async () =>
        okExec(JSON.stringify({ collectorConfigured: { claude: true, agy: true }, terminals: [] })),
      ),
    };

    const code = await runCli(['agent', 'status', '--json'], { io: capture.io, hc });

    expect(code).toBe(0);
    expect(capture.stderr()).toBe('');
    const parsed = JSON.parse(capture.stdout()) as AgentsStatusResult;
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('Expected ok');
    expect(parsed.source).toBe('agents');
    expect(parsed.nodes[0]?.node).toBe('node-1');
  });

  it('runs default agent status handler with --local without nodes.json and exits 1 when hc is missing', async () => {
    process.env['KRAAL_NODES_FILE'] = '/tmp/nonexistent-kraal-nodes-for-local-test.json';
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(),
      execOnNode: vi.fn(),
      terminalLs: vi.fn(async () => ({
        stdout: '',
        stderr: 'spawn hc ENOENT',
        exitCode: 127,
        durationMs: 1,
      })),
    };

    const code = await runCli(['agent', 'status', '--local', '--json'], { io: capture.io, hc });

    expect(code).toBe(1);
    expect(capture.stderr()).toBe('');
    expect(hc.machineLs).not.toHaveBeenCalled();
    const parsed = JSON.parse(capture.stdout()) as AgentsStatusResult;
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error('Expected error');
    expect(parsed.error.code).toBe('HC_MISSING');
  });

  it('delegates agent status [--json] [--local] [--timeout <ms>] to injected agentStatusHandler', async () => {
    const capture = createCapturedIo();
    const hc = createDummyHc();
    const handler = vi.fn<AgentStatusHandler>(async (options, ctx) => {
      ctx.io.stdout(
        `agent:json=${String(options.json)}:local=${String(options.local)}:timeout=${String(options.timeoutMs)}\n`,
      );
      return 0;
    });

    const code = await runCli(['agent', 'status', '--json', '--local', '--timeout', '2500'], {
      io: capture.io,
      hc,
      agentStatusHandler: handler,
    });

    expect(code).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(
      { json: true, local: true, timeoutMs: 2500 },
      { hc, io: capture.io },
    );
    expect(capture.stdout()).toBe('agent:json=true:local=true:timeout=2500\n');
    expect(capture.stderr()).toBe('');
  });

  it.each([{ argv: ['mcp', '--help'] }, { argv: ['mcp', '-h'] }])(
    'prints mcp subcommand help and exits 0 for $argv',
    async ({ argv }) => {
      const capture = createCapturedIo();
      const mcpHandler = vi.fn<McpHandler>(async () => 0);

      const code = await runCli(argv, { io: capture.io, mcpHandler });

      expect(code).toBe(0);
      expect(capture.stdout()).toContain('kraalctl mcp');
      expect(capture.stdout()).toContain('MCP server');
      expect(capture.stderr()).toBe('');
      expect(mcpHandler).not.toHaveBeenCalled();
    },
  );

  it('delegates kraalctl mcp to injected mcpHandler without polluting stdout', async () => {
    const capture = createCapturedIo();
    const hc = createDummyHc();
    const mcpHandler = vi.fn<McpHandler>(async () => 0);

    const code = await runCli(['mcp'], {
      io: capture.io,
      hc,
      version: '1.2.3',
      mcpHandler,
    });

    expect(code).toBe(0);
    expect(mcpHandler).toHaveBeenCalledTimes(1);
    expect(mcpHandler).toHaveBeenCalledWith({ hc, version: '1.2.3' });
    expect(capture.stdout()).toBe('');
    expect(capture.stderr()).toBe('');
  });

  it.each([
    { argv: ['unknown'], expectedPattern: /unknown command 'unknown'/i },
    { argv: ['--bogus'], expectedPattern: /unknown option '--bogus'/i },
    { argv: ['node'], expectedPattern: /missing subcommand/i },
    { argv: ['node', 'bogus'], expectedPattern: /unknown subcommand "node bogus"/i },
    { argv: ['node', 'check'], expectedPattern: /missing required argument 'node'/i },
    { argv: ['node', 'check', 'node-1', 'extra'], expectedPattern: /too many arguments/i },
    { argv: ['node', 'check', 'node-1', '--bogus'], expectedPattern: /unknown option '--bogus'/i },
    { argv: ['node', 'check', 'node 1'], expectedPattern: /Invalid node name/i },
    { argv: ['node', 'check', ' node-1'], expectedPattern: /Invalid node name/i },
    { argv: ['node', 'check', ''], expectedPattern: /Invalid node name/i },
    { argv: ['node', 'check', '--', '-node'], expectedPattern: /Invalid node name/i },
    { argv: ['node', 'check', '-node'], expectedPattern: /unknown option/i },
    { argv: ['node', 'status', 'extra'], expectedPattern: /too many arguments/i },
    { argv: ['node', 'status', '--bogus'], expectedPattern: /unknown option '--bogus'/i },
    { argv: ['node', 'status', '--timeout', '0'], expectedPattern: /Invalid --timeout/i },
    { argv: ['node', 'status', '--timeout', '-100'], expectedPattern: /Invalid --timeout/i },
    { argv: ['node', 'status', '--timeout', '50'], expectedPattern: /Invalid --timeout/i },
    { argv: ['node', 'status', '--timeout', '700000'], expectedPattern: /Invalid --timeout/i },
    { argv: ['node', 'status', '--timeout', 'abc'], expectedPattern: /Invalid --timeout/i },
    { argv: ['node', 'status', '--timeout', '500ms'], expectedPattern: /Invalid --timeout/i },
    { argv: ['node', 'status', '--timeout', '1.5'], expectedPattern: /Invalid --timeout/i },
    { argv: ['agent'], expectedPattern: /missing subcommand/i },
    { argv: ['agent', 'bogus'], expectedPattern: /unknown subcommand "agent bogus"/i },
    { argv: ['agent', 'status', 'extra'], expectedPattern: /too many arguments/i },
    { argv: ['agent', 'status', '--bogus'], expectedPattern: /unknown option '--bogus'/i },
    { argv: ['agent', 'status', '--timeout', '0'], expectedPattern: /Invalid --timeout/i },
    { argv: ['agent', 'status', '--timeout', 'abc'], expectedPattern: /Invalid --timeout/i },
    { argv: ['mcp', 'extra'], expectedPattern: /too many arguments/i },
    { argv: ['mcp', '--bogus'], expectedPattern: /unknown option '--bogus'/i },
  ])(
    'prints clean error to stderr (no stack trace) and exits 2 for invalid argv $argv',
    async ({ argv, expectedPattern }) => {
      const capture = createCapturedIo();
      const handler = vi.fn<NodeCheckHandler>(async () => 0);
      const code = await runCli(argv, { io: capture.io, nodeCheckHandler: handler });

      expect(code).toBe(2);
      expect(capture.stdout()).toBe('');
      expect(capture.stderr()).toMatch(expectedPattern);
      expect(capture.stderr()).not.toContain('    at ');
      expect(handler).not.toHaveBeenCalled();
    },
  );
});

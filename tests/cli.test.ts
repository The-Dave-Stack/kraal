import { describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/cli/run.js';
import type { CliIo, NodeCheckHandler } from '../src/cli/run.js';
import { getPackageVersion } from '../src/cli/version.js';
import type { HcRunner } from '../src/hc/runner.js';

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

describe('runCli', () => {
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

  it.each([{ argv: ['--version'] }, { argv: ['-v'] }])(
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

  it('returns non-zero stub error when node check is invoked without a custom handler', async () => {
    const capture = createCapturedIo();
    const code = await runCli(['node', 'check', 'node-1'], { io: capture.io });

    expect(code).toBe(1);
    expect(capture.stdout()).toBe('');
    expect(capture.stderr()).toContain('not yet implemented');
    expect(capture.stderr()).toContain('node-1');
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

  it.each([
    { argv: ['unknown'], expectedError: 'unknown command "unknown"' },
    { argv: ['--bogus'], expectedError: 'unknown option "--bogus"' },
    { argv: ['node'], expectedError: 'missing subcommand' },
    { argv: ['node', 'bogus'], expectedError: 'unknown subcommand "node bogus"' },
    { argv: ['node', 'check'], expectedError: 'missing required argument <node>' },
    { argv: ['node', 'check', 'node-1', 'extra'], expectedError: 'unexpected argument "extra"' },
    { argv: ['node', 'check', 'node-1', '--bogus'], expectedError: 'unknown option "--bogus"' },
  ])(
    'prints error to stderr and exits 2 for invalid argv $argv',
    async ({ argv, expectedError }) => {
      const capture = createCapturedIo();
      const code = await runCli(argv, { io: capture.io });

      expect(code).toBe(2);
      expect(capture.stdout()).toBe('');
      expect(capture.stderr()).toContain(expectedError);
    },
  );
});

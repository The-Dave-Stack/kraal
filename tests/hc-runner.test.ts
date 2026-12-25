import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createHcRunner } from '../src/hc/runner.js';
import type { ExecFileFn } from '../src/hc/runner.js';

describe('createHcRunner', () => {
  let tempDir: string;
  let fakeHcPath: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kraal-hc-test-'));
    fakeHcPath = join(tempDir, 'fake-hc.mjs');

    // Executable Node script simulating `hc` behaviors for real execFile tests.
    const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
const mode = args[args.length - 1];

if (mode === '--mode-fail') {
  process.stdout.write('partial-out');
  process.stderr.write('simulated-error');
  process.exit(42);
}

if (mode === '--mode-sleep') {
  setTimeout(() => {
    process.stdout.write('too-late');
    process.exit(0);
  }, 5000);
} else {
  process.stdout.write(JSON.stringify(args));
  process.exit(0);
}
`;
    writeFileSync(fakeHcPath, script, { encoding: 'utf8', mode: 0o755 });
    chmodSync(fakeHcPath, 0o755);
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('passes exact read-only argv with aligned --timeout and local grace buffer', async () => {
    const calls: Array<{ file: string; args: readonly string[]; timeout: number | undefined }> = [];
    const mockExecFile: ExecFileFn = (file, args, options, callback) => {
      calls.push({ file, args, timeout: options.timeout });
      callback(null, '{"machines":[]}', '');
    };

    const runner = createHcRunner({
      binary: 'hc',
      defaultTimeoutMs: 5000,
      execFileImpl: mockExecFile,
    });

    const lsRes = await runner.machineLs();
    expect(lsRes.exitCode).toBe(0);
    expect(lsRes.stdout).toBe('{"machines":[]}');
    expect(lsRes.timedOut).toBeUndefined();

    const execRes = await runner.execOnNode('node-1', ['uname', '-a'], { timeoutMs: 2500 });
    expect(execRes.exitCode).toBe(0);

    expect(calls).toEqual([
      { file: 'hc', args: ['machine', 'ls', '--json'], timeout: 5000 },
      {
        file: 'hc',
        args: ['exec', '--on', 'node-1', '--timeout', '3', '--', 'uname', '-a'],
        timeout: 4500,
      },
    ]);
  });

  it('clamps remote --timeout to [1, 600] seconds', async () => {
    const calls: Array<{ args: readonly string[]; timeout: number | undefined }> = [];
    const mockExecFile: ExecFileFn = (_file, args, options, callback) => {
      calls.push({ args, timeout: options.timeout });
      callback(null, '', '');
    };

    const runner = createHcRunner({ execFileImpl: mockExecFile });

    await runner.execOnNode('node-1', ['true'], { timeoutMs: 120 });
    await runner.execOnNode('node-1', ['true'], { timeoutMs: 900_000 });

    expect(calls).toEqual([
      {
        args: ['exec', '--on', 'node-1', '--timeout', '1', '--', 'true'],
        timeout: 2120,
      },
      {
        args: ['exec', '--on', 'node-1', '--timeout', '600', '--', 'true'],
        timeout: 902_000,
      },
    ]);
  });

  it.each(['', '-node', '--help', 'node 1', ' node-1'])(
    'rejects invalid node name %j in execOnNode',
    (invalidNode) => {
      const mockExecFile = vi.fn<ExecFileFn>();
      const runner = createHcRunner({ execFileImpl: mockExecFile });

      expect(() => runner.execOnNode(invalidNode, ['true'])).toThrow(/Invalid node name/);
      expect(mockExecFile).not.toHaveBeenCalled();
    },
  );

  it('does not misclassify ERR_CHILD_PROCESS_STDIO_MAXBUFFER as timedOut', async () => {
    const mockExecFile: ExecFileFn = (_file, _args, _options, callback) => {
      const err = Object.assign(new Error('stdout maxBuffer length exceeded'), {
        cmd: 'hc exec --on node-1 --timeout 15 -- cat /dev/zero',
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        killed: true,
        signal: 'SIGTERM' as const,
      });
      callback(err, 'partial', '');
    };

    const runner = createHcRunner({ execFileImpl: mockExecFile });
    const res = await runner.execOnNode('node-1', ['cat', '/dev/zero']);

    expect(res.timedOut).toBeUndefined();
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('maxBuffer');
  });

  it('captures non-zero exit codes, stdout, and stderr without throwing', async () => {
    const runner = createHcRunner({ binary: fakeHcPath });

    const res = await runner.execOnNode('node-1', ['--mode-fail']);

    expect(res.exitCode).toBe(42);
    expect(res.stdout).toBe('partial-out');
    expect(res.stderr).toBe('simulated-error');
    expect(res.timedOut).toBeUndefined();
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('reports timedOut: true and non-zero exit code when command exceeds timeout', async () => {
    const runner = createHcRunner({ binary: fakeHcPath, localTimeoutGraceMs: 0 });

    const res = await runner.execOnNode('node-1', ['--mode-sleep'], { timeoutMs: 120 });

    expect(res.timedOut).toBe(true);
    expect(res.exitCode).not.toBe(0);
    expect(res.durationMs).toBeGreaterThanOrEqual(80);
  });

  it('passes arguments verbatim without shell interpolation', async () => {
    const runner = createHcRunner({ binary: fakeHcPath });
    const dangerousArgs = ['$(echo pwned)', '; echo injected', '$HOME', 'a b "c" \'d\''];

    const res = await runner.execOnNode('node-1', dangerousArgs);

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe('');
    const receivedArgv = JSON.parse(res.stdout) as string[];
    expect(receivedArgv).toEqual([
      'exec',
      '--on',
      'node-1',
      '--timeout',
      '15',
      '--',
      ...dangerousArgs,
    ]);
  });

  it('returns exitCode 127 when binary does not exist instead of throwing', async () => {
    const runner = createHcRunner({ binary: join(tempDir, 'non-existent-hc-binary') });

    const res = await runner.machineLs();

    expect(res.exitCode).toBe(127);
    expect(res.stderr.length).toBeGreaterThan(0);
    expect(res.timedOut).toBeUndefined();
  });

  it('uses default binary "hc" when no binary option is provided', async () => {
    const mockExecFile = vi.fn<ExecFileFn>((_file, _args, _options, callback) => {
      callback(null, '{"machines":[]}', '');
    });

    const runner = createHcRunner({ execFileImpl: mockExecFile });
    await runner.machineLs();

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0]?.[0]).toBe('hc');
  });
});

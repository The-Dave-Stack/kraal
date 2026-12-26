import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { assertValidNodeName as assertValidNodeNameFromIndex } from '../src/hc/index.js';
import { assertValidNodeName, computeRemoteTimeoutSecs, createHcRunner } from '../src/hc/runner.js';
import type { ExecFileFn } from '../src/hc/runner.js';

describe('computeRemoteTimeoutSecs', () => {
  it('clamps NaN, non-positive, and Infinity safely into [1, 600]', () => {
    expect(computeRemoteTimeoutSecs(Number.NaN)).toBe(1);
    expect(computeRemoteTimeoutSecs(0)).toBe(1);
    expect(computeRemoteTimeoutSecs(-500)).toBe(1);
    expect(computeRemoteTimeoutSecs(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(computeRemoteTimeoutSecs(Number.POSITIVE_INFINITY)).toBe(600);
    expect(computeRemoteTimeoutSecs(5_000)).toBe(5);
    expect(computeRemoteTimeoutSecs(2_500)).toBe(2);
    expect(computeRemoteTimeoutSecs(900_000)).toBe(600);
  });
});

describe('createHcRunner', () => {
  let tempDir: string;
  let fakeHcPath: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kraal-hc-test-'));
    fakeHcPath = join(tempDir, 'fake-hc.mjs');

    // Executable Node script simulating `hc` behaviors for real execFile tests.
    const script = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';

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
} else if (mode === '--mode-record-sleep') {
  const pidFile = args[args.length - 2];
  appendFileSync(pidFile, String(process.pid) + '\\n', 'utf8');
  setTimeout(() => {
    process.exit(0);
  }, 15000);
} else if (mode === '--mode-ignore-sigterm') {
  const pidFile = args[args.length - 2];
  writeFileSync(pidFile, String(process.pid), 'utf8');
  process.on('SIGTERM', () => {
    // Deliberately ignore SIGTERM to test SIGKILL escalation.
  });
  setTimeout(() => {
    process.stdout.write('survived-sigterm');
    process.exit(0);
  }, 10000);
} else if (mode === '--mode-spawn-grandchild') {
  const pidFile = args[args.length - 2];
  const grandchild = spawn(
    process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => process.exit(0), 10000);'],
    { stdio: 'ignore' },
  );
  writeFileSync(pidFile, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }), 'utf8');
  process.on('SIGTERM', () => {});
  setTimeout(() => process.exit(0), 10000);
} else if (mode === '--mode-flood') {
  process.stdout.write('x'.repeat(2048));
  process.exit(0);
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

  it('honors explicit per-call timeoutMs strictly without adding a silent grace buffer', async () => {
    const calls: Array<{ file: string; args: readonly string[]; timeout: number | undefined }> = [];
    const mockExecFile: ExecFileFn = (file, args, options, callback) => {
      calls.push({ file, args, timeout: options.timeout });
      callback(null, '{"machines":[]}', '');
    };

    const runner = createHcRunner({
      binary: 'hc',
      defaultTimeoutMs: 5000,
      localTimeoutGraceMs: 2000,
      execFileImpl: mockExecFile,
    });

    const lsRes = await runner.machineLs();
    expect(lsRes.exitCode).toBe(0);
    expect(lsRes.stdout).toBe('{"machines":[]}');
    expect(lsRes.timedOut).toBeUndefined();

    const execExplicit = await runner.execOnNode('node-1', ['uname', '-a'], { timeoutMs: 5000 });
    expect(execExplicit.exitCode).toBe(0);

    const execDefault = await runner.execOnNode('node-1', ['uname', '-a']);
    expect(execDefault.exitCode).toBe(0);

    expect(calls).toEqual([
      { file: 'hc', args: ['machine', 'ls', '--json'], timeout: 5000 },
      {
        file: 'hc',
        args: ['exec', '--on', 'node-1', '--timeout', '5', '--', 'uname', '-a'],
        timeout: 5000,
      },
      {
        file: 'hc',
        args: ['exec', '--on', 'node-1', '--timeout', '5', '--', 'uname', '-a'],
        timeout: 7000,
      },
    ]);
  });

  it('invokes hc ls --json via terminalLs with strict timeoutMs', async () => {
    const calls: Array<{ file: string; args: readonly string[]; timeout: number | undefined }> = [];
    const mockExecFile: ExecFileFn = (file, args, options, callback) => {
      calls.push({ file, args, timeout: options.timeout });
      callback(null, '{"terminals":[]}', '');
    };

    const runner = createHcRunner({
      binary: 'hc',
      defaultTimeoutMs: 5000,
      execFileImpl: mockExecFile,
    });

    expect(typeof runner.terminalLs).toBe('function');
    const res = await runner.terminalLs!({ timeoutMs: 2500 });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('{"terminals":[]}');
    expect(calls).toEqual([{ file: 'hc', args: ['ls', '--json'], timeout: 2500 }]);
  });

  it('invokes hc get <terminal> --json via terminalGet with strict timeoutMs and validates terminal id', async () => {
    const calls: Array<{ file: string; args: readonly string[]; timeout: number | undefined }> = [];
    const mockExecFile: ExecFileFn = (file, args, options, callback) => {
      calls.push({ file, args, timeout: options.timeout });
      callback(null, '{"pid":1234}', '');
    };

    const runner = createHcRunner({
      binary: 'hc',
      defaultTimeoutMs: 5000,
      execFileImpl: mockExecFile,
    });

    expect(typeof runner.terminalGet).toBe('function');
    const res = await runner.terminalGet!('t15', { timeoutMs: 1200 });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('{"pid":1234}');
    expect(calls).toEqual([{ file: 'hc', args: ['get', 't15', '--json'], timeout: 1200 }]);

    for (const invalid of ['', '-flag', '--help', 't 1', ' t1']) {
      expect(() => runner.terminalGet!(invalid)).toThrow(/Invalid terminal id/);
    }
    expect(calls).toHaveLength(1);
  });

  it('defaults localTimeoutGraceMs to 0 and clamps remote --timeout to [1, 600] seconds', async () => {
    const calls: Array<{ args: readonly string[]; timeout: number | undefined }> = [];
    const mockExecFile: ExecFileFn = (_file, args, options, callback) => {
      calls.push({ args, timeout: options.timeout });
      callback(null, '', '');
    };

    const runner = createHcRunner({ execFileImpl: mockExecFile });

    await runner.execOnNode('node-1', ['true'], { timeoutMs: 120 });
    await runner.execOnNode('node-1', ['true'], { timeoutMs: 900_000 });
    await runner.execOnNode('node-1', ['true'], { timeoutMs: Number.NaN });
    await runner.execOnNode('node-1', ['true'], { timeoutMs: Number.POSITIVE_INFINITY });

    expect(calls).toEqual([
      {
        args: ['exec', '--on', 'node-1', '--timeout', '1', '--', 'true'],
        timeout: 120,
      },
      {
        args: ['exec', '--on', 'node-1', '--timeout', '600', '--', 'true'],
        timeout: 600_000,
      },
      {
        args: ['exec', '--on', 'node-1', '--timeout', '1', '--', 'true'],
        timeout: 1000,
      },
      {
        args: ['exec', '--on', 'node-1', '--timeout', '600', '--', 'true'],
        timeout: 600_000,
      },
    ]);
  });

  it('returns immediately without spawning when signal is already aborted', async () => {
    const mockExecFile = vi.fn<ExecFileFn>();
    const runner = createHcRunner({ execFileImpl: mockExecFile });
    const controller = new AbortController();
    controller.abort(new Error('deadline already passed'));

    const lsRes = await runner.machineLs({ signal: controller.signal });
    expect(lsRes.aborted).toBe(true);
    expect(lsRes.timedOut).toBe(true);
    expect(lsRes.exitCode).toBe(124);
    expect(lsRes.stderr).toContain('deadline already passed');

    const execRes = await runner.execOnNode('node-1', ['true'], { signal: controller.signal });
    expect(execRes.aborted).toBe(true);
    expect(execRes.timedOut).toBe(true);
    expect(execRes.exitCode).toBe(124);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('cancels an in-flight child process cleanly when AbortSignal fires', async () => {
    const runner = createHcRunner({ binary: fakeHcPath });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('cancelled by caller')), 80);

    try {
      const res = await runner.execOnNode('node-1', ['--mode-sleep'], {
        timeoutMs: 10_000,
        signal: controller.signal,
      });

      expect(res.aborted).toBe(true);
      expect(res.timedOut).toBe(true);
      expect(res.exitCode).toBe(124);
      expect(res.durationMs).toBeLessThan(2_000);
    } finally {
      clearTimeout(timer);
    }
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
    expect(res.aborted).toBeUndefined();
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
    const runner = createHcRunner({ binary: fakeHcPath });

    const res = await runner.execOnNode('node-1', ['--mode-sleep'], { timeoutMs: 120 });

    expect(res.timedOut).toBe(true);
    expect(res.exitCode).not.toBe(0);
    expect(res.durationMs).toBeGreaterThanOrEqual(80);
    expect(res.durationMs).toBeLessThan(2_000);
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

  it('exports canonical assertValidNodeName from both runner and hc barrel', () => {
    expect(assertValidNodeNameFromIndex).toBe(assertValidNodeName);
    expect(() => assertValidNodeName('node-1')).not.toThrow();
    expect(() => assertValidNodeName('bad node')).toThrow(/Invalid node name/);
    expect(() => assertValidNodeName('-flag')).toThrow(/Invalid node name/);
  });

  it('clamps finite local timeoutMs > 600_000 in machineLs as well as execOnNode', async () => {
    const timeouts: Array<number | undefined> = [];
    const mockExecFile: ExecFileFn = (_file, _args, options, callback) => {
      timeouts.push(options.timeout);
      callback(null, '{"machines":[]}', '');
    };
    const runner = createHcRunner({ execFileImpl: mockExecFile });

    await runner.machineLs({ timeoutMs: 900_000 });
    await runner.execOnNode('node-1', ['true'], { timeoutMs: 1_200_000 });

    expect(timeouts).toEqual([600_000, 600_000]);
  });

  async function waitForProcessExit(pid: number, timeoutMs = 250): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          return true;
        }
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    return false;
  }

  it('force-kills a SIGTERM-ignoring child with SIGKILL within timeout budget and leaves zero orphans', async () => {
    const pidFile = join(tempDir, 'sigterm-child.pid');
    const runner = createHcRunner({ binary: fakeHcPath });

    const res = await runner.execOnNode('node-1', [pidFile, '--mode-ignore-sigterm'], {
      timeoutMs: 200,
    });

    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
    expect(res.durationMs).toBeLessThan(1_500);
    expect(existsSync(pidFile)).toBe(true);

    const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

    const exited = await waitForProcessExit(childPid);
    expect(exited).toBe(true);
  });

  it('tears down the entire process group including SIGTERM-ignoring grandchildren on timeout', async () => {
    const pidFile = join(tempDir, 'grandchild.json');
    const runner = createHcRunner({ binary: fakeHcPath });

    const res = await runner.execOnNode('node-1', [pidFile, '--mode-spawn-grandchild'], {
      timeoutMs: 250,
    });

    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
    expect(res.durationMs).toBeLessThan(1_500);
    expect(existsSync(pidFile)).toBe(true);

    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as {
      child: number;
      grandchild: number;
    };
    for (const pid of [pids.child, pids.grandchild]) {
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      const exited = await waitForProcessExit(pid);
      expect(exited).toBe(true);
    }
  });

  it('force-kills a SIGTERM-ignoring child on AbortSignal without leaving orphans', async () => {
    const pidFile = join(tempDir, 'abort-sigterm.pid');
    const runner = createHcRunner({ binary: fakeHcPath });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('global budget expired')), 100);

    try {
      const res = await runner.execOnNode('node-1', [pidFile, '--mode-ignore-sigterm'], {
        timeoutMs: 10_000,
        signal: controller.signal,
      });

      expect(res.aborted).toBe(true);
      expect(res.timedOut).toBe(true);
      expect(res.exitCode).toBe(124);
      expect(res.durationMs).toBeLessThan(1_500);

      if (existsSync(pidFile)) {
        const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
        const exited = await waitForProcessExit(childPid);
        expect(exited).toBe(true);
      }
    } finally {
      clearTimeout(timer);
    }
  });

  it('enforces maxBufferBytes in real spawn mode without misclassifying as timedOut', async () => {
    const runner = createHcRunner({ binary: fakeHcPath, maxBufferBytes: 256 });

    const res = await runner.execOnNode('node-1', ['--mode-flood']);

    expect(res.timedOut).toBeUndefined();
    expect(res.aborted).toBeUndefined();
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('maxBuffer');
  });

  it('detaches process signal listeners once all spawned children complete', async () => {
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    const exitBefore = process.listenerCount('exit');

    const runner = createHcRunner({ binary: fakeHcPath });
    const res = await runner.execOnNode('node-1', ['hello']);

    expect(res.exitCode).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    expect(process.listenerCount('exit')).toBe(exitBefore);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'cleans up all detached hc child process groups when parent receives %s',
    async (signal) => {
      const pidFile = join(tempDir, `parent-${signal.toLowerCase()}.pids`);
      const runnerModuleUrl = pathToFileURL(
        resolve(dirname(fileURLToPath(import.meta.url)), '../src/hc/runner.ts'),
      ).href;
      const harnessPath = join(tempDir, `parent-${signal.toLowerCase()}.mjs`);
      writeFileSync(
        harnessPath,
        [
          `import { createHcRunner } from ${JSON.stringify(runnerModuleUrl)};`,
          `const runner = createHcRunner({ binary: ${JSON.stringify(fakeHcPath)} });`,
          'await Promise.all(Array.from({ length: 6 }, () =>',
          `  runner.execOnNode('node-1', [${JSON.stringify(pidFile)}, '--mode-record-sleep'], { timeoutMs: 30_000 }),`,
          '));',
        ].join('\n') + '\n',
        'utf8',
      );

      const parent = spawn(process.execPath, [harnessPath], {
        stdio: 'ignore',
      });

      const readSpawnedPids = (): number[] => {
        if (!existsSync(pidFile)) return [];
        return readFileSync(pidFile, 'utf8')
          .trim()
          .split('\n')
          .filter((line) => line.length > 0)
          .map((line) => Number.parseInt(line, 10))
          .filter((pid) => Number.isInteger(pid) && pid > 0);
      };

      try {
        const readyDeadline = Date.now() + 5_000;
        while (readSpawnedPids().length < 6 && Date.now() < readyDeadline) {
          await new Promise((r) => setTimeout(r, 25));
        }

        const childPids = readSpawnedPids();
        expect(childPids).toHaveLength(6);

        const parentExited = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>(
          (resolveExit) => {
            parent.once('exit', (code, sig) => resolveExit({ code, sig }));
          },
        );

        parent.kill(signal);

        const exitInfo = await Promise.race([
          parentExited,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`Parent did not exit after ${signal}`)), 3_000),
          ),
        ]);
        expect(exitInfo.sig === signal || exitInfo.code === (signal === 'SIGINT' ? 130 : 143)).toBe(
          true,
        );

        for (const pid of childPids) {
          const exited = await waitForProcessExit(pid, 500);
          expect(exited).toBe(true);
        }
      } finally {
        try {
          parent.kill('SIGKILL');
        } catch {
          // Already exited.
        }
        for (const pid of readSpawnedPids()) {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            // Already exited.
          }
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }
    },
  );
});

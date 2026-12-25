import { execFile } from 'node:child_process';
import type { ExecFileException, ExecFileOptionsWithStringEncoding } from 'node:child_process';
import { performance } from 'node:perf_hooks';

export interface HcExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
}

export interface HcExecOptions {
  timeoutMs?: number;
}

export interface HcRunner {
  machineLs(options?: HcExecOptions): Promise<HcExecResult>;
  execOnNode(node: string, args: readonly string[], options?: HcExecOptions): Promise<HcExecResult>;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
) => void;

export interface CreateHcRunnerOptions {
  binary?: string;
  defaultTimeoutMs?: number;
  localTimeoutGraceMs?: number;
  maxBufferBytes?: number;
  execFileImpl?: ExecFileFn;
}

const DEFAULT_BINARY = 'hc';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_LOCAL_TIMEOUT_GRACE_MS = 2_000;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const MIN_REMOTE_TIMEOUT_SECS = 1;
const MAX_REMOTE_TIMEOUT_SECS = 600;

function computeRemoteTimeoutSecs(timeoutMs: number): number {
  const secs = Math.ceil(timeoutMs / 1000);
  return Math.min(MAX_REMOTE_TIMEOUT_SECS, Math.max(MIN_REMOTE_TIMEOUT_SECS, secs));
}

function assertValidNodeName(node: string): void {
  if (node.length === 0 || node.trim() !== node || /\s/.test(node) || node.startsWith('-')) {
    throw new Error(
      `Invalid node name "${node}": must be non-empty, contain no whitespace, and not start with "-".`,
    );
  }
}

function runExecFile(
  execFileImpl: ExecFileFn,
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  maxBufferBytes: number,
): Promise<HcExecResult> {
  const startedAt = performance.now();

  return new Promise<HcExecResult>((resolve) => {
    const options: ExecFileOptionsWithStringEncoding = {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: maxBufferBytes,
      windowsHide: true,
    };

    execFileImpl(binary, args, options, (error, stdout, stderr) => {
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

      if (!error) {
        resolve({
          stdout,
          stderr,
          exitCode: 0,
          durationMs,
        });
        return;
      }

      const isMaxBuffer = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      const isTimedOut =
        !isMaxBuffer &&
        (error.code === 'ETIMEDOUT' ||
          Boolean(error.killed && (error.signal === 'SIGTERM' || error.signal === 'SIGKILL')));

      let exitCode: number;
      if (isTimedOut) {
        exitCode = typeof error.code === 'number' ? error.code : 124;
      } else if (typeof error.code === 'number') {
        exitCode = error.code;
      } else if (error.code === 'ENOENT') {
        exitCode = 127;
      } else {
        exitCode = 1;
      }

      const resolvedStderr = stderr || error.message;

      if (isTimedOut) {
        resolve({
          stdout,
          stderr: resolvedStderr,
          exitCode,
          durationMs,
          timedOut: true,
        });
        return;
      }

      resolve({
        stdout,
        stderr: resolvedStderr,
        exitCode,
        durationMs,
      });
    });
  });
}

export function createHcRunner(options: CreateHcRunnerOptions = {}): HcRunner {
  const binary = options.binary ?? DEFAULT_BINARY;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const localTimeoutGraceMs = options.localTimeoutGraceMs ?? DEFAULT_LOCAL_TIMEOUT_GRACE_MS;
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const execFileImpl: ExecFileFn = options.execFileImpl ?? execFile;

  return {
    machineLs(execOptions?: HcExecOptions): Promise<HcExecResult> {
      const timeoutMs = execOptions?.timeoutMs ?? defaultTimeoutMs;
      return runExecFile(
        execFileImpl,
        binary,
        ['machine', 'ls', '--json'],
        timeoutMs,
        maxBufferBytes,
      );
    },

    execOnNode(
      node: string,
      args: readonly string[],
      execOptions?: HcExecOptions,
    ): Promise<HcExecResult> {
      assertValidNodeName(node);
      const requestedTimeoutMs = execOptions?.timeoutMs ?? defaultTimeoutMs;
      const remoteTimeoutSecs = computeRemoteTimeoutSecs(requestedTimeoutMs);
      const localTimeoutMs = requestedTimeoutMs + localTimeoutGraceMs;
      return runExecFile(
        execFileImpl,
        binary,
        ['exec', '--on', node, '--timeout', String(remoteTimeoutSecs), '--', ...args],
        localTimeoutMs,
        maxBufferBytes,
      );
    },
  };
}

import { execFile } from 'node:child_process';
import type { ExecFileException, ExecFileOptionsWithStringEncoding } from 'node:child_process';
import { performance } from 'node:perf_hooks';

export interface HcExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
  aborted?: boolean;
}

export interface HcExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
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
  /**
   * Optional grace buffer added to `defaultTimeoutMs` when no per-call `timeoutMs`
   * is provided (default: 0). Explicit per-call `timeoutMs` budgets are always
   * honored strictly without adding extra grace.
   */
  localTimeoutGraceMs?: number;
  maxBufferBytes?: number;
  execFileImpl?: ExecFileFn;
}

const DEFAULT_BINARY = 'hc';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_LOCAL_TIMEOUT_GRACE_MS = 0;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const MIN_REMOTE_TIMEOUT_SECS = 1;
const MAX_REMOTE_TIMEOUT_SECS = 600;
const MIN_LOCAL_TIMEOUT_MS = 1;
const MAX_LOCAL_TIMEOUT_MS = MAX_REMOTE_TIMEOUT_SECS * 1_000;

export function computeRemoteTimeoutSecs(timeoutMs: number): number {
  if (Number.isNaN(timeoutMs) || timeoutMs <= 0) {
    return MIN_REMOTE_TIMEOUT_SECS;
  }
  if (!Number.isFinite(timeoutMs)) {
    return MAX_REMOTE_TIMEOUT_SECS;
  }
  const secs = Math.floor(timeoutMs / 1000);
  return Math.min(MAX_REMOTE_TIMEOUT_SECS, Math.max(MIN_REMOTE_TIMEOUT_SECS, secs));
}

function sanitizeLocalTimeoutMs(timeoutMs: number): number {
  if (Number.isNaN(timeoutMs) || timeoutMs <= 0) {
    return MIN_REMOTE_TIMEOUT_SECS * 1_000;
  }
  if (!Number.isFinite(timeoutMs)) {
    return MAX_LOCAL_TIMEOUT_MS;
  }
  return Math.max(MIN_LOCAL_TIMEOUT_MS, Math.round(timeoutMs));
}

function assertValidNodeName(node: string): void {
  if (node.length === 0 || node.trim() !== node || /\s/.test(node) || node.startsWith('-')) {
    throw new Error(
      `Invalid node name "${node}": must be non-empty, contain no whitespace, and not start with "-".`,
    );
  }
}

function formatAbortReason(reason: unknown): string {
  if (reason instanceof Error && reason.message.length > 0) {
    return reason.message;
  }
  if (typeof reason === 'string' && reason.length > 0) {
    return reason;
  }
  return 'Operation aborted';
}

function runExecFile(
  execFileImpl: ExecFileFn,
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  maxBufferBytes: number,
  signal?: AbortSignal,
): Promise<HcExecResult> {
  if (signal?.aborted) {
    return Promise.resolve({
      stdout: '',
      stderr: formatAbortReason(signal.reason),
      exitCode: 124,
      durationMs: 0,
      timedOut: true,
      aborted: true,
    });
  }

  const startedAt = performance.now();

  return new Promise<HcExecResult>((resolve) => {
    const options: ExecFileOptionsWithStringEncoding = {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: maxBufferBytes,
      windowsHide: true,
      ...(signal !== undefined ? { signal } : {}),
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
      const isAborted =
        Boolean(signal?.aborted) || error.code === 'ABORT_ERR' || error.name === 'AbortError';
      const isTimedOut =
        !isMaxBuffer &&
        (isAborted ||
          error.code === 'ETIMEDOUT' ||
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

      if (isAborted) {
        resolve({
          stdout,
          stderr: resolvedStderr,
          exitCode,
          durationMs,
          timedOut: true,
          aborted: true,
        });
        return;
      }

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
  const defaultTimeoutMs = sanitizeLocalTimeoutMs(options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  const localTimeoutGraceMs = Math.max(
    0,
    Number.isFinite(options.localTimeoutGraceMs ?? DEFAULT_LOCAL_TIMEOUT_GRACE_MS)
      ? Math.round(options.localTimeoutGraceMs ?? DEFAULT_LOCAL_TIMEOUT_GRACE_MS)
      : 0,
  );
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const execFileImpl: ExecFileFn = options.execFileImpl ?? execFile;

  return {
    machineLs(execOptions?: HcExecOptions): Promise<HcExecResult> {
      const timeoutMs =
        execOptions?.timeoutMs !== undefined
          ? sanitizeLocalTimeoutMs(execOptions.timeoutMs)
          : defaultTimeoutMs;
      return runExecFile(
        execFileImpl,
        binary,
        ['machine', 'ls', '--json'],
        timeoutMs,
        maxBufferBytes,
        execOptions?.signal,
      );
    },

    execOnNode(
      node: string,
      args: readonly string[],
      execOptions?: HcExecOptions,
    ): Promise<HcExecResult> {
      assertValidNodeName(node);
      const hasExplicitTimeout = execOptions?.timeoutMs !== undefined;
      const requestedTimeoutMs = hasExplicitTimeout
        ? sanitizeLocalTimeoutMs(execOptions.timeoutMs!)
        : defaultTimeoutMs;
      const remoteTimeoutSecs = computeRemoteTimeoutSecs(requestedTimeoutMs);
      // Honor explicit per-call timeoutMs strictly (no silent grace buffer on top).
      const localTimeoutMs = hasExplicitTimeout
        ? requestedTimeoutMs
        : requestedTimeoutMs + localTimeoutGraceMs;
      return runExecFile(
        execFileImpl,
        binary,
        ['exec', '--on', node, '--timeout', String(remoteTimeoutSecs), '--', ...args],
        localTimeoutMs,
        maxBufferBytes,
        execOptions?.signal,
      );
    },
  };
}

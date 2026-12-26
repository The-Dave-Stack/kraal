import { spawn } from 'node:child_process';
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
  terminalLs?(options?: HcExecOptions): Promise<HcExecResult>;
  terminalGet?(terminal: string, options?: HcExecOptions): Promise<HcExecResult>;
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
const MIN_KILL_ESCALATION_MS = 25;
const MAX_KILL_ESCALATION_MS = 200;
const POST_SIGKILL_SETTLE_MS = 100;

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
  return Math.min(MAX_LOCAL_TIMEOUT_MS, Math.max(MIN_LOCAL_TIMEOUT_MS, Math.round(timeoutMs)));
}

export function assertValidNodeName(node: string): void {
  if (node.length === 0 || node.trim() !== node || /\s/.test(node) || node.startsWith('-')) {
    throw new Error(
      `Invalid node name "${node}": must be non-empty, contain no whitespace, and not start with "-".`,
    );
  }
}

function assertValidTerminalId(terminal: string): void {
  if (
    terminal.length === 0 ||
    terminal.trim() !== terminal ||
    /\s/.test(terminal) ||
    terminal.startsWith('-')
  ) {
    throw new Error(
      `Invalid terminal id "${terminal}": must be non-empty, contain no whitespace, and not start with "-".`,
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

function runWithExecFileImpl(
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

function sendSignalToProcessTree(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, sig);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return;
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Process already exited.
  }
}

const activeChildPids = new Set<number>();
let signalHandlersAttached = false;

function killActiveChildren(sig: NodeJS.Signals): void {
  for (const pid of activeChildPids) {
    sendSignalToProcessTree(pid, sig);
  }
}

function onProcessExit(): void {
  killActiveChildren('SIGKILL');
}

function handleTerminationSignal(signal: 'SIGINT' | 'SIGTERM'): void {
  killActiveChildren('SIGTERM');
  killActiveChildren('SIGKILL');
  detachSignalHandlers();
  if (process.listenerCount(signal) === 0) {
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
  }
}

function onSigInt(): void {
  handleTerminationSignal('SIGINT');
}

function onSigTerm(): void {
  handleTerminationSignal('SIGTERM');
}

function attachSignalHandlers(): void {
  if (signalHandlersAttached) return;
  signalHandlersAttached = true;
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  process.on('exit', onProcessExit);
}

function detachSignalHandlers(): void {
  if (!signalHandlersAttached) return;
  signalHandlersAttached = false;
  process.off('SIGINT', onSigInt);
  process.off('SIGTERM', onSigTerm);
  process.off('exit', onProcessExit);
}

function trackChildPid(pid: number | undefined): void {
  if (pid === undefined) return;
  activeChildPids.add(pid);
  if (activeChildPids.size === 1) {
    attachSignalHandlers();
  }
}

function untrackChildPid(pid: number | undefined): void {
  if (pid === undefined) return;
  activeChildPids.delete(pid);
  if (activeChildPids.size === 0) {
    detachSignalHandlers();
  }
}

function runWithSpawn(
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
    const child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    trackChildPid(child.pid);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let maxBufferExceeded = false;
    let terminating = false;

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
    let postSigkillTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      untrackChildPid(child.pid);
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killEscalationTimer !== undefined) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = undefined;
      }
      if (postSigkillTimer !== undefined) {
        clearTimeout(postSigkillTimer);
        postSigkillTimer = undefined;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const settle = (result: HcExecResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const buildStdout = (): string => Buffer.concat(stdoutChunks).toString('utf8');
    const buildStderr = (): string => Buffer.concat(stderrChunks).toString('utf8');

    const settleTerminated = (): void => {
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      const stdout = buildStdout();
      const stderr = buildStderr();

      if (maxBufferExceeded) {
        settle({
          stdout,
          stderr: stderr || 'stdout/stderr maxBuffer length exceeded',
          exitCode: 1,
          durationMs,
        });
        return;
      }

      if (aborted) {
        settle({
          stdout,
          stderr: stderr || formatAbortReason(signal?.reason),
          exitCode: 124,
          durationMs,
          timedOut: true,
          aborted: true,
        });
        return;
      }

      settle({
        stdout,
        stderr: stderr || `Command timed out after ${timeoutMs}ms`,
        exitCode: 124,
        durationMs,
        timedOut: true,
      });
    };

    const terminateProcessTree = (graceMs: number): void => {
      if (terminating || settled) return;
      terminating = true;

      sendSignalToProcessTree(child.pid, 'SIGTERM');

      const escalate = (): void => {
        if (settled) return;
        sendSignalToProcessTree(child.pid, 'SIGKILL');
        postSigkillTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          settleTerminated();
        }, POST_SIGKILL_SETTLE_MS);
        postSigkillTimer.unref();
      };

      if (graceMs <= 0) {
        escalate();
      } else {
        killEscalationTimer = setTimeout(escalate, graceMs);
        killEscalationTimer.unref();
      }
    };

    const computeGraceMs = (): number =>
      Math.min(MAX_KILL_ESCALATION_MS, Math.max(MIN_KILL_ESCALATION_MS, Math.floor(timeoutMs / 4)));

    const onAbort = (): void => {
      if (settled) return;
      aborted = true;
      timedOut = true;
      terminateProcessTree(computeGraceMs());
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateProcessTree(computeGraceMs());
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (maxBufferExceeded) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxBufferBytes) {
        maxBufferExceeded = true;
        terminateProcessTree(MIN_KILL_ESCALATION_MS);
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (maxBufferExceeded) return;
      stderrBytes += chunk.byteLength;
      if (stderrBytes > maxBufferBytes) {
        maxBufferExceeded = true;
        terminateProcessTree(MIN_KILL_ESCALATION_MS);
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      untrackChildPid(child.pid);
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      const exitCode = err.code === 'ENOENT' ? 127 : 1;
      settle({
        stdout: buildStdout(),
        stderr: buildStderr() || err.message,
        exitCode,
        durationMs,
      });
    });

    child.on('close', (code) => {
      untrackChildPid(child.pid);
      if (settled) return;
      if (maxBufferExceeded || aborted || timedOut) {
        settleTerminated();
        return;
      }

      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      settle({
        stdout: buildStdout(),
        stderr: buildStderr(),
        exitCode: code ?? 1,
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
  const customExecFileImpl = options.execFileImpl;

  const invoke = (
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<HcExecResult> => {
    if (customExecFileImpl) {
      return runWithExecFileImpl(
        customExecFileImpl,
        binary,
        args,
        timeoutMs,
        maxBufferBytes,
        signal,
      );
    }
    return runWithSpawn(binary, args, timeoutMs, maxBufferBytes, signal);
  };

  return {
    machineLs(execOptions?: HcExecOptions): Promise<HcExecResult> {
      const timeoutMs =
        execOptions?.timeoutMs !== undefined
          ? sanitizeLocalTimeoutMs(execOptions.timeoutMs)
          : defaultTimeoutMs;
      return invoke(['machine', 'ls', '--json'], timeoutMs, execOptions?.signal);
    },

    terminalLs(execOptions?: HcExecOptions): Promise<HcExecResult> {
      const timeoutMs =
        execOptions?.timeoutMs !== undefined
          ? sanitizeLocalTimeoutMs(execOptions.timeoutMs)
          : defaultTimeoutMs;
      return invoke(['ls', '--json'], timeoutMs, execOptions?.signal);
    },

    terminalGet(terminal: string, execOptions?: HcExecOptions): Promise<HcExecResult> {
      assertValidTerminalId(terminal);
      const timeoutMs =
        execOptions?.timeoutMs !== undefined
          ? sanitizeLocalTimeoutMs(execOptions.timeoutMs)
          : defaultTimeoutMs;
      return invoke(['get', terminal, '--json'], timeoutMs, execOptions?.signal);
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
        : Math.min(MAX_LOCAL_TIMEOUT_MS, requestedTimeoutMs + localTimeoutGraceMs);
      return invoke(
        ['exec', '--on', node, '--timeout', String(remoteTimeoutSecs), '--', ...args],
        localTimeoutMs,
        execOptions?.signal,
      );
    },
  };
}

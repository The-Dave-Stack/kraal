import { performance } from 'node:perf_hooks';

import { detectHcError, parseMachineList } from '../hc/protocol.js';
import type { HcMachine } from '../hc/protocol.js';
import type { HcExecResult, HcRunner } from '../hc/runner.js';
import { loadNodeRegistry, validateNodeRegistry } from '../node/registry.js';
import { sanitizeToken } from '../node/sanitize.js';
import {
  TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS,
  TELEMETRY_DEFAULT_TOTAL_TIMEOUT_MS,
  TELEMETRY_ERROR_CODES,
  TELEMETRY_REASON_CODES,
  TELEMETRY_SCHEMA_VERSION,
} from './types.js';
import type {
  CollectFleetTelemetryOptions,
  TelemetryEngine,
  TelemetryError,
  TelemetryErrorCode,
  TelemetryNodeEntry,
  TelemetryNodeOutcome,
  TelemetryResult,
  TelemetrySource,
} from './types.js';

const OFFLINE_HC_STATES = new Set([
  'disconnected',
  'offline',
  'down',
  'stopped',
  'unreachable',
  'error',
  'failed',
]);

function resolveTimeoutMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(1, Math.round(value));
}

function isMissingHcBinary(res: HcExecResult): boolean {
  return res.exitCode === 127 || /\bENOENT\b/.test(res.stderr);
}

function isAbortLikeError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {
    return true;
  }
  if (err instanceof Error) {
    return err.name === 'AbortError' || (err as NodeJS.ErrnoException).code === 'ABORT_ERR';
  }
  return false;
}

function buildErrorResult(
  sourceId: string,
  code: TelemetryErrorCode,
  message: string,
  checkedAt: string,
  startedAt: number,
): TelemetryError {
  return {
    ok: false,
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    checkedAt,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    source: sourceId,
    error: { code, message },
  };
}

function toAllowListedEntry<TData>(
  node: string,
  outcome: TelemetryNodeOutcome<TData>,
  latencyMs?: number,
): TelemetryNodeEntry<TData> {
  return {
    node,
    status: outcome.status,
    reasonCode: outcome.reasonCode,
    data: outcome.data,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
  };
}

async function runWithNodeBudget<TData>(
  nodeLabel: string,
  perNodeTimeoutMs: number,
  totalDeadlineMs: number,
  totalSignal: AbortSignal,
  fn: (signal: AbortSignal, budgetMs: number) => Promise<TelemetryNodeOutcome<TData>>,
  allowOutcomeNodeOverride: boolean,
): Promise<TelemetryNodeEntry<TData>> {
  const remainingTotalMs = totalDeadlineMs - performance.now();
  if (totalSignal.aborted || remainingTotalMs <= 0) {
    return {
      node: nodeLabel,
      status: 'timeout',
      reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
      data: null,
    };
  }

  const budgetMs = Math.max(1, Math.min(perNodeTimeoutMs, Math.ceil(remainingTotalMs)));
  const nodeController = new AbortController();

  const onTotalAbort = () => {
    nodeController.abort(totalSignal.reason);
  };
  totalSignal.addEventListener('abort', onTotalAbort, { once: true });

  const nodeTimer = setTimeout(() => {
    nodeController.abort(new Error('Per-node telemetry timeout'));
  }, budgetMs);
  nodeTimer.unref();

  const nodeStartedAt = performance.now();
  try {
    const outcome = await fn(nodeController.signal, budgetMs);
    const latencyMs = Math.max(0, Math.round(performance.now() - nodeStartedAt));
    if (nodeController.signal.aborted && outcome.status !== 'timeout') {
      return {
        node: nodeLabel,
        status: 'timeout',
        reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
        data: null,
      };
    }
    const resolvedNode =
      allowOutcomeNodeOverride && typeof outcome.node === 'string' && outcome.node.trim().length > 0
        ? outcome.node.trim()
        : nodeLabel;
    return toAllowListedEntry(
      resolvedNode,
      outcome,
      outcome.status === 'timeout' ? undefined : latencyMs,
    );
  } catch (err) {
    if (isAbortLikeError(err, nodeController.signal)) {
      return {
        node: nodeLabel,
        status: 'timeout',
        reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
        data: null,
      };
    }
    return {
      node: nodeLabel,
      status: 'error',
      reasonCode: TELEMETRY_REASON_CODES.COLLECTION_ERROR,
      data: null,
    };
  } finally {
    clearTimeout(nodeTimer);
    totalSignal.removeEventListener('abort', onTotalAbort);
  }
}

export async function collectFleetTelemetry<TData>(
  source: TelemetrySource<TData>,
  hc: HcRunner,
  options: CollectFleetTelemetryOptions = {},
): Promise<TelemetryResult<TData>> {
  const now = options.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  const startedAt = performance.now();

  const totalTimeoutMs = resolveTimeoutMs(
    options.totalTimeoutMs,
    TELEMETRY_DEFAULT_TOTAL_TIMEOUT_MS,
  );
  const perNodeTimeoutMs = Math.min(
    resolveTimeoutMs(options.perNodeTimeoutMs, TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS),
    totalTimeoutMs,
  );
  const totalDeadlineMs = startedAt + totalTimeoutMs;

  if (options.signal?.aborted) {
    return buildErrorResult(
      source.id,
      TELEMETRY_ERROR_CODES.STATUS_TIMEOUT,
      'Telemetry request was aborted.',
      checkedAt,
      startedAt,
    );
  }

  const totalController = new AbortController();
  const onCallerAbort = () => {
    totalController.abort(options.signal?.reason);
  };
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const totalTimer = setTimeout(() => {
    totalController.abort(new Error('Total telemetry timeout budget exceeded'));
  }, totalTimeoutMs);
  totalTimer.unref();

  try {
    if (options.local) {
      const collectLocal = source.collectLocal;
      if (!collectLocal) {
        return buildErrorResult(
          source.id,
          TELEMETRY_ERROR_CODES.LOCAL_NOT_SUPPORTED,
          `Telemetry source "${source.id}" does not support --local mode.`,
          checkedAt,
          startedAt,
        );
      }

      const localEntry = await runWithNodeBudget(
        'local',
        perNodeTimeoutMs,
        totalDeadlineMs,
        totalController.signal,
        (signal, timeoutMs) => collectLocal({ hc, signal, timeoutMs }),
        true,
      );

      return {
        ok: true,
        schemaVersion: TELEMETRY_SCHEMA_VERSION,
        checkedAt,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        source: source.id,
        nodes: [localEntry],
      };
    }

    const registryResult =
      options.registry !== undefined
        ? validateNodeRegistry(options.registry)
        : await loadNodeRegistry(
            options.nodesFile !== undefined ? { nodesFile: options.nodesFile } : {},
          );
    if (!registryResult.ok) {
      return buildErrorResult(
        source.id,
        registryResult.error.code,
        registryResult.error.message,
        checkedAt,
        startedAt,
      );
    }

    const registeredNodes = registryResult.registry.nodes;

    let lsRes: HcExecResult;
    try {
      lsRes = await hc.machineLs({
        timeoutMs: totalTimeoutMs,
        signal: totalController.signal,
      });
    } catch (err) {
      if (isAbortLikeError(err, totalController.signal)) {
        return buildErrorResult(
          source.id,
          TELEMETRY_ERROR_CODES.STATUS_TIMEOUT,
          'Timed out while listing nodes via hc.',
          checkedAt,
          startedAt,
        );
      }
      return buildErrorResult(
        source.id,
        TELEMETRY_ERROR_CODES.HC_EXEC_FAILED,
        'Failed to invoke hc machine ls.',
        checkedAt,
        startedAt,
      );
    }

    if (lsRes.timedOut || lsRes.aborted || totalController.signal.aborted) {
      return buildErrorResult(
        source.id,
        TELEMETRY_ERROR_CODES.STATUS_TIMEOUT,
        'Timed out while listing nodes via hc.',
        checkedAt,
        startedAt,
      );
    }

    if (isMissingHcBinary(lsRes)) {
      return buildErrorResult(
        source.id,
        TELEMETRY_ERROR_CODES.HC_MISSING,
        'The hc binary is not installed or not found on PATH.',
        checkedAt,
        startedAt,
      );
    }

    const hcErr = detectHcError(lsRes);
    if (hcErr) {
      const safeKind = sanitizeToken(hcErr.kind) ?? 'unknown_error';
      return buildErrorResult(
        source.id,
        TELEMETRY_ERROR_CODES.HC_ERROR_PAYLOAD,
        `hc returned an error payload (${safeKind}).`,
        checkedAt,
        startedAt,
      );
    }

    if (lsRes.exitCode !== 0) {
      return buildErrorResult(
        source.id,
        TELEMETRY_ERROR_CODES.HC_EXEC_FAILED,
        `hc machine ls failed with exit code ${lsRes.exitCode}.`,
        checkedAt,
        startedAt,
      );
    }

    const parsed = parseMachineList(lsRes.stdout);
    if (!parsed.ok) {
      return buildErrorResult(
        source.id,
        TELEMETRY_ERROR_CODES.HC_INVALID_OUTPUT,
        'Failed to parse JSON output from hc machine ls.',
        checkedAt,
        startedAt,
      );
    }

    if (registeredNodes.length === 0) {
      return {
        ok: true,
        schemaVersion: TELEMETRY_SCHEMA_VERSION,
        checkedAt,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        source: source.id,
        nodes: [],
      };
    }

    const hcMachinesByName = new Map<string, HcMachine>();
    for (const machine of parsed.machines) {
      if (typeof machine.name === 'string' && machine.name.length > 0) {
        hcMachinesByName.set(machine.name, machine);
      }
    }

    const nodes = await Promise.all(
      registeredNodes.map((registered): Promise<TelemetryNodeEntry<TData>> => {
        const machine = hcMachinesByName.get(registered.name);
        if (!machine) {
          return Promise.resolve({
            node: registered.name,
            status: 'offline',
            reasonCode: TELEMETRY_REASON_CODES.NOT_IN_HC,
            data: null,
          });
        }

        const hcState = sanitizeToken(machine.state);
        if (hcState !== undefined && OFFLINE_HC_STATES.has(hcState)) {
          return Promise.resolve({
            node: registered.name,
            status: 'offline',
            reasonCode: TELEMETRY_REASON_CODES.OFFLINE,
            data: null,
          });
        }

        return runWithNodeBudget(
          registered.name,
          perNodeTimeoutMs,
          totalDeadlineMs,
          totalController.signal,
          (signal, timeoutMs) =>
            source.collectOnNode({
              node: registered.name,
              hc,
              signal,
              timeoutMs,
            }),
          false,
        );
      }),
    );

    return {
      ok: true,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      checkedAt,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      source: source.id,
      nodes,
    };
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}

export function createTelemetryEngine(hc: HcRunner): TelemetryEngine {
  return {
    collect<TData>(
      source: TelemetrySource<TData>,
      options?: CollectFleetTelemetryOptions,
    ): Promise<TelemetryResult<TData>> {
      return collectFleetTelemetry(source, hc, options);
    },
  };
}

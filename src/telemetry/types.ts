import type { HcRunner } from '../hc/runner.js';
import type { NodeRegistry } from '../node/registry.js';
import {
  DEFAULT_PER_NODE_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  NODE_STATUS_ERROR_CODES,
} from '../node/status-types.js';

export const TELEMETRY_SCHEMA_VERSION = '1' as const;

export const TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS = DEFAULT_PER_NODE_TIMEOUT_MS;
export const TELEMETRY_DEFAULT_TOTAL_TIMEOUT_MS = DEFAULT_TOTAL_TIMEOUT_MS;

export type TelemetryNodeStatus = 'ok' | 'offline' | 'error' | 'timeout';

export const TELEMETRY_REASON_CODES = {
  OK: 'TELEMETRY_OK',
  OFFLINE: 'NODE_OFFLINE',
  NOT_IN_HC: 'NODE_NOT_IN_HC',
  TIMEOUT: 'TELEMETRY_TIMEOUT',
  COLLECTION_ERROR: 'TELEMETRY_COLLECTION_ERROR',
} as const;

export type KnownTelemetryReasonCode =
  (typeof TELEMETRY_REASON_CODES)[keyof typeof TELEMETRY_REASON_CODES];

export type TelemetryReasonCode = KnownTelemetryReasonCode | (string & {});

export const TELEMETRY_ERROR_CODES = {
  ...NODE_STATUS_ERROR_CODES,
  LOCAL_NOT_SUPPORTED: 'TELEMETRY_LOCAL_NOT_SUPPORTED',
} as const;

export type TelemetryErrorCode = (typeof TELEMETRY_ERROR_CODES)[keyof typeof TELEMETRY_ERROR_CODES];

export interface TelemetryNodeContext {
  node: string;
  hc: HcRunner;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface TelemetryLocalContext {
  hc: HcRunner;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface TelemetryNodeOutcome<TData> {
  status: TelemetryNodeStatus;
  reasonCode: TelemetryReasonCode;
  data: TData | null;
  /** Optional local node label override (used in `--local` mode; defaults to `"local"`). */
  node?: string;
}

export interface TelemetrySource<TData> {
  readonly id: string;
  collectOnNode(ctx: TelemetryNodeContext): Promise<TelemetryNodeOutcome<TData>>;
  collectLocal?(ctx: TelemetryLocalContext): Promise<TelemetryNodeOutcome<TData>>;
}

export interface TelemetryNodeEntry<TData> {
  node: string;
  status: TelemetryNodeStatus;
  reasonCode: TelemetryReasonCode;
  data: TData | null;
  latencyMs?: number;
}

export interface TelemetryReport<TData> {
  ok: true;
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  checkedAt: string;
  durationMs: number;
  source: string;
  nodes: TelemetryNodeEntry<TData>[];
}

export interface TelemetryErrorDetail {
  code: TelemetryErrorCode;
  message: string;
}

export interface TelemetryError {
  ok: false;
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  checkedAt: string;
  durationMs: number;
  source: string;
  error: TelemetryErrorDetail;
}

export type TelemetryResult<TData> = TelemetryReport<TData> | TelemetryError;

export interface CollectFleetTelemetryOptions {
  /** Collect locally without reading `nodes.json` or calling `hc machine ls`. */
  local?: boolean;
  /** Optional pre-loaded Kraal node registry (fleet mode). */
  registry?: NodeRegistry;
  /** Optional explicit path to `nodes.json` (fleet mode). */
  nodesFile?: string;
  /** Per-node collection timeout in milliseconds (default: 5000). */
  perNodeTimeoutMs?: number;
  /** Total operation timeout budget in milliseconds (default: 10000). */
  totalTimeoutMs?: number;
  /** Optional caller abort signal. */
  signal?: AbortSignal;
  /** Override clock for deterministic tests. */
  now?: () => Date;
}

export interface TelemetryEngine {
  collect<TData>(
    source: TelemetrySource<TData>,
    options?: CollectFleetTelemetryOptions,
  ): Promise<TelemetryResult<TData>>;
}

import type { KnownNodeStatusReasonCode } from './reason-codes.js';
import type { NodeRegistry } from './registry.js';

export { NODE_STATUS_REASON_CODES } from './reason-codes.js';
export type { KnownNodeStatusReasonCode, NodeStatusReasonCode } from './reason-codes.js';

export const NODE_STATUS_SCHEMA_VERSION = '1' as const;

export const DEFAULT_PER_NODE_TIMEOUT_MS = 5_000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 10_000;

export type NodeStatus = 'online' | 'offline' | 'degraded' | 'timeout' | 'unknown';

export const NODE_STATUS_ERROR_CODES = {
  NODE_REGISTRY_MISSING: 'NODE_REGISTRY_MISSING',
  NODE_REGISTRY_INVALID: 'NODE_REGISTRY_INVALID',
  HC_MISSING: 'HC_MISSING',
  HC_INVALID_OUTPUT: 'HC_INVALID_OUTPUT',
  HC_ERROR_PAYLOAD: 'HC_ERROR_PAYLOAD',
  HC_EXEC_FAILED: 'HC_EXEC_FAILED',
  STATUS_TIMEOUT: 'STATUS_TIMEOUT',
} as const;

export type NodeStatusErrorCode =
  (typeof NODE_STATUS_ERROR_CODES)[keyof typeof NODE_STATUS_ERROR_CODES];

export interface NodeStatusEntry {
  /** Exact machine name reported by `hc`. */
  name: string;
  status: NodeStatus;
  reasonCode: KnownNodeStatusReasonCode;
  hcState?: string;
  keepsRunningAfterLogout?: boolean;
  latencyMs?: number;
}

export interface NodesStatusReport {
  ok: true;
  schemaVersion: typeof NODE_STATUS_SCHEMA_VERSION;
  checkedAt: string;
  durationMs: number;
  nodes: NodeStatusEntry[];
}

export interface NodesStatusErrorDetail {
  code: NodeStatusErrorCode;
  message: string;
}

export interface NodesStatusError {
  ok: false;
  schemaVersion: typeof NODE_STATUS_SCHEMA_VERSION;
  checkedAt: string;
  durationMs: number;
  error: NodesStatusErrorDetail;
}

export type NodesStatusResult = NodesStatusReport | NodesStatusError;

export interface GetNodesStatusOptions {
  /** Optional pre-loaded Kraal node registry (bypasses reading `nodes.json`). */
  registry?: NodeRegistry;
  /** Optional explicit path to `nodes.json`. */
  nodesFile?: string;
  /** Per-node probe timeout in milliseconds (default: 5000). */
  perNodeTimeoutMs?: number;
  /** Total operation timeout budget in milliseconds (default: 10000). */
  totalTimeoutMs?: number;
  /** Optional caller abort signal. */
  signal?: AbortSignal;
  /** Override clock for deterministic tests. */
  now?: () => Date;
}

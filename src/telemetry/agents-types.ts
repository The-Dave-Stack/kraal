import type { NodeRegistry } from '../node/registry.js';
import type { TelemetryError, TelemetryReport, TelemetryResult } from './types.js';

export const AGENTS_TELEMETRY_SOURCE_ID = 'agents' as const;

export const AGENT_ENGINES = ['claude', 'agy'] as const;
export type AgentEngine = (typeof AGENT_ENGINES)[number];

export const AGENT_STATES = ['working', 'idle', 'done', 'blocked'] as const;
export type AgentState = (typeof AGENT_STATES)[number];

export const AGENT_TELEMETRY_STATUSES = {
  MEASURED: 'MEASURED',
  NOT_YET_MEASURED: 'NOT_YET_MEASURED',
  NO_COLLECTOR: 'NO_COLLECTOR',
} as const;

export type AgentTelemetryStatus =
  (typeof AGENT_TELEMETRY_STATUSES)[keyof typeof AGENT_TELEMETRY_STATUSES];

export interface AgentTelemetryEntry {
  address: string;
  terminal: string;
  engine: AgentEngine;
  model: string | null;
  state: AgentState | null;
  telemetryStatus: AgentTelemetryStatus;
  usedTokens: number | null;
  windowTokens: number | null;
  windowPercent: number | null;
  compactPercent: number | null;
  measuredAt: string | null;
  pid?: number;
  sessionId?: string | null;
}

export type McpAgentTelemetryEntry = Omit<AgentTelemetryEntry, 'pid' | 'sessionId'>;

export interface NodeAgentsTelemetryData {
  agents: AgentTelemetryEntry[];
}

export interface McpNodeAgentsTelemetryData {
  agents: McpAgentTelemetryEntry[];
}

export type AgentsStatusReport = TelemetryReport<NodeAgentsTelemetryData>;
export type AgentsStatusError = TelemetryError;
export type AgentsStatusResult = TelemetryResult<NodeAgentsTelemetryData>;

export type McpAgentsStatusReport = TelemetryReport<McpNodeAgentsTelemetryData>;
export type McpAgentsStatusResult = TelemetryResult<McpNodeAgentsTelemetryData>;

export interface RawLiveTerminalProbe {
  terminal: string;
  state: string;
  engine: string;
  pid: number;
  pidStartTicks?: number;
  pidStartTime?: number;
  hcStatusState?: string | null;
  telemetryFile?: Record<string, unknown> | null;
}

export interface RawNodeAgentsProbePayload {
  error?: string;
  collectorConfigured?: {
    claude?: boolean;
    agy?: boolean;
  };
  terminals?: RawLiveTerminalProbe[];
}

export interface LocalProcInfo {
  pid: number;
  comm: string;
  ppid: number;
  startTicks: number;
}

export interface LocalTerminalInspectResult {
  pid?: number;
  foregroundPid?: number;
  statusState?: string | null;
}

export type LocalTerminalInspectFn = (
  terminal: string,
  options: { signal: AbortSignal; timeoutMs: number },
) => Promise<LocalTerminalInspectResult | null>;

export interface AgentsTelemetrySourceOptions {
  /** Include `pid` and `sessionId` in entries (default: `true` for CLI; set `false` for MCP). */
  includeProcessIdentity?: boolean;
  /** Optional local node label override for `--local` mode (default: `"local"`). */
  localNodeName?: string;
  /** Environment variables map for local path/collector resolution (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Optional override for local telemetry directory (tests). */
  stateDir?: string;
  /** Optional override for user home directory when checking collector config (tests). */
  homeDir?: string;
  /** Optional override for local `hc get <addr> --json` inspection (tests). */
  localTerminalInspect?: LocalTerminalInspectFn;
  /** Optional override for local `/proc` process snapshot (tests). */
  readLocalProcTable?: () => Promise<Map<number, LocalProcInfo>>;
}

export interface GetAgentsStatusOptions extends AgentsTelemetrySourceOptions {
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

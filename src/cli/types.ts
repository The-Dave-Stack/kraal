import type { HcRunner } from '../hc/runner.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface NodeCheckOptions {
  json: boolean;
}

export interface NodeCheckContext {
  hc: HcRunner;
  io: CliIo;
}

export type NodeCheckHandler = (
  node: string,
  options: NodeCheckOptions,
  context: NodeCheckContext,
) => Promise<number>;

export interface NodeStatusOptions {
  json: boolean;
  timeoutMs?: number;
}

export interface NodeStatusContext {
  hc: HcRunner;
  io: CliIo;
}

export type NodeStatusHandler = (
  options: NodeStatusOptions,
  context: NodeStatusContext,
) => Promise<number>;

export interface AgentStatusOptions {
  json: boolean;
  local: boolean;
  timeoutMs?: number;
}

export interface AgentStatusContext {
  hc: HcRunner;
  io: CliIo;
}

export type AgentStatusHandler = (
  options: AgentStatusOptions,
  context: AgentStatusContext,
) => Promise<number>;

export interface McpContext {
  hc: HcRunner;
  version: string;
}

export type McpHandler = (context: McpContext) => Promise<number>;

export interface CliDeps {
  io?: CliIo;
  version?: string;
  hc?: HcRunner;
  nodeCheckHandler?: NodeCheckHandler;
  nodeStatusHandler?: NodeStatusHandler;
  agentStatusHandler?: AgentStatusHandler;
  mcpHandler?: McpHandler;
}

export interface CliRuntime {
  io: CliIo;
  version: string;
  hc: HcRunner;
  nodeCheckHandler: NodeCheckHandler;
  nodeStatusHandler: NodeStatusHandler;
  agentStatusHandler: AgentStatusHandler;
  mcpHandler: McpHandler;
  setExitCode: (code: number) => void;
}

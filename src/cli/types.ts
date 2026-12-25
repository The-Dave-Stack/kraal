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

export interface CliDeps {
  io?: CliIo;
  version?: string;
  hc?: HcRunner;
  nodeCheckHandler?: NodeCheckHandler;
}

export interface CliRuntime {
  io: CliIo;
  version: string;
  hc: HcRunner;
  nodeCheckHandler: NodeCheckHandler;
  setExitCode: (code: number) => void;
}

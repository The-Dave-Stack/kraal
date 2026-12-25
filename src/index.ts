export { runCli } from './cli/run.js';
export type {
  CliDeps,
  CliIo,
  NodeCheckContext,
  NodeCheckHandler,
  NodeCheckOptions,
} from './cli/run.js';
export { getPackageVersion } from './cli/version.js';
export { detectHcError, parseMachineList } from './hc/protocol.js';
export type {
  HcMachine,
  HcProtocolError,
  ParseMachineListFailure,
  ParseMachineListResult,
  ParseMachineListSuccess,
} from './hc/protocol.js';
export { createHcRunner } from './hc/runner.js';
export type {
  CreateHcRunnerOptions,
  ExecFileFn,
  HcExecOptions,
  HcExecResult,
  HcRunner,
} from './hc/runner.js';
export type {
  CheckResult,
  CheckStatus,
  NodeCheckReport,
  OverallCheckStatus,
} from './node/check-types.js';
export { computeOverallStatus, runNodeChecks } from './node/checks.js';
export type { RunNodeChecksOptions } from './node/checks.js';
export { exitCodeForReport, formatNodeCheckJson, formatNodeCheckTable } from './node/format.js';

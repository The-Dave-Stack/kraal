import type { Command } from 'commander';

import type { AgentStatusOptions, CliRuntime } from '../types.js';
import {
  MAX_STATUS_TIMEOUT_MS,
  MIN_STATUS_TIMEOUT_MS,
  parseTimeoutMsOption,
} from './node-status.js';

export function registerAgentStatusCommand(agentCommand: Command, runtime: CliRuntime): Command {
  return agentCommand
    .command('status')
    .description('Show live agent telemetry across registered nodes (or locally with --local)')
    .usage('[--json] [--local] [--timeout <ms>]')
    .allowExcessArguments(false)
    .option('--json', 'Emit machine-readable JSON output', false)
    .option('--local', 'Read local telemetry and local hc without nodes.json', false)
    .option(
      '--timeout <ms>',
      `Total status timeout budget in milliseconds (${MIN_STATUS_TIMEOUT_MS}-${MAX_STATUS_TIMEOUT_MS})`,
      parseTimeoutMsOption,
    )
    .action(async (options: { json?: boolean; local?: boolean; timeout?: number }) => {
      const handlerOptions: AgentStatusOptions = {
        json: Boolean(options.json),
        local: Boolean(options.local),
        ...(options.timeout !== undefined ? { timeoutMs: options.timeout } : {}),
      };
      const code = await runtime.agentStatusHandler(handlerOptions, {
        hc: runtime.hc,
        io: runtime.io,
      });
      runtime.setExitCode(code);
    });
}

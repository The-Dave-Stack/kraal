import { InvalidArgumentError } from 'commander';
import type { Command } from 'commander';

import type { CliRuntime, NodeStatusOptions } from '../types.js';

export const MIN_STATUS_TIMEOUT_MS = 100;
export const MAX_STATUS_TIMEOUT_MS = 600_000;

export function parseTimeoutMsOption(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError(
      `Invalid --timeout value "${value}": must be an integer between ${MIN_STATUS_TIMEOUT_MS} and ${MAX_STATUS_TIMEOUT_MS} ms.`,
    );
  }
  const parsed = Number.parseInt(value, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_STATUS_TIMEOUT_MS ||
    parsed > MAX_STATUS_TIMEOUT_MS
  ) {
    throw new InvalidArgumentError(
      `Invalid --timeout value "${value}": must be an integer between ${MIN_STATUS_TIMEOUT_MS} and ${MAX_STATUS_TIMEOUT_MS} ms.`,
    );
  }
  return parsed;
}

export function registerNodeStatusCommand(nodeCommand: Command, runtime: CliRuntime): Command {
  return nodeCommand
    .command('status')
    .description('Show reachability status for all registered nodes')
    .usage('[--json] [--timeout <ms>]')
    .allowExcessArguments(false)
    .option('--json', 'Emit machine-readable JSON output', false)
    .option(
      '--timeout <ms>',
      `Total status timeout budget in milliseconds (${MIN_STATUS_TIMEOUT_MS}-${MAX_STATUS_TIMEOUT_MS})`,
      parseTimeoutMsOption,
    )
    .action(async (options: { json?: boolean; timeout?: number }) => {
      const handlerOptions: NodeStatusOptions = {
        json: Boolean(options.json),
        ...(options.timeout !== undefined ? { timeoutMs: options.timeout } : {}),
      };
      const code = await runtime.nodeStatusHandler(handlerOptions, {
        hc: runtime.hc,
        io: runtime.io,
      });
      runtime.setExitCode(code);
    });
}

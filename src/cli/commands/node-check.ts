import { InvalidArgumentError } from 'commander';
import type { Command } from 'commander';

import type { CliRuntime } from '../types.js';

export function parseNodeNameArgument(value: string): string {
  if (value.length === 0 || value.trim() !== value || /\s/.test(value) || value.startsWith('-')) {
    throw new InvalidArgumentError(
      `Invalid node name "${value}": must be non-empty, contain no whitespace, and not start with "-".`,
    );
  }
  return value;
}

export function registerNodeCheckCommand(nodeCommand: Command, runtime: CliRuntime): Command {
  return nodeCommand
    .command('check')
    .description('Run read-only diagnostics against a node')
    .usage('<node> [--json]')
    .allowExcessArguments(false)
    .argument('<node>', 'Target node name', parseNodeNameArgument)
    .option('--json', 'Emit machine-readable JSON output', false)
    .action(async (node: string, options: { json?: boolean }) => {
      const code = await runtime.nodeCheckHandler(
        node,
        { json: Boolean(options.json) },
        { hc: runtime.hc, io: runtime.io },
      );
      runtime.setExitCode(code);
    });
}

import type { Command } from 'commander';

import type { CliRuntime } from '../types.js';
import { registerNodeCheckCommand } from './node-check.js';
import { registerNodeStatusCommand } from './node-status.js';

export function registerNodeCommand(program: Command, runtime: CliRuntime): Command {
  const nodeCommand = program
    .command('node')
    .description('Inspect and diagnose Kraal nodes')
    .usage('<subcommand> [options]')
    .allowExcessArguments(true)
    .addHelpText(
      'after',
      '\nExamples:\n  kraalctl node check <node> [--json]\n  kraalctl node status [--json] [--timeout <ms>]\n',
    )
    .action((_options: unknown, command: Command) => {
      const unknownSub = command.args[0];
      if (unknownSub) {
        runtime.io.stderr(`Error: unknown subcommand "node ${unknownSub}".\n`);
      } else {
        runtime.io.stderr('Error: missing subcommand for "kraalctl node".\n');
      }
      runtime.io.stderr('Run "kraalctl node --help" for usage.\n');
      runtime.setExitCode(2);
    });

  registerNodeCheckCommand(nodeCommand, runtime);
  registerNodeStatusCommand(nodeCommand, runtime);

  return nodeCommand;
}

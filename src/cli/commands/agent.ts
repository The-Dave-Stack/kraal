import type { Command } from 'commander';

import type { CliRuntime } from '../types.js';
import { registerAgentStatusCommand } from './agent-status.js';

export function registerAgentCommand(program: Command, runtime: CliRuntime): Command {
  const agentCommand = program
    .command('agent')
    .description('Inspect live coding agents across Kraal nodes')
    .usage('<subcommand> [options]')
    .allowExcessArguments(true)
    .addHelpText(
      'after',
      '\nExamples:\n  kraalctl agent status [--json] [--local] [--timeout <ms>]\n',
    )
    .action((_options: unknown, command: Command) => {
      const unknownSub = command.args[0];
      if (unknownSub) {
        runtime.io.stderr(`Error: unknown subcommand "agent ${unknownSub}".\n`);
      } else {
        runtime.io.stderr('Error: missing subcommand for "kraalctl agent".\n');
      }
      runtime.io.stderr('Run "kraalctl agent --help" for usage.\n');
      runtime.setExitCode(2);
    });

  registerAgentStatusCommand(agentCommand, runtime);

  return agentCommand;
}

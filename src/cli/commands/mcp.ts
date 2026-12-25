import type { Command } from 'commander';

import type { CliRuntime } from '../types.js';

export function registerMcpCommand(program: Command, runtime: CliRuntime): Command {
  return program
    .command('mcp')
    .description('Start the read-only Kraal MCP server over stdio')
    .usage('')
    .allowExcessArguments(false)
    .action(async () => {
      const code = await runtime.mcpHandler({
        hc: runtime.hc,
        version: runtime.version,
      });
      runtime.setExitCode(code);
    });
}

import { Command, CommanderError, Option } from 'commander';

import { createHcRunner } from '../hc/runner.js';
import { runNodeChecks } from '../node/checks.js';
import { exitCodeForReport, formatNodeCheckJson, formatNodeCheckTable } from '../node/format.js';
import { registerNodeCommand } from './commands/node.js';
import type { CliDeps, CliIo, CliRuntime, NodeCheckHandler } from './types.js';
import { getPackageVersion } from './version.js';

export type {
  CliDeps,
  CliIo,
  CliRuntime,
  NodeCheckContext,
  NodeCheckHandler,
  NodeCheckOptions,
} from './types.js';

const defaultIo: CliIo = {
  stdout: (text: string) => {
    process.stdout.write(text);
  },
  stderr: (text: string) => {
    process.stderr.write(text);
  },
};

const defaultNodeCheckHandler: NodeCheckHandler = async (node, options, { hc, io }) => {
  const report = await runNodeChecks(node, hc);
  const output = options.json ? formatNodeCheckJson(report) : formatNodeCheckTable(report);
  io.stdout(output);
  return exitCodeForReport(report);
};

function configureCommandTree(command: Command, io: CliIo): void {
  command.exitOverride();
  command.configureOutput({
    writeOut: (text: string) => {
      io.stdout(text);
    },
    writeErr: (text: string) => {
      io.stderr(text);
    },
  });
  for (const sub of command.commands) {
    configureCommandTree(sub, io);
  }
}

export function createCliProgram(runtime: CliRuntime): Command {
  const program = new Command();

  program
    .name('kraalctl')
    .description('kraalctl (alias: krl) — Kraal platform CLI')
    .usage('<command> [options]')
    .version(runtime.version, '-v, --version', 'Show CLI version')
    .addOption(new Option('-V', 'Show CLI version').hideHelp())
    .helpOption('-h, --help', 'Show this help message')
    .addHelpCommand(false)
    .allowExcessArguments(false)
    .addHelpText('after', '\nExamples:\n  kraalctl node check <node> [--json]\n')
    .on('option:V', () => {
      runtime.io.stdout(`${runtime.version}\n`);
      throw new CommanderError(0, 'commander.version', runtime.version);
    });

  registerNodeCommand(program, runtime);
  configureCommandTree(program, runtime.io);

  return program;
}

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const io = deps.io ?? defaultIo;
  const version = deps.version ?? getPackageVersion();
  const hc = deps.hc ?? createHcRunner();
  const nodeCheckHandler = deps.nodeCheckHandler ?? defaultNodeCheckHandler;

  let exitCode = 0;
  const runtime: CliRuntime = {
    io,
    version,
    hc,
    nodeCheckHandler,
    setExitCode: (code: number) => {
      exitCode = code;
    },
  };

  const program = createCliProgram(runtime);

  if (argv.length === 0) {
    program.outputHelp();
    return 0;
  }

  try {
    await program.parseAsync([...argv], { from: 'user' });
    return exitCode;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (
        err.exitCode === 0 ||
        err.code === 'commander.helpDisplayed' ||
        err.code === 'commander.version'
      ) {
        return 0;
      }
      return 2;
    }
    throw err;
  }
}

import { createHcRunner } from '../hc/runner.js';
import type { HcRunner } from '../hc/runner.js';
import { runNodeChecks } from '../node/checks.js';
import { exitCodeForReport, formatNodeCheckJson, formatNodeCheckTable } from '../node/format.js';
import { getPackageVersion } from './version.js';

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

const ROOT_HELP = `kraalctl (alias: krl) — Kraal platform CLI

Usage:
  kraalctl <command> [options]

Commands:
  node check <node> [--json]   Run read-only diagnostics against a node

Options:
  -h, --help                   Show this help message
  -v, --version                Show CLI version
`;

const NODE_HELP = `Usage:
  kraalctl node <subcommand> [options]

Subcommands:
  check <node> [--json]        Run read-only diagnostics against a node

Options:
  -h, --help                   Show this help message
`;

const NODE_CHECK_HELP = `Usage:
  kraalctl node check <node> [--json]

Arguments:
  <node>                       Target node name

Options:
  --json                       Emit machine-readable JSON output
  -h, --help                   Show this help message
`;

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

function isHelpFlag(arg: string): boolean {
  return arg === '--help' || arg === '-h';
}

function isVersionFlag(arg: string): boolean {
  return arg === '--version' || arg === '-v';
}

async function runNodeCheck(
  args: readonly string[],
  io: CliIo,
  hc: HcRunner,
  handler: NodeCheckHandler,
): Promise<number> {
  if (args.some(isHelpFlag)) {
    io.stdout(NODE_CHECK_HELP);
    return 0;
  }

  let json = false;
  const positionals: string[] = [];

  for (const arg of args) {
    if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('-')) {
      io.stderr(`Error: unknown option "${arg}" for "kraalctl node check".\n`);
      io.stderr('Run "kraalctl node check --help" for usage.\n');
      return 2;
    } else {
      positionals.push(arg);
    }
  }

  const node = positionals[0];
  if (!node) {
    io.stderr('Error: missing required argument <node> for "kraalctl node check".\n');
    io.stderr('Run "kraalctl node check --help" for usage.\n');
    return 2;
  }

  if (positionals.length > 1) {
    io.stderr(`Error: unexpected argument "${positionals[1]}" for "kraalctl node check".\n`);
    io.stderr('Run "kraalctl node check --help" for usage.\n');
    return 2;
  }

  return handler(node, { json }, { hc, io });
}

async function runNodeCommand(
  args: readonly string[],
  io: CliIo,
  hc: HcRunner,
  nodeCheckHandler: NodeCheckHandler,
): Promise<number> {
  const [subcommand, ...rest] = args;

  if (!subcommand) {
    io.stderr('Error: missing subcommand for "kraalctl node".\n');
    io.stderr('Run "kraalctl node --help" for usage.\n');
    return 2;
  }

  if (isHelpFlag(subcommand)) {
    io.stdout(NODE_HELP);
    return 0;
  }

  if (subcommand === 'check') {
    return runNodeCheck(rest, io, hc, nodeCheckHandler);
  }

  io.stderr(`Error: unknown subcommand "node ${subcommand}".\n`);
  io.stderr('Run "kraalctl node --help" for usage.\n');
  return 2;
}

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const io = deps.io ?? defaultIo;
  const version = deps.version ?? getPackageVersion();
  const hc = deps.hc ?? createHcRunner();
  const nodeCheckHandler = deps.nodeCheckHandler ?? defaultNodeCheckHandler;

  const [first, ...rest] = argv;

  if (!first || isHelpFlag(first)) {
    io.stdout(ROOT_HELP);
    return 0;
  }

  if (isVersionFlag(first)) {
    io.stdout(`${version}\n`);
    return 0;
  }

  if (first === 'node') {
    return runNodeCommand(rest, io, hc, nodeCheckHandler);
  }

  if (first.startsWith('-')) {
    io.stderr(`Error: unknown option "${first}".\n`);
    io.stderr('Run "kraalctl --help" for usage.\n');
    return 2;
  }

  io.stderr(`Error: unknown command "${first}".\n`);
  io.stderr('Run "kraalctl --help" for usage.\n');
  return 2;
}

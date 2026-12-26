import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('core-first architectural boundaries (ESLint contract)', () => {
  const eslint = new ESLint({ cwd: repoRoot });

  it('passes cleanly on the real repository with CI cwd', async () => {
    const results = await eslint.lintFiles(['src/**/*.ts']);
    expect(results.length).toBeGreaterThan(0);

    const problems = results.flatMap((result) =>
      result.messages.map((msg) => ({
        filePath: result.filePath,
        ruleId: msg.ruleId,
        severity: msg.severity,
        message: msg.message,
      })),
    );
    expect(problems).toEqual([]);
  });

  it.each([
    {
      name: 'src/node importing src/cli',
      filePath: 'src/node/synthetic-violation.ts',
      code: "import { runCli } from '../cli/run.js';\nexport const leaked = runCli;\n",
      expectedRule: 'boundaries/dependencies',
    },
    {
      name: 'src/node importing src/mcp',
      filePath: 'src/node/synthetic-violation.ts',
      code: "import { createKraalMcpServer } from '../mcp/index.js';\nexport const leaked = createKraalMcpServer;\n",
      expectedRule: 'boundaries/dependencies',
    },
    {
      name: 'src/node importing @modelcontextprotocol/server',
      filePath: 'src/node/synthetic-violation.ts',
      code: "import { McpServer } from '@modelcontextprotocol/server';\nexport const leaked = McpServer;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/node importing commander',
      filePath: 'src/node/synthetic-violation.ts',
      code: "import { Command } from 'commander';\nexport const leaked = Command;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/node importing commander subpath',
      filePath: 'src/node/synthetic-violation.ts',
      code: "import * as cmd from 'commander/esm.mjs';\nexport const leaked = cmd;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/node importing kraal-platform/cli',
      filePath: 'src/node/synthetic-violation.ts',
      code: "import { runCli } from 'kraal-platform/cli';\nexport const leaked = runCli;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/node dynamic import commander',
      filePath: 'src/node/synthetic-violation.ts',
      code: "export const leaked = () => import('commander');\n",
      expectedRule: 'no-restricted-syntax',
    },
    {
      name: 'src/node dynamic import @modelcontextprotocol/server',
      filePath: 'src/node/synthetic-violation.ts',
      code: "export const leaked = () => import('@modelcontextprotocol/server');\n",
      expectedRule: 'no-restricted-syntax',
    },
    {
      name: 'src/hc importing src/cli',
      filePath: 'src/hc/synthetic-violation.ts',
      code: "import { runCli } from '../cli/run.js';\nexport const leaked = runCli;\n",
      expectedRule: 'boundaries/dependencies',
    },
    {
      name: 'src/hc importing src/node',
      filePath: 'src/hc/synthetic-violation.ts',
      code: "import { runNodeChecks } from '../node/checks.js';\nexport const leaked = runNodeChecks;\n",
      expectedRule: 'boundaries/dependencies',
    },
    {
      name: 'src/hc importing commander',
      filePath: 'src/hc/synthetic-violation.ts',
      code: "import { Command } from 'commander';\nexport const leaked = Command;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/hc importing @modelcontextprotocol/server',
      filePath: 'src/hc/synthetic-violation.ts',
      code: "import { McpServer } from '@modelcontextprotocol/server';\nexport const leaked = McpServer;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/mcp importing src/cli',
      filePath: 'src/mcp/synthetic-violation.ts',
      code: "import { runCli } from '../cli/run.js';\nexport const leaked = runCli;\n",
      expectedRule: 'boundaries/dependencies',
    },
    {
      name: 'src/mcp importing commander',
      filePath: 'src/mcp/synthetic-violation.ts',
      code: "import { Command } from 'commander';\nexport const leaked = Command;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/mcp dynamic import commander',
      filePath: 'src/mcp/synthetic-violation.ts',
      code: "export const leaked = () => import('commander');\n",
      expectedRule: 'no-restricted-syntax',
    },
    {
      name: 'src/mcp importing kraal-platform/cli',
      filePath: 'src/mcp/synthetic-violation.ts',
      code: "import { runCli } from 'kraal-platform/cli';\nexport const leaked = runCli;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/telemetry importing src/cli',
      filePath: 'src/telemetry/synthetic-violation.ts',
      code: "import { runCli } from '../cli/run.js';\nexport const leaked = runCli;\n",
      expectedRule: 'boundaries/dependencies',
    },
    {
      name: 'src/telemetry importing src/mcp',
      filePath: 'src/telemetry/synthetic-violation.ts',
      code: "import { createKraalMcpServer } from '../mcp/index.js';\nexport const leaked = createKraalMcpServer;\n",
      expectedRule: 'boundaries/dependencies',
    },
    {
      name: 'src/telemetry importing src/bin',
      filePath: 'src/telemetry/synthetic-violation.ts',
      code: "import '../bin/kraalctl.js';\n",
      expectedRule: 'boundaries/dependencies',
    },
    {
      name: 'src/telemetry importing commander',
      filePath: 'src/telemetry/synthetic-violation.ts',
      code: "import { Command } from 'commander';\nexport const leaked = Command;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/telemetry importing @modelcontextprotocol/server',
      filePath: 'src/telemetry/synthetic-violation.ts',
      code: "import { McpServer } from '@modelcontextprotocol/server';\nexport const leaked = McpServer;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/telemetry importing kraal-platform/cli',
      filePath: 'src/telemetry/synthetic-violation.ts',
      code: "import { runCli } from 'kraal-platform/cli';\nexport const leaked = runCli;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/telemetry importing kraal-platform/mcp',
      filePath: 'src/telemetry/synthetic-violation.ts',
      code: "import { createKraalMcpServer } from 'kraal-platform/mcp';\nexport const leaked = createKraalMcpServer;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/telemetry dynamic import commander',
      filePath: 'src/telemetry/synthetic-violation.ts',
      code: "export const leaked = () => import('commander');\n",
      expectedRule: 'no-restricted-syntax',
    },
    {
      name: 'src/telemetry dynamic import @modelcontextprotocol/server',
      filePath: 'src/telemetry/synthetic-violation.ts',
      code: "export const leaked = () => import('@modelcontextprotocol/server');\n",
      expectedRule: 'no-restricted-syntax',
    },
    {
      name: 'src/bin importing commander',
      filePath: 'src/bin/synthetic-violation.ts',
      code: "import { Command } from 'commander';\nexport const leaked = Command;\n",
      expectedRule: 'no-restricted-imports',
    },
  ])('rejects forbidden import: $name', async ({ filePath, code, expectedRule }) => {
    const [result] = await eslint.lintText(code, {
      filePath: resolve(repoRoot, filePath),
    });

    expect(result).toBeDefined();
    expect(result!.errorCount).toBeGreaterThan(0);
    const ruleIds = result!.messages.map((m) => m.ruleId);
    expect(ruleIds).toContain(expectedRule);
  });

  it.each([
    {
      name: 'src/cli importing src/node, src/hc, and commander',
      filePath: 'src/cli/synthetic-valid.ts',
      code: [
        "import { Command } from 'commander';",
        "import { createHcRunner } from '../hc/runner.js';",
        "import { runNodeChecks } from '../node/checks.js';",
        'export const wired = [Command, createHcRunner, runNodeChecks];',
        '',
      ].join('\n'),
    },
    {
      name: 'src/node importing src/hc',
      filePath: 'src/node/synthetic-valid.ts',
      code: "import { createHcRunner } from '../hc/runner.js';\nexport const wired = createHcRunner;\n",
    },
    {
      name: 'src/telemetry importing src/node and src/hc',
      filePath: 'src/telemetry/synthetic-valid.ts',
      code: [
        "import { createHcRunner } from '../hc/runner.js';",
        "import { loadNodeRegistry } from '../node/registry.js';",
        'export const wired = [createHcRunner, loadNodeRegistry];',
        '',
      ].join('\n'),
    },
    {
      name: 'src/cli importing src/telemetry',
      filePath: 'src/cli/synthetic-valid-telemetry.ts',
      code: "import { collectFleetTelemetry } from '../telemetry/index.js';\nexport const wired = collectFleetTelemetry;\n",
    },
    {
      name: 'src/mcp importing src/node, src/hc, src/telemetry, @modelcontextprotocol/server, and zod',
      filePath: 'src/mcp/synthetic-valid.ts',
      code: [
        "import { McpServer } from '@modelcontextprotocol/server';",
        "import { z } from 'zod';",
        "import { createHcRunner } from '../hc/runner.js';",
        "import { runNodeChecks } from '../node/checks.js';",
        "import { collectFleetTelemetry } from '../telemetry/index.js';",
        'export const wired = [McpServer, z, createHcRunner, runNodeChecks, collectFleetTelemetry];',
        '',
      ].join('\n'),
    },
  ])('allows valid architectural import: $name', async ({ filePath, code }) => {
    const [result] = await eslint.lintText(code, {
      filePath: resolve(repoRoot, filePath),
    });

    expect(result).toBeDefined();
    expect(result!.errorCount).toBe(0);
    expect(result!.messages).toEqual([]);
  });
});

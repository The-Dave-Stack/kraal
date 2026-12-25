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
      code: "import { startServer } from '../mcp/server.js';\nexport const leaked = startServer;\n",
      expectedRule: 'no-restricted-imports',
    },
    {
      name: 'src/node importing commander',
      filePath: 'src/node/synthetic-violation.ts',
      code: "import { Command } from 'commander';\nexport const leaked = Command;\n",
      expectedRule: 'no-restricted-imports',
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
      name: 'src/mcp importing src/node and src/hc',
      filePath: 'src/mcp/synthetic-valid.ts',
      code: [
        "import { createHcRunner } from '../hc/runner.js';",
        "import { runNodeChecks } from '../node/checks.js';",
        'export const wired = [createHcRunner, runNodeChecks];',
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

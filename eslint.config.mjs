import js from '@eslint/js';
import boundaries from 'eslint-plugin-boundaries';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**', '.worktrees/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    plugins: {
      boundaries,
    },
    settings: {
      'import/resolver': {
        typescript: {
          alwaysTryTypes: true,
        },
      },
      'boundaries/elements': [
        { type: 'hc', pattern: 'src/hc' },
        { type: 'node', pattern: 'src/node' },
        { type: 'telemetry', pattern: 'src/telemetry' },
        { type: 'cli', pattern: 'src/cli' },
        { type: 'mcp', pattern: 'src/mcp' },
        { type: 'bin', pattern: 'src/bin' },
      ],
      'boundaries/files': [{ pattern: 'src/index.ts', category: 'index' }],
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          policies: [
            {
              from: { element: { type: 'hc' } },
              allow: [
                { to: { element: { type: 'hc' } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'node' } },
              allow: [
                { to: { element: { types: ['node', 'hc'] } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'telemetry' } },
              allow: [
                { to: { element: { types: ['telemetry', 'node', 'hc'] } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'cli' } },
              allow: [
                { to: { element: { types: ['cli', 'telemetry', 'node', 'hc', 'mcp'] } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'mcp' } },
              allow: [
                { to: { element: { types: ['mcp', 'telemetry', 'node', 'hc'] } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'bin' } },
              allow: [{ to: { element: { type: 'cli' } } }, { to: { origin: 'core' } }],
            },
            {
              from: { file: { categories: 'index' } },
              allow: [
                { to: { element: { types: ['hc', 'node', 'telemetry', 'cli', 'mcp'] } } },
                { to: { origin: 'core' } },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/hc/**/*.ts', 'src/node/**/*.ts', 'src/telemetry/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'commander',
              message: 'Core layers (src/hc, src/node, src/telemetry) must not import "commander".',
            },
            {
              name: 'kraal-platform/cli',
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import "kraal-platform/cli".',
            },
            {
              name: 'kraal-platform/mcp',
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import "kraal-platform/mcp".',
            },
          ],
          patterns: [
            {
              group: ['commander/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import "commander" subpaths.',
            },
            {
              group: ['@modelcontextprotocol/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import "@modelcontextprotocol/*".',
            },
            {
              group: ['kraal-platform/cli/*', 'kraal-platform/mcp/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import CLI or MCP entrypoints.',
            },
            {
              group: ['../cli/*', '../cli/**', '**/cli/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import from src/cli/.',
            },
            {
              group: ['../mcp/*', '../mcp/**', '**/mcp/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import from src/mcp/.',
            },
            {
              group: ['../bin/*', '../bin/**', '**/bin/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import from src/bin/.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression[source.value=/^(commander(\\/|$)|@modelcontextprotocol(\\/|$)|kraal-platform\\/(cli|mcp)(\\/|$))/]',
          message:
            'Core layers (src/hc, src/node, src/telemetry) must not dynamically import CLI or MCP packages.',
        },
      ],
    },
  },
  {
    files: ['src/mcp/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'commander',
              message: 'MCP layer (src/mcp) must not import "commander".',
            },
            {
              name: 'kraal-platform/cli',
              message: 'MCP layer (src/mcp) must not import "kraal-platform/cli".',
            },
          ],
          patterns: [
            {
              group: ['commander/*'],
              message: 'MCP layer (src/mcp) must not import "commander" subpaths.',
            },
            {
              group: ['kraal-platform/cli/*'],
              message: 'MCP layer (src/mcp) must not import CLI entrypoints.',
            },
            {
              group: ['../cli/*', '../cli/**', '**/cli/*'],
              message: 'MCP layer (src/mcp) must not import from src/cli/.',
            },
            {
              group: ['../bin/*', '../bin/**', '**/bin/*'],
              message: 'MCP layer (src/mcp) must not import from src/bin/.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression[source.value=/^(commander(\\/|$)|kraal-platform\\/cli(\\/|$))/]',
          message: 'MCP layer (src/mcp) must not dynamically import CLI packages.',
        },
      ],
    },
  },
  {
    files: ['src/bin/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'commander',
              message:
                'Bin entrypoint (src/bin) must delegate to src/cli instead of importing "commander".',
            },
          ],
          patterns: [
            {
              group: ['commander/*', '@modelcontextprotocol/*'],
              message: 'Bin entrypoint (src/bin) must not directly import CLI/MCP libraries.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression[source.value=/^(commander(\\/|$)|@modelcontextprotocol(\\/|$))/]',
          message: 'Bin entrypoint (src/bin) must not dynamically import CLI/MCP libraries.',
        },
      ],
    },
  },
  prettier,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
);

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
              from: { element: { type: 'cli' } },
              allow: [
                { to: { element: { types: ['cli', 'node', 'hc', 'mcp'] } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'mcp' } },
              allow: [
                { to: { element: { types: ['mcp', 'node', 'hc'] } } },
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
                { to: { element: { types: ['hc', 'node', 'cli', 'mcp'] } } },
                { to: { origin: 'core' } },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/hc/**/*.ts', 'src/node/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'commander',
              message: 'Core layers (src/hc, src/node) must not import "commander".',
            },
          ],
          patterns: [
            {
              group: ['../cli/*', '../cli/**', '**/cli/*'],
              message: 'Core layers (src/hc, src/node) must not import from src/cli/.',
            },
            {
              group: ['../mcp/*', '../mcp/**', '**/mcp/*'],
              message: 'Core layers (src/hc, src/node) must not import from src/mcp/.',
            },
            {
              group: ['../bin/*', '../bin/**', '**/bin/*'],
              message: 'Core layers (src/hc, src/node) must not import from src/bin/.',
            },
          ],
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
          ],
          patterns: [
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

import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

interface PackageJson {
  version: string;
  bin: Record<string, string>;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as PackageJson;

describe('compiled CLI bin entrypoints (kraalctl and krl)', () => {
  beforeAll(() => {
    const entryPath = resolve(repoRoot, pkg.bin['kraalctl'] ?? '');
    if (!existsSync(entryPath)) {
      execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'pipe' });
    }
  });

  it('exposes both kraalctl and krl bin entries pointing to the same compiled entrypoint', () => {
    expect(pkg.bin['kraalctl']).toBe('./dist/bin/kraalctl.js');
    expect(pkg.bin['krl']).toBe('./dist/bin/kraalctl.js');
  });

  it('emits an executable compiled entrypoint with a node shebang', () => {
    const entryPath = resolve(repoRoot, pkg.bin['kraalctl']!);
    const firstLine = readFileSync(entryPath, 'utf8').split('\n')[0];

    expect(firstLine).toBe('#!/usr/bin/env node');
    expect(() => accessSync(entryPath, constants.X_OK)).not.toThrow();
  });

  it.each(['kraalctl', 'krl'] as const)(
    'executes %s bin cleanly for --help and --version',
    (binName) => {
      const binPath = resolve(repoRoot, pkg.bin[binName]!);

      const helpOut = execFileSync(process.execPath, [binPath, '--help'], {
        encoding: 'utf8',
      });
      expect(helpOut).toContain('kraalctl');
      expect(helpOut).toContain('node check <node>');

      const versionOut = execFileSync(process.execPath, [binPath, '--version'], {
        encoding: 'utf8',
      });
      expect(versionOut).toBe(`${pkg.version}\n`);
    },
  );
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  NODE_REGISTRY_ERROR_CODES,
  NODE_REGISTRY_SCHEMA_VERSION,
  loadNodeRegistry,
  parseNodeRegistry,
  resolveNodeRegistryPath,
  validateNodeRegistry,
} from '../src/node/index.js';

describe('Kraal Node Registry (src/node/registry.ts)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'kraal-registry-test-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('resolveNodeRegistryPath', () => {
    it('follows precedence: explicit nodesFile > KRAAL_NODES_FILE > XDG_CONFIG_HOME > ~/.config', () => {
      const env: NodeJS.ProcessEnv = {
        KRAAL_NODES_FILE: '/env/custom/nodes.json',
        XDG_CONFIG_HOME: '/xdg/config',
      };

      expect(
        resolveNodeRegistryPath({
          nodesFile: '/explicit/nodes.json',
          env,
          homeDir: '/home/synthetic-user',
        }),
      ).toBe('/explicit/nodes.json');

      expect(resolveNodeRegistryPath({ env, homeDir: '/home/synthetic-user' })).toBe(
        '/env/custom/nodes.json',
      );

      expect(
        resolveNodeRegistryPath({
          env: { XDG_CONFIG_HOME: '/xdg/config' },
          homeDir: '/home/synthetic-user',
        }),
      ).toBe('/xdg/config/kraal/nodes.json');

      expect(
        resolveNodeRegistryPath({
          env: {},
          homeDir: '/home/synthetic-user',
        }),
      ).toBe('/home/synthetic-user/.config/kraal/nodes.json');
    });

    it('ignores blank or whitespace-only overrides', () => {
      expect(
        resolveNodeRegistryPath({
          nodesFile: '   ',
          env: { KRAAL_NODES_FILE: '  ', XDG_CONFIG_HOME: '' },
          homeDir: '/home/synthetic-user',
        }),
      ).toBe('/home/synthetic-user/.config/kraal/nodes.json');
    });
  });

  describe('parseNodeRegistry & validateNodeRegistry', () => {
    it('accepts a valid empty nodes list', () => {
      const res = parseNodeRegistry(JSON.stringify({ schemaVersion: '1', nodes: [] }));
      expect(res).toEqual({
        ok: true,
        registry: {
          schemaVersion: NODE_REGISTRY_SCHEMA_VERSION,
          nodes: [],
        },
      });
    });

    it('accepts a valid multi-node list with optional description and tags', () => {
      const res = parseNodeRegistry(
        JSON.stringify({
          schemaVersion: '1',
          nodes: [
            { name: 'kraal-vm-1', description: 'Primary worker VM', tags: ['dev', 'linux'] },
            { name: 'kraal-vm-2' },
          ],
        }),
      );
      expect(res).toEqual({
        ok: true,
        registry: {
          schemaVersion: '1',
          nodes: [
            { name: 'kraal-vm-1', description: 'Primary worker VM', tags: ['dev', 'linux'] },
            { name: 'kraal-vm-2' },
          ],
        },
      });
    });

    it.each([
      { label: 'empty file', raw: '   ' },
      { label: 'malformed JSON', raw: '{not-valid-json' },
      { label: 'wrong schemaVersion', raw: JSON.stringify({ schemaVersion: '2', nodes: [] }) },
      { label: 'missing nodes field', raw: JSON.stringify({ schemaVersion: '1' }) },
      {
        label: 'unknown top-level key',
        raw: JSON.stringify({ schemaVersion: '1', nodes: [], extra: true }),
      },
      {
        label: 'unknown node entry key',
        raw: JSON.stringify({
          schemaVersion: '1',
          nodes: [{ name: 'kraal-vm-1', host: '198.51.100.10' }],
        }),
      },
      {
        label: 'empty node name',
        raw: JSON.stringify({ schemaVersion: '1', nodes: [{ name: '' }] }),
      },
      {
        label: 'whitespace in node name',
        raw: JSON.stringify({ schemaVersion: '1', nodes: [{ name: 'bad node' }] }),
      },
      {
        label: 'leading hyphen in node name',
        raw: JSON.stringify({ schemaVersion: '1', nodes: [{ name: '-flag-node' }] }),
      },
      {
        label: 'duplicate node names',
        raw: JSON.stringify({
          schemaVersion: '1',
          nodes: [{ name: 'kraal-vm-1' }, { name: 'kraal-vm-1' }],
        }),
      },
    ])('rejects $label with NODE_REGISTRY_INVALID', ({ raw }) => {
      const res = parseNodeRegistry(raw);
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('Expected failure');
      expect(res.error.code).toBe(NODE_REGISTRY_ERROR_CODES.INVALID);
      expect(res.error.message.length).toBeGreaterThan(0);
    });

    it('validates injected objects via validateNodeRegistry', () => {
      const invalid = validateNodeRegistry({ schemaVersion: '1', nodes: [{ name: 'bad node' }] });
      expect(invalid.ok).toBe(false);
      if (!invalid.ok) {
        expect(invalid.error.code).toBe(NODE_REGISTRY_ERROR_CODES.INVALID);
      }
    });
  });

  describe('loadNodeRegistry', () => {
    it('returns NODE_REGISTRY_MISSING with actionable hint and never leaks /home/<user>', async () => {
      const dir = makeTempDir();
      const missingPath = join(dir, 'home', 'synthetic-operator', '.config', 'kraal', 'nodes.json');

      const res = await loadNodeRegistry({
        nodesFile: missingPath,
      });

      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('Expected missing error');
      expect(res.error.code).toBe(NODE_REGISTRY_ERROR_CODES.MISSING);
      expect(res.error.message).toContain('~/.config/kraal/nodes.json');
      expect(res.error.message).toContain('"schemaVersion":"1"');
      expect(res.error.message).not.toContain('/home/synthetic-operator');
      expect(res.error.message).not.toContain(dir);
    });

    it('returns NODE_REGISTRY_INVALID without leaking path when target is a directory', async () => {
      const dir = makeTempDir();
      const dirAsFile = join(dir, 'home', 'synthetic-operator', 'nodes.json');
      mkdirSync(dirAsFile, { recursive: true });

      const res = await loadNodeRegistry({ nodesFile: dirAsFile });

      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('Expected invalid error');
      expect(res.error.code).toBe(NODE_REGISTRY_ERROR_CODES.INVALID);
      expect(res.error.message).not.toContain('/home/synthetic-operator');
      expect(res.error.message).not.toContain(dir);
    });

    it('loads nodes.json via KRAAL_NODES_FILE and XDG_CONFIG_HOME', async () => {
      const dir = makeTempDir();
      const customFile = join(dir, 'custom-nodes.json');
      writeFileSync(
        customFile,
        JSON.stringify({ schemaVersion: '1', nodes: [{ name: 'vm-custom' }] }),
        'utf8',
      );

      const envRes = await loadNodeRegistry({ env: { KRAAL_NODES_FILE: customFile } });
      expect(envRes).toEqual({
        ok: true,
        registry: { schemaVersion: '1', nodes: [{ name: 'vm-custom' }] },
      });

      const xdgDir = join(dir, 'xdg');
      mkdirSync(join(xdgDir, 'kraal'), { recursive: true });
      writeFileSync(
        join(xdgDir, 'kraal', 'nodes.json'),
        JSON.stringify({ schemaVersion: '1', nodes: [{ name: 'vm-xdg' }] }),
        'utf8',
      );

      const xdgRes = await loadNodeRegistry({ env: { XDG_CONFIG_HOME: xdgDir } });
      expect(xdgRes).toEqual({
        ok: true,
        registry: { schemaVersion: '1', nodes: [{ name: 'vm-xdg' }] },
      });
    });
  });
});

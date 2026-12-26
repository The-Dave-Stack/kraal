import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { assertValidNodeName } from '../hc/runner.js';

export const NODE_REGISTRY_SCHEMA_VERSION = '1' as const;

export const NODE_REGISTRY_ERROR_CODES = {
  MISSING: 'NODE_REGISTRY_MISSING',
  INVALID: 'NODE_REGISTRY_INVALID',
} as const;

export type NodeRegistryErrorCode =
  (typeof NODE_REGISTRY_ERROR_CODES)[keyof typeof NODE_REGISTRY_ERROR_CODES];

export interface NodeRegistryEntry {
  name: string;
  description?: string;
  tags?: string[];
}

export interface NodeRegistry {
  schemaVersion: typeof NODE_REGISTRY_SCHEMA_VERSION;
  nodes: NodeRegistryEntry[];
}

export interface LoadNodeRegistryOptions {
  /** Explicit path to `nodes.json` (highest precedence). */
  nodesFile?: string;
  /** Environment variables map (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Home directory override for deterministic tests (defaults to `os.homedir()`). */
  homeDir?: string;
}

export interface NodeRegistryErrorDetail {
  code: NodeRegistryErrorCode;
  message: string;
}

export interface LoadNodeRegistrySuccess {
  ok: true;
  registry: NodeRegistry;
}

export interface LoadNodeRegistryFailure {
  ok: false;
  error: NodeRegistryErrorDetail;
}

export type LoadNodeRegistryResult = LoadNodeRegistrySuccess | LoadNodeRegistryFailure;

const MISSING_REGISTRY_MESSAGE =
  'Kraal node registry not found at ~/.config/kraal/nodes.json (or KRAAL_NODES_FILE / XDG_CONFIG_HOME). ' +
  'Create ~/.config/kraal/nodes.json with your managed Kraal VM nodes, for example: ' +
  '{"schemaVersion":"1","nodes":[{"name":"kraal-vm-1"}]}.';

const UNREADABLE_REGISTRY_MESSAGE =
  'Failed to read Kraal node registry file (~/.config/kraal/nodes.json or KRAAL_NODES_FILE). ' +
  'Verify that the path points to a readable JSON file.';

const nodeNameSchema = z.string().superRefine((value, ctx) => {
  try {
    assertValidNodeName(value);
  } catch {
    ctx.addIssue({
      code: 'custom',
      message: 'Node name must be non-empty, contain no whitespace, and not start with "-".',
    });
  }
});

const nodeRegistryEntrySchema = z
  .object({
    name: nodeNameSchema,
    description: z.string().max(256).optional(),
    tags: z.array(z.string().min(1).max(64)).max(32).optional(),
  })
  .strict();

const nodeRegistrySchema = z
  .object({
    schemaVersion: z.literal(NODE_REGISTRY_SCHEMA_VERSION),
    nodes: z.array(nodeRegistryEntrySchema),
  })
  .strict();

export function resolveNodeRegistryPath(options: LoadNodeRegistryOptions = {}): string {
  const explicit = options.nodesFile?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }

  const env = options.env ?? process.env;
  const envFile = env['KRAAL_NODES_FILE']?.trim();
  if (envFile && envFile.length > 0) {
    return envFile;
  }

  const xdgConfigHome = env['XDG_CONFIG_HOME']?.trim();
  if (xdgConfigHome && xdgConfigHome.length > 0) {
    return join(xdgConfigHome, 'kraal', 'nodes.json');
  }

  const home = options.homeDir ?? homedir();
  return join(home, '.config', 'kraal', 'nodes.json');
}

export function validateNodeRegistry(input: unknown): LoadNodeRegistryResult {
  const parsed = nodeRegistrySchema.safeParse(input);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const pathLabel = firstIssue && firstIssue.path.length > 0 ? firstIssue.path.join('.') : 'root';
    const reason = firstIssue?.message ?? 'Invalid schema';
    return {
      ok: false,
      error: {
        code: NODE_REGISTRY_ERROR_CODES.INVALID,
        message:
          `Invalid Kraal node registry schema at "${pathLabel}": ${reason} ` +
          'Expected {"schemaVersion":"1","nodes":[{"name":"kraal-vm-1"}]}.',
      },
    };
  }

  const seen = new Set<string>();
  const nodes: NodeRegistryEntry[] = [];
  for (const entry of parsed.data.nodes) {
    if (seen.has(entry.name)) {
      return {
        ok: false,
        error: {
          code: NODE_REGISTRY_ERROR_CODES.INVALID,
          message: `Invalid Kraal node registry: duplicate node name "${entry.name}". Each node name must be unique.`,
        },
      };
    }
    seen.add(entry.name);
    nodes.push({
      name: entry.name,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.tags !== undefined ? { tags: [...entry.tags] } : {}),
    });
  }

  return {
    ok: true,
    registry: {
      schemaVersion: NODE_REGISTRY_SCHEMA_VERSION,
      nodes,
    },
  };
}

export function parseNodeRegistry(raw: string): LoadNodeRegistryResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: {
        code: NODE_REGISTRY_ERROR_CODES.INVALID,
        message:
          'Invalid Kraal node registry: file is empty. ' +
          'Expected {"schemaVersion":"1","nodes":[{"name":"kraal-vm-1"}]}.',
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      error: {
        code: NODE_REGISTRY_ERROR_CODES.INVALID,
        message:
          'Invalid Kraal node registry: malformed JSON. ' +
          'Expected {"schemaVersion":"1","nodes":[{"name":"kraal-vm-1"}]}.',
      },
    };
  }

  return validateNodeRegistry(parsed);
}

export async function loadNodeRegistry(
  options: LoadNodeRegistryOptions = {},
): Promise<LoadNodeRegistryResult> {
  const filePath = resolveNodeRegistryPath(options);

  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        ok: false,
        error: {
          code: NODE_REGISTRY_ERROR_CODES.MISSING,
          message: MISSING_REGISTRY_MESSAGE,
        },
      };
    }
    return {
      ok: false,
      error: {
        code: NODE_REGISTRY_ERROR_CODES.INVALID,
        message: UNREADABLE_REGISTRY_MESSAGE,
      },
    };
  }

  return parseNodeRegistry(raw);
}

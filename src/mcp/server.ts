import type { Readable, Writable } from 'node:stream';

import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

import { assertValidNodeName, createHcRunner } from '../hc/index.js';
import type { HcRunner } from '../hc/index.js';
import {
  CHECK_REASON_CODES,
  DEFAULT_PER_NODE_TIMEOUT_MS,
  getNodesStatus,
  runNodeChecks,
} from '../node/index.js';
import {
  getAgentsStatus,
  stripSensitiveAgentFieldsForMcp,
  TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS,
} from '../telemetry/index.js';

export const MCP_SERVER_NAME = 'kraal-platform' as const;
export const DEFAULT_MCP_SERVER_VERSION = '0.1.0' as const;

export const MCP_TOOL_NAMES = {
  NODE_STATUS: 'kraal_node_status',
  NODE_CHECK: 'kraal_node_check',
  AGENT_STATUS: 'kraal_agent_status',
} as const;

export const MIN_MCP_TIMEOUT_MS = 100;
export const MAX_MCP_TIMEOUT_MS = 600_000;

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const timeoutMsSchema = z.number().int().min(MIN_MCP_TIMEOUT_MS).max(MAX_MCP_TIMEOUT_MS);

export const nodeStatusInputSchema = z
  .object({
    timeoutMs: timeoutMsSchema
      .describe(
        `Total status timeout budget in milliseconds (${MIN_MCP_TIMEOUT_MS}-${MAX_MCP_TIMEOUT_MS}).`,
      )
      .optional(),
    perNodeTimeoutMs: timeoutMsSchema
      .describe(
        `Per-node probe timeout in milliseconds (${MIN_MCP_TIMEOUT_MS}-${MAX_MCP_TIMEOUT_MS}).`,
      )
      .optional(),
    totalTimeoutMs: timeoutMsSchema
      .describe(
        `Total status operation timeout budget in milliseconds (${MIN_MCP_TIMEOUT_MS}-${MAX_MCP_TIMEOUT_MS}).`,
      )
      .optional(),
  })
  .strict();

export const nodeNameInputSchema = z.string().superRefine((value, ctx) => {
  try {
    assertValidNodeName(value);
  } catch {
    ctx.addIssue({
      code: 'custom',
      message:
        'Invalid node name: must be non-empty, contain no whitespace, and not start with "-".',
    });
  }
});

export const nodeCheckInputSchema = z
  .object({
    node: nodeNameInputSchema.describe('Registered node name in hc.'),
  })
  .strict();

export const agentStatusInputSchema = z
  .object({
    local: z
      .boolean()
      .describe(
        'Collect local agent telemetry and local hc terminals without requiring nodes.json.',
      )
      .optional(),
    timeoutMs: timeoutMsSchema
      .describe(
        `Total status timeout budget in milliseconds (${MIN_MCP_TIMEOUT_MS}-${MAX_MCP_TIMEOUT_MS}).`,
      )
      .optional(),
    perNodeTimeoutMs: timeoutMsSchema
      .describe(
        `Per-node collection timeout in milliseconds (${MIN_MCP_TIMEOUT_MS}-${MAX_MCP_TIMEOUT_MS}).`,
      )
      .optional(),
    totalTimeoutMs: timeoutMsSchema
      .describe(
        `Total status operation timeout budget in milliseconds (${MIN_MCP_TIMEOUT_MS}-${MAX_MCP_TIMEOUT_MS}).`,
      )
      .optional(),
  })
  .strict();

export interface CreateKraalMcpServerOptions {
  hc?: HcRunner;
  version?: string;
}

export interface StartKraalMcpStdioServerOptions extends CreateKraalMcpServerOptions {
  stdin?: Readable;
  stdout?: Writable;
}

export interface KraalMcpStdioHandle {
  server: McpServer;
  transport: StdioServerTransport;
  closed: Promise<void>;
  close: () => Promise<void>;
}

function buildErrorResult(code: string, message: string, extra?: Record<string, unknown>) {
  const payload: Record<string, unknown> = {
    ok: false,
    error: { code, message },
    ...(extra ?? {}),
  };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export function createKraalMcpServer(options: CreateKraalMcpServerOptions = {}): McpServer {
  const hc = options.hc ?? createHcRunner();
  const version = options.version ?? DEFAULT_MCP_SERVER_VERSION;

  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.registerTool(
    MCP_TOOL_NAMES.NODE_STATUS,
    {
      title: 'Kraal Node Status',
      description: 'Read-only reachability status for all registered Kraal nodes.',
      inputSchema: nodeStatusInputSchema,
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (args, ctx) => {
      const totalTimeoutMs = args.totalTimeoutMs ?? args.timeoutMs;
      const perNodeTimeoutMs =
        args.perNodeTimeoutMs ??
        (args.timeoutMs !== undefined
          ? Math.min(DEFAULT_PER_NODE_TIMEOUT_MS, args.timeoutMs)
          : undefined);

      try {
        const result = await getNodesStatus(hc, {
          ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
          ...(perNodeTimeoutMs !== undefined ? { perNodeTimeoutMs } : {}),
          signal: ctx.mcpReq.signal,
        });

        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
          ...(result.ok ? {} : { isError: true }),
        };
      } catch {
        return buildErrorResult('MCP_TOOL_ERROR', 'Failed to retrieve node status.');
      }
    },
  );

  server.registerTool(
    MCP_TOOL_NAMES.NODE_CHECK,
    {
      title: 'Kraal Node Check',
      description: 'Run read-only diagnostics against a single node registered in hc.',
      inputSchema: nodeCheckInputSchema,
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const report = await runNodeChecks(args.node, hc, {
          signal: ctx.mcpReq.signal,
        });

        const transport = report.checks.find((check) => check.id === 'transport');
        if (transport?.reasonCode === CHECK_REASON_CODES.NODE_NOT_FOUND) {
          return buildErrorResult(
            CHECK_REASON_CODES.NODE_NOT_FOUND,
            `Node "${args.node}" is not registered in hc.`,
            { report },
          );
        }

        return {
          content: [{ type: 'text' as const, text: JSON.stringify(report) }],
          structuredContent: report as unknown as Record<string, unknown>,
        };
      } catch {
        return buildErrorResult('MCP_TOOL_ERROR', 'Failed to run node checks.');
      }
    },
  );

  server.registerTool(
    MCP_TOOL_NAMES.AGENT_STATUS,
    {
      title: 'Kraal Agent Status',
      description:
        'Read-only live coding-agent telemetry across registered Kraal nodes (or locally with local: true).',
      inputSchema: agentStatusInputSchema,
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (args, ctx) => {
      const totalTimeoutMs = args.totalTimeoutMs ?? args.timeoutMs;
      const perNodeTimeoutMs =
        args.perNodeTimeoutMs ??
        (args.timeoutMs !== undefined
          ? Math.min(TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS, args.timeoutMs)
          : undefined);

      try {
        const rawResult = await getAgentsStatus(hc, {
          includeProcessIdentity: false,
          ...(args.local !== undefined ? { local: args.local } : {}),
          ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
          ...(perNodeTimeoutMs !== undefined ? { perNodeTimeoutMs } : {}),
          signal: ctx.mcpReq.signal,
        });
        const result = stripSensitiveAgentFieldsForMcp(rawResult);

        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
          ...(result.ok ? {} : { isError: true }),
        };
      } catch {
        return buildErrorResult('MCP_TOOL_ERROR', 'Failed to retrieve agent status.');
      }
    },
  );

  return server;
}

export async function startKraalMcpStdioServer(
  options: StartKraalMcpStdioServerOptions = {},
): Promise<KraalMcpStdioHandle> {
  const server = createKraalMcpServer({
    ...(options.hc !== undefined ? { hc: options.hc } : {}),
    ...(options.version !== undefined ? { version: options.version } : {}),
  });
  const transport = new StdioServerTransport(options.stdin, options.stdout);

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  await server.connect(transport);

  const existingOnClose = transport.onclose;
  transport.onclose = () => {
    existingOnClose?.();
    resolveClosed();
  };

  const close = async () => {
    await server.close();
    resolveClosed();
  };

  return { server, transport, closed, close };
}

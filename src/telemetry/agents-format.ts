import { AGENT_TELEMETRY_STATUSES } from './agents-types.js';
import type { AgentTelemetryEntry, AgentsStatusResult } from './agents-types.js';
import type { TelemetryNodeStatus } from './types.js';

const NODE_STATUS_LABELS: Record<TelemetryNodeStatus, string> = {
  ok: 'OK',
  offline: 'OFFLINE',
  error: 'ERROR',
  timeout: 'TIMEOUT',
};

const DASH = '—';

export function exitCodeForAgentsStatus(result: AgentsStatusResult): number {
  return result.ok ? 0 : 1;
}

export function formatAgentsStatusJson(result: AgentsStatusResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

function formatPercent(value: number | null): string {
  return value !== null ? `${value.toFixed(1)}%` : DASH;
}

function formatMeasuredCell(entry: AgentTelemetryEntry): string {
  if (entry.telemetryStatus === AGENT_TELEMETRY_STATUSES.MEASURED) {
    return entry.measuredAt ?? AGENT_TELEMETRY_STATUSES.MEASURED;
  }
  return entry.telemetryStatus;
}

export function formatAgentsStatusTable(result: AgentsStatusResult): string {
  if (!result.ok) {
    return `Error [${result.error.code}]: ${result.error.message}\n`;
  }

  if (result.nodes.length === 0) {
    return `Agents: 0 nodes registered (checked in ${result.durationMs}ms)\n`;
  }

  const lines: string[] = [];
  let totalAgents = 0;

  for (let idx = 0; idx < result.nodes.length; idx += 1) {
    const nodeEntry = result.nodes[idx]!;
    if (idx > 0) {
      lines.push('');
    }

    const statusLabel = NODE_STATUS_LABELS[nodeEntry.status];
    const latencySuffix = nodeEntry.latencyMs !== undefined ? ` (${nodeEntry.latencyMs}ms)` : '';
    lines.push(
      `Node: ${nodeEntry.node} [${statusLabel} · ${nodeEntry.reasonCode}]${latencySuffix}`,
    );

    if (nodeEntry.status !== 'ok' || nodeEntry.data === null) {
      lines.push(`  Unavailable (${nodeEntry.reasonCode})`);
      continue;
    }

    const agents = nodeEntry.data.agents;
    totalAgents += agents.length;

    if (agents.length === 0) {
      lines.push('  No live agents.');
      continue;
    }

    const rows = agents.map((entry) => ({
      address: entry.address,
      engine: entry.engine,
      model: entry.model ?? DASH,
      state: entry.state ?? DASH,
      windowPct: formatPercent(entry.windowPercent),
      compactPct: formatPercent(entry.compactPercent),
      measured: formatMeasuredCell(entry),
    }));

    const addrW = Math.max('ADDRESS'.length, ...rows.map((r) => r.address.length));
    const engW = Math.max('ENGINE'.length, ...rows.map((r) => r.engine.length));
    const modelW = Math.max('MODEL'.length, ...rows.map((r) => r.model.length));
    const stateW = Math.max('STATE'.length, ...rows.map((r) => r.state.length));
    const winW = Math.max('WINDOW%'.length, ...rows.map((r) => r.windowPct.length));
    const cmpW = Math.max('COMPACT%'.length, ...rows.map((r) => r.compactPct.length));
    const measW = Math.max('MEASURED'.length, ...rows.map((r) => r.measured.length));

    lines.push(
      `  ${'ADDRESS'.padEnd(addrW)}  ${'ENGINE'.padEnd(engW)}  ${'MODEL'.padEnd(modelW)}  ${'STATE'.padEnd(stateW)}  ${'WINDOW%'.padStart(winW)}  ${'COMPACT%'.padStart(cmpW)}  ${'MEASURED'.padEnd(measW)}`,
    );
    lines.push(
      `  ${'-'.repeat(addrW)}  ${'-'.repeat(engW)}  ${'-'.repeat(modelW)}  ${'-'.repeat(stateW)}  ${'-'.repeat(winW)}  ${'-'.repeat(cmpW)}  ${'-'.repeat(measW)}`,
    );

    for (const row of rows) {
      lines.push(
        `  ${row.address.padEnd(addrW)}  ${row.engine.padEnd(engW)}  ${row.model.padEnd(modelW)}  ${row.state.padEnd(stateW)}  ${row.windowPct.padStart(winW)}  ${row.compactPct.padStart(cmpW)}  ${row.measured.padEnd(measW)}`,
      );
    }
  }

  lines.push('');
  lines.push(
    `Total: ${totalAgents} agent(s) across ${result.nodes.length} node(s) in ${result.durationMs}ms`,
  );

  return `${lines.join('\n')}\n`;
}

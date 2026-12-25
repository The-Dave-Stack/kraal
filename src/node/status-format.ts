import type { NodeStatus, NodesStatusResult } from './status-types.js';

const STATUS_LABELS: Record<NodeStatus, string> = {
  online: 'ONLINE',
  offline: 'OFFLINE',
  degraded: 'DEGRADED',
  timeout: 'TIMEOUT',
  unknown: 'UNKNOWN',
};

export function exitCodeForNodesStatus(result: NodesStatusResult): number {
  return result.ok ? 0 : 1;
}

export function formatNodesStatusJson(result: NodesStatusResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

export function formatNodesStatusTable(result: NodesStatusResult): string {
  if (!result.ok) {
    return `Error [${result.error.code}]: ${result.error.message}\n`;
  }

  if (result.nodes.length === 0) {
    return `Nodes: 0 registered (checked in ${result.durationMs}ms)\nNo nodes registered in hc.\n`;
  }

  const lines: string[] = [];
  const statusWidth = Math.max(
    'STATUS'.length,
    ...Object.values(STATUS_LABELS).map((s) => s.length),
  );
  const nameWidth = Math.max('NAME'.length, ...result.nodes.map((n) => n.name.length));
  const reasonWidth = Math.max('REASON'.length, ...result.nodes.map((n) => n.reasonCode.length));
  const latencyStrings = result.nodes.map((n) =>
    n.latencyMs !== undefined ? `${n.latencyMs}ms` : '-',
  );
  const latencyWidth = Math.max('LATENCY'.length, ...latencyStrings.map((s) => s.length));
  const lingerStrings = result.nodes.map((n) =>
    n.keepsRunningAfterLogout === true ? 'yes' : n.keepsRunningAfterLogout === false ? 'no' : '-',
  );
  const lingerWidth = Math.max('LINGER'.length, ...lingerStrings.map((s) => s.length));

  lines.push(
    `${'STATUS'.padEnd(statusWidth)}  ${'NAME'.padEnd(nameWidth)}  ${'REASON'.padEnd(reasonWidth)}  ${'LATENCY'.padStart(latencyWidth)}  ${'LINGER'.padEnd(lingerWidth)}`,
  );
  lines.push(
    `${'-'.repeat(statusWidth)}  ${'-'.repeat(nameWidth)}  ${'-'.repeat(reasonWidth)}  ${'-'.repeat(latencyWidth)}  ${'-'.repeat(lingerWidth)}`,
  );

  const counts: Record<NodeStatus, number> = {
    online: 0,
    offline: 0,
    degraded: 0,
    timeout: 0,
    unknown: 0,
  };

  for (let i = 0; i < result.nodes.length; i += 1) {
    const entry = result.nodes[i]!;
    counts[entry.status] += 1;

    const statusCol = STATUS_LABELS[entry.status].padEnd(statusWidth);
    const nameCol = entry.name.padEnd(nameWidth);
    const reasonCol = entry.reasonCode.padEnd(reasonWidth);
    const latencyCol = latencyStrings[i]!.padStart(latencyWidth);
    const lingerCol = lingerStrings[i]!.padEnd(lingerWidth);

    lines.push(`${statusCol}  ${nameCol}  ${reasonCol}  ${latencyCol}  ${lingerCol}`);
  }

  lines.push('');
  lines.push(
    `Total: ${result.nodes.length} nodes (${counts.online} online, ${counts.offline} offline, ${counts.degraded} degraded, ${counts.timeout} timeout, ${counts.unknown} unknown) in ${result.durationMs}ms`,
  );

  return `${lines.join('\n')}\n`;
}

import type { CheckStatus, NodeCheckReport } from './check-types.js';

const STATUS_LABELS: Record<CheckStatus, string> = {
  pass: 'PASS',
  warn: 'WARN',
  fail: 'FAIL',
  info: 'INFO',
};

export function exitCodeForReport(report: NodeCheckReport): number {
  return report.overallStatus === 'fail' ? 1 : 0;
}

export function formatNodeCheckJson(report: NodeCheckReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function formatNodeCheckTable(report: NodeCheckReport): string {
  const lines: string[] = [];
  lines.push(`Node check: ${report.node}`);
  lines.push('');

  const nameWidth = Math.max('CHECK'.length, ...report.checks.map((c) => c.name.length));
  const timeStrings = report.checks.map((c) => `${c.durationMs}ms`);
  const timeWidth = Math.max('TIME'.length, ...timeStrings.map((t) => t.length));

  const header = `${'STATUS'.padEnd(6)}  ${'CHECK'.padEnd(nameWidth)}  ${'TIME'.padStart(timeWidth)}  SUMMARY`;
  const divider = `${'-'.repeat(6)}  ${'-'.repeat(nameWidth)}  ${'-'.repeat(timeWidth)}  ${'-'.repeat(7)}`;

  lines.push(header);
  lines.push(divider);

  for (let i = 0; i < report.checks.length; i += 1) {
    const check = report.checks[i]!;
    const statusLabel = STATUS_LABELS[check.status].padEnd(6);
    const nameCol = check.name.padEnd(nameWidth);
    const timeCol = `${check.durationMs}ms`.padStart(timeWidth);
    lines.push(`${statusLabel}  ${nameCol}  ${timeCol}  ${check.summary}`);

    if (check.details && check.details.length > 0) {
      for (const detail of check.details) {
        lines.push(`        ${detail}`);
      }
    }
  }

  let passCount = 0;
  let warnCount = 0;
  let failCount = 0;
  let infoCount = 0;
  for (const check of report.checks) {
    if (check.status === 'pass') passCount += 1;
    else if (check.status === 'warn') warnCount += 1;
    else if (check.status === 'fail') failCount += 1;
    else infoCount += 1;
  }

  lines.push('');
  lines.push(
    `Overall: ${report.overallStatus.toUpperCase()} (${passCount} pass, ${warnCount} warn, ${failCount} fail, ${infoCount} info) in ${report.durationMs}ms`,
  );

  return `${lines.join('\n')}\n`;
}

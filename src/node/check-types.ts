export type CheckStatus = 'pass' | 'warn' | 'fail' | 'info';

export type OverallCheckStatus = 'pass' | 'warn' | 'fail';

export interface CheckResult {
  id: string;
  name: string;
  status: CheckStatus;
  summary: string;
  details?: string[];
  durationMs: number;
}

export interface NodeCheckReport {
  node: string;
  overallStatus: OverallCheckStatus;
  checkedAt: string;
  durationMs: number;
  checks: CheckResult[];
}

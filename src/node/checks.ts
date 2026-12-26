import { performance } from 'node:perf_hooks';

import type { HcRunner } from '../hc/runner.js';
import type { CheckResult, NodeCheckReport, OverallCheckStatus } from './check-types.js';
import { CHECK_REASON_CODES } from './reason-codes.js';
import { checkBinariesLaunchers } from './checks/binaries.js';
import { checkHcInternal } from './checks/hc-internal.js';
import { checkLeastPrivilege } from './checks/least-privilege.js';
import { checkOperatorAuth } from './checks/operator-auth.js';
import { checkSandboxSysctl } from './checks/sandbox-sysctl.js';
import { checkShellNetwork } from './checks/shell-network.js';
import { checkTelemetryCollector } from './checks/telemetry.js';
import { checkTransport } from './checks/transport.js';
import { buildResult } from './checks/utils.js';

export interface RunNodeChecksOptions {
  /** Threshold in ms above which `hc` RTT emits a latency warning (default: 2000). */
  latencyWarnMs?: number;
  /** Minimum recommended Node.js major version (default: 26). */
  minNodeMajor?: number;
  /** Override clock for deterministic tests. */
  now?: () => Date;
  /** Optional abort signal propagated to all underlying `hc` calls. */
  signal?: AbortSignal;
}

const DEFAULT_LATENCY_WARN_MS = 2_000;
const DEFAULT_MIN_NODE_MAJOR = 26;

export function computeOverallStatus(checks: readonly CheckResult[]): OverallCheckStatus {
  if (checks.some((c) => c.status === 'fail')) {
    return 'fail';
  }
  if (checks.some((c) => c.status === 'warn')) {
    return 'warn';
  }
  return 'pass';
}

export async function runNodeChecks(
  node: string,
  hc: HcRunner,
  options: RunNodeChecksOptions = {},
): Promise<NodeCheckReport> {
  const latencyWarnMs = options.latencyWarnMs ?? DEFAULT_LATENCY_WARN_MS;
  const minNodeMajor = options.minNodeMajor ?? DEFAULT_MIN_NODE_MAJOR;
  const now = options.now ?? (() => new Date());
  const signal = options.signal;

  const startedAt = performance.now();
  const checkedAt = now().toISOString();

  const { result: transport, resolvedNode } = await checkTransport(node, hc, signal);

  if (transport.status === 'fail') {
    const skippedOpts = { reasonCode: CHECK_REASON_CODES.SKIPPED_TRANSPORT_UNAVAILABLE };
    const skipped: CheckResult[] = [
      buildResult(
        'hc-internal',
        'Internal hc reachability',
        'info',
        'Skipped: node transport is not connected',
        0,
        skippedOpts,
      ),
      buildResult(
        'sandbox-sysctl',
        'Sandbox userns sysctl',
        'info',
        'Skipped: node transport is not connected',
        0,
        skippedOpts,
      ),
      buildResult(
        'least-privilege',
        'Least-privilege agent user',
        'info',
        'Skipped: node transport is not connected',
        0,
        skippedOpts,
      ),
      buildResult(
        'binaries-launchers',
        'Binaries & interactive launchers',
        'info',
        'Skipped: node transport is not connected',
        0,
        skippedOpts,
      ),
      buildResult(
        'shell-network',
        'Shell, network, latency & versions',
        'info',
        'Skipped: node transport is not connected',
        0,
        skippedOpts,
      ),
      buildResult(
        'operator-auth',
        'Operator auth readiness',
        'info',
        'Skipped: node transport is not connected',
        0,
        skippedOpts,
      ),
      buildResult(
        'telemetry-collector',
        'Agent telemetry collector',
        'info',
        'Skipped: node transport is not connected',
        0,
        skippedOpts,
      ),
    ];

    const checks = [transport, ...skipped];
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    return {
      node,
      overallStatus: computeOverallStatus(checks),
      checkedAt,
      durationMs,
      checks,
    };
  }

  const [
    hcInternal,
    sandboxSysctl,
    leastPrivilege,
    binariesLaunchers,
    shellNetwork,
    operatorAuth,
    telemetryCollector,
  ] = await Promise.all([
    checkHcInternal(resolvedNode, hc, signal),
    checkSandboxSysctl(resolvedNode, hc, signal),
    checkLeastPrivilege(resolvedNode, hc, signal),
    checkBinariesLaunchers(resolvedNode, hc, signal),
    checkShellNetwork(resolvedNode, hc, latencyWarnMs, minNodeMajor, signal),
    checkOperatorAuth(resolvedNode, hc, signal),
    checkTelemetryCollector(resolvedNode, hc, signal),
  ]);

  const checks: CheckResult[] = [
    transport,
    hcInternal,
    sandboxSysctl,
    leastPrivilege,
    binariesLaunchers,
    shellNetwork,
    operatorAuth,
    telemetryCollector,
  ];

  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  return {
    node,
    overallStatus: computeOverallStatus(checks),
    checkedAt,
    durationMs,
    checks,
  };
}

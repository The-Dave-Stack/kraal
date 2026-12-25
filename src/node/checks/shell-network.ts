import { performance } from 'node:perf_hooks';

import type { HcRunner } from '../../hc/runner.js';
import type { CheckReasonCode, CheckResult } from '../check-types.js';
import { CHECK_REASON_CODES } from '../reason-codes.js';
import { SHELL_NETWORK_SCRIPT } from './probes.js';
import {
  buildResult,
  describeExecFailure,
  hasExecFailed,
  isTimeoutExitCode,
  normalizeHomePath,
  parseKeyValues,
  parseNodeMajor,
} from './utils.js';

export async function checkShellNetwork(
  node: string,
  hc: HcRunner,
  latencyWarnMs: number,
  minNodeMajor: number,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const id = 'shell-network';
  const name = 'Shell, network, latency & versions';
  const startedAt = performance.now();

  const rttRes = await hc.execOnNode(node, ['true'], {
    timeoutMs: 8_000,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (hasExecFailed(rttRes)) {
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    const fail = describeExecFailure(rttRes);
    return buildResult(id, name, 'fail', `hc latency probe failed: ${fail.summary}`, durationMs, {
      details: fail.details,
      reasonCode: fail.reasonCode,
    });
  }

  const rttMs = rttRes.durationMs;

  const res = await hc.execOnNode(node, ['sh', '-c', SHELL_NETWORK_SCRIPT], {
    timeoutMs: 12_000,
    ...(signal !== undefined ? { signal } : {}),
  });
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(id, name, 'fail', fail.summary, durationMs, {
      details: fail.details,
      reasonCode: fail.reasonCode,
    });
  }

  const kv = parseKeyValues(res.stdout);
  const homeDir = kv.get('HOME_DIR');
  const rawShellBin = kv.get('SHELL_BIN')?.trim();
  const shellBin = rawShellBin ? normalizeHomePath(rawShellBin, homeDir) : '/bin/sh';
  const shellInteractive = kv.get('SHELL_INTERACTIVE') === 'ok';
  const shellRc = kv.get('SHELL_RC') ?? '1';
  const dns = kv.get('DNS') ?? 'fail';
  const https = kv.get('HTTPS') ?? 'fail';
  const nodeVersion = kv.get('NODE_VERSION') || 'missing';
  const pnpmVersion = kv.get('PNPM_VERSION') || 'missing';
  const hcVersion = kv.get('HC_VERSION') || 'missing';
  const nodeMajor = parseNodeMajor(nodeVersion);

  const failures: string[] = [];
  const warnings: string[] = [];
  let failReasonCode: CheckReasonCode | undefined;
  let warnReasonCode: CheckReasonCode | undefined;

  if (isTimeoutExitCode(shellRc)) {
    failures.push(`Interactive shell (${shellBin}) timed out (possible blocking prompt)`);
    failReasonCode ??= CHECK_REASON_CODES.SHELL_TIMEOUT;
  } else if (!shellInteractive || shellRc !== '0') {
    warnings.push(`Interactive shell (${shellBin}) exited with status ${shellRc}`);
    warnReasonCode ??= CHECK_REASON_CODES.SHELL_EXIT_NONZERO;
  }

  if (dns !== 'ok') {
    failures.push('DNS resolution failed for github.com');
    failReasonCode ??= CHECK_REASON_CODES.DNS_FAILED;
  }
  if (https === 'fail') {
    failures.push('Outbound HTTPS egress check to https://github.com failed');
    failReasonCode ??= CHECK_REASON_CODES.HTTPS_FAILED;
  } else if (https === 'curl_missing') {
    warnings.push('curl is not installed; skipped outbound HTTPS egress probe');
    warnReasonCode ??= CHECK_REASON_CODES.CURL_MISSING;
  }

  if (rttMs > latencyWarnMs) {
    warnings.push(`High hc latency: ${rttMs}ms (threshold: ${latencyWarnMs}ms)`);
    warnReasonCode ??= CHECK_REASON_CODES.HIGH_LATENCY;
  }

  if (nodeMajor === null) {
    warnings.push(
      `Node.js version could not be detected (got "${nodeVersion}"; recommended >= v${minNodeMajor})`,
    );
    warnReasonCode ??= CHECK_REASON_CODES.NODE_VERSION_UNDETECTED;
  } else if (nodeMajor < minNodeMajor) {
    warnings.push(`Node.js ${nodeVersion} is below recommended v${minNodeMajor}`);
    warnReasonCode ??= CHECK_REASON_CODES.NODE_VERSION_BELOW_MIN;
  }

  const versionLine = `Versions: node=${nodeVersion}, pnpm=${pnpmVersion}, hc=${hcVersion} (rtt=${rttMs}ms)`;
  const value = {
    rttMs,
    shell: shellBin,
    shellRc,
    dns,
    https,
    nodeVersion,
    nodeMajor,
    pnpmVersion,
    hcVersion,
  };

  if (failures.length > 0) {
    return buildResult(id, name, 'fail', failures.join('; '), durationMs, {
      details: [...failures, ...warnings, versionLine],
      reasonCode: failReasonCode ?? CHECK_REASON_CODES.PROBE_FAILED,
      value,
    });
  }

  if (warnings.length > 0) {
    return buildResult(id, name, 'warn', warnings.join('; '), durationMs, {
      details: [...warnings, versionLine],
      ...(warnReasonCode !== undefined ? { reasonCode: warnReasonCode } : {}),
      value,
    });
  }

  return buildResult(
    id,
    name,
    'pass',
    `Shell clean, DNS/HTTPS ok, latency ${rttMs}ms`,
    durationMs,
    {
      details: [versionLine],
      reasonCode: CHECK_REASON_CODES.OK,
      value,
    },
  );
}

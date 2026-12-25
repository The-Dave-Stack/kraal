import { performance } from 'node:perf_hooks';

import type { HcRunner } from '../../hc/runner.js';
import type { CheckResult } from '../check-types.js';
import { CHECK_REASON_CODES } from '../reason-codes.js';
import { SANDBOX_SYSCTL_SCRIPT } from './probes.js';
import { buildResult, describeExecFailure, hasExecFailed, parseKeyValues } from './utils.js';

export async function checkSandboxSysctl(
  node: string,
  hc: HcRunner,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const id = 'sandbox-sysctl';
  const name = 'Sandbox userns sysctl';
  const startedAt = performance.now();

  const res = await hc.execOnNode(
    node,
    ['sh', '-c', SANDBOX_SYSCTL_SCRIPT],
    signal !== undefined ? { signal } : undefined,
  );
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(id, name, 'fail', fail.summary, durationMs, {
      details: fail.details,
      reasonCode: fail.reasonCode,
    });
  }

  const kv = parseKeyValues(res.stdout);
  const state = kv.get('STATE') ?? 'unknown';
  const value = kv.get('VALUE') ?? null;

  if (state === 'absent') {
    return buildResult(
      id,
      name,
      'info',
      'AppArmor userns sysctl not present on this host profile',
      durationMs,
      {
        details: [
          'Expected on native Linux hosts without AppArmor unprivileged userns restriction.',
        ],
        reasonCode: CHECK_REASON_CODES.SYSCTL_ABSENT,
        value: { state, value },
      },
    );
  }

  if (state === 'present' && value === '1') {
    return buildResult(
      id,
      name,
      'pass',
      'kernel.apparmor_restrict_unprivileged_userns = 1',
      durationMs,
      {
        reasonCode: CHECK_REASON_CODES.SYSCTL_RESTRICTED,
        value: { state, value },
      },
    );
  }

  return buildResult(
    id,
    name,
    'fail',
    `kernel.apparmor_restrict_unprivileged_userns = ${value ?? 'unknown'} (expected 1)`,
    durationMs,
    {
      details: [
        'When set to 0, the agy userns sandbox blocks access to the local hc socket inside the VM.',
        'Persist kernel.apparmor_restrict_unprivileged_userns = 1 in /etc/sysctl.d/.',
      ],
      reasonCode: CHECK_REASON_CODES.SYSCTL_UNRESTRICTED,
      value: { state, value },
    },
  );
}

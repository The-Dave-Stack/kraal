import { performance } from 'node:perf_hooks';

import type { HcRunner } from '../../hc/runner.js';
import type { CheckResult } from '../check-types.js';
import { CHECK_REASON_CODES } from '../reason-codes.js';
import { LEAST_PRIVILEGE_SCRIPT, PRIVILEGED_GROUPS, VALID_SUDO_STATES } from './probes.js';
import { buildResult, describeExecFailure, hasExecFailed, parseKeyValues } from './utils.js';

export async function checkLeastPrivilege(
  node: string,
  hc: HcRunner,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const id = 'least-privilege';
  const name = 'Least-privilege agent user';
  const startedAt = performance.now();

  const res = await hc.execOnNode(
    node,
    ['sh', '-c', LEAST_PRIVILEGE_SCRIPT],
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
  const uidRaw = kv.get('UID')?.trim() ?? '';
  const sudoState = kv.get('SUDO')?.trim() ?? '';
  const groupsRaw = kv.get('GROUPS')?.trim() ?? '';
  const groups = groupsRaw.split(/\s+/).filter((g) => g.length > 0);

  const probeProblems: string[] = [];
  if (!/^\d+$/.test(uidRaw)) {
    probeProblems.push(`Missing or invalid UID (${uidRaw || 'empty'}).`);
  }
  if (!VALID_SUDO_STATES.has(sudoState)) {
    probeProblems.push(`Missing or unknown SUDO state (${sudoState || 'empty'}).`);
  }
  if (groups.length === 0) {
    probeProblems.push('Missing or empty GROUPS output.');
  }

  if (probeProblems.length > 0) {
    return buildResult(
      id,
      name,
      'fail',
      'Incomplete privilege probe output (failing closed)',
      durationMs,
      {
        details: probeProblems,
        reasonCode: CHECK_REASON_CODES.PRIVILEGE_PROBE_INCOMPLETE,
        value: {
          uid: uidRaw || null,
          sudo: sudoState || null,
          groups,
        },
      },
    );
  }

  const uid = Number(uidRaw);
  const foundPrivileged = PRIVILEGED_GROUPS.filter((g) => groups.includes(g));

  const issues: string[] = [];
  if (uid === 0) {
    issues.push('Agent user is root (UID 0).');
  }
  if (sudoState === 'allowed') {
    issues.push('Passwordless sudo (sudo -n true) succeeded.');
  }
  if (foundPrivileged.length > 0) {
    issues.push(`User belongs to privileged group(s): ${foundPrivileged.join(', ')}.`);
  }

  const value = {
    uid,
    sudo: sudoState,
    privilegedGroups: [...foundPrivileged],
  };

  if (issues.length > 0) {
    return buildResult(id, name, 'fail', 'Agent user has elevated privileges', durationMs, {
      details: issues,
      reasonCode: CHECK_REASON_CODES.PRIVILEGED_USER,
      value,
    });
  }

  const sudoNote = sudoState === 'absent' ? 'sudo absent' : 'sudo -n denied';
  return buildResult(
    id,
    name,
    'pass',
    `Unprivileged user (UID ${uidRaw}; ${sudoNote}; no privileged groups)`,
    durationMs,
    {
      reasonCode: CHECK_REASON_CODES.OK,
      value,
    },
  );
}

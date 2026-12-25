import { performance } from 'node:perf_hooks';

import { parseMachineList } from '../../hc/protocol.js';
import type { HcRunner } from '../../hc/runner.js';
import type { CheckResult } from '../check-types.js';
import { CHECK_REASON_CODES } from '../reason-codes.js';
import { buildResult, describeExecFailure, hasExecFailed } from './utils.js';

export interface TransportCheckOutcome {
  result: CheckResult;
  resolvedNode: string;
}

export async function checkTransport(
  node: string,
  hc: HcRunner,
  signal?: AbortSignal,
): Promise<TransportCheckOutcome> {
  const id = 'transport';
  const name = 'Transport & persistence';
  const startedAt = performance.now();

  const res = await hc.machineLs(signal !== undefined ? { signal } : undefined);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return {
      resolvedNode: node,
      result: buildResult(id, name, 'fail', `hc machine ls failed: ${fail.summary}`, durationMs, {
        details: fail.details,
        reasonCode: fail.reasonCode,
      }),
    };
  }

  const parsed = parseMachineList(res.stdout);
  if (!parsed.ok) {
    return {
      resolvedNode: node,
      result: buildResult(
        id,
        name,
        'fail',
        'Failed to parse hc machine ls JSON output',
        durationMs,
        {
          details: [parsed.error],
          reasonCode: CHECK_REASON_CODES.PARSE_ERROR,
        },
      ),
    };
  }

  const machine =
    parsed.machines.find((m) => m.name === node) ?? parsed.machines.find((m) => m.host === node);

  if (!machine) {
    return {
      resolvedNode: node,
      result: buildResult(
        id,
        name,
        'fail',
        `Node "${node}" not found in hc machine ls`,
        durationMs,
        {
          reasonCode: CHECK_REASON_CODES.NODE_NOT_FOUND,
        },
      ),
    };
  }

  const resolvedNode = machine.name || node;

  if (machine.state !== 'connected') {
    return {
      resolvedNode,
      result: buildResult(
        id,
        name,
        'fail',
        `Node "${node}" is not connected (state: ${machine.state ?? 'unknown'})`,
        durationMs,
        {
          reasonCode: CHECK_REASON_CODES.NODE_DISCONNECTED,
          value: {
            resolvedNode,
            state: machine.state ?? 'unknown',
          },
        },
      ),
    };
  }

  const value = {
    resolvedNode,
    state: machine.state,
    keepsRunningAfterLogout: machine.keeps_running_after_logout === true,
    ...(machine.version ? { version: machine.version } : {}),
  };

  if (machine.keeps_running_after_logout !== true) {
    return {
      resolvedNode,
      result: buildResult(
        id,
        name,
        'warn',
        'Connected, but keeps_running_after_logout is false (linger not enabled)',
        durationMs,
        {
          details: [
            'Enable systemd user lingering (loginctl enable-linger <user>) before starting hc.',
          ],
          reasonCode: CHECK_REASON_CODES.LINGER_DISABLED,
          value,
        },
      ),
    };
  }

  const details: string[] = [];
  if (machine.version) {
    details.push(`remote hc version: ${machine.version}`);
  }
  return {
    resolvedNode,
    result: buildResult(
      id,
      name,
      'pass',
      'Connected with keeps_running_after_logout enabled',
      durationMs,
      {
        details,
        reasonCode: CHECK_REASON_CODES.OK,
        value,
      },
    ),
  };
}

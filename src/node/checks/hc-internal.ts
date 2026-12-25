import { performance } from 'node:perf_hooks';

import type { HcRunner } from '../../hc/runner.js';
import type { CheckResult } from '../check-types.js';
import { CHECK_REASON_CODES } from '../reason-codes.js';
import { HC_INTERNAL_SCRIPT } from './probes.js';
import {
  buildResult,
  describeExecFailure,
  hasExecFailed,
  parseKeyValues,
  sanitizeInteractiveCommandLocation,
} from './utils.js';

export async function checkHcInternal(
  node: string,
  hc: HcRunner,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const id = 'hc-internal';
  const name = 'Internal hc reachability';
  const startedAt = performance.now();

  const res = await hc.execOnNode(
    node,
    ['sh', '-c', HC_INTERNAL_SCRIPT],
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
  const uid = kv.get('UID') ?? 'unknown';
  const homeDir = kv.get('HOME_DIR');
  const hcLs = kv.get('HC_LS') ?? 'fail';
  const runUserSock = kv.get('RUN_USER_SOCK') === 'yes';
  const fallbackSock = kv.get('FALLBACK_SOCK') === 'yes';

  if (hcLs === 'missing') {
    const interactivePathRaw = kv.get('HC_INTERACTIVE_PATH')?.trim() ?? '';
    if (interactivePathRaw.length > 0) {
      const normalizedPath = sanitizeInteractiveCommandLocation(interactivePathRaw, homeDir);
      const interactiveLs = kv.get('HC_INTERACTIVE_LS') ?? 'unknown';
      const details = [
        `Found hc at ${normalizedPath} in interactive shell PATH, but it is missing from non-interactive hc exec PATH.`,
        'Add its directory to the non-interactive PATH (e.g. ~/.profile, /etc/environment, or symlink into /usr/local/bin).',
      ];
      if (interactiveLs === 'fail') {
        details.push(`Interactive hc ls also reported failure (uid ${uid}).`);
      }
      return buildResult(
        id,
        name,
        'warn',
        `hc found only in interactive shell PATH (${normalizedPath}); missing from non-interactive hc exec PATH`,
        durationMs,
        {
          details,
          reasonCode: CHECK_REASON_CODES.HC_INTERACTIVE_PATH_ONLY,
          value: {
            uid,
            hcLs,
            interactivePath: normalizedPath,
            interactiveLs,
            runUserSock,
            fallbackSock,
          },
        },
      );
    }

    return buildResult(id, name, 'fail', 'hc binary not found in remote PATH', durationMs, {
      reasonCode: CHECK_REASON_CODES.HC_MISSING,
      value: { uid, hcLs, runUserSock, fallbackSock },
    });
  }

  if (hcLs !== 'ok') {
    return buildResult(id, name, 'fail', `Internal hc ls failed (uid ${uid})`, durationMs, {
      details: [`Expected runtime socket under /run/user/${uid}.`],
      reasonCode: CHECK_REASON_CODES.HC_LS_FAILED,
      value: { uid, hcLs, runUserSock, fallbackSock },
    });
  }

  if (!runUserSock && fallbackSock) {
    return buildResult(
      id,
      name,
      'warn',
      `hc ls succeeded via fallback ~/.local/state socket instead of /run/user/${uid}`,
      durationMs,
      {
        details: [
          'hc likely started before systemd linger was enabled.',
          `Run "hc server stop" on the node so hc rebinds under /run/user/${uid}.`,
        ],
        reasonCode: CHECK_REASON_CODES.HC_FALLBACK_SOCKET,
        value: { uid, hcLs, runUserSock, fallbackSock },
      },
    );
  }

  if (runUserSock) {
    return buildResult(
      id,
      name,
      'pass',
      `hc ls succeeded with runtime socket under /run/user/${uid}`,
      durationMs,
      {
        reasonCode: CHECK_REASON_CODES.OK,
        value: { uid, hcLs, runUserSock, fallbackSock },
      },
    );
  }

  return buildResult(id, name, 'pass', `hc ls succeeded (uid ${uid})`, durationMs, {
    reasonCode: CHECK_REASON_CODES.OK,
    value: { uid, hcLs, runUserSock, fallbackSock },
  });
}

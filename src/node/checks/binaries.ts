import { performance } from 'node:perf_hooks';

import type { HcRunner } from '../../hc/runner.js';
import type { CheckReasonCode, CheckResult } from '../check-types.js';
import { CHECK_REASON_CODES } from '../reason-codes.js';
import {
  BINARIES_LAUNCHERS_SCRIPT,
  HARNESS_BINARIES,
  LAUNCHER_NAMES,
  OPTIONAL_BINARIES,
  REQUIRED_BINARIES,
} from './probes.js';
import {
  buildResult,
  describeExecFailure,
  hasExecFailed,
  isTimeoutExitCode,
  normalizeHomePath,
  parseKeyValues,
  sanitizeInteractiveCommandLocation,
} from './utils.js';

export async function checkBinariesLaunchers(
  node: string,
  hc: HcRunner,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const id = 'binaries-launchers';
  const name = 'Binaries & interactive launchers';
  const startedAt = performance.now();

  const res = await hc.execOnNode(node, ['sh', '-c', BINARIES_LAUNCHERS_SCRIPT], {
    timeoutMs: 8_000,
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

  const interactiveOnlyRequired: Record<string, string> = {};
  const missingRequired: string[] = [];
  for (const bin of REQUIRED_BINARIES) {
    if (kv.get(`BIN_${bin}`) === 'ok') continue;
    const interactivePath = kv.get(`IBIN_${bin}`)?.trim() ?? '';
    if (interactivePath.length > 0) {
      interactiveOnlyRequired[bin] = sanitizeInteractiveCommandLocation(interactivePath, homeDir);
    } else {
      missingRequired.push(bin);
    }
  }

  const interactiveOnlyOptional: Record<string, string> = {};
  const missingOptional: string[] = [];
  for (const bin of OPTIONAL_BINARIES) {
    if (kv.get(`BIN_${bin}`) === 'ok') continue;
    const interactivePath = kv.get(`IBIN_${bin}`)?.trim() ?? '';
    if (interactivePath.length > 0) {
      interactiveOnlyOptional[bin] = sanitizeInteractiveCommandLocation(interactivePath, homeDir);
    } else {
      missingOptional.push(bin);
    }
  }

  const detectedHarnesses = HARNESS_BINARIES.filter(
    (bin) => kv.get(`BIN_${bin}`) === 'ok' || (kv.get(`IBIN_${bin}`)?.trim().length ?? 0) > 0,
  );
  const missingLaunchers = LAUNCHER_NAMES.filter((fn) => kv.get(`LAUNCHER_${fn}`) !== 'ok');
  const rawShellBin = kv.get('SHELL_BIN')?.trim();
  const shellBin = rawShellBin ? normalizeHomePath(rawShellBin, homeDir) : '/bin/sh';
  const launcherProbeRc = kv.get('LAUNCHER_PROBE_RC');
  const launcherProbeTimedOut = isTimeoutExitCode(launcherProbeRc);

  const interactiveOnlyAll: Record<string, string> = {
    ...interactiveOnlyRequired,
    ...interactiveOnlyOptional,
  };
  const interactiveOnlyEntries = Object.entries(interactiveOnlyAll);

  const value = {
    shell: shellBin,
    missingRequired,
    missingOptional,
    interactiveOnly: interactiveOnlyAll,
    harnesses: [...detectedHarnesses],
    missingLaunchers: [...missingLaunchers],
    launcherProbeTimedOut,
  };

  const details: string[] = [];
  if (detectedHarnesses.length > 0) {
    details.push(`Detected harnesses: ${detectedHarnesses.join(', ')}`);
  } else {
    details.push('Detected harnesses: none');
  }
  details.push(`Login shell: ${shellBin}`);

  if (missingRequired.length > 0) {
    details.unshift(`Missing required binaries: ${missingRequired.join(', ')}`);
    if (interactiveOnlyEntries.length > 0) {
      const formatted = interactiveOnlyEntries.map(([b, p]) => `${b} (${p})`).join(', ');
      details.push(`Found only in interactive shell PATH: ${formatted}`);
    }
    return buildResult(
      id,
      name,
      'fail',
      `Missing required binaries: ${missingRequired.join(', ')}`,
      durationMs,
      {
        details,
        reasonCode: CHECK_REASON_CODES.REQUIRED_BINARY_MISSING,
        value,
      },
    );
  }

  const warnings: string[] = [];
  let reasonCode: CheckReasonCode = CHECK_REASON_CODES.OK;

  if (interactiveOnlyEntries.length > 0) {
    const formatted = interactiveOnlyEntries.map(([b, p]) => `${b} (${p})`).join(', ');
    warnings.push(
      `Binaries found only in interactive shell PATH (missing from non-interactive hc exec PATH): ${formatted}`,
    );
    reasonCode = CHECK_REASON_CODES.BINARY_INTERACTIVE_PATH_ONLY;
  }

  if (missingOptional.length > 0) {
    warnings.push(`Missing optional binaries: ${missingOptional.join(', ')}`);
    if (reasonCode === CHECK_REASON_CODES.OK) {
      reasonCode = CHECK_REASON_CODES.OPTIONAL_BINARY_MISSING;
    }
  }

  if (launcherProbeTimedOut) {
    warnings.push(`Interactive shell (${shellBin}) timed out while probing launchers`);
    if (reasonCode === CHECK_REASON_CODES.OK) {
      reasonCode = CHECK_REASON_CODES.SHELL_TIMEOUT;
    }
  } else if (missingLaunchers.length > 0) {
    warnings.push(`Missing shell launchers in ${shellBin}: ${missingLaunchers.join(', ')}`);
    if (reasonCode === CHECK_REASON_CODES.OK) {
      reasonCode = CHECK_REASON_CODES.LAUNCHER_MISSING;
    }
  }

  if (warnings.length > 0) {
    return buildResult(id, name, 'warn', warnings.join('; '), durationMs, {
      details: [...warnings, ...details],
      reasonCode,
      value,
    });
  }

  return buildResult(
    id,
    name,
    'pass',
    `All binaries and launchers present (${shellBin})`,
    durationMs,
    {
      details,
      reasonCode: CHECK_REASON_CODES.OK,
      value,
    },
  );
}

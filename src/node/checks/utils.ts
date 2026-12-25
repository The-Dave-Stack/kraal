import { detectHcError } from '../../hc/protocol.js';
import type { HcExecResult } from '../../hc/runner.js';
import type { CheckReasonCode, CheckResult, CheckValue } from '../check-types.js';
import { CHECK_REASON_CODES } from '../reason-codes.js';
import { sanitizeToken } from '../sanitize.js';

export interface BuildResultOptions {
  details?: string[];
  reasonCode?: CheckReasonCode;
  value?: CheckValue;
}

export function buildResult(
  id: string,
  name: string,
  status: CheckResult['status'],
  summary: string,
  durationMs: number,
  options: BuildResultOptions = {},
): CheckResult {
  const result: CheckResult = { id, name, status, summary, durationMs };
  if (options.details && options.details.length > 0) {
    result.details = options.details;
  }
  if (options.reasonCode !== undefined) {
    result.reasonCode = options.reasonCode;
  }
  if (options.value !== undefined) {
    result.value = options.value;
  }
  return result;
}

export function describeExecFailure(res: HcExecResult): {
  summary: string;
  details: string[];
  reasonCode: CheckReasonCode;
} {
  const hcErr = detectHcError(res);
  if (hcErr) {
    const safeKind = sanitizeToken(hcErr.kind) ?? 'unknown_error';
    return {
      summary: `hc exec error (${safeKind})`,
      details: [],
      reasonCode: CHECK_REASON_CODES.HC_EXEC_ERROR,
    };
  }
  if (res.timedOut) {
    return {
      summary: `Remote probe timed out after ${res.durationMs}ms`,
      details: [],
      reasonCode: CHECK_REASON_CODES.PROBE_TIMEOUT,
    };
  }
  if (res.aborted) {
    return {
      summary: 'Remote probe was aborted',
      details: [],
      reasonCode: CHECK_REASON_CODES.PROBE_TIMEOUT,
    };
  }
  return {
    summary: `Remote probe exited with code ${res.exitCode}`,
    details: [],
    reasonCode: CHECK_REASON_CODES.PROBE_FAILED,
  };
}

export function hasExecFailed(res: HcExecResult): boolean {
  return (
    res.exitCode !== 0 ||
    Boolean(res.timedOut) ||
    Boolean(res.aborted) ||
    detectHcError(res) !== null
  );
}

export function redactSecrets(text: string): string {
  return text
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/g, '[REDACTED_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, '[REDACTED_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]+\b/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\bssh(?:\s+(?:-[A-Za-z0-9]+(?:\s+\S+)?|[^\s@]+@[^\s]+))+/g, '[REDACTED_SSH]')
    .replace(/(?:~|\/[^\s'",;)}\]]*)\/\.ssh\/[^\s'",;)}\]]+/g, '[REDACTED_KEY_PATH]')
    .replace(/\/(?:home|Users)\/[^/\s'",;)}\]]+(?=\/|\b)/g, '~')
    .replace(
      /\b[A-Za-z0-9._-]+@(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d+)?\b/g,
      '[REDACTED_HOST]',
    )
    .replace(
      /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::\d{1,5})?\b/g,
      '[REDACTED_IP]',
    )
    .replace(
      /(?:\[(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}\](?::\d{1,5})?|(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)?|:(?::[0-9a-fA-F]{1,4}){1,7})(?:%[A-Za-z0-9._-]+)?/g,
      '[REDACTED_IP]',
    );
}

/**
 * Normalizes absolute user home paths to `~` so `/home/<user>/...` or `/Users/<user>/...`
 * is never leaked in check summaries, details, or structured values.
 */
export function normalizeHomePath(rawPath: string, homeDir?: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return trimmed;

  const cleanHome = homeDir?.trim().replace(/\/+$/, '');
  if (cleanHome && cleanHome.length > 1) {
    if (trimmed === cleanHome) {
      return '~';
    }
    if (trimmed.startsWith(`${cleanHome}/`)) {
      return `~${trimmed.slice(cleanHome.length)}`;
    }
  }

  return trimmed.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~');
}

/**
 * Sanitizes an interactive-shell command location (`IBIN_*`, `HC_INTERACTIVE_PATH`).
 * Any non-path value (e.g. a shell alias definition or bare function name) is replaced
 * with `'alias or function'` so raw alias text can never leak SSH args, IPs, or key paths.
 * Absolute paths have `/home/<user>` normalized to `~` and any embedded secrets redacted.
 */
export function sanitizeInteractiveCommandLocation(raw: string, homeDir?: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) {
    return 'alias or function';
  }
  return redactSecrets(normalizeHomePath(trimmed, homeDir));
}

export function parseKeyValues(
  stdout: string,
  skipMarkerPairs: ReadonlyArray<readonly [string, string]> = [],
): Map<string, string> {
  const values = new Map<string, string>();
  let activeEndMarker: string | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();

    if (activeEndMarker !== null) {
      if (trimmed === activeEndMarker) {
        activeEndMarker = null;
      }
      continue;
    }

    const matchingPair = skipMarkerPairs.find(([start]) => trimmed === start);
    if (matchingPair) {
      activeEndMarker = matchingPair[1];
      continue;
    }

    const idx = rawLine.indexOf('=');
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const value = rawLine.slice(idx + 1).trim();
    if (key.length > 0) {
      values.set(key, value);
    }
  }
  return values;
}

export function extractBetweenMarkers(
  text: string,
  startMarker: string,
  endMarker: string,
): string {
  const startIdx = text.indexOf(startMarker);
  if (startIdx === -1) return '';
  const contentStart = startIdx + startMarker.length;
  const endIdx = text.indexOf(endMarker, contentStart);
  if (endIdx === -1) return text.slice(contentStart).trim();
  return text.slice(contentStart, endIdx).trim();
}

export function parseNodeMajor(versionStr: string | undefined): number | null {
  if (!versionStr) return null;
  const match = /^v?(\d+)\./.exec(versionStr.trim());
  if (!match?.[1]) return null;
  const major = Number.parseInt(match[1], 10);
  return Number.isNaN(major) ? null : major;
}

export function isTimeoutExitCode(rc: string | undefined): boolean {
  return rc === '124' || rc === '137';
}

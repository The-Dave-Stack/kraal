import type { HcExecResult } from './runner.js';

export interface HcMachine {
  id?: string;
  name?: string;
  host?: string;
  state?: string;
  keeps_running_after_logout?: boolean;
  logout_linger_user?: string;
  version?: string;
  target?: string;
  temporary?: boolean;
}

export interface ParseMachineListSuccess {
  ok: true;
  machines: HcMachine[];
}

export interface ParseMachineListFailure {
  ok: false;
  error: string;
}

export type ParseMachineListResult = ParseMachineListSuccess | ParseMachineListFailure;

export interface HcProtocolError {
  kind: string;
  message: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse `hc machine ls --json` output.
 * Live `hc` wraps the list in `{ "machines": [...] }`.
 */
export function parseMachineList(stdout: string): ParseMachineListResult {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Empty output from hc machine ls --json.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid JSON from hc machine ls --json: ${message}` };
  }

  if (!isRecord(parsed) || !Array.isArray(parsed['machines'])) {
    return {
      ok: false,
      error: 'Unexpected hc machine ls --json shape: expected an object with a "machines" array.',
    };
  }

  const machines: HcMachine[] = [];
  for (const item of parsed['machines']) {
    if (!isRecord(item)) {
      return {
        ok: false,
        error: 'Unexpected hc machine ls --json entry: expected each machine to be an object.',
      };
    }

    const machine: HcMachine = {};
    if (typeof item['id'] === 'string') machine.id = item['id'];
    if (typeof item['name'] === 'string') machine.name = item['name'];
    if (typeof item['host'] === 'string') machine.host = item['host'];
    if (typeof item['state'] === 'string') machine.state = item['state'];
    if (typeof item['keeps_running_after_logout'] === 'boolean') {
      machine.keeps_running_after_logout = item['keeps_running_after_logout'];
    }
    if (typeof item['logout_linger_user'] === 'string') {
      machine.logout_linger_user = item['logout_linger_user'];
    }
    if (typeof item['version'] === 'string') machine.version = item['version'];
    if (typeof item['target'] === 'string') machine.target = item['target'];
    if (typeof item['temporary'] === 'boolean') machine.temporary = item['temporary'];
    machines.push(machine);
  }

  return { ok: true, machines };
}

function tryParseErrorObject(text: string): HcProtocolError | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || !isRecord(parsed['error'])) {
    return null;
  }

  const errObj = parsed['error'];
  const kind = typeof errObj['kind'] === 'string' ? errObj['kind'] : 'unknown_error';
  const message =
    typeof errObj['message'] === 'string'
      ? errObj['message']
      : typeof errObj['detail'] === 'string'
        ? errObj['detail']
        : trimmed;

  return { kind, message };
}

/**
 * Detect structured `hc` JSON errors (e.g. `{"error":{"kind":"spawn_failed",...}}`)
 * that `hc exec` may emit even when exiting with code 0.
 */
export function detectHcError(result: HcExecResult): HcProtocolError | null {
  return tryParseErrorObject(result.stdout) ?? tryParseErrorObject(result.stderr);
}

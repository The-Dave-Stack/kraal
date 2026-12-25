import { describe, expect, it } from 'vitest';

import { detectHcError, parseMachineList } from '../src/hc/protocol.js';
import type { HcExecResult } from '../src/hc/runner.js';

function makeResult(overrides: Partial<HcExecResult> = {}): HcExecResult {
  return {
    stdout: '',
    stderr: '',
    exitCode: 0,
    durationMs: 10,
    ...overrides,
  };
}

describe('parseMachineList', () => {
  it('parses live hc { "machines": [...] } object shape', () => {
    const json = JSON.stringify({
      machines: [
        {
          id: 'm1',
          name: 'vm-node-1',
          host: 'vm-node-1.local',
          state: 'connected',
          keeps_running_after_logout: true,
          version: '0.1.23',
        },
      ],
    });

    const parsed = parseMachineList(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.machines).toHaveLength(1);
      expect(parsed.machines[0]).toEqual({
        id: 'm1',
        name: 'vm-node-1',
        host: 'vm-node-1.local',
        state: 'connected',
        keeps_running_after_logout: true,
        version: '0.1.23',
      });
    }
  });

  it('fails gracefully on top-level array instead of { machines } object', () => {
    const parsed = parseMachineList('[{"name":"node-1"}]');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain('"machines" array');
    }
  });

  it('fails gracefully on malformed JSON or empty stdout', () => {
    expect(parseMachineList('').ok).toBe(false);
    expect(parseMachineList('{not-json').ok).toBe(false);
  });
});

describe('detectHcError', () => {
  it('detects exit-0 spawn_failed JSON error on stdout', () => {
    const res = makeResult({
      exitCode: 0,
      stdout: '{"error":{"kind":"spawn_failed","message":"exec failed: no such file"}}\n',
    });

    const err = detectHcError(res);
    expect(err).toEqual({
      kind: 'spawn_failed',
      message: 'exec failed: no such file',
    });
  });

  it('detects structured JSON error on stderr', () => {
    const res = makeResult({
      exitCode: 0,
      stderr: '{"error":{"kind":"not_connected","detail":"machine offline"}}',
    });

    const err = detectHcError(res);
    expect(err).toEqual({
      kind: 'not_connected',
      message: 'machine offline',
    });
  });

  it('returns null for normal stdout and non-error JSON', () => {
    expect(detectHcError(makeResult({ stdout: 'UID=1001\nHC_LS=ok\n' }))).toBeNull();
    expect(detectHcError(makeResult({ stdout: '{"machines":[]}' }))).toBeNull();
  });
});

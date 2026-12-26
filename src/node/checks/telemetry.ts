import { performance } from 'node:perf_hooks';

import type { HcRunner } from '../../hc/runner.js';
import type { CheckResult } from '../check-types.js';
import { CHECK_REASON_CODES } from '../reason-codes.js';
import {
  buildResult,
  describeExecFailure,
  hasExecFailed,
  parseKeyValues,
  redactSecrets,
} from './utils.js';

export type HarnessTelemetryState =
  'configured' | 'script_missing' | 'not_configured' | 'invalid_settings' | 'absent';

const VALID_TELEMETRY_STATES = new Set<HarnessTelemetryState>([
  'configured',
  'script_missing',
  'not_configured',
  'invalid_settings',
  'absent',
]);

export const TELEMETRY_COLLECTOR_SCRIPT = [
  'check_harness() {',
  '  _name="$1"',
  '  _file="$2"',
  '  if [ ! -f "$_file" ]; then',
  '    printf "TELEMETRY_%s=absent\\n" "$_name"',
  '    return 0',
  '  fi',
  '  _cmd=""',
  '  if command -v jq >/dev/null 2>&1; then',
  '    if ! jq -e \'type == "object"\' "$_file" >/dev/null 2>&1; then',
  '      printf "TELEMETRY_%s=invalid_settings\\n" "$_name"',
  '      return 0',
  '    fi',
  '    _cmd=$(jq -r \'if (.statusLine | type) == "object" and .statusLine.enabled != false and (.statusLine.command | type) == "string" then .statusLine.command elif (.statusLine | type) == "string" then .statusLine else "" end\' "$_file" 2>/dev/null)',
  '  elif command -v node >/dev/null 2>&1; then',
  '    _cmd=$(node -e \'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(!d||typeof d!=="object"||Array.isArray(d))process.exit(2);const sl=d.statusLine;if(typeof sl==="string")process.stdout.write(sl);else if(sl&&typeof sl==="object"&&sl.enabled!==false&&typeof sl.command==="string")process.stdout.write(sl.command);\' "$_file" 2>/dev/null)',
  '    _rc=$?',
  '    if [ "$_rc" -ne 0 ]; then',
  '      printf "TELEMETRY_%s=invalid_settings\\n" "$_name"',
  '      return 0',
  '    fi',
  '  else',
  '    printf "TELEMETRY_%s=not_configured\\n" "$_name"',
  '    return 0',
  '  fi',
  '  case "$_cmd" in',
  '    *kraal-telemetry-statusline*)',
  '      _trimmed="${_cmd#"${_cmd%%[![:space:]]*}"}"',
  '      case "$_trimmed" in',
  '        \\"* )',
  '          _rest="${_trimmed#\\"}"',
  '          _exe="${_rest%%\\"*}"',
  '          ;;',
  "        \\'* )",
  '          _rest="${_trimmed#\\\'}"',
  '          _exe="${_rest%%\\\'*}"',
  '          ;;',
  '        * )',
  '          _exe="${_trimmed%%[[:space:]]*}"',
  '          ;;',
  '      esac',
  '      case "$_exe" in',
  '        "~/"*) _exe="$HOME/${_exe#~/}" ;;',
  '      esac',
  '      case "$_exe" in',
  '        */*)',
  '          if [ -x "$_exe" ]; then',
  '            printf "TELEMETRY_%s=configured\\n" "$_name"',
  '          else',
  '            printf "TELEMETRY_%s=script_missing\\n" "$_name"',
  '          fi',
  '          ;;',
  '        *)',
  '          if [ -n "$_exe" ] && command -v "$_exe" >/dev/null 2>&1; then',
  '            printf "TELEMETRY_%s=configured\\n" "$_name"',
  '          else',
  '            printf "TELEMETRY_%s=script_missing\\n" "$_name"',
  '          fi',
  '          ;;',
  '      esac',
  '      ;;',
  '    *)',
  '      printf "TELEMETRY_%s=not_configured\\n" "$_name"',
  '      ;;',
  '  esac',
  '}',
  'check_harness CLAUDE "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"',
  'check_harness AGY "${AGY_CONFIG_DIR:-$HOME/.gemini/antigravity-cli}/settings.json"',
].join('\n');

function parseHarnessTelemetryState(raw: string | undefined): HarnessTelemetryState {
  const normalized = raw?.trim().toLowerCase() as HarnessTelemetryState | undefined;
  if (normalized && VALID_TELEMETRY_STATES.has(normalized)) {
    return normalized;
  }
  return 'not_configured';
}

export async function checkTelemetryCollector(
  node: string,
  hc: HcRunner,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const id = 'telemetry-collector';
  const name = 'Agent telemetry collector';
  const startedAt = performance.now();

  const res = await hc.execOnNode(
    node,
    ['sh', '-c', TELEMETRY_COLLECTOR_SCRIPT],
    signal !== undefined ? { signal } : undefined,
  );
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(
      id,
      name,
      'warn',
      `Unable to inspect telemetry collector (${redactSecrets(fail.summary)})`,
      durationMs,
      {
        details: fail.details.map((line) => redactSecrets(line)),
        reasonCode: fail.reasonCode,
      },
    );
  }

  const kv = parseKeyValues(res.stdout);
  const harnesses: Record<'claude' | 'agy', HarnessTelemetryState> = {
    claude: parseHarnessTelemetryState(kv.get('TELEMETRY_CLAUDE')),
    agy: parseHarnessTelemetryState(kv.get('TELEMETRY_AGY')),
  };

  const entries = Object.entries(harnesses) as Array<['claude' | 'agy', HarnessTelemetryState]>;
  const configuredHarnesses = entries
    .filter(([, state]) => state === 'configured')
    .map(([harness]) => harness);
  const scriptMissingHarnesses = entries
    .filter(([, state]) => state === 'script_missing')
    .map(([harness]) => harness);
  const invalidSettingsHarnesses = entries
    .filter(([, state]) => state === 'invalid_settings')
    .map(([harness]) => harness);

  if (configuredHarnesses.length > 0) {
    const details = [`Active statusLine hooks: ${configuredHarnesses.join(', ')}`];
    if (scriptMissingHarnesses.length > 0) {
      details.push(
        `Collector script missing or not executable for: ${scriptMissingHarnesses.join(', ')}`,
      );
    }
    if (invalidSettingsHarnesses.length > 0) {
      details.push(`Malformed settings.json detected for: ${invalidSettingsHarnesses.join(', ')}`);
    }

    return buildResult(
      id,
      name,
      'pass',
      `Telemetry collector configured (${configuredHarnesses.join(', ')})`,
      durationMs,
      {
        details,
        reasonCode: CHECK_REASON_CODES.TELEMETRY_CONFIGURED,
        value: {
          configuredHarnesses,
          harnesses,
        },
      },
    );
  }

  let summary = 'Telemetry collector statusLine hook not configured';
  if (scriptMissingHarnesses.length > 0) {
    summary = `Telemetry statusLine points to missing or non-executable collector (${scriptMissingHarnesses.join(', ')})`;
  } else if (invalidSettingsHarnesses.length > 0) {
    summary = `Telemetry collector not configured (invalid settings.json for ${invalidSettingsHarnesses.join(', ')})`;
  }

  return buildResult(id, name, 'warn', summary, durationMs, {
    details: [
      'Run scripts/telemetry/install.sh on the node to configure harness statusLine hooks.',
    ],
    reasonCode: CHECK_REASON_CODES.TELEMETRY_NOT_CONFIGURED,
    value: {
      configuredHarnesses,
      harnesses,
    },
  });
}

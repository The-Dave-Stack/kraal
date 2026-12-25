import { performance } from 'node:perf_hooks';

import type { HcRunner } from '../../hc/runner.js';
import type { CheckReasonCode, CheckResult } from '../check-types.js';
import { CHECK_REASON_CODES } from '../reason-codes.js';
import { OPERATOR_AUTH_SCRIPT } from './probes.js';
import {
  buildResult,
  describeExecFailure,
  extractBetweenMarkers,
  hasExecFailed,
  parseKeyValues,
  redactSecrets,
} from './utils.js';

export type HarnessAuthState = 'authenticated' | 'unauthenticated' | 'unknown';

const VALID_HARNESS_AUTH_STATES = new Set<HarnessAuthState>([
  'authenticated',
  'unauthenticated',
  'unknown',
]);

export type GhAuthState =
  'not_installed' | 'unauthenticated' | 'fine_grained' | 'broad_oauth' | 'authenticated';

export interface ClassifiedGhAuth {
  state: Exclude<GhAuthState, 'not_installed'>;
  reasonCode: CheckReasonCode;
  summary: string;
  details: string[];
}

export function classifyGhAuth(ghStatusText: string, ghRc: number): ClassifiedGhAuth {
  // Classify token type on raw output BEFORE redaction so `github_pat_` is not masked first.
  // Never propagate raw `ghStatusText` into summary, details, or structured values.
  const rawLower = ghStatusText.toLowerCase();
  const hasFineGrainedHint = rawLower.includes('github_pat_') || rawLower.includes('fine-grained');
  const hasBroadOAuthScopes =
    /token scopes:\s*['"]?.*(repo|workflow|admin:org|delete_repo)/i.test(ghStatusText) ||
    rawLower.includes('oauth') ||
    /\bgho_[a-z0-9_]+/i.test(ghStatusText);

  const sanitizedLower = redactSecrets(ghStatusText).toLowerCase();

  if (ghRc !== 0 || sanitizedLower.includes('not logged into')) {
    return {
      state: 'unauthenticated',
      reasonCode: CHECK_REASON_CODES.GH_UNAUTHENTICATED,
      summary: 'gh not authenticated on node',
      details: ['Run "gh auth login" directly on the node with a fine-grained PAT when ready.'],
    };
  }

  if (hasFineGrainedHint) {
    return {
      state: 'fine_grained',
      reasonCode: CHECK_REASON_CODES.GH_FINE_GRAINED,
      summary: 'gh authenticated (fine-grained PAT)',
      details: ['Token type: fine-grained PAT (informational).'],
    };
  }

  if (hasBroadOAuthScopes) {
    return {
      state: 'broad_oauth',
      reasonCode: CHECK_REASON_CODES.GH_BROAD_OAUTH,
      summary: 'gh authenticated (broad OAuth token)',
      details: [
        'Broad OAuth token detected (informational). Prefer a repository-scoped fine-grained PAT on isolated nodes.',
      ],
    };
  }

  return {
    state: 'authenticated',
    reasonCode: CHECK_REASON_CODES.GH_AUTHENTICATED,
    summary: 'gh authenticated',
    details: ['gh auth status succeeded (informational).'],
  };
}

function parseHarnessAuthState(raw: string | undefined): HarnessAuthState {
  const normalized = raw?.trim().toLowerCase() as HarnessAuthState | undefined;
  if (normalized && VALID_HARNESS_AUTH_STATES.has(normalized)) {
    return normalized;
  }
  return 'unknown';
}

export async function checkOperatorAuth(
  node: string,
  hc: HcRunner,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const id = 'operator-auth';
  const name = 'Operator auth readiness';
  const startedAt = performance.now();

  const res = await hc.execOnNode(
    node,
    ['sh', '-c', OPERATOR_AUTH_SCRIPT],
    signal !== undefined ? { signal } : undefined,
  );
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  // Operator auth is strictly informational and must never fail a node check.
  if (hasExecFailed(res)) {
    const fail = describeExecFailure(res);
    return buildResult(
      id,
      name,
      'info',
      `Unable to inspect operator auth (${redactSecrets(fail.summary)})`,
      durationMs,
      {
        details: fail.details.map((line) => redactSecrets(line)),
        reasonCode: fail.reasonCode,
      },
    );
  }

  const kv = parseKeyValues(res.stdout, [['GH_STATUS_BEGIN', 'GH_STATUS_END']]);
  const ghPresent = kv.get('GH_PRESENT') === 'yes';
  const harnessesRaw = (kv.get('HARNESSES') ?? '').trim();
  const harnessList = harnessesRaw.length > 0 ? harnessesRaw.split(/\s+/) : [];

  const harnessStates: Record<string, HarnessAuthState> = {};
  for (const harness of harnessList) {
    harnessStates[harness] = parseHarnessAuthState(kv.get(`HARNESS_AUTH_${harness}`));
  }

  const details: string[] = [];
  if (harnessList.length > 0) {
    details.push(`Installed harnesses: ${harnessList.join(', ')}`);
    const stateSummary = harnessList.map((h) => `${h}=${harnessStates[h]}`).join(', ');
    details.push(`Harness auth status: ${stateSummary}`);
  } else {
    details.push('Installed harnesses: none detected');
  }

  if (!ghPresent) {
    return buildResult(id, name, 'info', 'gh CLI not installed on node', durationMs, {
      details,
      reasonCode: CHECK_REASON_CODES.GH_NOT_INSTALLED,
      value: {
        gh: { present: false, state: 'not_installed' as GhAuthState },
        harnesses: harnessStates,
      },
    });
  }

  const ghRc = Number.parseInt(kv.get('GH_RC') ?? '1', 10);
  const ghStatusText = extractBetweenMarkers(res.stdout, 'GH_STATUS_BEGIN', 'GH_STATUS_END');
  const classified = classifyGhAuth(ghStatusText, Number.isNaN(ghRc) ? 1 : ghRc);

  return buildResult(id, name, 'info', classified.summary, durationMs, {
    details: [...classified.details, ...details],
    reasonCode: classified.reasonCode,
    value: {
      gh: { present: true, state: classified.state },
      harnesses: harnessStates,
    },
  });
}

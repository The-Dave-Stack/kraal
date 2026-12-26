import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { detectHcError } from '../../hc/protocol.js';
import type { HcExecResult, HcRunner } from '../../hc/runner.js';
import { sanitizeToken } from '../../node/sanitize.js';
import {
  AGENTS_TELEMETRY_SOURCE_ID,
  AGENT_ENGINES,
  AGENT_STATES,
  AGENT_TELEMETRY_STATUSES,
} from '../agents-types.js';
import type {
  AgentEngine,
  AgentState,
  AgentTelemetryEntry,
  AgentTelemetryStatus,
  AgentsStatusResult,
  AgentsTelemetrySourceOptions,
  GetAgentsStatusOptions,
  LocalProcInfo,
  LocalTerminalInspectFn,
  LocalTerminalInspectResult,
  McpAgentTelemetryEntry,
  McpAgentsStatusResult,
  NodeAgentsTelemetryData,
  RawNodeAgentsProbePayload,
} from '../agents-types.js';
import { collectFleetTelemetry } from '../engine.js';
import { TELEMETRY_ERROR_CODES, TELEMETRY_REASON_CODES } from '../types.js';
import type {
  TelemetryErrorCode,
  TelemetryLocalContext,
  TelemetryNodeContext,
  TelemetryNodeOutcome,
  TelemetrySource,
} from '../types.js';

const COLLECTOR_COMMAND_MARKER = 'kraal-telemetry-statusline';
const TERMINAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const NODE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;
const SAFE_MODEL_PATTERN = /^[A-Za-z0-9 ._()+-]{1,80}$/;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;

const AGENT_ENGINE_SET: ReadonlySet<string> = new Set(AGENT_ENGINES);
const AGENT_STATE_SET: ReadonlySet<string> = new Set(AGENT_STATES);

const OFFLINE_HC_ERROR_KINDS = new Set([
  'disconnected',
  'not_connected',
  'unreachable',
  'machine_offline',
  'machine_disconnected',
  'connection_refused',
  'connection_closed',
  'not_found',
  'machine_not_found',
]);

const LOCAL_TOP_LEVEL_ERROR_CODES = new Set<string>([
  TELEMETRY_ERROR_CODES.HC_MISSING,
  TELEMETRY_ERROR_CODES.HC_EXEC_FAILED,
  TELEMETRY_ERROR_CODES.HC_ERROR_PAYLOAD,
  TELEMETRY_ERROR_CODES.HC_INVALID_OUTPUT,
  TELEMETRY_ERROR_CODES.STATUS_TIMEOUT,
]);

/**
 * Single read-only probe executed on a remote Kraal VM node via `hc exec --on <node>`.
 * Inspects `hc ls --json`, `hc get <addr> --json`, `/proc/<pid>/stat`, collector config,
 * and `${XDG_STATE_HOME:-$HOME/.local/state}/kraal/telemetry/agents/<addr>.json`,
 * emitting only strictly allow-listed JSON fields on stdout.
 */
export const REMOTE_AGENTS_PROBE_SCRIPT = [
  'if ! command -v node >/dev/null 2>&1; then',
  '  printf \'{"error":"NODE_MISSING"}\\n\'',
  '  exit 1',
  'fi',
  "node -e '",
  'const cp = require("node:child_process");',
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const os = require("node:os");',
  'const home = process.env.HOME || os.homedir();',
  'const stateBase = process.env.XDG_STATE_HOME || path.join(home, ".local", "state");',
  'const telDir = path.join(stateBase, "kraal", "telemetry", "agents");',
  'const tidRe = /^[A-Za-z0-9_-]{1,64}$/;',
  'const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };',
  'const hasCollector = (p) => {',
  '  const j = readJson(p);',
  '  const cmd = j && typeof j === "object" && j.statusLine && typeof j.statusLine === "object" ? j.statusLine.command : null;',
  '  return typeof cmd === "string" && cmd.includes("kraal-telemetry-statusline");',
  '};',
  'const collectorConfigured = {',
  '  claude: hasCollector(path.join(home, ".claude", "settings.json")),',
  '  agy: hasCollector(path.join(home, ".gemini", "config", "settings.json")),',
  '};',
  'let lsRaw;',
  'try {',
  '  lsRaw = cp.execFileSync("hc", ["ls", "--json"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] });',
  '} catch (err) {',
  '  if (err && err.code === "ENOENT") { process.stdout.write(JSON.stringify({ error: "HC_MISSING" }) + "\\n"); process.exit(0); }',
  '  process.exit(1);',
  '}',
  'let lsParsed;',
  'try { lsParsed = JSON.parse(lsRaw); } catch { process.exit(1); }',
  'const list = Array.isArray(lsParsed) ? lsParsed : (lsParsed && Array.isArray(lsParsed.terminals) ? lsParsed.terminals : []);',
  'const liveList = list.filter((t) => t && typeof t === "object" && t.state === "live" && typeof t.address === "string" && tidRe.test(t.address));',
  'const procMap = new Map();',
  'const childrenMap = new Map();',
  'if (liveList.length > 0) {',
  '  let entries = [];',
  '  try { entries = fs.readdirSync("/proc"); } catch {}',
  '  for (const name of entries) {',
  '    if (!/^\\d+$/.test(name)) continue;',
  '    const pid = Number(name);',
  '    try {',
  '      const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8");',
  '      const lp = s.indexOf("(");',
  '      const rp = s.lastIndexOf(")");',
  '      if (lp < 0 || rp <= lp) continue;',
  '      const comm = s.slice(lp + 1, rp);',
  '      const rest = s.slice(rp + 2).split(" ");',
  '      const ppid = Number(rest[1]);',
  '      const startTicks = Number(rest[19]);',
  '      if (!Number.isSafeInteger(ppid) || !Number.isSafeInteger(startTicks)) continue;',
  '      procMap.set(pid, { pid, comm, ppid, startTicks });',
  '      let kids = childrenMap.get(ppid);',
  '      if (!kids) { kids = []; childrenMap.set(ppid, kids); }',
  '      kids.push(pid);',
  '    } catch {}',
  '  }',
  '}',
  'const isEngine = (c) => c === "claude" || c === "agy";',
  'const findAgent = (rootPid, fgPid) => {',
  '  const seen = new Set();',
  '  if (Number.isSafeInteger(fgPid) && fgPid > 0) {',
  '    let cur = fgPid;',
  '    while (cur > 1 && !seen.has(cur)) {',
  '      seen.add(cur);',
  '      const info = procMap.get(cur);',
  '      if (!info) break;',
  '      if (isEngine(info.comm)) return info;',
  '      if (cur === rootPid) break;',
  '      cur = info.ppid;',
  '    }',
  '  }',
  '  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;',
  '  const queue = [rootPid];',
  '  const visited = new Set([rootPid]);',
  '  while (queue.length > 0) {',
  '    const p = queue.shift();',
  '    const info = procMap.get(p);',
  '    if (info && isEngine(info.comm)) return info;',
  '    const kids = childrenMap.get(p) || [];',
  '    for (const k of kids) {',
  '      if (!visited.has(k)) { visited.add(k); queue.push(k); }',
  '    }',
  '  }',
  '  return null;',
  '};',
  'const pickFile = (raw) => {',
  '  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;',
  '  return {',
  '    schemaVersion: raw.schemaVersion,',
  '    terminal: raw.terminal,',
  '    engine: raw.engine,',
  '    pid: raw.pid,',
  '    pidStartTicks: raw.pidStartTicks,',
  '    pidStartTime: raw.pidStartTime,',
  '    sessionId: raw.sessionId,',
  '    model: raw.model,',
  '    state: raw.state,',
  '    measuredAt: raw.measuredAt,',
  '    usedTokens: raw.usedTokens,',
  '    windowTokens: raw.windowTokens,',
  '    windowPercent: raw.windowPercent,',
  '    compactPercent: raw.compactPercent,',
  '  };',
  '};',
  'const terminals = [];',
  'for (const item of liveList) {',
  '  let detail = null;',
  '  try {',
  '    const raw = cp.execFileSync("hc", ["get", item.address, "--json"], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "pipe"] });',
  '    detail = JSON.parse(raw);',
  '  } catch {}',
  '  const rootPid = detail && typeof detail.pid === "number" ? detail.pid : (typeof item.pid === "number" ? item.pid : 0);',
  '  const fgPid = detail && detail.foreground && typeof detail.foreground.pid === "number" ? detail.foreground.pid : 0;',
  '  const agent = findAgent(rootPid, fgPid);',
  '  if (!agent) continue;',
  '  const statusState = (detail && detail.status && typeof detail.status.state === "string") ? detail.status.state : (item.status && typeof item.status.state === "string" ? item.status.state : null);',
  '  const tel = pickFile(readJson(path.join(telDir, `${item.address}.json`)));',
  '  terminals.push({',
  '    terminal: item.address,',
  '    state: "live",',
  '    engine: agent.comm,',
  '    pid: agent.pid,',
  '    pidStartTicks: agent.startTicks,',
  '    hcStatusState: statusState,',
  '    telemetryFile: tel,',
  '  });',
  '}',
  'process.stdout.write(JSON.stringify({ collectorConfigured, terminals }) + "\\n");',
  "'",
].join('\n');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingHcBinary(res: HcExecResult): boolean {
  return res.exitCode === 127 || /\bENOENT\b/.test(res.stderr);
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseFiniteNonNegativeNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

function parsePositiveFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function sanitizeEngine(value: unknown): AgentEngine | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return AGENT_ENGINE_SET.has(normalized) ? (normalized as AgentEngine) : null;
}

function sanitizeAgentState(value: unknown): AgentState | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return AGENT_STATE_SET.has(normalized) ? (normalized as AgentState) : null;
}

function sanitizeModel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || !SAFE_MODEL_PATTERN.test(trimmed)) {
    return null;
  }
  if (IPV4_PATTERN.test(trimmed) || /\bssh\b/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function sanitizeSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SESSION_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function sanitizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!ISO_TIMESTAMP_PATTERN.test(trimmed)) return null;
  return Number.isNaN(Date.parse(trimmed)) ? null : trimmed;
}

function sanitizeNodeLabel(value: string | undefined): string {
  if (typeof value !== 'string') return 'local';
  const trimmed = value.trim();
  return NODE_LABEL_PATTERN.test(trimmed) ? trimmed : 'local';
}

export function parseProcStat(
  content: string,
): { comm: string; ppid: number; startTicks: number } | null {
  const lp = content.indexOf('(');
  const rp = content.lastIndexOf(')');
  if (lp < 0 || rp <= lp) return null;
  const comm = content.slice(lp + 1, rp);
  const rest = content.slice(rp + 2).split(' ');
  const ppid = Number(rest[1]);
  const startTicks = Number(rest[19]);
  if (!Number.isSafeInteger(ppid) || !Number.isSafeInteger(startTicks) || startTicks <= 0) {
    return null;
  }
  return { comm, ppid, startTicks };
}

export function findLiveAgentInProcTable(
  procTable: ReadonlyMap<number, LocalProcInfo>,
  rootPid: number | undefined,
  foregroundPid: number | undefined,
): LocalProcInfo | null {
  if (foregroundPid !== undefined && Number.isSafeInteger(foregroundPid) && foregroundPid > 0) {
    const seen = new Set<number>();
    let cur = foregroundPid;
    while (cur > 1 && !seen.has(cur)) {
      seen.add(cur);
      const info = procTable.get(cur);
      if (!info) break;
      if (AGENT_ENGINE_SET.has(info.comm)) {
        return info;
      }
      if (cur === rootPid) break;
      cur = info.ppid;
    }
  }

  if (rootPid === undefined || !Number.isSafeInteger(rootPid) || rootPid <= 0) {
    return null;
  }

  const childrenMap = new Map<number, number[]>();
  for (const info of procTable.values()) {
    let kids = childrenMap.get(info.ppid);
    if (!kids) {
      kids = [];
      childrenMap.set(info.ppid, kids);
    }
    kids.push(info.pid);
  }

  const queue: number[] = [rootPid];
  const visited = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const pid = queue.shift()!;
    const info = procTable.get(pid);
    if (info && AGENT_ENGINE_SET.has(info.comm)) {
      return info;
    }
    const kids = childrenMap.get(pid);
    if (kids) {
      for (const childPid of kids) {
        if (!visited.has(childPid)) {
          visited.add(childPid);
          queue.push(childPid);
        }
      }
    }
  }

  return null;
}

export type ParseAgentsProbeResult =
  { ok: true; payload: RawNodeAgentsProbePayload } | { ok: false; error: string };

export function parseAgentsProbePayload(stdout: string): ParseAgentsProbeResult {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Empty output from agents probe.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'Invalid JSON from agents probe.' };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: 'Unexpected agents probe payload shape.' };
  }
  if (typeof parsed['error'] === 'string') {
    return { ok: true, payload: { error: parsed['error'] } };
  }
  if (parsed['terminals'] !== undefined && !Array.isArray(parsed['terminals'])) {
    return { ok: false, error: 'Expected "terminals" array in agents probe payload.' };
  }
  return { ok: true, payload: parsed as RawNodeAgentsProbePayload };
}

export function normalizeAgentTelemetryEntries(
  payload: RawNodeAgentsProbePayload,
  options: { nodePrefix?: string; includeProcessIdentity: boolean },
): AgentTelemetryEntry[] {
  const rawTerminals = Array.isArray(payload.terminals) ? payload.terminals : [];
  const collectorConfigured = {
    claude: Boolean(payload.collectorConfigured?.claude),
    agy: Boolean(payload.collectorConfigured?.agy),
  };

  const entries: AgentTelemetryEntry[] = [];

  for (const item of rawTerminals) {
    if (!isRecord(item)) continue;
    if (typeof item['state'] !== 'string' || item['state'].trim().toLowerCase() !== 'live') {
      continue;
    }
    if (typeof item['terminal'] !== 'string' || !TERMINAL_ID_PATTERN.test(item['terminal'])) {
      continue;
    }
    const terminal = item['terminal'];
    const engine = sanitizeEngine(item['engine']);
    if (!engine) continue;

    const livePid = parsePositiveInt(item['pid']);
    const liveStartTicks = parsePositiveInt(item['pidStartTicks'] ?? item['pidStartTime']);
    if (livePid === null || liveStartTicks === null) continue;

    const hcStatusState = sanitizeAgentState(item['hcStatusState']);
    const rawFile = isRecord(item['telemetryFile']) ? item['telemetryFile'] : null;

    let identityMatched = false;
    if (rawFile !== null) {
      const fileTerminal = rawFile['terminal'];
      const fileEngine = rawFile['engine'];
      const filePid = parsePositiveInt(rawFile['pid']);
      const fileStartTicks = parsePositiveInt(rawFile['pidStartTicks'] ?? rawFile['pidStartTime']);

      const terminalOk = fileTerminal === undefined || fileTerminal === terminal;
      const engineOk = fileEngine === undefined || sanitizeEngine(fileEngine) === engine;
      const pidOk = filePid !== null && filePid === livePid;
      const startTicksOk = fileStartTicks !== null && fileStartTicks === liveStartTicks;

      identityMatched = terminalOk && engineOk && pidOk && startTicksOk;
    }

    const isCollectorConfigured = collectorConfigured[engine];
    const unmeasuredStatus: AgentTelemetryStatus = isCollectorConfigured
      ? AGENT_TELEMETRY_STATUSES.NOT_YET_MEASURED
      : AGENT_TELEMETRY_STATUSES.NO_COLLECTOR;

    let telemetryStatus: AgentTelemetryStatus = unmeasuredStatus;
    let usedTokens: number | null = null;
    let windowTokens: number | null = null;
    let windowPercent: number | null = null;
    let compactPercent: number | null = null;
    let measuredAt: string | null = null;
    let model: string | null = null;
    let sessionId: string | null = null;
    let state: AgentState | null = hcStatusState;

    if (identityMatched && rawFile !== null) {
      const rawUsed = parseFiniteNonNegativeNumber(rawFile['usedTokens']);
      const rawWindow = parsePositiveFiniteNumber(rawFile['windowTokens']);
      model = sanitizeModel(rawFile['model']);
      sessionId = sanitizeSessionId(rawFile['sessionId']);
      state = sanitizeAgentState(rawFile['state']) ?? hcStatusState;
      windowTokens = rawWindow !== null ? Math.round(rawWindow) : null;

      if (rawUsed !== null && rawUsed > 0) {
        telemetryStatus = AGENT_TELEMETRY_STATUSES.MEASURED;
        usedTokens = Math.round(rawUsed);
        const rawWindowPct = parseFiniteNonNegativeNumber(rawFile['windowPercent']);
        windowPercent =
          rawWindowPct !== null
            ? round1(rawWindowPct)
            : windowTokens !== null && windowTokens > 0
              ? round1((usedTokens * 100) / windowTokens)
              : null;
        const rawCompactPct = parseFiniteNonNegativeNumber(rawFile['compactPercent']);
        compactPercent = rawCompactPct !== null ? round1(rawCompactPct) : null;
        measuredAt = sanitizeIsoTimestamp(rawFile['measuredAt']);
      } else {
        // False-zero or unmeasured reading: tokens and percentages remain null, never 0.
        telemetryStatus = unmeasuredStatus;
        usedTokens = null;
        windowPercent = null;
        compactPercent = null;
        measuredAt = null;
      }
    }

    const address = options.nodePrefix ? `${options.nodePrefix}/${terminal}` : terminal;

    const entry: AgentTelemetryEntry = {
      address,
      terminal,
      engine,
      model,
      state,
      telemetryStatus,
      usedTokens,
      windowTokens,
      windowPercent,
      compactPercent,
      measuredAt,
      ...(options.includeProcessIdentity ? { pid: livePid, sessionId } : {}),
    };

    entries.push(entry);
  }

  entries.sort((a, b) => a.terminal.localeCompare(b.terminal));
  return entries;
}

export function stripSensitiveAgentEntryForMcp(entry: AgentTelemetryEntry): McpAgentTelemetryEntry {
  return {
    address: entry.address,
    terminal: entry.terminal,
    engine: entry.engine,
    model: entry.model,
    state: entry.state,
    telemetryStatus: entry.telemetryStatus,
    usedTokens: entry.usedTokens,
    windowTokens: entry.windowTokens,
    windowPercent: entry.windowPercent,
    compactPercent: entry.compactPercent,
    measuredAt: entry.measuredAt,
  };
}

export function stripSensitiveAgentFieldsForMcp(result: AgentsStatusResult): McpAgentsStatusResult {
  if (!result.ok) {
    return result;
  }
  return {
    ok: true,
    schemaVersion: result.schemaVersion,
    checkedAt: result.checkedAt,
    durationMs: result.durationMs,
    source: result.source,
    nodes: result.nodes.map((node) => ({
      node: node.node,
      status: node.status,
      reasonCode: node.reasonCode,
      data:
        node.data === null
          ? null
          : {
              agents: node.data.agents.map(stripSensitiveAgentEntryForMcp),
            },
      ...(node.latencyMs !== undefined ? { latencyMs: node.latencyMs } : {}),
    })),
  };
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function isCollectorConfiguredAt(settingsPath: string): Promise<boolean> {
  const parsed = await readJsonFile(settingsPath);
  if (!parsed) return false;
  const statusLine = parsed['statusLine'];
  if (!isRecord(statusLine)) return false;
  const cmd = statusLine['command'];
  return typeof cmd === 'string' && cmd.includes(COLLECTOR_COMMAND_MARKER);
}

async function defaultReadLocalProcTable(): Promise<Map<number, LocalProcInfo>> {
  const procTable = new Map<number, LocalProcInfo>();
  let entries: string[];
  try {
    entries = await readdir('/proc');
  } catch {
    return procTable;
  }

  await Promise.all(
    entries.map(async (entry) => {
      if (!/^\d+$/.test(entry)) return;
      const pid = Number.parseInt(entry, 10);
      try {
        const content = await readFile(`/proc/${pid}/stat`, 'utf8');
        const parsed = parseProcStat(content);
        if (parsed) {
          procTable.set(pid, {
            pid,
            comm: parsed.comm,
            ppid: parsed.ppid,
            startTicks: parsed.startTicks,
          });
        }
      } catch {
        // Process exited while scanning.
      }
    }),
  );

  return procTable;
}

const activeInspectPids = new Set<number>();
let inspectSignalHandlersAttached = false;

function sendSignalToInspectTree(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, sig);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return;
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Process already exited.
  }
}

function killActiveInspectChildren(sig: NodeJS.Signals): void {
  for (const pid of activeInspectPids) {
    sendSignalToInspectTree(pid, sig);
  }
}

function onInspectExit(): void {
  killActiveInspectChildren('SIGKILL');
}

function handleInspectTerminationSignal(signal: 'SIGINT' | 'SIGTERM'): void {
  killActiveInspectChildren('SIGTERM');
  killActiveInspectChildren('SIGKILL');
  detachInspectSignalHandlers();
  if (process.listenerCount(signal) === 0) {
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
  }
}

function onInspectSigInt(): void {
  handleInspectTerminationSignal('SIGINT');
}

function onInspectSigTerm(): void {
  handleInspectTerminationSignal('SIGTERM');
}

function attachInspectSignalHandlers(): void {
  if (inspectSignalHandlersAttached) return;
  inspectSignalHandlersAttached = true;
  process.on('SIGINT', onInspectSigInt);
  process.on('SIGTERM', onInspectSigTerm);
  process.on('exit', onInspectExit);
}

function detachInspectSignalHandlers(): void {
  if (!inspectSignalHandlersAttached) return;
  inspectSignalHandlersAttached = false;
  process.off('SIGINT', onInspectSigInt);
  process.off('SIGTERM', onInspectSigTerm);
  process.off('exit', onInspectExit);
}

function trackInspectPid(pid: number | undefined): void {
  if (pid === undefined) return;
  activeInspectPids.add(pid);
  if (activeInspectPids.size === 1) {
    attachInspectSignalHandlers();
  }
}

function untrackInspectPid(pid: number | undefined): void {
  if (pid === undefined) return;
  activeInspectPids.delete(pid);
  if (activeInspectPids.size === 0) {
    detachInspectSignalHandlers();
  }
}

function createDefaultLocalTerminalInspect(hcBinary: string): LocalTerminalInspectFn {
  return (terminal, { signal, timeoutMs }) => {
    if (signal.aborted) {
      return Promise.resolve(null);
    }
    return new Promise<LocalTerminalInspectResult | null>((resolve) => {
      const child = spawn(hcBinary, ['get', terminal, '--json'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      trackInspectPid(child.pid);

      const chunks: Buffer[] = [];
      let settled = false;

      const killTree = () => {
        sendSignalToInspectTree(child.pid, 'SIGTERM');
        sendSignalToInspectTree(child.pid, 'SIGKILL');
        child.stdout?.destroy();
      };

      const finish = (value: LocalTerminalInspectResult | null) => {
        if (settled) return;
        settled = true;
        untrackInspectPid(child.pid);
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      };

      const onAbort = () => {
        killTree();
        finish(null);
      };

      signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(
        () => {
          killTree();
          finish(null);
        },
        Math.max(1, timeoutMs),
      );
      timer.unref();

      child.stdout?.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      child.on('error', () => {
        finish(null);
      });

      child.on('close', (code) => {
        untrackInspectPid(child.pid);
        if (settled) return;
        if (code !== 0) {
          finish(null);
          return;
        }
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!isRecord(parsed)) {
            finish(null);
            return;
          }
          const pid = typeof parsed['pid'] === 'number' ? parsed['pid'] : undefined;
          const fg = isRecord(parsed['foreground']) ? parsed['foreground'] : null;
          const foregroundPid = fg && typeof fg['pid'] === 'number' ? fg['pid'] : undefined;
          const statusObj = isRecord(parsed['status']) ? parsed['status'] : null;
          const statusState =
            statusObj && typeof statusObj['state'] === 'string' ? statusObj['state'] : null;
          finish({
            ...(pid !== undefined ? { pid } : {}),
            ...(foregroundPid !== undefined ? { foregroundPid } : {}),
            statusState,
          });
        } catch {
          finish(null);
        }
      });
    });
  };
}

function localErrorMessage(code: TelemetryErrorCode): string {
  switch (code) {
    case TELEMETRY_ERROR_CODES.HC_MISSING:
      return 'The hc binary is not installed or not found on PATH.';
    case TELEMETRY_ERROR_CODES.HC_ERROR_PAYLOAD:
      return 'hc returned an error payload while listing local terminals.';
    case TELEMETRY_ERROR_CODES.HC_INVALID_OUTPUT:
      return 'Failed to parse JSON output from local hc ls --json.';
    case TELEMETRY_ERROR_CODES.STATUS_TIMEOUT:
      return 'Timed out while listing local terminals via hc.';
    default:
      return 'Failed to collect local agent telemetry via hc.';
  }
}

export function createAgentsTelemetrySource(
  options: AgentsTelemetrySourceOptions = {},
): TelemetrySource<NodeAgentsTelemetryData> {
  const includeProcessIdentity = options.includeProcessIdentity ?? true;
  const localNodeLabel = sanitizeNodeLabel(options.localNodeName);
  const hcBinary = options.hcBinary ?? 'hc';
  const inspectTerminal =
    options.localTerminalInspect ?? createDefaultLocalTerminalInspect(hcBinary);
  const readProcTable = options.readLocalProcTable ?? defaultReadLocalProcTable;

  return {
    id: AGENTS_TELEMETRY_SOURCE_ID,

    async collectOnNode(
      ctx: TelemetryNodeContext,
    ): Promise<TelemetryNodeOutcome<NodeAgentsTelemetryData>> {
      const res = await ctx.hc.execOnNode(ctx.node, ['sh', '-c', REMOTE_AGENTS_PROBE_SCRIPT], {
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      });

      if (res.timedOut || res.aborted || ctx.signal.aborted) {
        return {
          status: 'timeout',
          reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
          data: null,
        };
      }

      const hcErr = detectHcError(res);
      if (hcErr) {
        const safeKind = sanitizeToken(hcErr.kind);
        if (safeKind !== undefined && OFFLINE_HC_ERROR_KINDS.has(safeKind)) {
          return {
            status: 'offline',
            reasonCode: TELEMETRY_REASON_CODES.OFFLINE,
            data: null,
          };
        }
        return {
          status: 'error',
          reasonCode: TELEMETRY_REASON_CODES.COLLECTION_ERROR,
          data: null,
        };
      }

      if (res.exitCode !== 0) {
        return {
          status: 'error',
          reasonCode: TELEMETRY_REASON_CODES.COLLECTION_ERROR,
          data: null,
        };
      }

      const parsed = parseAgentsProbePayload(res.stdout);
      if (!parsed.ok || parsed.payload.error) {
        return {
          status: 'error',
          reasonCode: TELEMETRY_REASON_CODES.COLLECTION_ERROR,
          data: null,
        };
      }

      const agents = normalizeAgentTelemetryEntries(parsed.payload, {
        nodePrefix: ctx.node,
        includeProcessIdentity,
      });

      return {
        status: 'ok',
        reasonCode: TELEMETRY_REASON_CODES.OK,
        data: { agents },
      };
    },

    async collectLocal(
      ctx: TelemetryLocalContext,
    ): Promise<TelemetryNodeOutcome<NodeAgentsTelemetryData>> {
      if (!ctx.hc.terminalLs) {
        return {
          status: 'error',
          reasonCode: TELEMETRY_ERROR_CODES.HC_EXEC_FAILED,
          data: null,
          node: localNodeLabel,
        };
      }

      const lsRes = await ctx.hc.terminalLs({
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      });

      if (lsRes.timedOut || lsRes.aborted || ctx.signal.aborted) {
        return {
          status: 'timeout',
          reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
          data: null,
          node: localNodeLabel,
        };
      }

      if (isMissingHcBinary(lsRes)) {
        return {
          status: 'error',
          reasonCode: TELEMETRY_ERROR_CODES.HC_MISSING,
          data: null,
          node: localNodeLabel,
        };
      }

      const hcErr = detectHcError(lsRes);
      if (hcErr) {
        return {
          status: 'error',
          reasonCode: TELEMETRY_ERROR_CODES.HC_ERROR_PAYLOAD,
          data: null,
          node: localNodeLabel,
        };
      }

      if (lsRes.exitCode !== 0) {
        return {
          status: 'error',
          reasonCode: TELEMETRY_ERROR_CODES.HC_EXEC_FAILED,
          data: null,
          node: localNodeLabel,
        };
      }

      let lsParsed: unknown;
      try {
        lsParsed = JSON.parse(lsRes.stdout.trim());
      } catch {
        return {
          status: 'error',
          reasonCode: TELEMETRY_ERROR_CODES.HC_INVALID_OUTPUT,
          data: null,
          node: localNodeLabel,
        };
      }

      const rawList = Array.isArray(lsParsed)
        ? lsParsed
        : isRecord(lsParsed) && Array.isArray(lsParsed['terminals'])
          ? lsParsed['terminals']
          : null;

      if (rawList === null) {
        return {
          status: 'error',
          reasonCode: TELEMETRY_ERROR_CODES.HC_INVALID_OUTPUT,
          data: null,
          node: localNodeLabel,
        };
      }

      const home = options.homeDir ?? process.env['HOME'] ?? homedir();
      const stateDir =
        options.stateDir ??
        join(
          process.env['XDG_STATE_HOME'] || join(home, '.local', 'state'),
          'kraal',
          'telemetry',
          'agents',
        );

      const [claudeConfigured, agyConfigured] = await Promise.all([
        isCollectorConfiguredAt(join(home, '.claude', 'settings.json')),
        isCollectorConfiguredAt(join(home, '.gemini', 'config', 'settings.json')),
      ]);

      const liveItems = rawList.filter(
        (item): item is Record<string, unknown> =>
          isRecord(item) &&
          typeof item['state'] === 'string' &&
          item['state'].trim().toLowerCase() === 'live' &&
          typeof item['address'] === 'string' &&
          TERMINAL_ID_PATTERN.test(item['address']),
      );

      if (liveItems.length === 0) {
        return {
          status: 'ok',
          reasonCode: TELEMETRY_REASON_CODES.OK,
          data: { agents: [] },
          node: localNodeLabel,
        };
      }

      const procTable = await readProcTable();

      const rawTerminals = (
        await Promise.all(
          liveItems.map(async (item) => {
            const terminal = item['address'] as string;
            const inlinePid = parsePositiveInt(item['pid']);
            const inlineFg = isRecord(item['foreground'])
              ? parsePositiveInt(item['foreground']['pid'])
              : null;
            const inlineStatus = isRecord(item['status'])
              ? typeof item['status']['state'] === 'string'
                ? item['status']['state']
                : null
              : null;

            let rootPid: number | undefined = inlinePid ?? undefined;
            let foregroundPid: number | undefined = inlineFg ?? undefined;
            let statusState: string | null = inlineStatus;

            if (rootPid === undefined) {
              const inspected = await inspectTerminal(terminal, {
                signal: ctx.signal,
                timeoutMs: Math.min(ctx.timeoutMs + 50, 1_500),
              });
              if (inspected) {
                rootPid = inspected.pid;
                foregroundPid = inspected.foregroundPid;
                if (inspected.statusState !== undefined) {
                  statusState = inspected.statusState;
                }
              }
            }

            if (ctx.signal.aborted) {
              return null;
            }

            const agentProc = findLiveAgentInProcTable(procTable, rootPid, foregroundPid);
            if (!agentProc) {
              return null;
            }

            const telemetryFile = await readJsonFile(join(stateDir, `${terminal}.json`));

            return {
              terminal,
              state: 'live',
              engine: agentProc.comm,
              pid: agentProc.pid,
              pidStartTicks: agentProc.startTicks,
              hcStatusState: statusState,
              telemetryFile,
            };
          }),
        )
      ).filter((entry): entry is NonNullable<typeof entry> => entry !== null);

      const agents = normalizeAgentTelemetryEntries(
        {
          collectorConfigured: {
            claude: claudeConfigured,
            agy: agyConfigured,
          },
          terminals: rawTerminals,
        },
        {
          includeProcessIdentity,
        },
      );

      return {
        status: 'ok',
        reasonCode: TELEMETRY_REASON_CODES.OK,
        data: { agents },
        node: localNodeLabel,
      };
    },
  };
}

export async function getAgentsStatus(
  hc: HcRunner,
  options: GetAgentsStatusOptions = {},
): Promise<AgentsStatusResult> {
  const source = createAgentsTelemetrySource({
    ...(options.includeProcessIdentity !== undefined
      ? { includeProcessIdentity: options.includeProcessIdentity }
      : {}),
    ...(options.localNodeName !== undefined ? { localNodeName: options.localNodeName } : {}),
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.hcBinary !== undefined ? { hcBinary: options.hcBinary } : {}),
    ...(options.localTerminalInspect !== undefined
      ? { localTerminalInspect: options.localTerminalInspect }
      : {}),
    ...(options.readLocalProcTable !== undefined
      ? { readLocalProcTable: options.readLocalProcTable }
      : {}),
  });

  const result = await collectFleetTelemetry(source, hc, {
    ...(options.local !== undefined ? { local: options.local } : {}),
    ...(options.registry !== undefined ? { registry: options.registry } : {}),
    ...(options.nodesFile !== undefined ? { nodesFile: options.nodesFile } : {}),
    ...(options.perNodeTimeoutMs !== undefined
      ? { perNodeTimeoutMs: options.perNodeTimeoutMs }
      : {}),
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  if (!result.ok) {
    return result;
  }

  if (options.local && result.nodes.length === 1) {
    const localEntry = result.nodes[0]!;
    if (localEntry.status === 'timeout') {
      return {
        ok: false,
        schemaVersion: result.schemaVersion,
        checkedAt: result.checkedAt,
        durationMs: result.durationMs,
        source: result.source,
        error: {
          code: TELEMETRY_ERROR_CODES.STATUS_TIMEOUT,
          message: localErrorMessage(TELEMETRY_ERROR_CODES.STATUS_TIMEOUT),
        },
      };
    }
    if (localEntry.status === 'error' && LOCAL_TOP_LEVEL_ERROR_CODES.has(localEntry.reasonCode)) {
      const code = localEntry.reasonCode as TelemetryErrorCode;
      return {
        ok: false,
        schemaVersion: result.schemaVersion,
        checkedAt: result.checkedAt,
        durationMs: result.durationMs,
        source: result.source,
        error: {
          code,
          message: localErrorMessage(code),
        },
      };
    }

    const safeNode = sanitizeNodeLabel(localEntry.node);
    if (safeNode !== localEntry.node) {
      return {
        ...result,
        nodes: [{ ...localEntry, node: safeNode }],
      };
    }
  }

  return result;
}

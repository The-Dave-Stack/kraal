import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HcExecResult, HcRunner } from '../src/hc/runner.js';
import { runNodeChecks } from '../src/node/checks.js';
import {
  checkTelemetryCollector,
  TELEMETRY_COLLECTOR_SCRIPT,
} from '../src/node/checks/telemetry.js';
import { CHECK_REASON_CODES } from '../src/node/reason-codes.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const telemetryDir = resolve(repoRoot, 'scripts/telemetry');
const statuslineScript = resolve(telemetryDir, 'kraal-telemetry-statusline');
const installScript = resolve(telemetryDir, 'install.sh');
const uninstallScript = resolve(telemetryDir, 'uninstall.sh');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function buildPathWithoutJq(baseDir: string): string {
  const noJqDir = join(baseDir, 'nojq-bin');
  mkdirSync(noJqDir, { recursive: true });
  for (const cmd of ['bash', 'sh', 'cat', 'dirname', 'date', 'mkdir', 'mv', 'rm', 'printf']) {
    const resolved = spawnSync('which', [cmd], { encoding: 'utf8' });
    const target = resolved.stdout.trim();
    if (resolved.status === 0 && target.length > 0) {
      symlinkSync(target, join(noJqDir, cmd));
    }
  }
  return noJqDir;
}

function waitForFile(filePath: string, timeoutMs = 3_000): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath) && statSync(filePath).size > 0) {
      return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  throw new Error(`Timed out waiting for telemetry file: ${filePath}`);
}

function runStatuslineUnderEngine(
  engine: 'claude' | 'agy',
  scriptPath: string,
  stdin: string,
  env: Record<string, string | undefined>,
  tmpDir: string,
): { status: number | null; stdout: string; stderr: string; pid: number } {
  const fakeBinDir = join(tmpDir, 'engine-bin');
  mkdirSync(fakeBinDir, { recursive: true });
  const engineBin = join(fakeBinDir, engine);
  if (!existsSync(engineBin)) {
    const bashPath = spawnSync('which', ['bash'], { encoding: 'utf8' }).stdout.trim();
    copyFileSync(bashPath, engineBin);
    chmodSync(engineBin, 0o755);
  }
  const pidFile = join(tmpDir, `pid-${engine}`);
  const result = spawnSync(
    engineBin,
    [
      '-c',
      'echo $$ > "$2"; bash -c \'"$1" "$2"\' _ "$1" "$3"; r=$?; exit $r',
      '_',
      scriptPath,
      pidFile,
      engine,
    ],
    {
      input: stdin,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    },
  );
  const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    pid,
  };
}

describe('E3-03 — public standalone telemetry collector writes strict technical metrics only', () => {
  it('filters out emails, conversation text, cwd, git data, and /home paths while writing mode 600 JSON', () => {
    const tmp = makeTempDir('kraal-e3-03-');
    const home = join(tmp, 'home');
    const stateHome = join(tmp, 'state');
    const configHome = join(tmp, 'config');
    mkdirSync(home, { recursive: true });

    const payload = JSON.stringify({
      model: { display_name: 'Model-Alpha' },
      email: 'private.person@corp.example',
      conversation_id: 'conv-12345678',
      conversation_text: 'top secret prompt content',
      session_name: 'secret-project-name',
      plan: 'enterprise-secret',
      cwd: '/home/alice/secret-workspace',
      git_branch: 'feat/secret-feature',
      agent_state: 'working',
      context_window: {
        context_window_size: 200_000,
        total_input_tokens: 50_000,
        used_percentage: 25,
      },
      quota: {
        'gemini-5h': { remaining_fraction: 0.85, reset_time: '2026-12-26T20:00:00.123Z' },
      },
    });

    const res = runStatuslineUnderEngine(
      'agy',
      statuslineScript,
      payload,
      {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        XDG_CONFIG_HOME: configHome,
        HC_TERMINAL_ID: 'term-a1',
      },
      tmp,
    );
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('Model-Alpha · ctx 25%');

    const telemetryFile = join(stateHome, 'kraal/telemetry/agents/term-a1.json');
    waitForFile(telemetryFile);

    const mode = statSync(telemetryFile).mode & 0o777;
    expect(mode).toBe(0o600);

    const raw = readFileSync(telemetryFile, 'utf8');
    expect(raw).not.toContain('private.person@corp.example');
    expect(raw).not.toContain('top secret prompt content');
    expect(raw).not.toContain('secret-project-name');
    expect(raw).not.toContain('enterprise-secret');
    expect(raw).not.toContain('/home/alice');
    expect(raw).not.toContain('secret-feature');

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      schemaVersion: '1',
      terminal: 'term-a1',
      engine: 'agy',
      pid: res.pid,
      sessionId: 'conv-12345678',
      model: 'Model-Alpha',
      state: 'working',
      usedTokens: 50_000,
      windowTokens: 200_000,
      windowPercent: 25,
      compactPercent: null,
      compactAtTokens: null,
      quota: {
        '5h': { usedPercent: 15, resetsAt: '2026-12-26T20:00:00Z' },
      },
    });
    expect(typeof parsed['pidStartTicks']).toBe('number');
    expect((parsed['pidStartTicks'] as number) > 0).toBe(true);
    expect(Number.isNaN(Date.parse(String(parsed['measuredAt'])))).toBe(false);
  });

  it('computes windowPercent from tokens and compactPercent from used_percentage for agy when compact threshold < 95% of window', () => {
    const tmp = makeTempDir('kraal-e3-03-agy-compact-');
    const home = join(tmp, 'home');
    const stateHome = join(tmp, 'state');
    const configHome = join(tmp, 'config');
    mkdirSync(home, { recursive: true });

    const payload = JSON.stringify({
      conversation_id: 'conv-agy-compact',
      model: { display_name: 'Model-Alpha' },
      agent_state: 'working',
      context_window: {
        context_window_size: 200_000,
        total_input_tokens: 50_000,
        used_percentage: 50,
      },
    });

    const res = runStatuslineUnderEngine(
      'agy',
      statuslineScript,
      payload,
      {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        XDG_CONFIG_HOME: configHome,
        HC_TERMINAL_ID: 'term-a2',
      },
      tmp,
    );
    expect(res.status).toBe(0);

    const telemetryFile = join(stateHome, 'kraal/telemetry/agents/term-a2.json');
    waitForFile(telemetryFile);
    const parsed = JSON.parse(readFileSync(telemetryFile, 'utf8')) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      engine: 'agy',
      usedTokens: 50_000,
      windowTokens: 200_000,
      windowPercent: 25,
      compactPercent: 50,
      compactAtTokens: 100_000,
    });
  });

  it('maps false-zero tokens on resumed harnesses to null (never 0%) for both claude and agy', () => {
    const tmp = makeTempDir('kraal-e3-03-zero-');
    const home = join(tmp, 'home');
    const stateHome = join(tmp, 'state');
    const configHome = join(tmp, 'config');
    mkdirSync(home, { recursive: true });

    const zeroPayload = JSON.stringify({
      session_id: 'sess-99999999',
      context_window: {
        context_window_size: 100_000,
        total_input_tokens: 0,
        used_percentage: 0,
      },
    });

    for (const engine of ['claude', 'agy'] as const) {
      const tid = `zero-${engine}`;
      const res = runStatuslineUnderEngine(
        engine,
        statuslineScript,
        zeroPayload,
        {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          XDG_CONFIG_HOME: configHome,
          HC_TERMINAL_ID: tid,
        },
        tmp,
      );
      expect(res.status).toBe(0);

      const telemetryFile = join(stateHome, `kraal/telemetry/agents/${tid}.json`);
      waitForFile(telemetryFile);
      const parsed = JSON.parse(readFileSync(telemetryFile, 'utf8')) as Record<string, unknown>;
      expect(parsed['usedTokens']).toBeNull();
      expect(parsed['windowPercent']).toBeNull();
      expect(parsed['compactPercent']).toBeNull();
      expect(parsed['windowTokens']).toBe(100_000);
    }
  });
});

describe('E3-04 & E3-05 — fail-open statusLine chaining', () => {
  it.each([0, 13])(
    'E3-04: without jq, previous hook receives byte-for-byte identical stdin, stdout, and exit code %i',
    (exitCode) => {
      const tmp = makeTempDir('kraal-e3-04-');
      const home = join(tmp, 'home');
      const configHome = join(tmp, 'config');
      const stateHome = join(tmp, 'state');
      const chainDir = join(configHome, 'kraal/telemetry');
      mkdirSync(chainDir, { recursive: true });
      mkdirSync(home, { recursive: true });

      const capturedStdinPath = join(tmp, 'captured-stdin.bin');
      writeFileSync(
        join(chainDir, 'chain.agy'),
        `cat > "${capturedStdinPath}"; printf 'prev-out-no-jq\\n'; exit ${exitCode}\n`,
        'utf8',
      );

      const exactInput = 'line1\n{"model":{"display_name":"M"}}\n\n\n';
      const noJqPath = buildPathWithoutJq(tmp);

      const res = spawnSync(statuslineScript, ['agy'], {
        input: exactInput,
        encoding: 'utf8',
        env: {
          HOME: home,
          PATH: noJqPath,
          XDG_CONFIG_HOME: configHome,
          XDG_STATE_HOME: stateHome,
          HC_TERMINAL_ID: 'term-nojq',
        },
      });

      expect(res.status).toBe(exitCode);
      expect(res.stdout).toBe('prev-out-no-jq\n');
      expect(readFileSync(capturedStdinPath, 'utf8')).toBe(exactInput);
    },
  );

  it.each([
    { label: 'missing collector script', mode: 'missing' as const, exitCode: 0 },
    { label: 'missing collector script', mode: 'missing' as const, exitCode: 19 },
    { label: 'broken collector script', mode: 'broken' as const, exitCode: 0 },
    { label: 'broken collector script', mode: 'broken' as const, exitCode: 19 },
  ])(
    'E3-05: with $label, previous hook receives byte-for-byte identical stdin, stdout, and exit code $exitCode',
    ({ mode, exitCode }) => {
      const tmp = makeTempDir('kraal-e3-05-');
      const home = join(tmp, 'home');
      const configHome = join(tmp, 'config');
      const stateHome = join(tmp, 'state');
      const isolatedBin = join(tmp, 'isolated-bin');
      const chainDir = join(configHome, 'kraal/telemetry');
      mkdirSync(isolatedBin, { recursive: true });
      mkdirSync(chainDir, { recursive: true });
      mkdirSync(home, { recursive: true });

      const isolatedStatusline = join(isolatedBin, 'kraal-telemetry-statusline');
      copyFileSync(statuslineScript, isolatedStatusline);
      chmodSync(isolatedStatusline, 0o755);

      if (mode === 'broken') {
        const brokenCollector = join(isolatedBin, 'kraal-telemetry-collect');
        writeFileSync(brokenCollector, '#!/usr/bin/env bash\necho "boom" >&2\nexit 42\n', 'utf8');
        chmodSync(brokenCollector, 0o755);
      }

      const capturedStdinPath = join(tmp, 'captured-stdin.bin');
      writeFileSync(
        join(chainDir, 'chain.claude'),
        `cat > "${capturedStdinPath}"; printf 'prev-out-%s\\n' "${mode}"; exit ${exitCode}\n`,
        'utf8',
      );

      const exactInput = '{"model":{"display_name":"C"}}\ntrailing\n\n';
      const res = spawnSync(isolatedStatusline, ['claude'], {
        input: exactInput,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: configHome,
          XDG_STATE_HOME: stateHome,
          HC_TERMINAL_ID: 'term-e305',
        },
      });

      expect(res.status).toBe(exitCode);
      expect(res.stdout).toBe(`prev-out-${mode}\n`);
      expect(readFileSync(capturedStdinPath, 'utf8')).toBe(exactInput);
    },
  );
});

describe('E3-06 — idempotent installer & uninstaller', () => {
  it('installs idempotently, preserves other settings.json keys, never duplicates chain, and cleanly uninstalls', () => {
    const tmp = makeTempDir('kraal-e3-06-');
    const home = join(tmp, 'home');
    const configHome = join(tmp, 'config');
    const binDir = join(tmp, 'bin');
    const claudeDir = join(home, '.claude');
    const agyDir = join(home, '.gemini/antigravity-cli');
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const claudeSettings = join(claudeDir, 'settings.json');
    const agySettings = join(agyDir, 'settings.json');

    writeFileSync(
      claudeSettings,
      JSON.stringify(
        {
          theme: 'dark',
          nested: { keep: true, list: [1, 2, 3] },
          statusLine: { type: 'command', command: 'echo custom-claude-line' },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    writeFileSync(
      agySettings,
      JSON.stringify({ model: 'default-model', keepMe: 42 }, null, 2) + '\n',
      'utf8',
    );

    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      CLAUDE_CONFIG_DIR: claudeDir,
      AGY_CONFIG_DIR: agyDir,
    };

    // First install
    const first = spawnSync(installScript, ['--all', '--bin-dir', binDir], {
      encoding: 'utf8',
      env,
    });
    expect(first.status).toBe(0);
    expect(statSync(join(binDir, 'kraal-telemetry-statusline')).mode & 0o111).not.toBe(0);
    expect(statSync(join(binDir, 'kraal-telemetry-collect')).mode & 0o111).not.toBe(0);

    const afterFirstClaude = readFileSync(claudeSettings, 'utf8');
    const afterFirstAgy = readFileSync(agySettings, 'utf8');
    const chainClaudeFile = join(configHome, 'kraal/telemetry/chain.claude');
    const chainAgyFile = join(configHome, 'kraal/telemetry/chain.agy');

    expect(JSON.parse(afterFirstClaude)).toEqual({
      theme: 'dark',
      nested: { keep: true, list: [1, 2, 3] },
      statusLine: {
        type: 'command',
        command: `${binDir}/kraal-telemetry-statusline claude`,
      },
    });
    expect(readFileSync(chainClaudeFile, 'utf8').trim()).toBe('echo custom-claude-line');

    expect(JSON.parse(afterFirstAgy)).toEqual({
      model: 'default-model',
      keepMe: 42,
      statusLine: {
        type: 'command',
        command: `${binDir}/kraal-telemetry-statusline agy`,
        enabled: true,
      },
    });
    expect(existsSync(chainAgyFile)).toBe(false);

    // Second install — idempotent, must NOT overwrite chain or duplicate anything
    const second = spawnSync(installScript, ['--all', '--bin-dir', binDir], {
      encoding: 'utf8',
      env,
    });
    expect(second.status).toBe(0);
    expect(readFileSync(claudeSettings, 'utf8')).toBe(afterFirstClaude);
    expect(readFileSync(agySettings, 'utf8')).toBe(afterFirstAgy);
    expect(readFileSync(chainClaudeFile, 'utf8').trim()).toBe('echo custom-claude-line');

    // Uninstall via uninstall.sh wrapper
    const uninst = spawnSync(uninstallScript, ['--all'], {
      encoding: 'utf8',
      env,
    });
    expect(uninst.status).toBe(0);
    expect(existsSync(chainClaudeFile)).toBe(false);
    expect(JSON.parse(readFileSync(claudeSettings, 'utf8'))).toEqual({
      theme: 'dark',
      nested: { keep: true, list: [1, 2, 3] },
      statusLine: { type: 'command', command: 'echo custom-claude-line' },
    });
    expect(JSON.parse(readFileSync(agySettings, 'utf8'))).toEqual({
      model: 'default-model',
      keepMe: 42,
    });

    // Second uninstall when Kraal is no longer configured — safe no-op
    const beforeNoop = readFileSync(claudeSettings, 'utf8');
    const uninstNoop = spawnSync(installScript, ['--uninstall', '--all'], {
      encoding: 'utf8',
      env,
    });
    expect(uninstNoop.status).toBe(0);
    expect(readFileSync(claudeSettings, 'utf8')).toBe(beforeNoop);
  });

  it.each([
    { label: 'invalid JSON syntax', raw: '{ "theme": "dark", broken' },
    { label: 'JSON array instead of object', raw: '["not", "an", "object"]\n' },
  ])(
    'fails cleanly without modifying malformed settings.json ($label) on install and uninstall',
    ({ raw }) => {
      const tmp = makeTempDir('kraal-e3-06-bad-');
      const home = join(tmp, 'home');
      const configHome = join(tmp, 'config');
      const binDir = join(tmp, 'bin');
      const claudeDir = join(home, '.claude');
      mkdirSync(claudeDir, { recursive: true });

      const settingsFile = join(claudeDir, 'settings.json');
      writeFileSync(settingsFile, raw, 'utf8');

      const env = {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: configHome,
        CLAUDE_CONFIG_DIR: claudeDir,
      };

      const inst = spawnSync(installScript, ['--claude', '--bin-dir', binDir], {
        encoding: 'utf8',
        env,
      });
      expect(inst.status).not.toBe(0);
      expect(inst.stderr).toContain('not a valid JSON object');
      expect(readFileSync(settingsFile, 'utf8')).toBe(raw);

      const uninst = spawnSync(uninstallScript, ['--claude'], {
        encoding: 'utf8',
        env,
      });
      expect(uninst.status).not.toBe(0);
      expect(uninst.stderr).toContain('not a valid JSON object');
      expect(readFileSync(settingsFile, 'utf8')).toBe(raw);
    },
  );

  it('installs --agy to default ~/.gemini/antigravity-cli/settings.json with enabled: true and restores exact previous statusLine on uninstall', () => {
    const tmp = makeTempDir('kraal-e3-06-agy-default-');
    const home = join(tmp, 'home');
    const configHome = join(tmp, 'config');
    const binDir = join(tmp, 'bin');
    const agySettings = join(home, '.gemini/antigravity-cli/settings.json');
    mkdirSync(join(home, '.gemini/antigravity-cli'), { recursive: true });

    const initialSettings = {
      theme: 'dark',
      statusLine: { type: 'command', command: 'echo prev-agy-line', enabled: false },
    };
    writeFileSync(agySettings, JSON.stringify(initialSettings, null, 2) + '\n', 'utf8');

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: configHome,
    };
    delete env['AGY_CONFIG_DIR'];

    const inst = spawnSync(installScript, ['--agy', '--bin-dir', binDir], {
      encoding: 'utf8',
      env,
    });
    expect(inst.status).toBe(0);
    expect(JSON.parse(readFileSync(agySettings, 'utf8'))).toEqual({
      theme: 'dark',
      statusLine: {
        type: 'command',
        command: `${binDir}/kraal-telemetry-statusline agy`,
        enabled: true,
      },
    });

    const uninst = spawnSync(uninstallScript, ['--agy'], {
      encoding: 'utf8',
      env,
    });
    expect(uninst.status).toBe(0);
    expect(JSON.parse(readFileSync(agySettings, 'utf8'))).toEqual(initialSettings);
  });

  it('preserves symlink and real target file mode (0600) on both install and uninstall', () => {
    const tmp = makeTempDir('kraal-e3-06-symlink-');
    const home = join(tmp, 'home');
    const configHome = join(tmp, 'config');
    const binDir = join(tmp, 'bin');
    const dotfilesDir = join(tmp, 'dotfiles');
    const agyDir = join(home, '.gemini/antigravity-cli');
    mkdirSync(dotfilesDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const realTarget = join(dotfilesDir, 'agy-settings.json');
    const symlinkSettings = join(agyDir, 'settings.json');
    const initialSettings = { theme: 'dark', keepMe: true };
    writeFileSync(realTarget, JSON.stringify(initialSettings, null, 2) + '\n', 'utf8');
    chmodSync(realTarget, 0o600);
    symlinkSync(realTarget, symlinkSettings);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: configHome,
    };
    delete env['AGY_CONFIG_DIR'];

    const inst = spawnSync(installScript, ['--agy', '--bin-dir', binDir], {
      encoding: 'utf8',
      env,
    });
    expect(inst.status).toBe(0);
    expect(lstatSync(symlinkSettings).isSymbolicLink()).toBe(true);
    expect(statSync(realTarget).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(realTarget, 'utf8'))).toEqual({
      theme: 'dark',
      keepMe: true,
      statusLine: {
        type: 'command',
        command: `${binDir}/kraal-telemetry-statusline agy`,
        enabled: true,
      },
    });

    const uninst = spawnSync(uninstallScript, ['--agy'], {
      encoding: 'utf8',
      env,
    });
    expect(uninst.status).toBe(0);
    expect(lstatSync(symlinkSettings).isSymbolicLink()).toBe(true);
    expect(statSync(realTarget).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(realTarget, 'utf8'))).toEqual(initialSettings);
  });
});

describe('E3-17 — kraalctl node check telemetry-collector', () => {
  function runLocalProbe(env: Record<string, string | undefined>): HcRunner {
    return {
      machineLs: vi.fn(),
      execOnNode: vi.fn(
        async (_node: string, command: readonly string[]): Promise<HcExecResult> => {
          const script = command[2] ?? '';
          const res = spawnSync('sh', ['-c', script], {
            encoding: 'utf8',
            env: { ...process.env, ...env },
          });
          return {
            stdout: res.stdout,
            stderr: res.stderr,
            exitCode: res.status ?? 1,
            durationMs: 10,
          };
        },
      ),
    };
  }

  it('emits warn (NEVER pass) when collector script exists on disk but statusLine is not configured', async () => {
    const tmp = makeTempDir('kraal-e3-17-fileonly-');
    const home = join(tmp, 'home');
    const binDir = join(home, '.local/share/kraal/telemetry/bin');
    const claudeDir = join(home, '.claude');
    const agyDir = join(home, '.gemini/antigravity-cli');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    // Collector binary is on disk and executable, but settings.json points elsewhere
    const installed = join(binDir, 'kraal-telemetry-statusline');
    copyFileSync(statuslineScript, installed);
    chmodSync(installed, 0o755);
    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'echo other-hook' } }),
      'utf8',
    );

    const hc = runLocalProbe({
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      AGY_CONFIG_DIR: agyDir,
    });
    const result = await checkTelemetryCollector('node-1', hc);

    expect(result.id).toBe('telemetry-collector');
    expect(result.status).toBe('warn');
    expect(result.reasonCode).toBe(CHECK_REASON_CODES.TELEMETRY_NOT_CONFIGURED);
    expect(result.value).toEqual({
      configuredHarnesses: [],
      harnesses: { claude: 'not_configured', agy: 'absent' },
    });
  });

  it('emits pass ONLY when statusLine actively points to an executable kraal-telemetry-statusline', async () => {
    const tmp = makeTempDir('kraal-e3-17-active-');
    const home = join(tmp, 'home');
    const configHome = join(tmp, 'config');
    const binDir = join(tmp, 'bin');
    const claudeDir = join(home, '.claude');
    const agyDir = join(home, '.gemini/antigravity-cli');
    mkdirSync(claudeDir, { recursive: true });

    const env = {
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      CLAUDE_CONFIG_DIR: claudeDir,
      AGY_CONFIG_DIR: agyDir,
    };

    const inst = spawnSync(installScript, ['--claude', '--bin-dir', binDir], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    expect(inst.status).toBe(0);

    const hc = runLocalProbe(env);
    const result = await checkTelemetryCollector('node-1', hc);

    expect(result.status).toBe('pass');
    expect(result.reasonCode).toBe(CHECK_REASON_CODES.TELEMETRY_CONFIGURED);
    expect(result.summary).toContain('claude');
    expect(result.value).toEqual({
      configuredHarnesses: ['claude'],
      harnesses: { claude: 'configured', agy: 'absent' },
    });

    // If the collector binary is removed/non-executable, it must downgrade to warn
    chmodSync(join(binDir, 'kraal-telemetry-statusline'), 0o644);
    const afterChmod = await checkTelemetryCollector('node-1', hc);
    expect(afterChmod.status).toBe('warn');
    expect(afterChmod.reasonCode).toBe(CHECK_REASON_CODES.TELEMETRY_NOT_CONFIGURED);
    expect(afterChmod.value).toEqual({
      configuredHarnesses: [],
      harnesses: { claude: 'script_missing', agy: 'absent' },
    });
  });

  it('never leaks /home paths, emails, IPs, or secrets from settings.json or exec errors', async () => {
    const tmp = makeTempDir('kraal-e3-17-privacy-');
    const home = join(tmp, 'home/alice');
    const claudeDir = join(home, '.claude');
    const agyDir = join(home, '.gemini/antigravity-cli');
    mkdirSync(claudeDir, { recursive: true });

    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({
        email: 'alice@corp.example',
        token: 'ghp_1234567890abcdefSECRET',
        host: '198.51.100.42',
        statusLine: {
          type: 'command',
          command: '/home/alice/.local/bin/other-statusline',
        },
      }),
      'utf8',
    );

    const hc = runLocalProbe({
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      AGY_CONFIG_DIR: agyDir,
    });
    const result = await checkTelemetryCollector('node-1', hc);
    const serialized = JSON.stringify(result);

    expect(result.status).toBe('warn');
    expect(serialized).not.toContain('/home/alice');
    expect(serialized).not.toContain('alice@corp.example');
    expect(serialized).not.toContain('ghp_1234567890abcdefSECRET');
    expect(serialized).not.toContain('198.51.100.42');

    // Verify probe script itself emits only closed-set enum keys
    const probeRes = spawnSync('sh', ['-c', TELEMETRY_COLLECTOR_SCRIPT], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claudeDir, AGY_CONFIG_DIR: agyDir },
    });
    expect(probeRes.stdout).toBe('TELEMETRY_CLAUDE=not_configured\nTELEMETRY_AGY=absent\n');
  });

  it('wires telemetry-collector into runNodeChecks as skipped info when transport fails', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () => ({
        stdout: JSON.stringify({ machines: [] }),
        stderr: '',
        exitCode: 0,
        durationMs: 5,
      })),
      execOnNode: vi.fn(),
    };

    const report = await runNodeChecks('missing-node', hc);
    expect(report.checks).toHaveLength(8);
    const telemetry = report.checks.find((c) => c.id === 'telemetry-collector');
    expect(telemetry).toBeDefined();
    expect(telemetry?.status).toBe('info');
    expect(telemetry?.reasonCode).toBe(CHECK_REASON_CODES.SKIPPED_TRANSPORT_UNAVAILABLE);
    expect(hc.execOnNode).not.toHaveBeenCalled();
  });

  it('treats statusLine.enabled === false as not_configured (warn) and reads default ~/.gemini/antigravity-cli/settings.json', async () => {
    const tmp = makeTempDir('kraal-e3-17-agy-enabled-');
    const home = join(tmp, 'home');
    const binDir = join(tmp, 'bin');
    const agyDir = join(home, '.gemini/antigravity-cli');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const installed = join(binDir, 'kraal-telemetry-statusline');
    copyFileSync(statuslineScript, installed);
    chmodSync(installed, 0o755);

    const agySettings = join(agyDir, 'settings.json');
    writeFileSync(
      agySettings,
      JSON.stringify({
        statusLine: {
          type: 'command',
          command: `${installed} agy`,
          enabled: false,
        },
      }),
      'utf8',
    );

    const env: Record<string, string | undefined> = {
      HOME: home,
      CLAUDE_CONFIG_DIR: undefined,
      AGY_CONFIG_DIR: undefined,
    };
    const hc = runLocalProbe(env);

    const disabledRes = await checkTelemetryCollector('node-1', hc);
    expect(disabledRes.status).toBe('warn');
    expect(disabledRes.reasonCode).toBe(CHECK_REASON_CODES.TELEMETRY_NOT_CONFIGURED);
    expect(disabledRes.value).toEqual({
      configuredHarnesses: [],
      harnesses: { claude: 'absent', agy: 'not_configured' },
    });

    writeFileSync(
      agySettings,
      JSON.stringify({
        statusLine: {
          type: 'command',
          command: `${installed} agy`,
          enabled: true,
        },
      }),
      'utf8',
    );

    const enabledRes = await checkTelemetryCollector('node-1', hc);
    expect(enabledRes.status).toBe('pass');
    expect(enabledRes.reasonCode).toBe(CHECK_REASON_CODES.TELEMETRY_CONFIGURED);
    expect(enabledRes.value).toEqual({
      configuredHarnesses: ['agy'],
      harnesses: { claude: 'absent', agy: 'configured' },
    });
  });
});

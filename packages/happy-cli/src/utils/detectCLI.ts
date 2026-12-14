import os from 'os';
import { accessSync, constants, existsSync, statSync, type Stats } from 'fs';
import { extname, join } from 'path';
import { findAgyBin } from '@/agy/constants';
import { findDshBin } from '@/dsh/constants';

export interface CLIAvailability {
  claude: boolean;
  codex: boolean;
  gemini: boolean;
  openclaw: boolean;
  agy: boolean;
  dsh: boolean;
  codebuddy?: boolean;
  detectedAt: number;
}

// Kept local to the running daemon. Never publish filesystem identities in machine metadata.
export type DispatchExecutables = Partial<Record<'claude' | 'codex' | 'agy' | 'codebuddy', string>>;

const WIN32_EXEC_EXTS = ['.exe', '.cmd', '.bat', '.com'];

function windowsSearchDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | undefined) => {
    const cleaned = (dir || '').trim().replace(/^"(.*)"$/, '$1');
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(cleaned);
  };
  const rawPath = env.PATH || env.Path || '';
  for (const part of rawPath.split(';')) add(part);
  const home = env.USERPROFILE || os.homedir();
  if (env.APPDATA) add(join(env.APPDATA, 'npm'));
  if (home) {
    add(join(home, 'AppData', 'Roaming', 'npm'));
    add(join(home, '.local', 'bin'));
    add(join(home, '.cargo', 'bin'));
  }
  if (env.LOCALAPPDATA) {
    add(join(env.LOCALAPPDATA, 'Programs', 'antigravity-cli'));
  }
  return dirs;
}

/**
 * Pure-Node Windows executable resolver (no PowerShell spawn, no false positives).
 * Resolves explicit paths or PATH/common-user-bin executables (.exe/.cmd/.bat/.com).
 */
export function findWindowsExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; stat: Stats } | null {
  const tryFile = (candidate: string) => {
    try {
      const stat = statSync(candidate, { throwIfNoEntry: false });
      if (stat?.isFile()) return { file: candidate, stat };
    } catch { /* inaccessible */ }
    return null;
  };

  const hasPathSep = command.includes('\\') || command.includes('/');
  const hasExt = extname(command).length > 0;
  const exts = hasExt ? [''] : WIN32_EXEC_EXTS;

  if (hasPathSep) {
    for (const ext of exts) {
      const hit = tryFile(command + ext);
      if (hit) return hit;
    }
    return null;
  }

  for (const dir of windowsSearchDirs(env)) {
    for (const ext of exts) {
      const hit = tryFile(join(dir, command + ext));
      if (hit) return hit;
    }
  }
  return null;
}

export function detectCLIAvailability(executables?: DispatchExecutables, scope: 'all' | 'dispatch' = 'all'): CLIAvailability {
  if (os.platform() === 'win32') return detectWindows(executables, scope === 'dispatch');
  return detectPosix(executables, scope === 'dispatch');
}

function detectPosix(executables: DispatchExecutables | undefined, dispatchOnly: boolean): CLIAvailability {
  // Check what spawn can execute from this service's environment, not a login
  // shell. A directory or non-executable shadowing a later binary is not a CLI.
  const path = (process.env.PATH ?? '/usr/bin:/bin').split(':');
  const commandExists = (command: string, agent?: keyof DispatchExecutables): boolean => {
    const candidates = command.includes('/') ? [command] : path.map(dir => join(dir, command));
    for (const file of candidates) {
      try {
        const stat = statSync(file, { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        accessSync(file, constants.X_OK);
        if (agent && executables) executables[agent] = JSON.stringify([file, stat.dev, stat.ino, stat.mtimeMs]);
        return true;
      } catch { /* inaccessible to the service user */ }
    }
    return false;
  };
  const claude = commandExists('claude', 'claude');
  const codex = commandExists('codex', 'codex');
  const agyBin = findAgyBin();
  const agy = !!agyBin && commandExists(agyBin, 'agy');
  const codebuddy = commandExists('codebuddy', 'codebuddy');
  // Do not search the full WSL/Windows PATH for unrelated tools on every RPC.
  if (dispatchOnly) return { claude, codex, agy, codebuddy, gemini: false, openclaw: false, dsh: false, detectedAt: Date.now() };
  const gemini = commandExists('gemini');
  const dsh = findDshBin() !== undefined;

  // OpenClaw: check command, config file, or env var
  const openclawCommand = commandExists('openclaw');
  const openclawConfig = existsSync(join(os.homedir(), '.openclaw', 'openclaw.json'));
  const openclawEnv = !!process.env.OPENCLAW_GATEWAY_URL;
  const openclaw = openclawCommand || openclawConfig || openclawEnv;

  return { claude, codex, gemini, openclaw, agy, dsh, codebuddy, detectedAt: Date.now() };
}

export function detectWindows(
  executables?: DispatchExecutables,
  dispatchOnly = false,
  env: NodeJS.ProcessEnv = process.env,
): CLIAvailability {
  const commandExists = (command: string, agent?: keyof DispatchExecutables): boolean => {
    const hit = findWindowsExecutable(command, env);
    if (!hit) return false;
    if (agent && executables) {
      executables[agent] = JSON.stringify([hit.file, hit.stat.dev, hit.stat.ino, hit.stat.mtimeMs]);
    }
    return true;
  };

  const claude = commandExists('claude', 'claude');
  const codex = commandExists('codex', 'codex');
  const agyBin = findAgyBin();
  const agy = !!agyBin && commandExists(agyBin, 'agy');
  const codebuddy = commandExists('codebuddy', 'codebuddy');
  if (dispatchOnly) {
    return { claude, codex, agy, codebuddy, gemini: false, openclaw: false, dsh: false, detectedAt: Date.now() };
  }

  const gemini = commandExists('gemini');
  const dsh = findDshBin() !== undefined;

  // OpenClaw: check command, config file, or env var
  const openclawCommand = commandExists('openclaw');
  const openclawConfig = existsSync(join(env.USERPROFILE || os.homedir(), '.openclaw', 'openclaw.json'));
  const openclawEnv = !!env.OPENCLAW_GATEWAY_URL;
  const openclaw = openclawCommand || openclawConfig || openclawEnv;

  return { claude, codex, gemini, openclaw, agy, dsh, codebuddy, detectedAt: Date.now() };
}

import os from 'os';
import { accessSync, constants, existsSync, statSync } from 'fs';
import { join } from 'path';
import { findAgyBin } from '@/agyStream/constants';
import { findDshBin } from '@/dsh/constants';
import { findWindowsExecutable } from './findWindowsExecutable';

export { findWindowsExecutable };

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

export function detectCLIAvailability(executables?: DispatchExecutables, scope: 'all' | 'dispatch' = 'all', only?: 'codex' | 'claude'): CLIAvailability {
  if (os.platform() === 'win32') return detectWindows(executables, scope === 'dispatch');
  return detectPosix(executables, scope === 'dispatch', only);
}

function detectPosix(executables: DispatchExecutables | undefined, dispatchOnly: boolean, only?: 'codex' | 'claude'): CLIAvailability {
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
  if (dispatchOnly && only) return {
    claude: false, codex: false, agy: false, codebuddy: false, gemini: false, openclaw: false, dsh: false,
    [only]: commandExists(only, only), detectedAt: Date.now(),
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

import os from 'node:os';
import { statSync, type Stats } from 'node:fs';
import { extname, join } from 'node:path';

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
 * Pure-Node Windows executable resolver (no cmd.exe/where or PowerShell spawn).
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

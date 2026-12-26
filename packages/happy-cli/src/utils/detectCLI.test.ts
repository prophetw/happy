import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { findAgyBin } from '@/agyStream/constants';
import { findDshBin } from '@/dsh/constants';
import { detectCLIAvailability, findWindowsExecutable } from './detectCLI';

vi.mock('@/agyStream/constants', () => ({ findAgyBin: vi.fn() }));
vi.mock('@/dsh/constants', () => ({ findDshBin: vi.fn() }));

const mockedFindAgyBin = vi.mocked(findAgyBin);
const mockedFindDshBin = vi.mocked(findDshBin);

describe.skipIf(process.platform === 'win32')('POSIX CLI availability detection', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(os.tmpdir(), 'happy-detect-'));
    vi.stubEnv('PATH', dir);
    mockedFindAgyBin.mockReset();
    mockedFindAgyBin.mockReturnValue(undefined);
    mockedFindDshBin.mockReset();
    mockedFindDshBin.mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses only executable files in the live service PATH, including CodeBuddy', () => {
    const other = join(dir, 'login-bin');
    mkdirSync(other);
    const binary = join(other, 'codebuddy');
    writeFileSync(binary, '#!/bin/sh\nexit 0', { mode: 0o755 });
    expect(detectCLIAvailability().codebuddy).toBe(false);
    mkdirSync(join(dir, 'codebuddy'));
    vi.stubEnv('PATH', dir + ':' + other);
    const identities = {};
    expect(detectCLIAvailability(identities).codebuddy).toBe(true);
    expect(identities).toHaveProperty('codebuddy');
    chmodSync(binary, 0o644);
    expect(detectCLIAvailability().codebuddy).toBe(false);
    chmodSync(binary, 0o755);
    expect(detectCLIAvailability().codebuddy).toBe(true);
    unlinkSync(binary);
    expect(detectCLIAvailability().codebuddy).toBe(false);
  });

  it('reports Antigravity only when its executable resolver finds an installation', () => {
    expect(detectCLIAvailability().agy).toBe(false);

    mockedFindAgyBin.mockReturnValue(process.execPath);

    expect(detectCLIAvailability().agy).toBe(true);
  });

  it('reports DeepSeek only when its executable resolver finds an installation', () => {
    expect(detectCLIAvailability().dsh).toBe(false);

    mockedFindDshBin.mockReturnValue('/home/person/.local/bin/dsh');

    expect(detectCLIAvailability().dsh).toBe(true);
  });
});

describe('Windows pure-Node executable discovery', () => {
  it('finds .exe/.cmd/.bat binaries in search directories and ignores subdirectories', () => {
    const dir = mkdtempSync(join(os.tmpdir(), 'happy-detect-win-'));
    try {
      mkdirSync(join(dir, 'claude.exe'));
      const cmdPath = join(dir, 'claude.cmd');
      writeFileSync(cmdPath, '@echo off\r\n');
      const exePath = join(dir, 'codex.exe');
      writeFileSync(exePath, 'MZ');

      const env = { PATH: dir, PATHEXT: '.EXE;.CMD;.BAT;.COM' };
      expect(findWindowsExecutable('codex', env)?.file).toBe(exePath);
      expect(findWindowsExecutable('claude', env)?.file).toBe(cmdPath);
      expect(findWindowsExecutable('missing-cli', env)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

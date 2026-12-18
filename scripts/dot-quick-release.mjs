#!/usr/bin/env node
/**
 * Thin Happy repo entrypoint for 4090Wsl2 one-command incremental release.
 * Locates sibling ../testLoop (or TESTLOOP_ROOT / TESTLOOP_REPO_DIR) and delegates
 * directly to TestLoop's `scripts/dot-quick-release.mjs` with canonical Linux Node PATH,
 * ensuring both Happy and TestLoop execute the exact same implementation via `pnpm run dot:release`.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const happyRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const rawArgs = process.argv.slice(2);
const forwarded = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;

function resolveNodeBin(home = homedir()) {
  const candidates = [
    join(home, '.local/share/pnpm/nodejs/22.22.0/bin/node'),
    join(home, '.local/share/pnpm/node'),
    join(home, '.local/node/bin/node'),
    process.execPath,
  ];
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch { /* try next */ }
  }
  return process.execPath;
}

const candidates = [];
for (const envVar of [process.env.TESTLOOP_ROOT, process.env.TESTLOOP_REPO_DIR]) {
  if (envVar?.trim()) candidates.push(resolve(envVar.trim()));
}
candidates.push(resolve(happyRoot, '../testLoop'));

let testLoopRoot = '';
for (const candidate of candidates) {
  if (existsSync(join(candidate, 'scripts', 'dot-quick-release.mjs'))) {
    testLoopRoot = realpathSync(candidate);
    break;
  }
}

if (!testLoopRoot) {
  console.error(
    `未在固定位置找到 TestLoop 统一发布脚本（已检查：${candidates.join('、')}）。\n`
    + `请将 TestLoop 检出到 ${resolve(happyRoot, '../testLoop')}，或设置 TESTLOOP_ROOT。`,
  );
  process.exit(1);
}

const nodeBin = resolveNodeBin();
const home = homedir();
const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
const preferredDirs = [
  dirname(nodeBin),
  join(home, '.local/share/pnpm'),
  join(home, '.local/node/bin'),
  join(home, '.local/bin'),
].filter(dir => existsSync(dir));
const existingPath = String(process.env.PATH ?? '')
  .split(':')
  .filter(Boolean)
  .filter(entry => !entry.startsWith('/mnt/c/') && !entry.startsWith('/mnt/C/'));
const mergedPath = [...new Set([...preferredDirs, ...existingPath, '/usr/local/bin', '/usr/bin', '/bin'])].join(':');

const child = spawn(nodeBin, [join(testLoopRoot, 'scripts', 'dot-quick-release.mjs'), ...forwarded], {
  cwd: testLoopRoot,
  env: {
    ...process.env,
    PATH: mergedPath,
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${join(runtime, 'bus')}`,
    TESTLOOP_E2E_HAPPY_REPO: happyRoot,
    npm_config_registry: 'https://registry.npmmirror.com',
    COREPACK_NPM_REGISTRY: 'https://registry.npmmirror.com',
  },
  stdio: 'inherit',
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}

child.on('error', err => {
  console.error(`启动统一发布脚本失败：${err.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});

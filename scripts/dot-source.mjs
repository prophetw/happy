#!/usr/bin/env node
/**
 * Thin Happy repo entrypoint for starting/stopping Happy + TestLoop from Linux/WSL source.
 * Deterministically locates sibling ../testLoop (or TESTLOOP_REPO_DIR / --testloop-dir)
 * and delegates to TestLoop's `scripts/start.mjs dot <up|down>` without duplicating orchestration logic.
 */
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const happyRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const rawArgs = process.argv.slice(2);
const action = rawArgs[0] === 'down' ? 'down' : 'up';
const restRaw = rawArgs[0] === 'up' || rawArgs[0] === 'down' ? rawArgs.slice(1) : rawArgs;
const rest = restRaw[0] === '--' ? restRaw.slice(1) : restRaw;

let explicitTestLoop = '';
const forwarded = [];
for (let i = 0; i < rest.length; i += 1) {
  const token = rest[i];
  if (token === '--testloop-dir' && rest[i + 1]) {
    explicitTestLoop = rest[++i];
    continue;
  }
  forwarded.push(token);
}

const candidates = [];
if (explicitTestLoop.trim()) {
  candidates.push(resolve(explicitTestLoop.trim()));
} else if (process.env.TESTLOOP_REPO_DIR?.trim()) {
  candidates.push(resolve(process.env.TESTLOOP_REPO_DIR.trim()));
} else {
  candidates.push(resolve(happyRoot, '../testLoop'));
}

let testLoopRoot = '';
for (const candidate of candidates) {
  if (existsSync(join(candidate, 'scripts', 'start.mjs')) && existsSync(join(candidate, 'src', 'dot-source.ts'))) {
    testLoopRoot = realpathSync(candidate);
    break;
  }
}

if (!testLoopRoot) {
  console.error(
    `未在固定位置找到 TestLoop 仓库（已检查：${candidates.join('、')}）。\n` +
      `请将 TestLoop 检出到 ${resolve(happyRoot, '../testLoop')}，或传入 --testloop-dir <路径> / 设置 TESTLOOP_REPO_DIR。`,
  );
  process.exit(1);
}

const childArgs = [join(testLoopRoot, 'scripts', 'start.mjs'), 'dot', action];
if (action === 'up' && !forwarded.includes('--happy-dir')) {
  childArgs.push('--happy-dir', happyRoot);
}
childArgs.push(...forwarded);

const child = spawn(process.execPath, childArgs, {
  cwd: testLoopRoot,
  env: process.env,
  stdio: 'inherit',
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}

child.on('error', err => {
  console.error(`启动 TestLoop 失败：${err.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});

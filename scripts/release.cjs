#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const result = spawnSync(require('node:path').join(__dirname, 'happy-release'), process.argv.slice(2), { stdio: 'inherit' });
process.exitCode = result.status ?? 1;

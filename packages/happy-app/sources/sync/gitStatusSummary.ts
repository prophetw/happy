import { z } from 'zod';
import type { GitStatus } from './storageTypes';

// The existing bash RPC buffers stdout and stderr. Stream Git's records on the
// CLI host, returning only counters. Keep paths out of the command (RPC cwd)
// and use a fixed, single-line command for both /bin/sh and cmd.exe.
export const gitStatusCommand = `node -e "` + String.raw`
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const s = { upstreamBranch: null, aheadCount: 0, behindCount: 0, stashCount: 0,
    isDirty: false, stagedCount: 0, modifiedCount: 0, untrackedCount: 0 };
function git(args, accept) {
    return new Promise((resolve, reject) => {
        const child = spawn('git', ['--no-optional-locks', ...args], {
            env: { ...process.env, LC_ALL: 'C' }, windowsHide: true, timeout: 10000
        });
        let invalid = false, notRepo = false;
        child.on('error', reject);
        child.stdout.on('error', reject);
        child.stderr.on('error', reject);
        createInterface({ input: child.stdout }).on('line', line => {
            if (!accept(line)) invalid = true;
        }).on('error', reject);
        createInterface({ input: child.stderr }).on('line', line => {
            if (line.startsWith('fatal: not a git repository')) notRepo = true;
            if (/could not open directory|unable to access|Permission denied/.test(line)) invalid = true;
        }).on('error', reject);
        child.on('close', code => {
            if (code === 128 && notRepo && args[0] === 'status' && !invalid) return resolve(false);
            if (code !== 0 || invalid) return reject();
            resolve(true);
        });
    });
}
function status(line) {
    if (line.startsWith('# branch.head ')) s.branch = line.slice(14);
    else if (line.startsWith('# branch.upstream ')) s.upstreamBranch = line.slice(18);
    else if (line.startsWith('# branch.ab ')) {
        const parts = line.split(' ');
        s.aheadCount = Number(parts[2]);
        s.behindCount = -Number(parts[3]);
    } else if (line.startsWith('# stash ')) s.stashCount = Number(line.slice(8));
    else if (line.startsWith('? ')) { s.isDirty = true; s.untrackedCount++; }
    else if (/^[12u] [A-Z.]{2} /.test(line)) {
        s.isDirty = true;
        if (line[2] !== '.') s.stagedCount++;
        if (line[2] === 'M' || line[3] === 'M') s.modifiedCount++;
    } else return line.startsWith('# ') || line.startsWith('! ');
    return true;
}
async function diff(options, key) {
    let added = 0, removed = 0;
    await git(['diff', '--no-ext-diff', '--numstat', ...options], line => {
        const [a, b] = line.split('\t', 2);
        if (a === '-' && b === '-') return true;
        if (!a || !b) return false;
        added += Number(a);
        removed += Number(b);
        return true;
    });
    s[key + 'LinesAdded'] = added;
    s[key + 'LinesRemoved'] = removed;
}
async function run() {
    if (!await git(['status', '--porcelain=v2', '--branch', '--show-stash', '--untracked-files=all'], status))
        return console.log('null');
    await diff([], 'unstaged');
    await diff(['--cached'], 'staged');
    console.log(JSON.stringify(s));
}
run().catch(() => { process.exitCode = 1; });
`.trim().replace(/\s*\n\s*/g, ' ') + '"';

const count = z.number().int().nonnegative().safe();
const summary = z.object({
    branch: z.string().min(1), upstreamBranch: z.string().nullable(),
    aheadCount: count, behindCount: count, stashCount: count,
    isDirty: z.boolean(), stagedCount: count, modifiedCount: count, untrackedCount: count,
    stagedLinesAdded: count, stagedLinesRemoved: count, unstagedLinesAdded: count, unstagedLinesRemoved: count,
});

export function parseGitStatusSummary(stdout: string): GitStatus | null {
    const value = summary.nullable().parse(JSON.parse(stdout));
    if (!value) return null;
    const linesAdded = value.stagedLinesAdded + value.unstagedLinesAdded;
    const linesRemoved = value.stagedLinesRemoved + value.unstagedLinesRemoved;
    return {
        ...value,
        branch: ['(detached)', '(initial)'].includes(value.branch) ? null : value.branch,
        linesAdded, linesRemoved, linesChanged: linesAdded + linesRemoved,
        lastUpdatedAt: Date.now(),
    };
}

import { execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitStatusCommand, parseGitStatusSummary } from './gitStatusSummary';

describe('Git summary over the buffered shell RPC', () => {
    let cwd: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    const summary = () => parseGitStatusSummary(execSync(gitStatusCommand, { cwd, encoding: 'utf8' }));
    beforeEach(() => {
        cwd = mkdtempSync(join(tmpdir(), 'git status '));
        git('init', '-q', '-b', 'main');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.invalid');
        git('config', 'commit.gpgsign', 'false');
    });
    afterEach(() => rmSync(cwd, { recursive: true, force: true }));

    it('counts each file once with both staged and unstaged changes, binary and quoted names', () => {
        expect(summary()).toMatchObject({ branch: 'main', isDirty: false, linesChanged: 0 });
        const path = join(cwd, 'one');
        writeFileSync(path, 'a\n');
        git('add', '.');
        git('commit', '-qm', 'fixture');
        git('update-ref', 'refs/heads/base', 'HEAD');
        git('branch', '--set-upstream-to=base');
        writeFileSync(path, 'a\nb\n');
        writeFileSync(join(cwd, 'binary'), Buffer.from([0, 1, 2]));
        git('add', '.');
        writeFileSync(path, 'b\n');
        writeFileSync(join(cwd, '新\n文件'), '');
        expect(summary()).toMatchObject({
            branch: 'main', upstreamBranch: 'base', aheadCount: 0, behindCount: 0,
            isDirty: true, modifiedCount: 1, stagedCount: 2, untrackedCount: 1,
            stagedLinesAdded: 1, stagedLinesRemoved: 0, unstagedLinesAdded: 0, unstagedLinesRemoved: 1, linesChanged: 2,
        });
        git('add', '.');
        git('commit', '-qm', 'changes');
        git('update-ref', '--create-reflog', 'refs/stash', 'HEAD');
        git('checkout', '-q', '--detach');
        // Older Git releases omit the optional stash header in porcelain v2.
        const output = git('status', '--porcelain=v2', '--branch', '--show-stash');
        expect(summary()).toMatchObject({ branch: null, stashCount: output.includes('# stash 1') ? 1 : 0, isDirty: false });
    });

    it('streams status and both numstats beyond maxBuffer without dropping the tail', () => {
        const n = 4700;
        const file = (i: number) => join(cwd, 'f'.repeat(228) + i);
        for (let i = 0; i < n; i++) writeFileSync(file(i), 'one\n');
        const old = 'git status --porcelain=v2 --branch --show-stash --untracked-files=all';
        expect(() => execSync(old, { cwd })).toThrow(expect.objectContaining({ code: 'ENOBUFS' }));
        expect(summary()).toMatchObject({ isDirty: true, untrackedCount: n });
        git('add', '.');
        for (let i = 0; i < n; i++) writeFileSync(file(i), 'two\n');
        for (const args of ['', '--cached']) {
            expect(() => execSync('git diff --numstat ' + args, { cwd })).toThrow(expect.objectContaining({ code: 'ENOBUFS' }));
        }
        const output = execSync(gitStatusCommand, { cwd, encoding: 'utf8' });
        expect(output.length).toBeLessThan(500);
        expect(parseGitStatusSummary(output)).toMatchObject({
            isDirty: true, untrackedCount: 0, stagedCount: n, modifiedCount: n,
            stagedLinesAdded: n, unstagedLinesAdded: n, unstagedLinesRemoved: n, linesChanged: 3 * n,
        });
    }, 30000);

    it('distinguishes non-repositories from failed or incomplete commands', () => {
        expect(parseGitStatusSummary(execSync(gitStatusCommand, { cwd: tmpdir(), encoding: 'utf8' }))).toBeNull();
        expect(() => parseGitStatusSummary('{"isDirty":false}')).toThrow();
        expect(() => parseGitStatusSummary('')).toThrow();
        mkdirSync(join(cwd, 'bin'));
        writeFileSync(join(cwd, 'bin', 'git'), '#!/bin/sh\necho "# branch.head main"\n[ "$2" = status ]\n', { mode: 0o755 });
        expect(() => execSync(gitStatusCommand, { cwd, env: { ...process.env, PATH: join(cwd, 'bin') + ':' + process.env.PATH } }))
            .toThrow(expect.objectContaining({ status: 1 }));
    });
});

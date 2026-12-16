import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reviewTask, reviewArchives, queueEvidence } from './dot-storage-review.mjs';

const id = 'c'.repeat(64);
function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'dot-review-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

test('shared, sleeping, incomplete and unapproved workspaces remain protected', () => {
    const ws = { id, cwd: '/repo', temporaryDirectory: '/temp', execution: {}, stage: 'ready' };
    const proof = queueEvidence({ workspaces: [ws, { ...ws, id: 'other' }],
        tasks: [{ workspaceID: id, state: 'running', sleepLease: {} }] }, id);
    for (const reason of ['任务终态未确认', '存在休眠租约', '交付未确认', '共享目录或会话', '缺少永久回收登记'])
        assert(proof.reasons.includes(reason));
});

test('review honors the workspace fence and rejects a changed directory', t => {
    const root = fixture(t);
    const directory = join(root, 'temporary', id);
    mkdirSync(directory, { recursive: true });
    mkdirSync(join(root, 'workspace-locks'));
    const file = join(root, 'workspace-locks', id);
    writeFileSync(file, '', { mode: 0o600 });
    const workspace = { id, cwd: root, temporaryDirectory: directory, execution: { mode: 'worktree' } };
    const queue = { directory: root, transaction: (fn, readOnly) => {
        assert(readOnly);
        return fn({ workspaces: [workspace], tasks: [] });
    } };
    const fd = openSync(file, 'r');
    try {
        execFileSync('flock', ['-xn', '3'], { stdio: ['ignore','ignore','ignore',fd] });
        assert.throws(() => reviewTask(queue, id), /锁忙/);
    } finally { closeSync(fd); }
    assert.equal(reviewTask(queue, id).action, '保留');
    rmSync(directory, { recursive: true });
    symlinkSync(root, directory);
    assert.throws(() => reviewTask(queue, id), /目录身份/);
});

test('archive move never counts as release and hardlinked files count only once', t => {
    const root = fixture(t);
    const dir = join(root, id), a = join(dir, 'temporary'), b = join(dir, 'checkout');
    mkdirSync(a, { recursive: true });
    mkdirSync(b);
    writeFileSync(join(dir, 'RECOVERY.txt'), 'retained');
    writeFileSync(join(a, 'data'), Buffer.alloc(1024 ** 2));
    linkSync(join(a, 'data'), join(b, 'work'));
    const [row] = reviewArchives(root);
    assert.equal(row.allocatedBytes, [a, b, join(b, 'work')].reduce((n,p) => n + lstatSync(p).blocks * 512, 0));
    assert.equal(row.releasedBytes, 0);
    assert.equal(row.issue, undefined);
});

test('isolated Expo configuration uses no persistent transform or file map cache', () => {
    const output = execFileSync(process.execPath, ['-e', `
        const c = require('./packages/happy-app/metro.config.js');
        const cache = c.unstable_fileMapCacheManagerFactory();
        (async () => { await cache.write({}); console.log(JSON.stringify([c.cacheStores.length, await cache.read()])); await cache.end(); })();
    `], { env: { ...process.env, HAPPY_TASK_ID: '', CI: '1', EXPO_NO_DOTENV: '1' } });
    assert.deepEqual(JSON.parse(output), [0, null]);
});

test('single-host build refuses low space and clears only its own stage after success or failure', t => {
    const root = fixture(t);
    const home = fixture(t);
    const prior = 'happy-dot-build-' + process.getuid() + '-1';
    mkdirSync(join(root, prior));
    const source = join(root, 'export');
    mkdirSync(source);
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    mkdirSync(join(source, '_expo/static/js/web'), { recursive: true });
    writeFileSync(join(source, 'index.html'), '<script src="/_expo/static/js/web/index.js"></script>');
    const entry = join(source, '_expo/static/js/web/index.js');
    writeFileSync(entry, 'buildCommitSha:"' + revision + '"');
    writeFileSync(join(root, 'docker'), '#!/bin/sh\nexit "$DOCKER_RESULT"\n', { mode: 0o700 });
    const run = (reserve, result = 0) => spawnSync('bash', ['deploy/dot-single-host/build-images.sh', 'fixture', 'web'],
        { encoding: 'utf8', env: { ...process.env, PATH: root + ':' + process.env.PATH, HOME: home, TMPDIR: root, HAPPY_DOT_WEB_EXPORT: source,
            DOT_STORAGE_RESERVE_MIB: reserve, DOCKER_RESULT: String(result) } });
    assert.match(run('9999999').stderr, /Insufficient staging space/);
    assert.match(run('1').stderr, /Missing FlashList/);
    writeFileSync(entry, 'buildCommitSha:"' + revision + '";new DOMMatrixReadOnly(c);s.m22<0?h.bottom-l.bottom:l.top-h.top;' +
        'o=u.autoscrollToTopThreshold;i=t.getAbsoluteLastScrollOffset();if(!P.supportsOffsetCorrection&&i<=o)r.scrollTo(0)');
    assert.equal(run('1', 9).status, 9);
    for (let i = 0; i < 3; i++) {
        const r = run('1');
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(readdirSync(root).sort(), ['docker', 'export', prior]);
    }
});

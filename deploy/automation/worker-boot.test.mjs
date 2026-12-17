import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const hasTmpfiles = spawnSync('systemd-tmpfiles', ['--version']).status === 0;

test('the user boot rule creates the missing release lock and preserves its inode on replay',
    { skip: !hasTmpfiles }, t => {
    const runtime = mkdtempSync(join(tmpdir(), 'happy-boot-lock-'));
    t.after(() => rmSync(runtime, { recursive: true, force: true }));
    const lock = join(runtime, 'testloop-release-switch.lock');
    const config = join(runtime, 'lock.conf');
    copyFileSync(new URL('./happy-worker-lock.conf', import.meta.url), config);
    const boot = () => execFileSync('systemd-tmpfiles', ['--user', '--create', '--boot', '--prefix=' + runtime, config],
        { env: { ...process.env, XDG_RUNTIME_DIR: runtime } });
    boot();
    const info = statSync(lock);
    assert.equal(info.uid, process.getuid());
    assert.equal(info.mode & 0o777, 0o600);
    boot();
    assert.equal(statSync(lock).ino, info.ino);
});

test('a boot pass retires only this Happy home’s daemon ownership; a normal pass preserves it',
    { skip: !hasTmpfiles }, t => {
    const root = mkdtempSync(join(tmpdir(), 'happy-worker-boot-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'home/dev/.happy');
    const other = join(root, 'home/dev/.happy-dev');
    const configDir = join(root, 'etc/tmpfiles.d');
    for (const dir of [home, other, configDir]) mkdirSync(dir, { recursive: true });
    const source = new URL('./happy-automation-worker.tmpfiles.conf', import.meta.url);
    copyFileSync(source, join(configDir, 'happy-automation-worker.conf'));
    const files = ['daemon.state.json', 'daemon.state.json.lock'];
    for (const file of files) {
        writeFileSync(join(home, file), 'previous owner');
        writeFileSync(join(other, file), 'another daemon');
    }
    writeFileSync(join(home, 'sessions.json'), 'persistent sessions');

    const remove = (...flags) => execFileSync('systemd-tmpfiles', ['--root=' + root, '--remove', ...flags]);
    remove();
    for (const file of files) assert.equal(readFileSync(join(home, file), 'utf8'), 'previous owner');
    remove('--boot');
    for (const file of files) {
        assert.equal(existsSync(join(home, file)), false, file);
        assert.equal(readFileSync(join(other, file), 'utf8'), 'another daemon');
        writeFileSync(join(home, file), 'new owner');
    }
    remove();
    for (const file of files) assert.equal(readFileSync(join(home, file), 'utf8'), 'new owner');
    assert.equal(readFileSync(join(home, 'sessions.json'), 'utf8'), 'persistent sessions');
});

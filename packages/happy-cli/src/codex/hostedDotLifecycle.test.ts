import { afterEach, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { prepareHostedStorage, readHostedStorage, saveHostedStorage } from './hostedDotStorage';
import { prepareLocalCodexAuth, prepareHostedCodexAuth, recoverHostedDot, statusHostedDot, startHostedDot, prepareHostedDotClear, clearHostedDot, readHostedDotEventReceipt, createHostedDotEventReceiptReader, readHostedDotEpoch } from './hostedDotLifecycle';
import { AgyHostedDotConfig, checkHostedAgyHome, HOSTED_STATE_MAX_BYTES, hostedProducerIdentity, hash } from './hostedDotState';

const hooks = vi.hoisted(() => ({
    paths: new Map<number, string>(),
    onOpen: undefined as undefined | ((file: string) => void),
    onRead: undefined as undefined | ((file: string) => void),
}));
vi.mock('node:fs', async importOriginal => {
    const fs = await importOriginal<typeof import('node:fs')>();
    return { ...fs,
        openSync: (...args: Parameters<typeof fs.openSync>) => {
            const fd = fs.openSync(...args), file = String(args[0]); hooks.paths.set(fd, file); hooks.onOpen?.(file); return fd;
        },
        readSync: (fd: number, bytes: Buffer, offset: number, length: number, position: number | null) => {
            const size = fs.readSync(fd, bytes, offset, length, position); hooks.onRead?.(hooks.paths.get(fd) ?? ''); return size;
        },
        closeSync: (fd: number) => { hooks.paths.delete(fd); fs.closeSync(fd); },
    };
});
afterEach(() => { hooks.onOpen = hooks.onRead = undefined; hooks.paths.clear(); });

function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'lifecycle-read-'));
    const config = { version: 1 as const, dotId: randomUUID(), sessionId: 'fixture', happyHome: join(directory, 'happy'),
        serverUrl: 'https://relay.invalid', directory, executable: 'fixture', args: [], model: 'fixture', effort: 'xhigh' as const,
        provider: 'fixture', providerConfig: {}, instruction: 'fixture', codexHome: join(directory, 'codex'), environment: [] };
    const binding = { directory, dotId: config.dotId, sessionId: config.sessionId };
    prepareHostedStorage(directory);
    writeFileSync(join(directory, 'config.json'), JSON.stringify(config), { mode: 0o600 });
    return { directory, config, binding };
}
function replace(file: string, value: unknown, mode = 0o600) {
    const tmp = file + '.' + randomUUID(); writeFileSync(tmp, JSON.stringify(value), { mode }); chmodSync(tmp, mode); renameSync(tmp, file);
}
const login = (refresh_token: string, account_id = 'same') => ({ auth_mode: 'chatgpt', tokens: { refresh_token, account_id } });
it('switches the managed Dot between login and rotated keys without overwriting official auth', () => {
    const { directory, config } = fixture();
    try {
        vi.stubEnv('HOME', directory);
        vi.stubEnv('USERPROFILE', directory);
        mkdirSync(config.codexHome);
        mkdirSync(join(directory, '.codex'));
        const source = join(directory, '.codex', 'auth.json');
        const target = join(config.codexHome, 'auth.json');
        replace(source, login('original'));
        prepareLocalCodexAuth(config.codexHome);
        expect(readlinkSync(target)).toBe(source);
        prepareLocalCodexAuth(config.codexHome, 'first');
        prepareLocalCodexAuth(config.codexHome, 'second');
        expect(JSON.parse(readFileSync(target, 'utf8')).OPENAI_API_KEY).toBe('second');
        expect(JSON.parse(readFileSync(source, 'utf8'))).toEqual(login('original'));
        prepareLocalCodexAuth(config.codexHome);
        expect(readlinkSync(target)).toBe(source);
    } finally { vi.unstubAllEnvs(); rmSync(directory, { recursive: true }); }
});
it('migrates an old login and shares atomic token replacements and the native refresh lock across homes', () => {
    const { directory, config } = fixture();
    try {
        const source = join(directory, 'auth.json'), lock = join(directory, 'auth.lock');
        const homes = [config.codexHome, join(directory, 'second')];
        replace(source, login('current'));
        writeFileSync(lock, '');
        for (const home of homes) mkdirSync(home);
        replace(join(config.codexHome, 'auth.json'), login('stale'));
        writeFileSync(join(config.codexHome, 'auth.lock'), '');
        for (const home of homes) prepareHostedCodexAuth(home, source);
        replace(source, login('rotated'));
        for (const home of homes) {
            prepareHostedCodexAuth(home, source);
            expect(readlinkSync(join(home, 'auth.lock'))).toBe(lock);
            expect(readlinkSync(join(home, 'auth.json'))).toBe(source);
            expect(JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8'))).toEqual(login('rotated'));
        }
    } finally { rmSync(directory, { recursive: true, force: true }); }
});
it('keeps static keys private and refuses to replace a different account or follow unexpected links', () => {
    const { directory, config: { codexHome: home } } = fixture();
    try {
        mkdirSync(home);
        const source = join(directory, 'auth.json'), target = join(home, 'auth.json');
        replace(source, { OPENAI_API_KEY: 'fixture' });
        prepareHostedCodexAuth(home, source);
        expect(lstatSync(target).isFile()).toBe(true);
        replace(source, login('current'));
        replace(target, login('old', 'other'));
        expect(() => prepareHostedCodexAuth(home, source)).toThrow('hosted_auth_account_mismatch');
        expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(login('old', 'other'));
        replace(target, login('old'));
        symlinkSync(source, join(home, 'auth.lock'));
        expect(() => prepareHostedCodexAuth(home, source)).toThrow('hosted_auth_link_mismatch');
        expect(lstatSync(target).isFile()).toBe(true);
        rmSync(target);
        symlinkSync(join(directory, 'unexpected'), target);
        expect(() => prepareHostedCodexAuth(home, source)).toThrow('hosted_auth_link_mismatch');
        expect(JSON.parse(readFileSync(source, 'utf8'))).toEqual(login('current'));
    } finally { rmSync(directory, { recursive: true, force: true }); }
});
it('queries only the exact bound notification, distinguishing durable reception from native acceptance', () => {
    const f = fixture(), eventId = 'task-' + 'a'.repeat(64);
    const key = { ...f.binding, eventId, epoch: 3 };
    const save = (accepted: boolean) => saveHostedStorage(join(f.directory, 'state.json'), {
        version: 1, binding: hash(f.config), epoch: 3, threadId: 't1', creating: false, afterSeq: 0,
        status: 'ready', error: null, outputs: [], outputReceipts: [], controls: [],
        inputs: [{ epoch: 3, id: eventId, origin: 'task-result', text: 'fixture private',
            status: accepted ? 'completed' : 'queued', ...(accepted ? { acceptedAt: 42 } : {}) }],
    });
    try {
        save(false);
        expect(readHostedDotEventReceipt(key)).toEqual({ status: 'queued' });
        expect(readHostedDotEventReceipt({ ...key, epoch: 4 })).toBeUndefined();
        expect(readHostedDotEventReceipt({ ...key, eventId: 'task-' + 'b'.repeat(64) })).toBeUndefined();
        expect(() => readHostedDotEventReceipt({ ...key, sessionId: 'wrong' })).toThrow();
        const view = createHostedDotEventReceiptReader(f.binding);
        expect(readHostedDotEpoch(f.binding).epoch).toBe(3);
        save(true);
        expect(view(key)).toEqual({ status: 'queued' });
        expect(view({ ...key, epoch: 4 })).toBeUndefined();
        expect(readHostedDotEventReceipt(key)).toEqual({ status: 'completed', acceptedAt: 42 });
    } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

it('blocks an unverified AGY launch before creating the Dot directory', () => {
    const f = fixture();
    try {
        const directory = join(f.directory, 'new-dot');
        const config = { ...f.config, runner: 'agy', directory };
        expect(() => startHostedDot({ config, entrypoint: process.execPath })).toThrow('agy_hosted_acp_unverified');
        expect(existsSync(directory)).toBe(false);
        replace(join(f.directory, 'config.json'), { ...f.config, runner: 'agy' });
        expect(() => statusHostedDot(f.binding)).toThrow('agy_hosted_acp_unverified');
    } finally { rmSync(f.directory, { recursive: true, force: true }); }
});
it('clears only its bound AGY profile and preserves external authentication and other Dot homes', async () => {
    const f = fixture(), agyHome = join(f.directory, 'agy'), foreign = join(f.directory, 'other-agy');
    try {
        const config = AgyHostedDotConfig.parse({ ...f.binding, version: 1, happyHome: f.config.happyHome,
            serverUrl: f.config.serverUrl, instruction: 'fixture', runner: 'agy', executable: '/fixture/launcher',
            agyHome, model: 'claude-sonnet-5-5', effort: 'high' });
        replace(join(f.directory, 'config.json'), config);
        mkdirSync(agyHome); mkdirSync(foreign);
        checkHostedAgyHome(agyHome, config.dotId, config.directory, true);
        checkHostedAgyHome(foreign, randomUUID(), config.directory, true);
        mkdirSync(join(agyHome, 'hosted-profile')); mkdirSync(join(foreign, 'hosted-profile'));
        writeFileSync(join(agyHome, 'external-reference'), 'keep');
        const c = { ...f.binding, epoch: 1, agyHome, requestId: randomUUID() };
        await expect(prepareHostedDotClear({ ...c, agyHome: foreign })).rejects.toThrow('hosted_agy_home_unbound');
        await prepareHostedDotClear(c); clearHostedDot(c); clearHostedDot(c);
        expect(existsSync(join(agyHome, 'hosted-profile'))).toBe(false);
        expect(existsSync(join(agyHome, 'external-reference'))).toBe(true);
        expect(existsSync(join(foreign, 'hosted-profile'))).toBe(true);
    } finally { rmSync(f.directory, { recursive: true, force: true }); }
});
for (const target of ['config.json', 'reset-epoch.json'] as const) {
    for (const timing of ['onOpen', 'onRead'] as const) it(`${target}: ${timing} rename discards old bytes and reopens the current private inode`, () => {
        const f = fixture(), file = join(f.directory, target); let replacements = 0;
        if (target === 'reset-epoch.json') writeFileSync(file, JSON.stringify({ epoch: 2 }), { mode: 0o600 });
        try {
            hooks[timing] = path => {
                if (path !== file) return;
                hooks[timing] = undefined; replacements++;
                replace(file, target === 'config.json' ? f.config : { epoch: 2 });
            };
            const result = statusHostedDot(f.binding);
            expect(replacements).toBe(1);
            expect(result.status).toBe('not_started');
            expect(result.epoch).toBe(target === 'reset-epoch.json' ? 2 : 0);
        } finally { hooks.onOpen = hooks.onRead = undefined; rmSync(f.directory, { recursive: true, force: true }); }
    });
}
it('repeated config inode replacement fails after one full reopen', () => {
    const f = fixture(), file = join(f.directory, 'config.json'); let opens = 0;
    try {
        hooks.onOpen = path => { if (path === file) { opens++; replace(file, f.config); } };
        expect(() => statusHostedDot(f.binding)).toThrow('hosted_lifecycle_file_changed');
        expect(opens).toBe(2);
    } finally { hooks.onOpen = undefined; rmSync(f.directory, { recursive: true, force: true }); }
});
it('same-inode modification never retries or accepts an earlier descriptor snapshot', () => {
    const f = fixture(), file = join(f.directory, 'config.json'); let opens = 0;
    try {
        hooks.onOpen = path => { if (path === file) opens++; };
        hooks.onRead = path => {
            if (path !== file) return;
            hooks.onRead = undefined;
            writeFileSync(file, JSON.stringify({ ...f.config, sessionId: 'foreign-longer' }));
        };
        expect(() => statusHostedDot(f.binding)).toThrow('hosted_lifecycle_file_changed');
        expect(opens).toBe(1);
    } finally { hooks.onOpen = hooks.onRead = undefined; rmSync(f.directory, { recursive: true, force: true }); }
});
for (const invalid of ['mode', 'hardlink', 'symlink', 'size', 'json'] as const) it(`an invalid ${invalid} replacement cannot trigger a permissive retry`, () => {
    const f = fixture(), file = join(f.directory, 'config.json');
    try {
        hooks.onOpen = path => {
            if (path !== file) return;
            hooks.onOpen = undefined;
            replace(file, f.config, invalid === 'mode' ? 0o644 : 0o600);
            if (invalid === 'hardlink') linkSync(file, file + '.other');
            if (invalid === 'symlink') { renameSync(file, file + '.other'); symlinkSync(file + '.other', file); }
            if (invalid === 'size') writeFileSync(file, 'x'.repeat(HOSTED_STATE_MAX_BYTES + 1));
            if (invalid === 'json') writeFileSync(file, '{malformed');
        };
        expect(() => statusHostedDot(f.binding)).toThrow();
    } finally { hooks.onOpen = undefined; rmSync(f.directory, { recursive: true, force: true }); }
});

it('startHostedDot skips rewriting settings.json when unchanged and writes when modified', () => {
    const f = fixture(), entry = join(f.directory, 'entry.mjs');
    writeFileSync(entry, '', { mode: 0o600 });
    const owner = hostedProducerIdentity();
    writeFileSync(join(f.directory, 'owner.json'), JSON.stringify(owner), { mode: 0o600 });
    saveHostedStorage(join(f.directory, 'state.json'), {
        version: 1, binding: hash(f.config), epoch: 0, threadId: 't1', creating: false, afterSeq: 0,
        authority: { version: 1, producer: owner, revision: 1 },
        status: 'ready', error: null, inputs: [], outputs: [], outputReceipts: [], controls: [],
    });
    const settingsFile = join(f.directory, 'settings.json');
    try {
        startHostedDot({ config: f.config, entrypoint: entry, settings: { model: 'fixture', effort: 'xhigh' } });
        const first = lstatSync(settingsFile, { bigint: true });
        startHostedDot({ config: f.config, entrypoint: entry, settings: { model: 'fixture', effort: 'xhigh' } });
        const second = lstatSync(settingsFile, { bigint: true });
        expect(second.ino).toBe(first.ino);
        expect(second.mtimeNs).toBe(first.mtimeNs);
        startHostedDot({ config: f.config, entrypoint: entry, settings: { model: 'fixture', effort: 'low' } });
        const third = lstatSync(settingsFile, { bigint: true });
        expect(third.ino).not.toBe(first.ino);
    } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

it('clearHostedDot removes cached attachments directory along with runtime state', async () => {
    const f = fixture();
    const attachmentsDir = join(f.directory, 'attachments');
    try {
        mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(attachmentsDir, 'e0-s1-0.png'), 'png', { mode: 0o600 });
        mkdirSync(f.config.codexHome, { recursive: true, mode: 0o700 });
        const request = {
            directory: f.directory,
            dotId: f.config.dotId,
            sessionId: f.config.sessionId,
            requestId: randomUUID(),
            epoch: 1,
            codexHome: f.config.codexHome,
        };
        await prepareHostedDotClear(request);
        clearHostedDot(request);
        expect(existsSync(attachmentsDir)).toBe(false);
    } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

it.each(['settled', 'unknown', 'accepted', 'dispatching', 'queued', 'unacked', 'creating', 'other-error', 'user-stop'] as const)(
    'AGY startup instruction outage preserves the original session and %s input state', issue => {
        const f = fixture();
        try {
            const config = AgyHostedDotConfig.parse({ ...f.binding, version: 1, happyHome: f.config.happyHome,
                serverUrl: f.config.serverUrl, instruction: 'fixture', runner: 'agy', executable: '/fixture/launcher',
                agyHome: join(f.directory, 'agy'), model: 'claude-sonnet-5-5', effort: 'high' });
            replace(join(f.directory, 'config.json'), config);
            const file = join(f.directory, 'state.json');
            const status = issue === 'unknown' || issue === 'dispatching' || issue === 'accepted' || issue === 'queued' ? issue : 'completed';
            saveHostedStorage(file, { version: 1, binding: hash(config), epoch: 3, threadId: 'original', creating: issue === 'creating',
                afterSeq: 1, status: 'blocked', error: issue === 'other-error' ? 'hosted_input_unconfirmed' : 'hosted_global_instructions_unavailable',
                outputs: [{ localId: 'receipt', envelope: {}, sent: issue !== 'unacked' }], outputReceipts: [], controls: [],
                inputs: [{ seq: 1, id: 'input', text: 'fixture', status, turnId: 'turn' }] });
            if (issue === 'user-stop') replace(join(f.directory, 'control.json'), { id: 'user-stop-' + randomUUID(), action: 'stop' });
            const saved = readHostedStorage(file)!;
            expect(recoverHostedDot(f.binding).recovered).toBe(issue === 'settled');
            expect(readHostedStorage(file)).toEqual(issue === 'settled' ? { ...saved, status: 'starting', error: null } : saved);
            expect(recoverHostedDot(f.binding).recovered).toBe(false);
        } finally { rmSync(f.directory, { recursive: true, force: true }); }
    });

it.each(['fixed', 'old', 'started', 'different-model', 'other-platform'])(
    'recovers only pristine Windows Dots with a corrected custom model catalog (%s)', issue => {
        const f = fixture();
        try {
            const catalog = join(f.config.codexHome, 'models.json');
            mkdirSync(f.config.codexHome);
            replace(catalog, { models: [{ slug: issue === 'different-model' ? 'other' : f.config.model,
                default_reasoning_level: 'none', supported_reasoning_levels: issue === 'old' ? [] : [{ effort: 'none' }] }] });
            const config = { ...f.config, effort: 'none', providerConfig: { model_catalog_json: catalog } };
            replace(join(f.directory, 'config.json'), config);
            const file = join(f.directory, 'state.json');
            saveHostedStorage(file, { version: 1, binding: hash(config), epoch: 0,
                threadId: issue === 'started' ? 'thread' : null, creating: false, afterSeq: 3,
                status: 'blocked', error: 'hosted_model_effort_unsupported', outputs: [], outputReceipts: [], controls: [], inputs: [] });
            const prior = readHostedStorage(file)!;
            vi.stubGlobal('process', Object.create(process, { platform: { value: issue === 'other-platform' ? 'linux' : 'win32' } }));
            expect(recoverHostedDot(f.binding).recovered).toBe(issue === 'fixed');
            expect(readHostedStorage(file)).toEqual(issue === 'fixed' ? { ...prior, status: 'starting', error: null } : prior);
        } finally {
            vi.unstubAllGlobals();
            rmSync(f.directory, { recursive: true, force: true });
        }
    });

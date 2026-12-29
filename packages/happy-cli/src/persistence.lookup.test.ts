import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openSync, chmodSync, existsSync, fstatSync, fsyncSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archivePersistedSessionProcesses, markSessionStopped, persistCodexSleepSession, persistSession, readPersistedSession, readPersistedSessionProcess, readPersistedSessions, type PersistedSession } from './persistence';
import { observePersistedProcess } from './daemon/automationControl';

const config = vi.hoisted(() => ({ sessionsFile: '', logsDir: '/tmp', isDaemonProcess: false }));
const clock = vi.hoisted(() => ({ uptime: vi.fn(() => 365 * 24 * 60 * 60) }));
vi.mock('@/configuration', () => ({ configuration: config }));
vi.mock('node:fs', async original => {
    const actual = await original<typeof import('node:fs')>();
    return { ...actual, openSync: vi.fn(actual.openSync), fsyncSync: vi.fn(actual.fsyncSync), readFileSync: vi.fn(actual.readFileSync), statSync: vi.fn(actual.statSync) };
});
vi.mock('node:os', async original => {
    const actual = await original<typeof import('node:os')>();
    return { ...actual, uptime: clock.uptime, default: { ...actual, uptime: clock.uptime } };
});
let root: string;
const DAY = 86400000;
function record(overrides: Partial<PersistedSession> = {}): PersistedSession {
    return { encryptionKey: 'fixture-key', encryptionVariant: 'dataKey', seq: 1, metadataVersion: 1, agentStateVersion: 1,
        metadata: { hostPid: 12345, path: '/fixture/project' } as PersistedSession['metadata'], savedAt: Date.now(), ...overrides };
}
const write = (sessions: Record<string, unknown>, filename = config.sessionsFile) => writeFileSync(filename, JSON.stringify({ sessions }));
const reads = () => vi.mocked(readFileSync).mock.calls.filter(([filename]) => typeof filename === 'number' || filename === config.sessionsFile).length;
beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'happy-session-lookup-')); config.sessionsFile = join(root, 'sessions.json');
    vi.clearAllMocks(); clock.uptime.mockReturnValue(365 * 24 * 60 * 60);
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(Error('absent'), { code: 'ESRCH' }); });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it('parses one file generation once and probes only the requested session', () => {
    write(Object.fromEntries(Array.from({ length: 263 }, (_, i) => ['session-' + i, record()])));
    for (let i = 0; i < 20; i++) expect(readPersistedSession('session-100')?.encryptionKey).toBe('fixture-key');
    expect(reads()).toBe(1);
    expect(process.kill).toHaveBeenCalledTimes(20);
    expect(clock.uptime).toHaveBeenCalledTimes(20);
});

it.runIf(process.platform === 'linux')('shares unchanged index checks across process and key lookup', () => {
    write({ s1: record() });
    readPersistedSession('s1');
    readPersistedSessionProcess('s1');
    expect(readPersistedSession('s1')?.encryptionKey).toBe('fixture-key');
    expect(vi.mocked(openSync).mock.calls.filter(([path]) => path === config.sessionsFile)).toHaveLength(1);
});

it('computes boot time once for a full registry read', () => {
    write(Object.fromEntries(Array.from({ length: 263 }, (_, i) => ['session-' + i, record()])));
    expect(Object.keys(readPersistedSessions())).toHaveLength(263);
    expect(clock.uptime).toHaveBeenCalledTimes(1);
});

it('invalidates after an atomic replacement even if size and mtime are unchanged', () => {
    const before = record({ encryptionKey: 'first-key' }), after = { ...before, encryptionKey: 'other-key', metadata: { ...before.metadata, hostPid: 54321 } };
    write({ s1: before }); expect(readPersistedSession('s1')).toEqual(before);
    const stamp = statSync(config.sessionsFile), replacement = join(root, 'replacement'); write({ s1: after }, replacement);
    utimesSync(replacement, stamp.atime, stamp.mtime); renameSync(replacement, config.sessionsFile);
    expect(readPersistedSession('s1')).toEqual(after); expect(reads()).toBe(2);
});

it('detects an in-place rewrite with restored mtime', () => {
    const before = record({ encryptionKey: 'first-key' }), after = { ...before, encryptionKey: 'other-key' };
    write({ s1: before }); readPersistedSession('s1'); const stamp = statSync(config.sessionsFile);
    write({ s1: after }); utimesSync(config.sessionsFile, stamp.atime, stamp.mtime);
    expect(readPersistedSession('s1')).toEqual(after);
});

it('does not return a mixed generation when the file changes during a cache load', () => {
    const before = record(), after = record({ encryptionKey: 'replaced' }); write({ s1: before });
    const actual = vi.mocked(readFileSync).getMockImplementation()!;
    vi.mocked(readFileSync).mockImplementationOnce(((...args: Parameters<typeof readFileSync>) => {
        const replacement = join(root, 'replacement'); write({ s1: after }, replacement); renameSync(replacement, config.sessionsFile);
        return actual(...args);
    }) as typeof readFileSync);
    expect(readPersistedSession('s1')).toBeUndefined();
    expect(readPersistedSession('s1')).toEqual(after);
});

it('never serves cached keys after missing, corrupt, or unreadable state', () => {
    write({ s1: record() }); expect(readPersistedSession('s1')).toBeDefined();
    unlinkSync(config.sessionsFile); expect(readPersistedSession('s1')).toBeUndefined();
    writeFileSync(config.sessionsFile, '{broken'); expect(readPersistedSession('s1')).toBeUndefined();
    write({ s1: record({ encryptionKey: 'new-value' }) }); expect(readPersistedSession('s1')?.encryptionKey).toBe('new-value');
    chmodSync(config.sessionsFile, 0); expect(readPersistedSession('s1')).toBeUndefined();
    chmodSync(config.sessionsFile, 0o600); expect(readPersistedSession('s1')?.encryptionKey).toBe('new-value');
});

it('rechecks retention as time passes without rereading unchanged bytes', () => {
    const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now);
    write({ s1: record({ savedAt: now - 60 * DAY, lastAliveAt: now }) });
    expect(readPersistedSession('s1')).toBeDefined();
    vi.mocked(Date.now).mockReturnValue(now + 14 * DAY);
    expect(readPersistedSession('s1')).toBeUndefined(); expect(reads()).toBe(1);
});

it('retains process reconciliation across key expiry, pruning and a fresh file generation', () => {
    const old = record({ savedAt: Date.now() - 15 * DAY,
        metadata: { hostPid: 12345, machineId: 'machine', startedBy: 'daemon', startedFromDaemon: true, path: '/fixture/project' } as PersistedSession['metadata'] });
    write({ old });
    const processRecord = () => readPersistedSessionProcess('old');
    const status = () => observePersistedProcess(processRecord(), 'machine', Date.now() - 365 * DAY);
    expect(readPersistedSession('old')).toBeUndefined();
    expect(status()).toBe('stopped');
    persistSession('new', record());
    const bytes = readFileSync(config.sessionsFile, 'utf8');
    const stored = JSON.parse(bytes);
    expect(stored.sessions.old).toBeUndefined();
    expect(processRecord()).toEqual({ savedAt: old.savedAt,
        metadata: { hostPid: 12345, machineId: 'machine', startedBy: 'daemon', startedFromDaemon: true } });
    const replacement = join(root, 'restart'); writeFileSync(replacement, bytes); renameSync(replacement, config.sessionsFile);
    expect(status()).toBe('stopped');
    // A surviving/reused PID, group or permission error is still unknown.
    vi.mocked(process.kill).mockReturnValue(true); expect(status()).toBe('unknown');
    vi.mocked(process.kill).mockImplementation(pid => { if (pid < 0) return true; throw Object.assign(Error('gone'), { code: 'ESRCH' }); });
    expect(status()).toBe('unknown');
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(Error('denied'), { code: 'EPERM' }); });
    expect(status()).toBe('unknown');
    // A resumed session supersedes the archived identity, even before it stops.
    persistSession('old', { ...old, savedAt: Date.now(), metadata: { ...old.metadata, hostPid: 54321 } });
    expect(processRecord()?.metadata.hostPid).toBe(54321);
    // An older process rewrites the old registry, including a stale session.
    write({ old }); expect(processRecord()?.metadata.hostPid).toBe(54321);
    writeFileSync(config.sessionsFile, '{broken'); expect(processRecord()).toBeUndefined();
});

it('archives startup evidence before a surviving old-version writer removes expired keys', () => {
    const old = record({ savedAt: Date.now() - 15 * DAY,
        metadata: { hostPid: 12345, machineId: 'machine', startedBy: 'daemon', startedFromDaemon: true } as PersistedSession['metadata'] });
    write({ old }); archivePersistedSessionProcesses();
    // Old binaries only write {sessions}, and know nothing about the process archive.
    write({ other: record() });
    expect(observePersistedProcess(readPersistedSessionProcess('old'), 'machine', Date.now() - 365 * DAY)).toBe('stopped');
    expect(readPersistedSession('old')).toBeUndefined();
});

it('rechecks a live PID on every lookup and expires its key only when absence is confirmed', () => {
    write({ s1: record({ savedAt: Date.now() - 60 * DAY }) });
    vi.mocked(process.kill).mockReturnValue(true); expect(readPersistedSession('s1')).toBeDefined();
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(Error('gone'), { code: 'ESRCH' }); });
    expect(readPersistedSession('s1')).toBeUndefined(); expect(reads()).toBe(1);
});

it.each(['EPERM', 'EACCES'])('retains an old key when liveness remains unknown (%s)', code => {
    write({ s1: record({ savedAt: Date.now() - 60 * DAY }) });
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(Error('unverified'), { code }); });
    expect(readPersistedSession('s1')).toBeDefined();
});

it('never treats a pre-boot saved PID as its current owner', () => {
    write({ s1: record({ savedAt: Date.now() - 30 * DAY, lastAliveAt: Date.now() - 30 * DAY }) });
    clock.uptime.mockReturnValue(60); vi.mocked(process.kill).mockReturnValue(true);
    expect(readPersistedSession('s1')).toBeUndefined(); expect(process.kill).not.toHaveBeenCalled();
});

it('returns detached values so a caller cannot mutate the cached key or identity', () => {
    const saved = record(); write({ s1: saved }); const first = readPersistedSession('s1')!;
    first.encryptionKey = 'changed'; first.metadata.hostPid = 99999;
    expect(readPersistedSession('s1')).toEqual(saved);
});

it('observes same-process persist and stop writes immediately while retaining other live keys', () => {
    const old = record({ savedAt: Date.now() - 60 * DAY }); write({ s1: old });
    vi.mocked(process.kill).mockReturnValue(true); expect(readPersistedSession('s1')).toEqual(old);
    persistSession('s2', record({ encryptionKey: 'second' }));
    expect(readPersistedSession('s1')).toEqual(old); expect(readPersistedSession('s2')?.encryptionKey).toBe('second');
    markSessionStopped('s1'); vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(Error('gone'), { code: 'ESRCH' }); });
    expect(readPersistedSession('s1')?.lastAliveAt).toBeGreaterThan(Date.now() - 5000);
});

it('does not resolve inherited property names or salvage a globally corrupt registry', () => {
    write({ s1: record() }); expect(readPersistedSession('toString')).toBeUndefined();
    write({ s1: record(), broken: null }); expect(readPersistedSession('s1')).toBeUndefined();
});

it('durably retains a sleep checkpoint independently of ordinary stale sessions', () => {
    const old = record({ savedAt: Date.now() - 60 * DAY });
    write({ expired: old });
    const sleeping = { ...old, codexSleep: {
        phase: 'ready' as const, threadId: 'thread', afterSeq: 10, relayUrl: 'http://relay.test',
        ownerPid: 12345, ownerSavedAt: old.savedAt, archiveVersion: 0,
    } };
    persistCodexSleepSession('sleeping', sleeping);
    expect(statSync(config.sessionsFile).mode & 0o777).toBe(0o600);
    persistSession('new-session', record());
    expect(readPersistedSessions()).not.toHaveProperty('expired');
    expect(readPersistedSession('sleeping')).toEqual(sleeping);
    persistCodexSleepSession('sleeping', { ...sleeping, codexSleep: undefined });
    expect(readPersistedSession('sleeping')).toBeUndefined();
});

function readySleepRecord(): PersistedSession {
    return record({ codexSleep: {
        phase: 'ready', threadId: 'thread', afterSeq: 10, relayUrl: 'http://relay.test',
        ownerPid: 12345, ownerSavedAt: Date.now(), archiveVersion: 0,
    } });
}

it.skipIf(process.platform === 'win32')('distinguishes a pre-rename failure from an unconfirmed directory sync after rename', async () => {
    write({ 'other-session': record() });
    const initial = readFileSync(config.sessionsFile, 'utf8');
    const sleeping = readySleepRecord();
    vi.mocked(fsyncSync).mockImplementationOnce(() => { throw new Error('file sync failed'); });
    expect(() => persistCodexSleepSession('sleep', sleeping)).toThrow(expect.objectContaining({ code: 'CODEX_SLEEP_NOT_PUBLISHED' }));
    expect(readFileSync(config.sessionsFile, 'utf8')).toBe(initial);

    const { fsyncSync: sync } = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(fsyncSync).mockImplementation(fd => {
        if (fstatSync(fd).isDirectory()) throw new Error('directory sync failed');
        sync(fd);
    });
    try {
        expect(() => persistCodexSleepSession('sleep', sleeping)).toThrow(expect.objectContaining({ code: 'CODEX_SLEEP_PUBLISHED_UNCONFIRMED' }));
        expect(readPersistedSession('sleep', { strict: true })).toEqual(sleeping);
    } finally {
        vi.mocked(fsyncSync).mockImplementation(sync);
    }
    vi.mocked(fsyncSync).mockClear();
    persistSession('unrelated', record());
    // Isolated sleep files avoid rewriting or fsyncing sleep checkpoints on unrelated session writes.
    expect(fsyncSync).not.toHaveBeenCalled();
    expect(readPersistedSession('sleep', { strict: true })).toEqual(sleeping);
});

it('migrates legacy inline codexSleep records into isolated files and keeps aged sleep sessions without rewriting sessions.json', () => {
    const oldTs = Date.now() - 35 * DAY;
    const inlineSessions: Record<string, PersistedSession> = {
        'ordinary-expired': record({ savedAt: oldTs }),
        'ordinary-active': record({ encryptionKey: 'live-key' }),
    };
    for (let i = 0; i < 20; i++) {
        inlineSessions[`sleep-${i}`] = record({
            savedAt: oldTs,
            encryptionKey: `sleep-key-${i}`,
            codexSleep: {
                phase: 'ready', threadId: `thread-${i}`, afterSeq: 10 + i, relayUrl: 'http://relay.test',
                ownerPid: 12345, ownerSavedAt: oldTs, archiveVersion: 0,
            },
        });
    }
    write(inlineSessions);

    persistSession('new-ordinary', record({ encryptionKey: 'new-key' }));
    const rawMain = JSON.parse(readFileSync(config.sessionsFile, 'utf8')).sessions as Record<string, PersistedSession>;
    expect(Object.keys(rawMain).sort()).toEqual(['new-ordinary', 'ordinary-active']);

    const sleepDir = `${config.sessionsFile}.sleep`;
    expect(readdirSync(sleepDir)).toHaveLength(20);
    for (let i = 0; i < 20; i++) {
        expect(readPersistedSession(`sleep-${i}`, { strict: true })?.encryptionKey).toBe(`sleep-key-${i}`);
    }
    expect(Object.keys(readPersistedSessions({ strict: true }))).toHaveLength(22);

    const beforeStat = statSync(config.sessionsFile, { bigint: true });
    const beforeBytes = readFileSync(config.sessionsFile, 'utf8');
    const updatedSleep: PersistedSession = {
        ...inlineSessions['sleep-0']!,
        codexSleep: { ...inlineSessions['sleep-0']!.codexSleep!, afterSeq: 99 },
    };
    persistCodexSleepSession('sleep-0', updatedSleep);
    markSessionStopped('sleep-0');
    const afterStat = statSync(config.sessionsFile, { bigint: true });
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(readFileSync(config.sessionsFile, 'utf8')).toBe(beforeBytes);
    expect(readPersistedSession('sleep-0', { strict: true })?.codexSleep?.afterSeq).toBe(99);
    expect(readPersistedSession('sleep-0', { strict: true })?.lastAliveAt).toBeGreaterThan(Date.now() - 5000);

    // Clearing codexSleep removes the isolated sleep file without resurrecting aged sessions.
    persistCodexSleepSession('sleep-1', { ...inlineSessions['sleep-1']!, codexSleep: undefined });
    expect(readdirSync(sleepDir)).toHaveLength(19);
    expect(readPersistedSession('sleep-1')).toBeUndefined();
});

it('fails closed on a corrupt isolated sleep file under strict reads', () => {
    const sleeping = readySleepRecord();
    persistCodexSleepSession('sleep-corrupt', sleeping);
    const sleepDir = `${config.sessionsFile}.sleep`;
    const files = readdirSync(sleepDir);
    expect(files).toHaveLength(1);
    const target = join(sleepDir, files[0]!);
    expect(existsSync(target)).toBe(true);
    writeFileSync(target, '{broken');
    expect(() => readPersistedSession('sleep-corrupt', { strict: true })).toThrow();
    expect(() => readPersistedSessions({ strict: true })).toThrow();
    expect(readPersistedSession('sleep-corrupt')).toBeUndefined();
});

it.each(['{broken', JSON.stringify({ sessions: { sleep: { ...readySleepRecord(), codexSleep: { phase: 'ready' } } } })])(
    'fails closed on a damaged registry or malformed sleep claim', bytes => {
        writeFileSync(config.sessionsFile, bytes);
        expect(() => readPersistedSessions({ strict: true })).toThrow();
        expect(() => readPersistedSession('sleep', { strict: true })).toThrow();
        expect(() => persistCodexSleepSession('other', record())).toThrow(expect.objectContaining({ code: 'CODEX_SLEEP_NOT_PUBLISHED' }));
        persistSession('other', record());
        expect(readFileSync(config.sessionsFile, 'utf8')).toBe(bytes);
    },
);

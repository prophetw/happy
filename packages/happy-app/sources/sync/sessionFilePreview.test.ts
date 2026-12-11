import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    sessions: {} as Record<string, unknown>,
    values: new Map<string, string>(),
    sessionRPC: vi.fn(),
    readExecution: vi.fn(),
    refreshDirectory: vi.fn(),
    encryption: {
        encryptRaw: vi.fn(async value => JSON.stringify(value)),
        decryptRaw: vi.fn(async (raw: string) => JSON.parse(raw)),
        getSessionEncryption: vi.fn(),
    },
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'd135758e-9400-4856-8bac-4b74d2839c00' }));
vi.mock('react-native-mmkv', () => ({
    MMKV: class {
        getString(key: string) { return mocks.values.get(key); }
        getAllKeys() { return [...mocks.values.keys()]; }
        set(key: string, value: string) { mocks.values.set(key, value); }
    },
}));
vi.mock('./apiSocket', () => ({ apiSocket: { sessionRPC: mocks.sessionRPC } }));
vi.mock('./dotsWorkspaceRead', () => ({ readDotExecutionFilePreview: mocks.readExecution }));
vi.mock('./serverConfig', () => ({ getServerUrl: () => 'https://relay.example' }));
vi.mock('./storage', () => ({ storage: { getState: () => ({ sessions: mocks.sessions }) } }));
vi.mock('./sync', () => ({
    sync: {
        encryption: mocks.encryption,
        ensureSessionReady: async () => { if (!mocks.sessions.execution) throw Error('Outside recent list'); },
        refreshDotsSessions: mocks.refreshDirectory,
    },
}));

const workspace = (id: string, workspaceId: string) => ({
    id, metadata: { testloopDots: { kind: 'workspace', workspaceId } },
});
const origin = workspace('original', '5dd1f2e5-220c-4fbc-8119-d5ad41ffd805');
const other = workspace('other', 'f2e92b84-eb79-47d8-94e1-a50af619e70b');
const reference = { path: '/approved/rollback.md', line: null };
const content = { ok: true, name: 'rollback.md', text: '# Rollback' };

beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.values.clear();
    mocks.sessions = { execution: { id: 'execution', metadata: {} }, other, original: origin };
    mocks.encryption.getSessionEncryption.mockImplementation(id => Boolean(mocks.sessions[id]));
    mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
    mocks.readExecution.mockImplementation(async workspaceId =>
        workspaceId === origin.id ? content : { ok: false, status: 'denied' });
});

it('reads a registered execution preview with more than one visible workspace', async () => {
    const { storeSessionFilePreview, loadSessionFilePreview } = await import('./sessionFilePreview');
    const id = await storeSessionFilePreview('execution', reference);
    expect(await loadSessionFilePreview('execution', id)).toEqual({ ...content, line: null });
    expect(mocks.readExecution).toHaveBeenLastCalledWith(origin.id,
        origin.metadata.testloopDots.workspaceId, 'execution', expect.any(String), reference.path);
});

it('loads an older execution from the account directory when reopening its preview', async () => {
    const { storeSessionFilePreview } = await import('./sessionFilePreview');
    const id = await storeSessionFilePreview('execution', reference);
    const directory = mocks.sessions;
    mocks.sessions = { other };
    mocks.refreshDirectory.mockImplementationOnce(async () => { mocks.sessions = directory; });
    vi.resetModules();
    const { loadSessionFilePreview } = await import('./sessionFilePreview');
    expect(await loadSessionFilePreview('execution', id)).toEqual({ ...content, line: null });
    expect(mocks.refreshDirectory).toHaveBeenCalledOnce();
    expect(await loadSessionFilePreview('other', id)).toEqual({ ok: false, status: 'expired' });
});

it('refreshes Dots workspaces when falling back from an offline execution session', async () => {
    mocks.sessions = { execution: { id: 'execution', metadata: {} } };
    mocks.refreshDirectory.mockImplementationOnce(async () => {
        mocks.sessions = { execution: { id: 'execution', metadata: {} }, original: origin };
    });
    const { storeSessionFilePreview, loadSessionFilePreview } = await import('./sessionFilePreview');
    const id = await storeSessionFilePreview('execution', reference);
    expect(await loadSessionFilePreview('execution', id)).toEqual({ ...content, line: null });
    expect(mocks.refreshDirectory).toHaveBeenCalledOnce();
    expect(mocks.readExecution).toHaveBeenCalledWith(origin.id,
        origin.metadata.testloopDots.workspaceId, 'execution', expect.any(String), reference.path);
});

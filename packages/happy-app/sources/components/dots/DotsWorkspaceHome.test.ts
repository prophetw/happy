vi.mock('@/sync/dotsWorkspaceRead', () => ({ readDotsWorkspace: vi.fn() }));
vi.mock('./DotFilesPanel', () => ({ DotFilesPanel: () => null, DotFilesModal: () => null }));
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), submit: vi.fn(), navigate: vi.fn(), uuid: vi.fn(), loadDispatchOptions: vi.fn(),
    menuMode: 'developer', data: null as any, params: {} as { manageDot?: string } }));
const dot = { id: '55555555-5555-4555-8555-555555555555', name: '写作助理', instruction: '整理通知',
    sessionId: 'dot-session', status: 'active' as const };
const deleteRequest = { schemaVersion: 1 as const, requestId: '33333333-3333-4333-8333-333333333333',
    action: 'delete' as const, dotId: dot.id };

vi.mock('./FormInstruction', () => ({ FormInstruction: 'FormInstruction' }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ credentials: { token: 'test' } }) }));
vi.mock('@/sync/dotDispatchModels', () => ({ useDotDispatchModelsPolicy: () => ({ value: { policy: { agents: [] } } }) }));
vi.mock('react-native', async () => {
    const module = await import('react');
    const host = (name: string) => (props: any) => module.createElement(name, props, props.children);
    return { ...Object.fromEntries(['View', 'Text', 'Pressable', 'ActivityIndicator', 'ScrollView', 'Modal', 'TextInput'].map(name => [name, host(name)])),
        StyleSheet: { create: (value: unknown) => value }, useWindowDimensions: () => ({ width: 390, height: 844 }) };
});
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: {
    text: '#000', textSecondary: '#666', textLink: '#00c', surface: '#fff', surfaceHigh: '#eee', divider: '#ccc',
    box: { error: { background: '#fff0f0', border: '#ff3b30', text: '#ff3b30' },
        warning: { background: '#fff8f0', border: '#ff9500', text: '#ff9500' } },
} } }) }));
vi.mock('@expo/vector-icons', async () => {
    const module = await import('react'); return { Ionicons: (props: any) => module.createElement('Ionicons', props) };
});
vi.mock('@react-navigation/native', async () => {
    const module = await import('react'); return { useFocusEffect: (callback: () => void) => module.useEffect(callback, [callback]) };
});
vi.mock('expo-router', () => ({ useLocalSearchParams: () => mocks.params }));
vi.mock('expo-crypto', () => ({ randomUUID: mocks.uuid }));
vi.mock('@/modal', () => ({ Modal: { confirm: mocks.confirm } }));
vi.mock('@/hooks/useNavigateToSession', () => ({ useNavigateToSession: () => mocks.navigate }));
vi.mock('@/sync/storage', () => ({
    useMachine: () => null,
    useLocalSetting: () => mocks.menuMode,
    useAllMachines: () => [
        { id: 'machine-a', metadata: { displayName: '开发机' } },
        { id: 'daeef0e8-9e80-4c74-a39f-a44262e75789', metadata: { displayName: 'MiniNeo', host: 'local' } },
        { id: '9c2c1c7e-28f3-4e9c-a77a-3064f31c3386', metadata: { host: '4090Wsl2' } },
    ],
    storage: { getState: () => ({ sessions: {} }) },
    useSession: () => ({ presence: 'online', thinking: false }),
}));
vi.mock('@/sync/sync', () => ({ sync: { ensureSessionReady: vi.fn() } }));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => 'http://test', isDotSetupWeb: () => false }));
vi.mock('./DotsConnectionsPanel', () => ({ DotsConnectionsPanel: () => null }));
vi.mock('./DotsWorkspacesPanel', () => ({ DotsWorkspacesPanel: () => null }));
vi.mock('./DotRestartControl', () => ({ DotRestartControl: () => null }));
vi.mock('@/components/NativeOptionsPicker', () => ({
    NativeOptionsPicker: (props: any) => React.createElement('NativeOptionsPicker', props, props.children),
}));
vi.mock('@/components/DirectoryPicker', () => ({ DirectoryPicker: 'DirectoryPicker' }));
vi.mock('@/components/PickerSheet', () => ({ PickerSheet: () => null, PickerSheetOption: () => null }));
vi.mock('@/text', () => ({ t: (key:string) => key==='workspaces.title'?'工作区':key }));
vi.mock('./useDotsWorkspace', () => ({ useDotsWorkspace: () => ({
    ready: true, pendingCommands: [], pendingFor: (dotId?: string) => mocks.data?.pending?.request.dotId === dotId ? mocks.data?.pending : undefined,
    error: null, errorFor: () => mocks.data?.error, notice: null, archiveError: null, archivePending: false,
    submit: mocks.submit, refresh: vi.fn(), checkReceipt: vi.fn(), retryArchive: vi.fn(), loadDispatchOptions: mocks.loadDispatchOptions,
    projection: {
        snapshot: { schemaVersion: 1, workspaceId: 'workspace-id', revision: 1, requestId: 'list-request', ok: true, dots: [dot] },
        receipts: {}, deletions: {}, details: {}, pendingRequests: [],
    },
    ...(mocks.data ?? {}),
}) }));

import { DotsWorkspacePanel, resolveClonedChatSettings, suggestClonedDotName } from './DotsWorkspaceHome';

beforeAll(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const original = console.error;
    vi.spyOn(console, 'error').mockImplementation((message?: unknown, ...args: unknown[]) => {
        if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated')) return;
        original(message, ...args);
    });
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
    mocks.menuMode = 'developer';
    mocks.data = null;
    mocks.params = {};
    mocks.confirm.mockReset();
    mocks.submit.mockReset();
    mocks.navigate.mockReset();
    mocks.uuid.mockReset().mockReturnValue(deleteRequest.requestId);
    mocks.loadDispatchOptions.mockReset().mockResolvedValue({ targets: [] });
});

const press = async (node: any) => act(async () => node.props.onPress());
const button = (renderer: ReturnType<typeof create>, label: string) =>
    renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityLabel === label)!;
const pick = async (renderer: ReturnType<typeof create>, title: string, key: string) => act(async () =>
    renderer.root.findAllByType('NativeOptionsPicker').find((node: any) => node.props.title === title)!.props.onSelect(key));
const texts = (renderer: ReturnType<typeof create>) => renderer.root.findAllByType('Text')
    .flatMap((node: any) => Array.isArray(node.props.children) ? node.props.children : [node.props.children])
    .filter((value: unknown): value is string => typeof value === 'string');
const management = (renderer: ReturnType<typeof create>) => renderer.root.findByType('Modal');

it('submits a name-only patch with the version captured before another device changed the instruction', async () => {
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    const version = 'sha256:' + 'a'.repeat(64);
    const snapshot = { workspaceId: 'workspace-id', ok: true, dots: [dot], editVersions: { [dot.id]: version } };
    mocks.data = { projection: { snapshot, receipts: {} } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    await press(button(renderer, '管理 写作助理'));
    await act(async () => renderer.root.findAllByType('TextInput').find((node: any) => node.props.accessibilityLabel === 'Dot 名称')!.props.onChangeText('新名称'));
    mocks.data = { projection: { snapshot: { ...snapshot, dots: [{ ...dot, instruction: '其他职责' }],
        editVersions: { [dot.id]: 'sha256:' + 'b'.repeat(64) } }, receipts: {} } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, requestId: deleteRequest.requestId, action: 'update',
        dotId: dot.id, dotSessionId: dot.sessionId, expectedEditVersion: version, name: '新名称' });
    await act(async () => renderer.unmount());
});

it.each([undefined, 'persistent'])('keeps the original directory and removes stale authorization controls on %s hosts', async projectAccess => {
    const lease = 'sha256:' + 'a'.repeat(64);
    const project = { machineID: 'machine-a', projectID: 'alpha', lease };
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    mocks.data = { projection: { snapshot: { workspaceId: 'workspace-id', ok: true, dots: [dot], projectSelectionEditor: 1 }, receipts: {} },
        loadProjectOptions: vi.fn().mockResolvedValue({ projectAccess, machines:[{machineID: project.machineID,name:'开发机',directoryRoots:[]}],
            projects:[{...project,directory:'/src/alpha',available:false,selected:true,verification:'verified',expiresAt:1}] }) };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    await press(button(renderer, '管理 写作助理'));
    const content = texts(renderer).join(' ');
    expect(content).toContain('/src/alpha');
    expect(content).toContain('当前不可用');
    expect(content.includes('长期使用所选机器')).toBe(projectAccess === 'persistent');
    expect(content).not.toMatch(/已过期|到期|续期|有效期|原授权范围已核对|创建授权|授权时长/);
    expect(button(renderer, '按原范围续期')).toBeUndefined();
    expect(mocks.submit).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('opens the existing edit form only for a Dot in the authorized directory', async () => {
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    let renderer!: ReturnType<typeof create>;
    mocks.params = { manageDot: '66666666-6666-4666-8666-666666666666' };
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    expect(management(renderer).props.visible).toBe(false);
    mocks.params = { manageDot: dot.id };
    mocks.data = { ready: false };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    expect(management(renderer).props.visible).toBe(false);
    mocks.data = null;
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    expect(management(renderer).props.visible).toBe(true);
    expect(renderer.root.findAllByType('FormInstruction').find((node: any) => node.props.duty).props.value).toBe(dot.instruction);
    await press(button(renderer, '关闭编辑表单'));
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    expect(management(renderer).props.visible).toBe(false);
    expect(mocks.submit).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it.each(['create', 'update'] as const)('keeps the first %s request and receipt when the form is pressed twice before rerender', async action => {
    const projection = { snapshot: { schemaVersion: 1, workspaceId: 'workspace-id', revision: 1, requestId: 'list', ok: true,
        dots: [dot], modelOptions: [{ isDefault: true, code: 'gpt-6.1-sol', value: 'GPT 6.1 Sol', thinkingLevels: ['xhigh'], defaultThinkingLevel: 'xhigh' }] },
        receipts: {}, deletions: {}, details: {}, pendingRequests: [] };
    mocks.data = { projection };
    mocks.uuid.mockReturnValueOnce(deleteRequest.requestId).mockReturnValue('44444444-4444-4444-8444-444444444444');
    let complete!: (value: boolean) => void;
    mocks.submit.mockImplementation(() => new Promise<boolean>(resolve => { complete = resolve; }));
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    await press(button(renderer, action === 'create' ? '新建 Dot' : '管理 写作助理'));
    await act(async () => {
        renderer.root.findAllByType('TextInput').find((node: any) => node.props.accessibilityLabel === 'Dot 名称')!.props.onChangeText('新的助理名称');
        renderer.root.findAllByType('FormInstruction').find((node: any) => node.props.duty)!.props.onChangeText('整理通知');
    });
    const save = button(renderer, action === 'create' ? '创建 Dot' : '保存 Dot');
    await act(async () => { save.props.onPress(); save.props.onPress(); });
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(mocks.submit.mock.calls[0][0]).toMatchObject({ requestId: deleteRequest.requestId, action });
    await act(async () => complete(true));
    mocks.data = { projection: { ...projection, receipts: { [deleteRequest.requestId]: { ok: true } } } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    expect(management(renderer).props.visible).toBe(false);
    await act(async () => renderer.unmount());
});

it('keeps deletion behind confirmation and pending, preserves failures, and closes only after the current snapshot removes the Dot', async () => {
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
        renderer = create(React.createElement(DotsWorkspacePanel, {
            session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
        }));
    });
    await press(button(renderer, '管理 写作助理'));
    expect(management(renderer).props.visible).toBe(true);
    expect(JSON.stringify(renderer.root.findAllByType('Text').map((node: any) => node.props.children))).toContain('危险操作');

    mocks.confirm.mockResolvedValueOnce(false);
    await press(button(renderer, '删除 Dot'));
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(management(renderer).props.visible).toBe(true);
    expect(button(renderer, '打开 写作助理 的专属对话')).toBeTruthy();

    mocks.confirm.mockResolvedValueOnce(true);
    await press(button(renderer, '删除 Dot'));
    expect(mocks.confirm).toHaveBeenLastCalledWith('删除「写作助理」？', expect.stringContaining('不会物理删除'),
        { confirmText: '删除 Dot', destructive: true });
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(deleteRequest);
    expect(management(renderer).props.visible).toBe(true);
    expect(button(renderer, '打开 写作助理 的专属对话')).toBeTruthy();

    mocks.data = { pending: { request: deleteRequest, timedOut: false } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })));
    expect(button(renderer, '删除 Dot').props.disabled).toBe(true);
    await press(button(renderer, '删除 Dot'));
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(mocks.submit).toHaveBeenCalledTimes(1);

    mocks.data = {
        error: '后台未接受本次操作（delete_failed）。',
        projection: {
            snapshot: { schemaVersion: 1, workspaceId: 'workspace-id', revision: 2, requestId: deleteRequest.requestId, ok: false, dots: [dot] },
            receipts: { [deleteRequest.requestId]: { ok: false, error: 'delete_failed', dots: [dot] } },
            deletions: {}, details: {}, pendingRequests: [],
        },
    };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })));
    expect(management(renderer).props.visible).toBe(true);
    expect(JSON.stringify(renderer.root.findAllByType('Text').map((node: any) => node.props.children))).toContain('delete_failed');

    const deletedDot = { id: dot.id, sessionId: dot.sessionId };
    mocks.data = {
        projection: {
            snapshot: { schemaVersion: 1, workspaceId: 'workspace-id', revision: 2, requestId: deleteRequest.requestId, ok: true, dots: [dot] },
            receipts: { [deleteRequest.requestId]: { ok: true, revision: 2, dots: [], deletedDot } },
            deletions: {}, details: {}, pendingRequests: [],
        },
    };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })));
    expect(management(renderer).props.visible).toBe(true);
    expect(button(renderer, '打开 写作助理 的专属对话')).toBeTruthy();

    mocks.data = {
        notice: '已删除 Dot；Happy 会话与历史记录保留，本地归档会按持久回执自动核对。',
        projection: {
            snapshot: { schemaVersion: 1, workspaceId: 'workspace-id', revision: 2, requestId: deleteRequest.requestId, ok: true, dots: [], deletedDot },
            receipts: { [deleteRequest.requestId]: { ok: true, revision: 2, dots: [], deletedDot } },
            deletions: { [deleteRequest.requestId]: { ...deleteRequest, ...deletedDot, revision: 2 } }, details: {}, pendingRequests: [],
        },
    };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })));
    expect(management(renderer).props.visible).toBe(false);
    expect(renderer.root.findAllByType('Pressable').some((node: any) => node.props.accessibilityLabel === '打开 写作助理 的专属对话')).toBe(false);
    expect(mocks.navigate).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('renders a rejected create as a high-contrast alert banner that keeps the original text and diagnostic code', async () => {
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    await press(button(renderer, '新建 Dot'));
    mocks.data = { error: '后台未接受本次操作（assistant_dots_channel_limit）。' };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    const alert = management(renderer).findAllByType('View').find((node: any) => node.props.accessibilityRole === 'alert');
    expect(alert).toBeTruthy();
    expect(alert!.props.style).toMatchObject({ backgroundColor: '#fff0f0', borderColor: '#ff3b30', borderWidth: 1 });
    const message = alert!.findAllByType('Text').find((node: any) => node.props.children === '后台未接受本次操作（assistant_dots_channel_limit）。');
    expect(message?.props.style).toMatchObject({ color: '#ff3b30' });
    await act(async () => renderer.unmount());
});

it('shows archive mirror failure separately with an explicit idempotent retry control', async () => {
    const retryArchive = vi.fn();
    mocks.data = { archiveError: '宿主已删除 Dot，但本地会话归档尚未完成；历史记录仍保留，可单独重试本地归档。', retryArchive };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
        renderer = create(React.createElement(DotsWorkspacePanel, {
            session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
        }));
    });
    expect(JSON.stringify(renderer.root.findAllByType('Text').map((node: any) => node.props.children))).toContain('宿主已删除 Dot');
    await press(button(renderer, '重试本地归档'));
    expect(retryArchive).toHaveBeenCalledExactlyOnceWith();
    await act(async () => renderer.unmount());
});

it('opens the cached edit form during a delayed list refresh', async () => {
    mocks.data = { refreshing: true };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })); });
    expect(button(renderer, '管理 写作助理').props.disabled).toBe(false);
    await press(button(renderer, '管理 写作助理'));
    expect(management(renderer).props.visible).toBe(true);
    expect(renderer.root.findAllByType('TextInput').find((n: any) => n.props.accessibilityLabel === 'Dot 名称')?.props.value).toBe(dot.name);
    expect(button(renderer, '保存 Dot').props.disabled).toBe(true);
    expect(button(renderer, '删除 Dot').props.disabled).toBe(false);
    expect(mocks.submit).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it.each(['create', 'update', 'delete', 'clear'])('opens the editor with target-specific guards while %s is unconfirmed', async action => {
    mocks.data = { pending: { request: { action, requestId: 'write', dotId: action === 'create' ? undefined : dot.id }, checking: false } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })); });
    expect(button(renderer, '管理 写作助理').props.disabled).toBe(false);
    expect(button(renderer, '刷新 Dot 列表').props.disabled).toBeFalsy();
    await press(button(renderer, '管理 写作助理'));
    expect(management(renderer).props.visible).toBe(true);
    expect(button(renderer, '删除 Dot').props.disabled).toBe(action !== 'create');
    expect(mocks.submit).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});


it('opens the native edit modal, loads settings, and saves effort through the workspace receipt flow', async () => {
    const configuredDot = { ...dot, settings: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' } };
    const snapshot = { schemaVersion: 1, workspaceId: 'workspace-id', revision: 1, requestId: 'list', ok: true,
        dots: [configuredDot], modelOptions: [{ code: 'gpt-6.1-sol', value: 'GPT 6.1 Sol',
            thinkingLevels: ['high', 'xhigh'], defaultThinkingLevel: 'xhigh' }] };
    const projection = { snapshot, receipts: {}, deletions: {}, details: {}, pendingRequests: [] };
    mocks.data = { projection };
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    expect(button(renderer, '管理 写作助理').props.disabled).toBe(false);
    await press(button(renderer, '管理 写作助理'));
    expect(management(renderer).props.visible).toBe(true);
    expect(renderer.root.findAllByType('FormInstruction').find((n: any) => n.props.duty)?.props.value).toBe(dot.instruction);
    expect(texts(renderer)).toContain('GPT 6.1 Sol');
    expect(texts(renderer)).toContain('xhigh');
    expect(texts(renderer)).not.toContain('high');
    expect(texts(renderer)).not.toContain('模型：');
    expect(renderer.root.findAllByType('Pressable').some((node: any) =>
        String(node.props.accessibilityLabel).startsWith('模型 ') || String(node.props.accessibilityLabel).startsWith('推理强度 '))).toBe(false);
    const modelPicker = renderer.root.findAllByType('NativeOptionsPicker').find((node: any) => node.props.title === '对话模型')!;
    const effortPicker = renderer.root.findAllByType('NativeOptionsPicker').find((node: any) => node.props.title === '对话推理强度')!;
    expect(modelPicker.props.selectedKey).toBe('gpt-6.1-sol');
    expect(modelPicker.props.sections[0].options).toEqual([{ key: 'gpt-6.1-sol', label: 'GPT 6.1 Sol' }]);
    expect(effortPicker.props.selectedKey).toBe('xhigh');
    expect(effortPicker.props.sections[0].options).toEqual([{ key: 'high', label: 'high' }, { key: 'xhigh', label: 'xhigh' }]);
    expect(button(renderer, '保存 Dot').props.disabled).toBe(true);
    await pick(renderer, '对话推理强度', 'high');
    expect(texts(renderer)).toContain('high');
    expect(button(renderer, '保存 Dot').props.disabled).toBe(false);
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, requestId: deleteRequest.requestId,
        action: 'update', dotId: dot.id, name: dot.name, instruction: dot.instruction,
        settings: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' } });
    expect(management(renderer).props.visible).toBe(true);
    mocks.data = { projection: { ...projection, receipts: { [deleteRequest.requestId]: { ok: true } } } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    expect(management(renderer).props.visible).toBe(false);
    expect(mocks.navigate).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('shows collapsed chat pickers and follows the selected model effort rules', async () => {
    const configuredDot = { ...dot, settings: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' } };
    const models = [
        { code: 'gpt-6.1-sol', value: 'GPT 6.1 Sol', thinkingLevels: ['high', 'xhigh'], defaultThinkingLevel: 'xhigh' },
        { code: 'gpt-6.2-astra', value: 'GPT 6.2 Astra', thinkingLevels: ['low', 'max'], defaultThinkingLevel: 'max' },
        { code: 'gpt-6.2-flat', value: 'GPT 6.2 Flat', thinkingLevels: [], defaultThinkingLevel: 'low' },
    ];
    const snapshot = { schemaVersion: 1, workspaceId: 'workspace-id', revision: 1, requestId: 'list', ok: true, dots: [configuredDot], modelOptions: models };
    const projection = { snapshot, receipts: {}, deletions: {}, details: {}, pendingRequests: [] };
    mocks.data = { projection };
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    await press(button(renderer, '管理 写作助理'));
    expect(texts(renderer)).toContain('GPT 6.1 Sol');
    expect(texts(renderer)).toContain('xhigh');
    expect(texts(renderer)).not.toContain('GPT 6.2 Astra');
    expect(texts(renderer)).not.toContain('max');
    await pick(renderer, '对话模型', 'gpt-6.2-astra');
    expect(texts(renderer)).toContain('GPT 6.2 Astra');
    expect(texts(renderer)).toContain('max');
    expect(texts(renderer)).not.toContain('xhigh');
    expect(button(renderer, '保存 Dot').props.disabled).toBe(false);
    await pick(renderer, '对话推理强度', 'low');
    expect(texts(renderer)).toContain('low');
    const modelPicker = renderer.root.findAllByType('NativeOptionsPicker').find((node: any) => node.props.title === '对话模型');
    expect(modelPicker?.props.sections[0].options.map((option: any) => option.key)).not.toContain('gpt-6.2-flat');
    await pick(renderer, '对话模型', 'gpt-6.2-astra');
    expect(button(renderer, '保存 Dot').props.disabled).toBe(false);
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, requestId: deleteRequest.requestId,
        action: 'update', dotId: dot.id, name: dot.name, instruction: dot.instruction,
        settings: { agent: 'codex', model: 'gpt-6.2-astra', effort: 'low' } });
    mocks.data = { projection: { ...projection, receipts: { [deleteRequest.requestId]: { ok: true } } } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    expect(management(renderer).props.visible).toBe(false);
    const savedDot = { ...configuredDot, settings: { agent: 'codex', model: 'gpt-6.2-astra', effort: 'low' } };
    mocks.data = { projection: { snapshot: { ...snapshot, revision: 2, dots: [savedDot] }, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    await press(button(renderer, '管理 写作助理'));
    expect(texts(renderer)).toContain('GPT 6.2 Astra');
    expect(texts(renderer)).toContain('low');
    await act(async () => renderer.unmount());
});

it('edits and resets per-Dot dispatch defaults without requiring the chat model catalog', async () => {
    const configuredDot = { ...dot, settings: { agent: 'codex', model: 'chat-model', effort: 'xhigh' },
        dispatchDefaults: { agent: 'codex', model: 'dispatch-model', effort: 'high' } };
    const projection = { snapshot: { workspaceId: 'workspace-id', revision: 1, ok: true, dots: [configuredDot] },
        receipts: {}, deletions: {}, details: {}, pendingRequests: [] };
    const target = { connectionID: 'connection-a', machineID: 'machine-a' };
    mocks.loadDispatchOptions.mockImplementation(async (_dotId, selection) => selection
        ? { catalog: { defaultAgent: 'codex', agents: [
            { agent: 'codex', models: ['dispatch-model'], efforts: ['high', 'max'], defaultModel: 'dispatch-model', defaultEffort: 'high' },
            { agent: 'claude', models: ['other-model'], efforts: [], defaultModel: 'other-model', defaultEffort: '' },
        ] } }
        : { targets: [{ ...target, name: 'Fixture' }] });
    mocks.data = { projection };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })); });
    await press(button(renderer, '管理 写作助理'));
    expect(button(renderer, '派活模型')).toBeUndefined();
    expect(renderer.root.findAllByType('NativeOptionsPicker').some((node: any) => node.props.title === '选项来源')).toBe(false);
    expect(texts(renderer)).toContain('开发机 · machine-a');
    expect(texts(renderer).join('')).toContain('读取连接 · Fixture · connection-a');
    expect(texts(renderer).join('')).toContain('当前只有一台电脑提供了派活默认值');
    await pick(renderer, '派活执行器', 'foreign');
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).not.toHaveBeenCalled();
    await pick(renderer, '派活执行器', 'claude');
    expect(button(renderer, '派活模型')).toBeUndefined();
    expect(button(renderer, '保存 Dot').props.disabled).toBe(false);
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith({ schemaVersion: 1, requestId: deleteRequest.requestId,
        action: 'update', dotId: dot.id, name: dot.name, instruction: dot.instruction,
        dispatchDefaults: { agent: 'claude' }, dispatchTarget: target });
    await press(button(renderer, '恢复派活默认值'));
    expect(button(renderer, '派活模型')).toBeUndefined();
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith({ schemaVersion: 1, requestId: deleteRequest.requestId,
        action: 'update', dotId: dot.id, name: dot.name, instruction: dot.instruction, dispatchDefaults: null });
    await act(async () => renderer.unmount());
});

it('keeps legacy settings and separate drafts when switching between two alias-labelled workers', async () => {
    const a = { connectionID: 'local', machineID: 'daeef0e8-9e80-4c74-a39f-a44262e75789' };
    const b = { connectionID: 'remote', machineID: '9c2c1c7e-28f3-4e9c-a77a-3064f31c3386' };
    const configured = { ...dot, dispatchDefaults: { agent: 'codex', effort: 'xhigh' } };
    mocks.data = { projection: { snapshot: { workspaceId: 'workspace-id', revision: 1, ok: true, dots: [configured], dispatchByMachine: {} },
        receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    mocks.loadDispatchOptions.mockImplementation(async (_dotId, target) => {
        if (!target) return { targets: [{ ...a, name: 'Happy' }, { ...b, name: 'Happy' }] };
        const agent = target.machineID === a.machineID ? 'codex' : 'claude';
        return { catalog: { defaultAgent: agent, agents: [{ agent, models: [agent + '-model'], defaultModel: agent + '-model',
            efforts: agent === 'codex' ? ['high', 'xhigh'] : ['low'], defaultEffort: agent === 'codex' ? 'high' : 'low' }] } };
    });
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })); });
    await press(button(renderer, '管理 写作助理'));
    const worker = (name: string) => button(renderer, '选择派活机器 ' + name);
    expect(worker('MiniNeo · daeef0e8').props.accessibilityState.selected).toBe(true);
    expect(texts(renderer)).toContain(' · 继承旧设置');
    await press(worker('4090Wsl2 · 9c2c1c7e'));
    expect(texts(renderer)).toContain('已失效 · codex');
    expect(button(renderer, '派活模型')).toBeUndefined();
    const picker = (title: string) => renderer.root.findAllByType('NativeOptionsPicker').find((node: any) => node.props.title === title)!;
    expect(picker('派活执行器').props.sections[0].options.map((row: any) => row.label)).toEqual(['不可用，请重选', '继承 · claude', 'claude']);
    await press(button(renderer, '恢复派活默认值'));
    expect(button(renderer, '派活模型')).toBeUndefined();
    await press(worker('MiniNeo · daeef0e8'));
    expect(picker('派活执行器').props.selectedKey).toBe('codex');
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith({ schemaVersion: 1, requestId: deleteRequest.requestId,
        action: 'update', dotId: dot.id, name: dot.name, instruction: dot.instruction, dispatchChanges: [{ ...b, defaults: null }] });
    await act(async () => renderer.unmount());
});

const wsl = { connectionID: 'local', machineID: '9c2c1c7e-28f3-4e9c-a77a-3064f31c3386' };
const mini = { connectionID: 'remote', machineID: 'daeef0e8-9e80-4c74-a39f-a44262e75789' };
const wslLabel = '4090Wsl2 · 9c2c1c7e', miniLabel = 'MiniNeo · daeef0e8';
const refreshDispatch = (renderer: ReturnType<typeof create>) => press(renderer.root.findAllByType('Pressable').find((node: any) =>
    node.findAllByType('Text').some((child: any) => child.props.children === '刷新派活选项')));
const readCatalog = async (_dotId: string, target?: typeof wsl) => {
    if (!target) return { targets: [wsl, mini].map(t => ({ ...t, name: 'happy' })) };
    const local = target.connectionID === wsl.connectionID;
    const models = local ? ['gpt-6.3-astra', 'gpt-6.2-sol'] : ['gpt-6.2-sol', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.5'];
    const common = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const codex = { agent: 'codex', models, permissionModes: local ? ['default', 'read-only', 'yolo'] : ['default', 'read-only'], defaultModel: models[0], efforts: local ? [...common, 'persistent'] : common,
        defaultEffort: local ? 'xhigh' : 'max', modelOptions: local
            ? [{ model: 'gpt-6.2-sol', efforts: common, defaultEffort: 'max' }]
            : [{ model: 'gpt-5.5', efforts: common.slice(0, 4), defaultEffort: '' }] };
    return { catalog: { defaultAgent: 'codex', agents: [codex, { agent: 'claude' }, { agent: 'codebuddy' }] } };
};

async function openSameAgentMachines() {
    mocks.data = { projection: { snapshot: { workspaceId: 'workspace-id', ok: true, dots: [dot], dispatchByMachine: {} },
        receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    mocks.loadDispatchOptions.mockImplementation(readCatalog);
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })); });
    await press(button(renderer, '管理 写作助理'));
    return { renderer, select: (label: string) => press(button(renderer, '选择派活机器 ' + label)),
        menu: (title: string) => renderer.root.findAllByType('NativeOptionsPicker').find((node: any) => node.props.title === title)?.props };
}

it('ignores native events from the previous worker even when both offer the same executors', async () => {
    const { renderer, select, menu } = await openSameAgentMachines();
    const oldMenu = menu('默认权限');
    expect(oldMenu.sections[0].options.at(-1).key).toBe('yolo');
    await pick(renderer, '默认权限', 'yolo');
    await select(miniLabel);
    expect(button(renderer, '派活模型')).toBeUndefined();
    expect(menu('默认权限').sections[0].options.map((row: any) => row.key)).not.toContain('yolo');
    await pick(renderer, '默认权限', 'read-only');
    await act(async () => oldMenu.onSelect('default'));
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenCalledWith(expect.objectContaining({ dispatchChanges: [
        { ...wsl, defaults: { agent: 'codex', permissionMode: 'yolo' } },
        { ...mini, defaults: { agent: 'codex', permissionMode: 'read-only' } },
    ] }));
    expect(oldMenu.sections[0].title).toBe(wslLabel);
    expect(menu('派活执行器').sections[0].title).toBe(miniLabel);
    expect(texts(renderer).join('')).toContain('模型与强度请在「本 Dot → 自动选择模型」核对，缺省项跟随 Agents');
    await act(async () => renderer.unmount());
});

it('blocks an unverified draft after switching away from a pending re-read and ignores its late response', async () => {
    const { renderer, select, menu } = await openSameAgentMachines();
    await pick(renderer, '默认权限', 'yolo');
    await select(miniLabel);
    let finish!: (value: unknown) => void;
    mocks.loadDispatchOptions.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await select(wslLabel);
    expect(menu('派活执行器')).toBeUndefined();
    expect(button(renderer, '派活模型')).toBeUndefined();
    await select(miniLabel);
    await act(async () => finish(await readCatalog(dot.id, wsl)));
    expect(button(renderer, '保存 Dot').props.disabled).toBe(true);
    expect(button(renderer, '派活模型')).toBeUndefined();
    await select(wslLabel);
    expect(menu('默认权限').selectedKey).toBe('yolo');
    expect(button(renderer, '保存 Dot').props.disabled).toBe(false);
    await select(miniLabel);
    await refreshDispatch(renderer);
    expect(button(renderer, '保存 Dot').props.disabled).toBe(true);
    mocks.loadDispatchOptions.mockResolvedValueOnce(await readCatalog(dot.id, mini));
    await select(wslLabel);
    expect(texts(renderer).join('')).toMatch(/已失效|当前不在该执行器/);
    expect(button(renderer, '保存 Dot').props.disabled).toBe(true);
    await act(async () => renderer.unmount());
});

it('does not use a draft from another grant as confirmation for the current connection on the same worker', async () => {
    const { renderer, select } = await openSameAgentMachines();
    const other = { ...wsl, connectionID: 'limited' };
    mocks.loadDispatchOptions.mockResolvedValueOnce({ targets: [{ ...wsl, name: 'A' }, { ...other, name: 'B' }] });
    await refreshDispatch(renderer);
    await pick(renderer, '默认权限', 'yolo');
    await select(wslLabel + ' · B');
    expect(texts(renderer).join('')).toMatch(/已失效|当前不在该执行器/);
    expect(button(renderer, '保存 Dot').props.disabled).toBe(true);
    await select(wslLabel + ' · A');
    expect(button(renderer, '保存 Dot').props.disabled).toBe(false);
    await act(async () => renderer.unmount());
});

it('switches independent option sources and refreshes to one or zero sources without losing saved defaults', async () => {
    const configuredDot = { ...dot, dispatchDefaults: { agent: 'codex', model: 'saved-model' } };
    const targets = [
        { connectionID: 'local-managed', machineID: 'machine-a', name: '项目授权' },
        { connectionID: 'local-external', machineID: 'machine-a', name: '外部连接' },
        { connectionID: 'remote', machineID: 'machine-b', name: '远程连接' },
    ];
    let directory = targets;
    mocks.loadDispatchOptions.mockImplementation(async (_dotId, selection) => selection
        ? { catalog: { defaultAgent: 'codex', agents: [{ agent: 'codex',
            models: [selection.connectionID === 'local-external' ? 'saved-model' : 'other-model'],
            defaultModel: 'other-model', efforts: [], defaultEffort: '' }] } }
        : { targets: directory });
    mocks.data = { projection: { snapshot: { workspaceId: 'workspace-id', revision: 1, ok: true, dots: [configuredDot] },
        receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })); });
    await press(button(renderer, '管理 写作助理'));
    const source = (label: string) => button(renderer, '选择派活机器 ' + label);
    expect(source('开发机 · machine-a · 项目授权').props.accessibilityState.selected).toBe(true);
    await press(source('开发机 · machine-a · 外部连接'));
    expect(button(renderer, '派活模型')).toBeUndefined();
    expect(texts(renderer).join('')).toContain('仅支持同一 Dot 共用默认值');
    await press(source('machine-b · 远程连接'));
    expect(button(renderer, '派活模型')).toBeUndefined();
    const refresh = async () => {
        const control = renderer.root.findAllByType('Pressable').find((node: any) =>
            node.findAllByType('Text').some((child: any) => child.props.children === '刷新派活选项'))!;
        await press(control);
    };
    directory = [targets[1]];
    await refresh();
    expect(source('开发机 · machine-a').props.accessibilityState.selected).toBe(true);
    expect(button(renderer, '派活模型')).toBeUndefined();
    directory = [];
    await refresh();
    expect(source('开发机 · machine-a')).toBeUndefined();
    expect(button(renderer, '派活模型')).toBeUndefined();
    expect(texts(renderer).join('')).not.toContain('saved-model');
    expect(mocks.submit).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('separates Dot duty from workerInstruction on create/edit/clear when host advertises capability and hides on legacy hosts', async () => {
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    // 1. Legacy host without workerInstructionEditor hides the field cleanly
    mocks.data = { projection: { snapshot: { schemaVersion: 1, workspaceId: 'workspace-id', revision: 1, requestId: 'list', ok: true,
        dots: [dot] }, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    await press(button(renderer, '新建 Dot'));
    expect(renderer.root.findAllByType('FormInstruction').find((n: any) => !n.props.duty)).toBeUndefined();
    await press(button(renderer, '关闭创建表单'));

    // 2. Host with workerInstructionEditor shows separate fields on create & edit and clears with null
    const snapshot = { schemaVersion: 1, workspaceId: 'workspace-id', revision: 1, requestId: 'list', ok: true,
        workerInstructionEditor: true,
        dots: [{ ...dot, workerInstruction: '原管理补充', workerInstructionVersion: 1 }],
        modelOptions: [{ isDefault: true, code: 'gpt-6.1-sol', value: 'GPT 6.1 Sol', thinkingLevels: ['xhigh'], defaultThinkingLevel: 'xhigh' }] };
    mocks.data = { projection: { snapshot, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));

    await press(button(renderer, '新建 Dot'));
    expect(texts(renderer)).toContain('长期职责（仅用于本 Dot 的对话与任务安排）');
    expect(texts(renderer)).toContain('执行要求（可选，仅用于当前 Dot 派出的任务）');
    await act(async () => {
        renderer.root.findAllByType('TextInput').find((n: any) => n.props.accessibilityLabel === 'Dot 名称')!.props.onChangeText('新助理');
        renderer.root.findAllByType('FormInstruction').find((n: any) => n.props.duty)!.props.onChangeText('仅Dot职责');
        renderer.root.findAllByType('FormInstruction').find((n: any) => !n.props.duty)!.props.onChangeText('仅接单补充');
    });
    await press(button(renderer, '创建 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith({
        schemaVersion: 1, requestId: deleteRequest.requestId, action: 'create',
        name: '新助理', instruction: '仅Dot职责', workerInstruction: '仅接单补充',
        settings: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' },
    });
    await press(button(renderer, '关闭创建表单'));

    await press(button(renderer, '管理 写作助理'));
    const editBox = () => renderer.root.findAllByType('FormInstruction').find((n: any) => !n.props.duty)!.props;
    expect(editBox().value).toBe('原管理补充');
    expect(button(renderer, '保存 Dot').props.disabled).toBe(true);
    await act(async () => { editBox().onChangeText('   '); });
    expect(button(renderer, '保存 Dot').props.disabled).toBe(false);
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith({
        schemaVersion: 1, requestId: deleteRequest.requestId, action: 'update',
        dotId: dot.id, name: dot.name, instruction: dot.instruction, workerInstruction: null,
    });
    await act(async () => renderer.unmount());
});

it('selects claude on new Dot creation when agentModelOptions.claude is available and locks agent on edit', async () => {
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    const claudeDot = {
        ...dot,
        id: '77777777-7777-4777-8777-777777777777',
        name: 'Claude 助理',
        settings: { agent: 'claude' as const, model: 'sonnet', effort: 'high' as const },
    };
    const snapshot = {
        schemaVersion: 1, workspaceId: 'workspace-id', revision: 2, requestId: 'list-claude', ok: true,
        dots: [dot, claudeDot],
        hostedAgentBlocks: { agy: 'agy_hosted_acp_unverified' },
        modelOptions: [{ isDefault: true, code: 'gpt-6.1-sol', value: 'Sol', thinkingLevels: ['xhigh'], defaultThinkingLevel: 'xhigh' }],
        agentModelOptions: {
            codex: [{ isDefault: true, code: 'gpt-6.1-sol', value: 'Sol', thinkingLevels: ['xhigh'], defaultThinkingLevel: 'xhigh' }],
            claude: [
                { code: 'sonnet', value: 'Claude Sonnet', thinkingLevels: ['low', 'high'], defaultThinkingLevel: 'high' },
                { code: 'opus', value: 'Claude Opus', thinkingLevels: ['high', 'max'], defaultThinkingLevel: 'high' },
            ],
        },
    };
    mocks.data = { projection: { snapshot, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    expect(texts(renderer)).toContain(' · claude / sonnet / high');

    // Selecting claude updates models, efforts, and submits agent: 'claude'.
    await press(button(renderer, '新建 Dot'));
    const blockNotice = renderer.root.findByProps({ testID: 'dots-form-agy-hosted-block' }).props.children;
    expect(blockNotice).toContain('本机宿主尚未配置可用的 AGY ACP 主对话');
    expect(blockNotice).toContain('派活执行器可单独选择');
    const chatAgents = renderer.root.findAllByType('NativeOptionsPicker').find((n: any) => n.props.title === '对话后端');
    expect(chatAgents?.props.sections[0].options.map((entry: any) => entry.key)).toEqual(['codex', 'claude']);
    await pick(renderer, '对话后端', 'claude');
    await pick(renderer, '对话模型', 'opus');
    await pick(renderer, '对话推理强度', 'max');
    await act(async () => {
        renderer.root.findAllByType('TextInput').find((n: any) => n.props.accessibilityLabel === 'Dot 名称')!.props.onChangeText('新 Claude');
        renderer.root.findAllByType('FormInstruction').find((n: any) => n.props.duty)!.props.onChangeText('claude duty');
    });
    await press(button(renderer, '创建 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith({
        schemaVersion: 1, requestId: deleteRequest.requestId, action: 'create',
        name: '新 Claude', instruction: 'claude duty',
        settings: { agent: 'claude', model: 'opus', effort: 'max' },
    });
    await press(button(renderer, '关闭创建表单'));

    await press(button(renderer, '管理 Claude 助理'));
    expect(renderer.root.findAllByProps({ testID: 'dots-form-agy-hosted-block' })).toHaveLength(0);
    expect(renderer.root.findAllByType('NativeOptionsPicker').some((n: any) => n.props.title === '对话后端')).toBe(false);
    const joinedTexts = renderer.root.findAllByType('Text')
        .map((n: any) => Array.isArray(n.props.children) ? n.props.children.join('') : n.props.children);
    expect(joinedTexts).toContain('Dot 对话：claude · 当前轮次完成后应用');
    await pick(renderer, '对话模型', 'opus');
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith({
        schemaVersion: 1, requestId: deleteRequest.requestId, action: 'update',
        dotId: claudeDot.id, name: claudeDot.name, instruction: claudeDot.instruction,
        settings: { agent: 'claude', model: 'opus', effort: 'high' },
    });
    await press(button(renderer, '关闭编辑表单'));

    // Selecting claude prefers an option marked isDefault and honors its defaultThinkingLevel, without hardcoding any model ID.
    mocks.data = { projection: { snapshot: {
        ...snapshot,
        agentModelOptions: {
            codex: snapshot.agentModelOptions.codex,
            claude: [
                { code: 'gateway-alt', value: 'Gateway Alt', thinkingLevels: ['low', 'medium', 'high', 'max'], defaultThinkingLevel: 'high' },
                { code: 'default', value: '默认 · Gateway Default', thinkingLevels: ['low', 'medium', 'high', 'max'], defaultThinkingLevel: 'max', isDefault: true },
            ],
        },
    }, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    await press(button(renderer, '新建 Dot'));
    await pick(renderer, '对话后端', 'claude');
    expect(renderer.root.findAllByType('NativeOptionsPicker').find((n: any) => n.props.title === '对话模型')?.props.selectedKey).toBe('default');
    expect(renderer.root.findAllByType('NativeOptionsPicker').find((n: any) => n.props.title === '对话推理强度')?.props.selectedKey).toBe('max');
    await pick(renderer, '对话后端', 'codex');
    expect(renderer.root.findAllByType('NativeOptionsPicker').find((n: any) => n.props.title === '对话模型')?.props.selectedKey).toBe('gpt-6.1-sol');
    expect(renderer.root.findAllByType('NativeOptionsPicker').find((n: any) => n.props.title === '对话推理强度')?.props.selectedKey).toBe('xhigh');
    await press(button(renderer, '关闭创建表单'));

    mocks.data = { projection: { snapshot: {
        ...snapshot, hostedAgentBlocks: undefined, agentModelOptions: {
            ...snapshot.agentModelOptions,
            agy: [{ isDefault: true, code: 'claude-sonnet-5-5', value: 'Sonnet', thinkingLevels: ['low'], defaultThinkingLevel: 'low' }],
        },
    }, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    await press(button(renderer, '新建 Dot'));
    const picker = (title: string) => renderer.root.findAllByType('NativeOptionsPicker').find((n: any) => n.props.title === title);
    expect(picker('对话后端')?.props.selectedKey).toBe('codex');
    await pick(renderer, '对话后端', 'agy');
    expect(picker('对话模型')?.props.selectedKey).toBe('claude-sonnet-5-5');
    expect(picker('对话推理强度')?.props.selectedKey).toBe('low');
    await act(async () => {
        renderer.root.findAllByType('TextInput').find((n: any) => n.props.accessibilityLabel === 'Dot 名称')!.props.onChangeText('AGY 助理');
        renderer.root.findAllByType('FormInstruction').find((n: any) => n.props.duty)!.props.onChangeText('核对工作回执');
    });
    await press(button(renderer, '创建 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith(expect.objectContaining({
        action: 'create', settings: { agent: 'agy', model: 'claude-sonnet-5-5', effort: 'low' },
    }));
    await press(button(renderer, '关闭创建表单'));

    // Legacy snapshot without agentModelOptions.claude hides the executor selector on create.
    mocks.data = { projection: { snapshot: {
        schemaVersion: 1, workspaceId: 'workspace-id', revision: 3, requestId: 'legacy-list', ok: true,
        dots: [dot], modelOptions: snapshot.modelOptions,
    }, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    await press(button(renderer, '新建 Dot'));
    expect(renderer.root.findAllByProps({ testID: 'dots-form-agy-hosted-block' })).toHaveLength(0);
    expect(renderer.root.findAllByType('NativeOptionsPicker').some((n: any) => n.props.title === '对话后端')).toBe(false);
    await act(async () => renderer.unmount());
});

it('preserves the edit selection across read failure and scopes a retried removal to the returned revision', async () => {
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    const revision = 'sha256:' + 'b'.repeat(64);
    const project = { machineID: 'm', projectID: 'p', directory: '/work/p', available: false, selected: true };
    const read = vi.fn().mockRejectedValueOnce(Error('dot_project_catalog_unavailable')).mockResolvedValue({ revision, machines: [], projects: [project] });
    mocks.data = { loadProjectOptions: read, resolveProject: vi.fn(), projection: { receipts: {}, snapshot: {
        ok: true, schemaVersion: 1, workspaceId: props.workspaceId, dots: [dot], revision: 2, projectSelectionEditor: 1 } } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    await press(button(renderer, '管理 写作助理'));
    expect(read).toHaveBeenCalledWith(dot.id);
    expect(texts(renderer)).toContain('项目绑定尚未读取，仍可保存其他设置。');
    expect(button(renderer, '保存 Dot').props.disabled).toBe(true);
    await press(button(renderer, '刷新项目'));
    const box = renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityRole === 'checkbox');
    expect(box.props.accessibilityState).toEqual({ checked: true, disabled: false });
    await press(box);
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dotId: dot.id, projectSelection: { revision, projects: [] } }));
    await act(async () => renderer.unmount());
});

it('can bind an owner project without changing a legacy entry with the same machine and project ID', async () => {
    const revision = 'sha256:' + 'b'.repeat(64), legacyBinding = 'sha256:' + 'c'.repeat(64);
    const identity = { machineID: 'm', projectID: 'p' };
    const read = vi.fn().mockResolvedValue({ revision, machines: [], projects: [
        { ...identity, directory: '/projects/p', available: true, selected: false },
        { ...identity, directory: '/older/p', available: false, selected: true, sourceLabel: '旧 REST 绑定', legacyBinding },
    ] });
    mocks.data = { loadProjectOptions: read, resolveProject: vi.fn(), projection: { receipts: {}, snapshot: {
        ok: true, schemaVersion: 1, workspaceId: 'workspace-id', dots: [dot], revision: 1, projectSelectionEditor: 1 } } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })); });
    await press(button(renderer, '管理 写作助理'));
    const boxes = renderer.root.findAllByType('Pressable').filter((node: any) => node.props.accessibilityRole === 'checkbox');
    expect(boxes.map((box: any) => box.props.accessibilityState.checked)).toEqual([false, true]);
    expect(boxes[1].props.accessibilityLabel).toContain('旧 REST 绑定');
    await press(boxes[0]);
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit.mock.lastCall?.[0].projectSelection).toEqual({ revision, projects: [identity, { ...identity, legacyBinding }] });
    await press(boxes[1]);
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit.mock.lastCall?.[0].projectSelection).toEqual({ revision, projects: [identity] });
    await act(async () => renderer.unmount());
});

it('keeps identical happy projects separate by machine when showing names and saving', async () => {
    const revision = 'sha256:' + 'a'.repeat(64);
    const machineIDs = ['daeef0e8-9e80-4c74-a39f-a44262e75789', '9c2c1c7e-28f3-4e9c-a77a-3064f31c3386'];
    const projects = machineIDs.map(machineID => ({ machineID, projectID: 'happy', directory: '/home/dev/code/happy' }));
    const loadProjectOptions = async () => ({ revision, machines: machineIDs.map(machineID => ({ machineID, name: 'Worker', directoryRoots: [] })),
        projects: projects.map(p => ({ ...p, available: true, selected: true })) });
    mocks.data = { loadProjectOptions, resolveProject: vi.fn(), projection: { receipts: {}, snapshot: {
        ok: true, schemaVersion: 1, workspaceId: 'workspace-id', dots: [dot], revision: 1, projectSelectionEditor: 1,
        projectBindings: { [dot.id]: projects } } } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, {
        session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
    })); });
    expect(texts(renderer)).toContain('happy · MiniNeo · daeef0e8\nhappy · 4090Wsl2 · 9c2c1c7e');
    await press(button(renderer, '管理 写作助理'));
    expect(texts(renderer)).toEqual(expect.arrayContaining(['MiniNeo · daeef0e8', '4090Wsl2 · 9c2c1c7e']));
    await press(button(renderer, 'MiniNeo · daeef0e8 · happy · /home/dev/code/happy'));
    await press(button(renderer, '保存 Dot'));
    expect(mocks.submit.mock.lastCall?.[0].projectSelection).toEqual({ revision, projects: [{ machineID: machineIDs[1], projectID: 'happy' }] });
    await act(async () => renderer.unmount());
});

it('renders per-Dot archive issues distinctly from active Dot pending commands and supports confirmed abandon for unknown receipts', async () => {
    const retryArchive = vi.fn();
    const checkReceipt = vi.fn();
    const abandonPending = vi.fn(async () => ({ ok: true, outcome: 'abandoned' as const }));
    const archivedDotId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const mismatchedDotId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    mocks.data = {
        retryArchive,
        checkReceipt,
        abandonPending,
        archiveIssues: [
            {
                dotId: archivedDotId, sessionId: 'old-s1', requestId: 'r1', label: '历史测试 Dot',
                reason: 'network_error', message: '已删除的 Dot「历史测试 Dot」本地会话归档未能完成：网络或服务暂不可用，历史记录仍保留，可重试本地归档。',
                canRetry: true, pending: false,
            },
            {
                dotId: mismatchedDotId, sessionId: 'old-s2', requestId: 'r2', label: '错绑 Dot',
                reason: 'binding_mismatch', message: '已删除的 Dot「错绑 Dot」对应会话绑定与当前记录不一致，已停止自动归档以免误影响其他 Dot。',
                canRetry: false, pending: false,
            },
        ],
        pendingCommands: [
            {
                request: { schemaVersion: 1, requestId: 'req-unknown', action: 'update', dotId: dot.id, name: dot.name, instruction: dot.instruction },
                checking: false, status: 'unknown', exhausted: true, canAbandon: true,
                message: '宿主尚未找到原请求，已保留请求编号；自动核对已暂停，可手动核对回执或放弃等待。',
            },
        ],
        pending: {
            request: { schemaVersion: 1, requestId: 'req-unknown', action: 'update', dotId: dot.id, name: dot.name, instruction: dot.instruction },
            checking: false, status: 'unknown', exhausted: true, canAbandon: true,
            message: '宿主尚未找到原请求，已保留请求编号；自动核对已暂停，可手动核对回执或放弃等待。',
        },
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
        renderer = create(React.createElement(DotsWorkspacePanel, {
            session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true,
        }));
    });
    const allText = texts(renderer).join('\n');
    expect(allText).toContain('历史测试 Dot');
    expect(allText).toContain('错绑 Dot');
    expect(allText).toContain('更新「写作助理」');
    // Retry button exists only for retryable Dot and passes its specific dotId
    await press(button(renderer, '重试「历史测试 Dot」的本地归档'));
    expect(retryArchive).toHaveBeenCalledExactlyOnceWith(archivedDotId);
    expect(button(renderer, '重试「错绑 Dot」的本地归档')).toBeUndefined();

    // Abandon button triggers confirmation modal then calls abandonPending
    mocks.confirm.mockResolvedValueOnce(true);
    await press(button(renderer, '放弃更新「写作助理」的本地等待'));
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(abandonPending).toHaveBeenCalledExactlyOnceWith('req-unknown');

    // Also exposed inside the edit modal so user can unblock editing directly
    await press(button(renderer, '管理 写作助理'));
    expect(button(renderer, '放弃编辑表单的本地等待')).toBeDefined();
    await act(async () => renderer.unmount());
});

it('generates deduplicated code-point-safe clone names and falls back chat settings smoothly', () => {
    expect(suggestClonedDotName('写作助理', ['写作助理'])).toBe('写作助理 副本');
    expect(suggestClonedDotName('写作助理', ['写作助理', '写作助理 副本'])).toBe('写作助理 副本 2');
    expect(suggestClonedDotName('写作助理', ['写作助理', '写作助理 副本', '写作助理 副本 2'])).toBe('写作助理 副本 3');

    const emojiName = '🤖'.repeat(40); // 80 UTF-16 code units, 40 surrogate pairs
    const truncated = suggestClonedDotName(emojiName, [emojiName]);
    expect(truncated.length).toBeLessThanOrEqual(80);
    expect(truncated.endsWith(' 副本')).toBe(true);
    // Ensure no unpaired UTF-16 surrogates
    expect([...truncated].every(ch => !/^[\uD800-\uDFFF]$/.test(ch))).toBe(true);

    const catalogs = {
        codex: {
            options: [{ code: 'gpt-6.1-sol', thinkingLevels: ['high', 'xhigh'], defaultThinkingLevel: 'xhigh' }],
            model: 'gpt-6.1-sol',
            effort: 'xhigh',
        },
        claude: {
            options: [{ code: 'sonnet', thinkingLevels: ['low', 'high'], defaultThinkingLevel: 'high' }],
            model: 'sonnet',
            effort: 'high',
        },
        agy: { options: [], model: '', effort: '' },
    };
    // Preserves valid source settings
    expect(resolveClonedChatSettings({ agent: 'claude', model: 'sonnet', effort: 'low' }, ['codex', 'claude'], a => catalogs[a]))
        .toEqual({ agent: 'claude', model: 'sonnet', effort: 'low' });
    // Falls back effort when source effort is unavailable
    expect(resolveClonedChatSettings({ agent: 'claude', model: 'sonnet', effort: 'max' }, ['codex', 'claude'], a => catalogs[a]))
        .toEqual({ agent: 'claude', model: 'sonnet', effort: 'high' });
    // Falls back model when source model is unavailable
    expect(resolveClonedChatSettings({ agent: 'claude', model: 'deleted-model', effort: 'high' }, ['codex', 'claude'], a => catalogs[a]))
        .toEqual({ agent: 'claude', model: 'sonnet', effort: 'high' });
    // Falls back agent when source agent is unavailable / blocked
    expect(resolveClonedChatSettings({ agent: 'agy', model: 'agy-model', effort: 'low' }, ['codex', 'claude'], a => catalogs[a]))
        .toEqual({ agent: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' });
});

it.each([undefined, 1])('supports local Windows Dot creation following machine default or selecting real DeepSeek model with project editor %s', async projectSelectionEditor => {
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    const emptyLocalSnapshot = {
        schemaVersion: 1, workspaceId: 'workspace-id', revision: 1, requestId: 'list-1', ok: true,
        localDotHost: true,
        dots: [dot],
        hostedAgentBlocks: { agy: 'agy_hosted_acp_unverified' },
        modelOptions: [],
        agentModelOptions: {},
    };
    mocks.data = { projection: { snapshot: { ...emptyLocalSnapshot, projectSelectionEditor }, receipts: {}, deletions: {}, details: {}, pendingRequests: [] },
        loadProjectOptions: vi.fn().mockResolvedValue({ projectAccess: 'persistent', machines: [], projects: [] }) };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    await press(button(renderer, '新建 Dot'));
    expect(renderer.root.findAllByProps({ testID: 'dots-form-agy-hosted-block' })).toHaveLength(0);
    const createTexts = texts(renderer).join(' ');
    expect(createTexts).not.toContain('当前轮次完成后应用');
    expect(createTexts).toContain('跟随本机当前模型配置');
    if (projectSelectionEditor) expect(createTexts).toContain('无需选择项目即可向本机派活');
    expect(createTexts).not.toContain('仅聊天');
    expect(renderer.root.findAllByType('Text').some((n: any) => n.props.testID === 'dots-form-required-hint')).toBe(true);
    expect(button(renderer, '创建 Dot').props.disabled).toBe(true);

    // Fill name & duty -> enabled even without hosted-models.json, submits without settings!
    await act(async () => {
        renderer.root.findAllByType('TextInput').find((n: any) => n.props.accessibilityLabel === 'Dot 名称')!.props.onChangeText('测试一下');
        renderer.root.findAllByType('FormInstruction').find((n: any) => n.props.duty)!.props.onChangeText('负责日常问答');
    });
    expect(renderer.root.findAllByType('Text').some((n: any) => n.props.testID === 'dots-form-required-hint')).toBe(false);
    expect(button(renderer, '创建 Dot').props.disabled).toBe(false);
    await press(button(renderer, '创建 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith({
        schemaVersion: 1, requestId: deleteRequest.requestId, action: 'create',
        name: '测试一下', instruction: '负责日常问答',
        ...(projectSelectionEditor && { projectSelection: { projects: [] } }),
    });
    await press(button(renderer, '关闭创建表单'));

    // With real DeepSeek catalog, user can explicitly select model/effort on create.
    const deepSeekSnapshot = {
        ...emptyLocalSnapshot,
        modelOptions: [
            { code: 'deepseek-flash', value: 'deepseek-flash', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'high', isDefault: true },
            { code: 'deepseek-v4-pro', value: 'deepseek-v4-pro', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'high' },
        ],
        agentModelOptions: {
            codex: [
                { code: 'deepseek-flash', value: 'deepseek-flash', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'high', isDefault: true },
                { code: 'deepseek-v4-pro', value: 'deepseek-v4-pro', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'high' },
            ],
        },
    };
    mocks.data = { projection: { snapshot: deepSeekSnapshot, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    await press(button(renderer, '新建 Dot'));
    await pick(renderer, '对话模型', 'deepseek-v4-pro');
    await pick(renderer, '对话推理强度', 'max');
    await act(async () => {
        renderer.root.findAllByType('TextInput').find((n: any) => n.props.accessibilityLabel === 'Dot 名称')!.props.onChangeText('深度助理');
        renderer.root.findAllByType('FormInstruction').find((n: any) => n.props.duty)!.props.onChangeText('复杂分析');
    });
    await press(button(renderer, '创建 Dot'));
    expect(mocks.submit).toHaveBeenLastCalledWith({
        schemaVersion: 1, requestId: deleteRequest.requestId, action: 'create',
        name: '深度助理', instruction: '复杂分析',
        settings: { agent: 'codex', model: 'deepseek-v4-pro', effort: 'max' },
    });
    await act(async () => renderer.unmount());
});

it('gates clone entries behind cloneDotEditor=1, supports dual entries, switches agent/model/effort, submits explicit copyModules, and shows warning + quick-open', async () => {
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    const sourceDot = {
        ...dot,
        settings: { agent: 'codex' as const, model: 'gpt-6.1-sol', effort: 'xhigh' as const },
    };
    const clonedDot = {
        id: '77777777-7777-4777-8777-777777777777',
        name: '写作助理 副本',
        instruction: dot.instruction,
        sessionId: 'dot-session-cloned',
        status: 'active' as const,
        settings: { agent: 'claude' as const, model: 'sonnet', effort: 'low' as const },
    };
    const baseSnapshot = {
        schemaVersion: 1, workspaceId: 'workspace-id', revision: 1, requestId: 'list-1', ok: true,
        dots: [sourceDot],
        hostedAgentBlocks: { agy: 'agy_hosted_acp_unverified' },
        modelOptions: [{ isDefault: true, code: 'gpt-6.1-sol', value: 'GPT 6.1 Sol', thinkingLevels: ['high', 'xhigh'], defaultThinkingLevel: 'xhigh' }],
        agentModelOptions: {
            codex: [{ isDefault: true, code: 'gpt-6.1-sol', value: 'GPT 6.1 Sol', thinkingLevels: ['high', 'xhigh'], defaultThinkingLevel: 'xhigh' }],
            claude: [{ isDefault: true, code: 'sonnet', value: 'Claude Sonnet', thinkingLevels: ['low', 'high'], defaultThinkingLevel: 'high' }],
        },
    };

    // 1. Without cloneDotEditor=1, neither row copy button nor Manage modal clone button is shown
    mocks.data = { projection: { snapshot: baseSnapshot, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    expect(button(renderer, '复制 写作助理')).toBeUndefined();
    await press(button(renderer, '管理 写作助理'));
    expect(button(renderer, '复制此 Dot')).toBeUndefined();
    await press(button(renderer, '关闭编辑表单'));

    // 2. With cloneDotEditor=1, both entries appear; test entering from Manage modal -> switch to Clone modal
    const cloneEnabledSnapshot = { ...baseSnapshot, cloneDotEditor: 1 as const };
    mocks.data = { projection: { snapshot: cloneEnabledSnapshot, receipts: {}, deletions: {}, details: {}, pendingRequests: [] } };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    expect(button(renderer, '复制 写作助理')).toBeDefined();

    await press(button(renderer, '管理 写作助理'));
    expect(button(renderer, '复制此 Dot')).toBeDefined();
    await press(button(renderer, '复制此 Dot'));
    expect(management(renderer).props.visible).toBe(true);
    expect(texts(renderer)).toContain('复制 Dot');
    expect(renderer.root.findAllByType('TextInput').find((n: any) => n.props.accessibilityLabel === 'Dot 名称')?.props.value).toBe('写作助理 副本');
    const summaryText = texts(renderer).join(' ');
    expect(summaryText).toContain('基于「');
    expect(summaryText).toContain('原 Dot 保持不动');
    expect(summaryText).toContain('职责与执行要求');
    expect(summaryText).toContain('派活策略');
    expect(summaryText).toContain('MCP 与项目授权');
    expect(summaryText).toContain('Dot 级长期记忆');
    expect(summaryText).toContain('随记、文件、聊天记录、历史任务、临时只读授权');
    expect(summaryText).toContain('AGY（Antigravity）主对话暂不可用');
    await press(button(renderer, '关闭复制表单'));
    expect(management(renderer).props.visible).toBe(false);

    // 3. Open from DotRow copy button, switch to Claude Sonnet / low, guard double-press, and verify payload
    let resolveSubmit!: (value: boolean) => void;
    mocks.submit.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveSubmit = resolve; }));
    await press(button(renderer, '复制 写作助理'));
    await pick(renderer, '对话后端', 'claude');
    await pick(renderer, '对话推理强度', 'low');
    const submitBtn = button(renderer, '复制 Dot');
    await act(async () => { submitBtn.props.onPress(); submitBtn.props.onPress(); });
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(mocks.submit).toHaveBeenCalledWith({
        schemaVersion: 1,
        requestId: deleteRequest.requestId,
        action: 'clone',
        sourceDotId: sourceDot.id,
        name: '写作助理 副本',
        settings: { agent: 'claude', model: 'sonnet', effort: 'low' },
        copyModules: { instructions: true, dispatch: true, mcpAndProjects: true, memory: true, todos: false },
    });
    await act(async () => resolveSubmit(true));

    // 4. Applied receipt closes modal, stays on workspace list, shows success + yellow warning + quick-open button
    mocks.data = {
        notice: '已复制创建「写作助理 副本」。',
        warnings: ['部分机器目录访问限制未能自动复制，已降级为受限状态；请在新 Dot 中重新核对机器目录授权。'],
        clonedDotId: clonedDot.id,
        projection: {
            snapshot: { ...cloneEnabledSnapshot, revision: 2, dots: [sourceDot, clonedDot] },
            receipts: { [deleteRequest.requestId]: { ok: true } },
            deletions: {}, details: {}, pendingRequests: [],
        },
    };
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    expect(management(renderer).props.visible).toBe(false);
    expect(mocks.navigate).not.toHaveBeenCalled();
    const warningBanner = renderer.root.findAllByType('View').find((n: any) => n.props.testID === 'dots-clone-warning-banner');
    expect(warningBanner).toBeDefined();
    expect(warningBanner!.props.style).toMatchObject({ backgroundColor: '#fff8f0', borderColor: '#ff9500' });
    expect(texts(renderer).join('\n')).toContain('已复制创建「写作助理 副本」');
    expect(texts(renderer).join('\n')).toContain('降级为受限状态');
    expect(button(renderer, '立即打开 写作助理 副本')).toBeDefined();
    await act(async () => renderer.unmount());
});

it('keeps Dot, connection and creation actions when workspaces are hidden', async () => {
    const props = { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true };
    mocks.data = { projection: { snapshot: { workspaceId: props.workspaceId, ok: true, dots: [dot] }, receipts: {} } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, props)); });
    expect(button(renderer, '工作区')).toBeTruthy();
    mocks.menuMode = 'simple';
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, props)));
    expect(button(renderer, '工作区')).toBeUndefined();
    for (const action of ['连接与授权', '新建 Dot', '打开 写作助理 的专属对话']) expect(button(renderer, action)).toBeTruthy();
    expect(mocks.submit).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('displays progress and review counts without counting dismissed work', async () => {
    const tasks = ['running', 'blocked', 'completed', 'running'].map((status, i) => ({
        id: String(i), title: '工作' + i, status, needsReview: i === 2, dismissedAt: i === 3 ? 'yesterday' : undefined,
    }));
    const snapshot = { workspaceId: 'workspace-id', ok: true, dots: [dot],
        workbench: { dots: [{ id: dot.id, tasks, available: true, taskTotal: 4 }], asOf: '2026-12-31T00:00:00Z' } };
    mocks.data = { projection: { snapshot, receipts: {} } };
    let renderer: any;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel,
        { session: { id: 'workspace-session' } as any, workspaceId: 'workspace-id', active: true })); });
    expect(texts(renderer)).toContain('工作 4 · 运行中 1 · 阻塞 1 · 待验收 1');
    expect(button(renderer, '查看 写作助理 的工作：工作2')).toBeDefined();
    act(() => renderer.unmount());
});

it('skips offline history but reports failures from an online manager', async () => {
    const { readDotsWorkspace } = await import('@/sync/dotsWorkspaceRead');
    const read = vi.mocked(readDotsWorkspace);
    read.mockClear();
    const props = { session: { id: 'primary' } as any, workspaceId: 'current', active: true };
    const extra = { sessionId: 'old', workspaceId: 'history', active: false };
    let renderer: any;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel, { ...props, additional: [extra] })); });
    expect(read).not.toHaveBeenCalled();
    expect(texts(renderer).join(' ')).not.toContain('部分助理的工作项暂时无法读取');
    read.mockRejectedValueOnce(Error('dots_read_timeout'));
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, { ...props, additional: [{ ...extra, active: true }] })));
    expect(read).toHaveBeenCalledTimes(1);
    expect(texts(renderer).join(' ')).toContain('部分助理的工作项暂时无法读取');
    await act(async () => renderer.update(React.createElement(DotsWorkspacePanel, { ...props, additional: [] })));
    expect(texts(renderer).join(' ')).not.toContain('部分助理的工作项暂时无法读取');
    act(() => renderer.unmount());
});

it('keeps legacy Dot progress visible without routing management writes to another host', async () => {
    const { readDotsWorkspace } = await import('@/sync/dotsWorkspaceRead');
    const extra = { workspaceId: 'legacy', sessionId: 'old-manager' };
    vi.mocked(readDotsWorkspace).mockResolvedValueOnce({
        workspaceId: extra.workspaceId, ok: true, dots: [{ ...dot, sessionId: 'old-dot', name: '历史助理' }],
        workbench: { dots: [{ id: dot.id, available: true, taskTotal: 8, tasks: [] }] },
    } as any);
    let renderer: any;
    await act(async () => { renderer = create(React.createElement(DotsWorkspacePanel,
        { session: { id: 'primary' } as any, workspaceId: 'current', active: true, additional: [extra] })); });
    expect(button(renderer, '打开 历史助理 的专属对话')).toBeDefined();
    expect(button(renderer, '管理 历史助理')).toBeUndefined();
    expect(button(renderer, '管理 写作助理')).toBeDefined();
    expect(mocks.submit).not.toHaveBeenCalled();
    act(() => renderer.unmount());
});

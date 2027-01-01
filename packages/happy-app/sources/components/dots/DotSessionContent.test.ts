vi.mock('../LongPressCopyable', () => ({ LongPressCopyable: 'LongPressCopyable' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('./DotOutputImages', () => ({ DotOutputImages: () => null }));
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ locate: vi.fn(), navigate: vi.fn(), push: vi.fn(), platform: 'web', visibility: vi.fn(), confirm: vi.fn(), nativeAlert: vi.fn(), submit: vi.fn(), actOnWork: vi.fn(), ready: vi.fn(), rpc: vi.fn(), loadDispatchOptions: vi.fn(), data: null as any,
    credentials: { token: 'account', secret: 'secret' }, server: 'https://relay.example', authenticated: true,
    workerInstructions: { text: '账号接单默认\n  保留接单缩进', version: 2 } as { text: string; version: number } | null | undefined,
    modalMounts: 0, modalUnmounts: 0, selectWorkTask: vi.fn(), sessions: {} as Record<string, unknown> }));
vi.mock('react-native', async () => {
    const module = await import('react'), host = (name: string) => (props: any) => module.createElement(name, props, props.children);
    const Modal = (props: any) => {
        module.useEffect(() => { mocks.modalMounts++; return () => { mocks.modalUnmounts++; }; }, []);
        return module.createElement('Modal', props, props.children);
    };
    return { ...Object.fromEntries(['View', 'Text', 'Pressable', 'ActivityIndicator', 'ScrollView', 'TextInput', 'KeyboardAvoidingView'].map(name => [name, host(name)])),
        Modal, useWindowDimensions: () => ({ width: 375, height: 812 }), Alert: { alert: mocks.nativeAlert },
        StyleSheet: { create: (value: unknown) => value },
        Platform: { get OS() { return mocks.platform; }, select: (values: Record<string, unknown>) => values[mocks.platform] ?? values.default } };
});
vi.mock('expo-router', () => ({ useLocalSearchParams: () => ({}), useRouter: () => ({ push: mocks.push }) }));
vi.mock('react-native-safe-area-context', async () => {
    const { createElement } = await import('react');
    return { SafeAreaProvider: (props: any) => createElement('SafeAreaProvider', props, props.children),
        SafeAreaView: (props: any) => createElement('SafeAreaView', props, props.children) };
});
vi.mock('react-native-unistyles', async () => {
    const { lightTheme } = await import('@/theme');
    return { useUnistyles: () => ({ theme: lightTheme }),
        StyleSheet: { create: (styles: any) => typeof styles === 'function' ? styles(lightTheme) : styles } };
});
vi.mock('@react-navigation/native', async () => {
    const module = await import('react'); return { usePreventRemove: vi.fn(), useFocusEffect: (callback: () => void) => module.useEffect(callback, [callback]) };
});
vi.mock('@/hooks/useNavigateToSession', () => ({ useNavigateToSession: () => mocks.navigate }));
vi.mock('@/hooks/useSessionVisibility', () => ({ useSessionVisibility: mocks.visibility }));
vi.mock('react-native-mmkv', () => ({ MMKV: class { getString() { return undefined; } } }));
vi.mock('@/sync/storage', () => ({ useMachine: (id: string) => id === 'paired-host' ? { id, metadata: {displayName: '工作站'} } : null,
    useAllMachines: () => [
        { id: 'machine-a', metadata: { displayName: 'MiniNeo' } },
        { id: 'machine-b', metadata: { displayName: '4090Wsl2' } },
    ],
    storage: { getState: () => ({ sessions: mocks.sessions }) }, useRealtimeStatus: () => 'connected',
    useSetting: () => null,
    useSession: (id: string) => id === 'actual-session' ? { metadata: { machineId: 'paired-host' } } : mocks.sessions[id] ?? null }));
vi.mock('@expo/vector-icons', async () => {
    const module = await import('react'); return { Ionicons: (props: any) => module.createElement('Ionicons', props) };
});
vi.mock('@/components/NativeOptionsPicker', async () => {
    const module = await import('react');
    return { NativeOptionsPicker: (props: any) => module.createElement('NativeOptionsPicker', props, props.children) };
});
vi.mock('@/components/PickerSheet', async () => {
    const module = await import('react');
    return {
        PickerSheet: (props: any) => props.visible ? module.createElement('PickerSheet', props, props.children) : null,
        PickerSheetOption: (props: any) => module.createElement('PickerSheetOption', props),
    };
});
vi.mock('@/sync/sync', () => ({ sync: { ensureSessionMessage: mocks.locate, locateDispatchMessage: mocks.locate, ensureSessionReady: mocks.ready, getCredentials: () => mocks.credentials } }));
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { sessionRPC: mocks.rpc } }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ credentials: mocks.credentials, isAuthenticated: mocks.authenticated }) }));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => mocks.server, isLocalDotWeb: () => false }));
vi.mock('@/sync/dotGlobalInstructions', () => ({
    useDotGlobalInstructions: () => ({
        value: { text: '账号默认\n  保留缩进', version: 1 }, reload: vi.fn(),
    }),
    useDotWorkerInstructions: () => ({
        value: mocks.workerInstructions, reload: vi.fn(),
    }),
}));
vi.mock('@/modal', () => ({ Modal: { confirm: mocks.confirm } }));
vi.mock('expo-crypto', async () => {
    const { createHash } = await import('node:crypto');
    return { randomUUID: () => '33333333-3333-4333-8333-333333333333', CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
        digest: async (_algorithm: string, data: Uint8Array) => {
            const hash = createHash('sha256').update(data).digest();
            return hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength) as ArrayBuffer;
        } };
});
vi.mock('@/text', () => ({ t: (key: string, params?: Record<string, unknown>) => {
    if (key === 'common.recreateMemoryTitle') return '重新添加同名记忆？';
    if (key === 'common.recreateMemoryMessage') return `「${params!.key}」此前已忘记，当前墓碑为第 ${params!.revision} 版。确认重新添加为第 ${Number(params!.revision) + 1} 版吗？旧正文和历史版本不会恢复。`;
    if (key === 'common.create') return '创建';
    if (key === 'dots.continuationStatus') return `继续状态：${params!.status}`;
    if (key === 'dots.continuationExecution') return `新执行位置：${params!.directory}`;
    return key;
} }));
vi.mock('./DotsConnectionsPanel', () => ({ DotsConnectionsPanel: () => null }));
vi.mock('./DotRecoveryNotice', () => ({ DotRecoveryNotice: () => null }));
vi.mock('./DotObservationPanel', async () => {
    const module = await import('react'); return { DotObservationPanel: (props: any) => module.createElement('ObservationPanel', props) };
});
vi.mock('./DotFilesPanel', async () => {
    const module = await import('react'); return { DotFilesPanel: (props: any) => module.createElement('DotFilesPanel', props) };
});
vi.mock('@/components/markdown/MarkdownView', async () => {
    const { createElement } = await import('react');
    return { MarkdownView: (props: { markdown: string }) => createElement('ReportMarkdown', props) };
});
vi.mock('./useDotsWorkspace', () => ({ useDotsWorkspace: () => ({ ready: true, resultFor: () => undefined, pendingFor: () => mocks.data?.pending, error: null, notice: null, refresh: vi.fn(), checkReceipt: vi.fn(), submit: mocks.submit, actOnWork: mocks.actOnWork, selectWorkTask: mocks.selectWorkTask, loadDispatchOptions: mocks.loadDispatchOptions,
    projection: { snapshot: { dots: [{ id: '22222222-2222-4222-8222-222222222222', sessionId: 'dot-session' }] }, details: { '22222222-2222-4222-8222-222222222222': { asOf: '2026-11-05T00:00:00Z',
        data: { dotId: '22222222-2222-4222-8222-222222222222', taskTotal: 0, tasks: [], memory: { access: ['read', 'write', 'forget'], total: 0, items: [], omittedCount: 0 } } } } },
    ...(mocks.data ?? {}),
}) }));
import { DotExecutionSupplement } from './DotWorkSupplement';
import { DotSessionContent } from './DotSessionContent';
import { workReferenceLabel } from './DotInbox';
import { ChatContentWidthContext } from '../ChatContentWidthContext';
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
    mocks.data = null;
    mocks.sessions = {};
    mocks.platform = 'web';
    mocks.push.mockReset();
    mocks.modalMounts = 0; mocks.modalUnmounts = 0; mocks.selectWorkTask.mockReset();
    mocks.workerInstructions = { text: '账号接单默认\n  保留接单缩进', version: 2 };
    mocks.credentials = { token: 'account', secret: 'secret' }; mocks.server = 'https://relay.example'; mocks.authenticated = true;
    mocks.locate.mockReset(); mocks.ready.mockReset(); mocks.ready.mockResolvedValue(undefined);
    mocks.rpc.mockReset(); mocks.rpc.mockImplementation(async (_session, _method, request) => {
        if (_method === 'testloop-dot-observation') return { ok: false, error: 'observation_memory_not_found' };
        return { ok: true, data: {
        schemaVersion: 1, workspaceId: request.workspaceId, dotId: request.dotId, dotSessionId: request.dotSessionId,
        scope: request.scope, requestID: request.requestID, action: request.operation.action, keyDigest: 'sha256:' + 'b'.repeat(64),
        revision: request.operation.revision + 1, currentRevision: request.operation.revision + 1,
        currentStatus: request.operation.action === 'forget' ? 'deleted' : 'active', duplicate: false, indexing: 'pending',
    } }; });
    mocks.confirm.mockReset();
    mocks.nativeAlert.mockReset();
    mocks.submit.mockReset();
    mocks.loadDispatchOptions.mockReset().mockResolvedValue({ targets: [] });
    mocks.actOnWork.mockReset();
    mocks.navigate.mockReset();
});
const panelControl = (renderer: ReturnType<typeof create>, label: string) => renderer.root.findAllByType('Pressable').find((node: any) =>
    node.props.accessibilityLabel === label || (node.props.accessibilityRole === 'tab' && node.findByType('Text').props.children === label));
const pressControl = async (renderer: ReturnType<typeof create>, label: string) => {
    const control = panelControl(renderer, label);
    expect(control, label).toBeTruthy();
    await act(async () => { control.props.onPress(); });
};

it('shares one desktop column with tools and keeps the chat mounted and sized to the remaining space', async () => {
    const mounts = vi.fn();
    function Chat() {
        React.useEffect(() => { mounts(); }, []);
        return React.createElement('Chat', { width: React.useContext(ChatContentWidthContext) });
    }
    const onReturn = vi.fn();
    const render = (open: boolean) => React.createElement(DotSessionContent, {
        session: { id: 'dot-session', presence: 'online' }, active: true,
        metadata: { schemaVersion: 1, kind: 'dot', workspaceId: '11111111-1111-4111-8111-111111111111',
            workspaceSessionId: 'workspace', dotId: '22222222-2222-4222-8222-222222222222' },
        children: () => React.createElement(Chat),
        renderWebHeader: column => React.createElement('Header', {}, column && React.createElement('Pressable', {
            accessibilityLabel: column.visible ? '收起工作栏' : '展开工作栏', onPress: column.toggle,
        })),
        desktopTools: { open, sidebar: back => React.createElement('Files', {}, React.createElement('Pressable', {
            accessibilityLabel: '返回工作栏', onPress: back,
        })), overlay: React.createElement('Preview'), onReturn },
    });
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(render(false)); });
    const view = (id: string) => renderer.root.findAllByType('View').find((node: any) => node.props.testID === id);
    const resize = async (width: number) => act(async () => {
        renderer.root.findAllByType('View').find((node: any) => node.props.onLayout)
            .props.onLayout({ nativeEvent: { layout: { width } } });
    });
    await resize(2200);
    const chatWidth = () => renderer.root.findByType('Chat').props.width;
    const expanded = chatWidth();
    expect(expanded).toBeGreaterThan(800);
    expect(renderer.root.findAllByType('Files')).toHaveLength(0);
    expect(renderer.root.findByType('Header').findByType('Pressable')).toBe(panelControl(renderer, '收起工作栏'));
    const panel = view('dot-side-panel');
    const tabs = () => panel.findAllByType('View').find((node: any) => node.props.accessibilityRole === 'tablist').findAllByType('Pressable');
    expect(tabs().map((node: any) => node.findByType('Text').props.children)).toEqual(['工作', '随记', '文件', '记忆', '本 Dot']);
    expect(panelControl(renderer, '活动')).toBeUndefined();
    await pressControl(renderer, '更多 Dot 操作');
    expect(panelControl(renderer, '活动').props.accessibilityRole).toBe('button');
    expect(panelControl(renderer, '管理连接与授权')).toBeTruthy();
    expect(panelControl(renderer, '清空当前对话')).toBeTruthy();
    expect(panel.findAllByType('ObservationPanel')).toHaveLength(0);
    await pressControl(renderer, '活动');
    expect(panelControl(renderer, '更多 Dot 操作').props.accessibilityState.expanded).toBe(false);
    expect(tabs().some((node: any) => node.props.accessibilityState.selected)).toBe(false);
    const activity = panel.findByType('ObservationPanel');
    expect(activity.props.mode).toBe('activity');
    await pressControl(renderer, '更多 Dot 操作');
    await pressControl(renderer, '活动');
    expect(panel.findByType('ObservationPanel')).toBe(activity);
    await pressControl(renderer, '收起工作栏');
    expect(view('dot-work-column').props.style.display).toBe('none');
    expect(panelControl(renderer, '展开工作栏')).toBeTruthy();
    expect(chatWidth()).toBeGreaterThan(expanded);
    expect(chatWidth()).toBeLessThanOrEqual(1280);
    await act(async () => renderer.update(render(true)));
    expect(chatWidth()).toBe(expanded);
    expect(panelControl(renderer, '收起工作栏')).toBeTruthy();
    expect(view('dot-work-column').findByType('Files')).toBeTruthy();
    expect(renderer.root.findAllByType('Files')).toHaveLength(1);
    expect(view('dot-side-panel')).toBe(panel);
    expect(panel.props.style.display).toBe('none');
    expect(view('dot-conversation').findByType('Preview')).toBeTruthy();
    await pressControl(renderer, '返回工作栏');
    expect(onReturn).toHaveBeenCalled();
    await act(async () => renderer.update(render(false)));
    expect(renderer.root.findAllByType('Preview')).toHaveLength(0);
    expect(panel.props.style.display).toBe('flex');
    expect(panel.findByType('ObservationPanel')).toBe(activity);
    expect(panel.findAllByType('Text').some((node: any) => node.props.accessibilityRole === 'header' && node.props.children === '活动')).toBe(true);
    await pressControl(renderer, '工作');
    expect(panelControl(renderer, '工作').props.accessibilityState.selected).toBe(true);
    expect(panel.findAllByType('ObservationPanel')).toHaveLength(0);
    expect(mounts).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
});

it.each(['web', 'ios'])('reads only the bound Dot in the shared detail tab on %s', async platform => {
    mocks.platform = platform;
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const dotId = '22222222-2222-4222-8222-222222222222';
    const otherId = '33333333-3333-4333-8333-333333333333';
    const instruction = '第一段说明\n\n' + '持续核对验收证据并汇总后续事项。'.repeat(18) + '\n末段交付说明';
    const first = { id: dotId, sessionId: 'dot-session', name: '交付助理', instruction,
        settings: { model: 'chat-only-model' }, dispatchDefaults: { agent: 'codex', model: 'configured-model' } };
    const second = { id: otherId, sessionId: 'other-session', name: '回归助理', instruction: '  \n  ' };
    const props = { session: { id: first.sessionId, presence: 'online' } as const, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId, workspaceSessionId: 'workspace-session', dotId },
        children: () => null };
    mocks.data = { projection: { snapshot: { ok: true, workspaceId, instructionEditor: true, dots: [first, second] }, details: {} } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    const text = () => renderer.root.findAllByType('Text').map((node: any) => node.props.children);
    await pressControl(renderer, '工作');
    expect(text().some((value: unknown) => typeof value === 'string' && value.includes('第一段说明'))).toBe(false);
    for (const tab of ['对话', '工作', '随记', '文件', '记忆', '本 Dot']) expect(panelControl(renderer, tab)).toBeTruthy();
    expect(panelControl(renderer, '待办')).toBeUndefined();
    expect(panelControl(renderer, '方案')).toBeUndefined();
    await pressControl(renderer, '本 Dot');
    expect(text()).toContain('交付助理');
    expect(text()).not.toContain('账号默认\n  保留缩进');
    expect(text()).not.toContain('configured-model');
    expect(text()).not.toContain('chat-only-model');
    expect(renderer.root.findByProps({ testID: 'dot-about-instruction' }).props.numberOfLines).toBe(3);
    await pressControl(renderer, '执行机器与权限');
    expect(text()).not.toContain('configured-model');
    expect(text()).toContain('请在「本 Dot」首页核对当前选模方式');
    await pressControl(renderer, '返回本 Dot 总览');
    await pressControl(renderer, '查看完整职责');
    expect(renderer.root.findByType('ReportMarkdown').props.markdown).toBe(instruction);
    await pressControl(renderer, '编辑职责');
    const textbox = () => renderer.root.findAllByType('TextInput').find((node: any) => node.props.accessibilityLabel === 'Dot 职责')?.props;
    expect(textbox()).toMatchObject({ value: instruction, multiline: true });
    expect(mocks.push).not.toHaveBeenCalled();
    await act(async () => { textbox().onChangeText('修改后取消\n第二行'); });
    await pressControl(renderer, 'Markdown 预览');
    expect(renderer.root.findByType('ReportMarkdown').props.markdown).toBe('修改后取消\n第二行');
    await pressControl(renderer, '编辑原文');
    await pressControl(renderer, '取消');
    await pressControl(renderer, '继续编辑');
    expect(textbox().value).toBe('修改后取消\n第二行');
    await act(async () => renderer.root.findByType('Modal').props.onRequestClose());
    await pressControl(renderer, '放弃修改');
    expect(text()).not.toContain(instruction);
    expect(text().some((value: unknown) => String(value).startsWith('第一段说明 持续核对'))).toBe(true);
    await pressControl(renderer, '编辑职责');
    await act(async () => { textbox().onChangeText('保留草稿\n第二行'); });
    mocks.submit.mockResolvedValueOnce(false);
    await pressControl(renderer, '保存职责');
    expect(textbox().value).toBe('保留草稿\n第二行');
    expect(text()).toContain('职责未能提交。草稿已保留，可以重试。');
    expect(mocks.submit.mock.calls[0][0]).toEqual({ schemaVersion: 1, requestId: expect.any(String), action: 'update',
        dotId, dotSessionId: first.sessionId, expectedInstruction: instruction, instruction: '保留草稿\n第二行' });
    await pressControl(renderer, '取消');
    await pressControl(renderer, '放弃修改');
    await pressControl(renderer, '查看全局偏好');
    expect(renderer.root.findByType('ReportMarkdown').props.markdown).toBe('账号默认\n  保留缩进');
    await pressControl(renderer, '编辑全局偏好');
    expect(mocks.push).not.toHaveBeenCalled();
    expect(renderer.root.findByProps({ testID: 'global-instructions-input' }).props.value).toBe('账号默认\n  保留缩进');
    await pressControl(renderer, '取消');
    await act(async () => renderer.update(React.createElement(DotSessionContent, { ...props,
        session: { ...props.session, id: second.sessionId }, metadata: { ...props.metadata, dotId: otherId } })));
    expect(text()).toContain('回归助理');
    expect(text()).toContain('尚未设置职责。');
    await pressControl(renderer, '执行机器与权限');
    expect(text()).toContain('未单独配置，派活时使用执行端默认值。');
    expect(text()).not.toContain(instruction);
    expect(text()).not.toContain('configured-model');
    await act(async () => renderer.update(React.createElement(DotSessionContent, { ...props, metadata: { ...props.metadata, dotId: otherId } })));
    expect(text()).toContain('当前会话无法查看此 Dot 的资料。');
    expect(text()).not.toContain('回归助理');
    expect(panelControl(renderer, '编辑职责')).toBeUndefined();
    await act(async () => renderer.unmount());
});

it.each(['web', 'ios', 'android'])('confirms clear on %s and waits for a replacement session', async platform => {
    mocks.platform = platform;
    let mounts = 0;
    function Composer() {
        React.useEffect(() => { mounts++; }, []);
        const [draft] = React.useState('不能丢失的草稿');
        return React.createElement('Composer', { draft });
    }
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
        children: () => React.createElement(Composer) };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await pressControl(renderer, '更多 Dot 操作');
    await pressControl(renderer, '活动');
    expect(renderer.root.findByType('ObservationPanel').props.mode).toBe('activity');
    await pressControl(renderer, '记忆');
    expect(renderer.root.findByType('ObservationPanel').props.compactMemory).toBe(true);
    const clear = () => renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityLabel === '清空当前对话')!;

    await pressControl(renderer, '工作');
    expect(clear()).toBeUndefined();
    await pressControl(renderer, '更多 Dot 操作');
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => clear().props.onPress());
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(renderer.root.findByType('Composer').props.draft).toBe('不能丢失的草稿');

    mocks.confirm.mockResolvedValueOnce(true);
    await pressControl(renderer, '更多 Dot 操作');
    await act(async () => clear().props.onPress());
    expect(mocks.confirm).toHaveBeenLastCalledWith('清空当前对话？', expect.stringContaining('独立后台任务继续运行'), { confirmText: '清空对话' });
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1,
        requestId: '33333333-3333-4333-8333-333333333333', action: 'clear', dotId: '22222222-2222-4222-8222-222222222222' });
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(renderer.root.findByType('Composer').props.draft).toBe('不能丢失的草稿');
    expect(mounts).toBe(1);

    mocks.data = { notice: '已为之后的模型上下文隔离此前历史；旧聊天、长期记忆、授权、任务记录和进行中目标均保留。' };
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(JSON.stringify(renderer.root.findAllByType('Text').map((node: any) => node.props.children))).toContain('旧聊天、长期记忆');
    expect(renderer.root.findByType('Composer').props.draft).toBe('不能丢失的草稿');
    mocks.data = { projection: { snapshot: { ok: true, dots: [{ id: props.metadata.dotId, sessionId: 'new-dot-session' }] } } };
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('new-dot-session');
    await act(async () => renderer.unmount());
});

it('disables clearing while a write to this Dot is pending', async () => {
    mocks.data = { pending: { request: { action: 'update' }, checking: false } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
        renderer = create(React.createElement(DotSessionContent, {
            session: { id: 'dot-session', presence: 'online' } as any, active: true,
            metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
            children: () => React.createElement('Composer'),
        }));
    });
    await pressControl(renderer, '工作');
    await pressControl(renderer, '更多 Dot 操作');
    const clear = renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityLabel === '清空当前对话')!;
    expect(clear.props.disabled).toBe(true);
    await act(async () => clear.props.onPress());
    expect(mocks.confirm).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('waits for the clear receipt before following a replacement visible in the directory', async () => {
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
        children: () => React.createElement('Composer') };
    const projection = { snapshot: { ok: true, dots: [{ id: props.metadata.dotId, sessionId: 'replacement' }] } };
    mocks.data = { projection, pending: { request: { action: 'clear' }, checking: false } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    expect(mocks.navigate).not.toHaveBeenCalled();
    await act(async () => renderer.update(React.createElement(DotSessionContent, { ...props, retired: true })));
    expect(renderer.root.findAllByType('Composer')).toHaveLength(0);
    expect(renderer.root.findAllByType('Pressable').some((node: any) => node.props.accessibilityLabel === '核对回执')).toBe(true);
    expect(mocks.navigate).not.toHaveBeenCalled();
    mocks.data = { projection, pending: null };
    await act(async () => renderer.update(React.createElement(DotSessionContent, { ...props, retired: true })));
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('replacement');
    await act(async () => renderer.unmount());
});

it('does not confirm a clear against a different account after the confirmation dialog was opened', async () => {
    let confirm!: (accepted: boolean) => void;
    mocks.confirm.mockImplementation(() => new Promise(resolve => { confirm = resolve; }));
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
        children: () => React.createElement('Composer') };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await pressControl(renderer, '工作');
    await pressControl(renderer, '更多 Dot 操作');
    await act(async () => renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityLabel === '清空当前对话')!.props.onPress());
    mocks.credentials = { token: 'another-account', secret: 'another-secret' };
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    await act(async () => confirm(true));
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('saves an edited memory without sending a chat message or changing the composer draft', async () => {
    let mounts = 0; const requests: unknown[] = [];
    function Composer({ request }: { request: unknown }) {
        React.useEffect(() => { mounts++; }, []);
        const [draft, setDraft] = React.useState('原有草稿');
        React.useEffect(() => { if (request) requests.push(request); }, [request]);
        return React.createElement('Composer', { draft, setDraft });
    }
    let renderer!: ReturnType<typeof create>;
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
        children: (request: unknown) => React.createElement(Composer, { request }) };
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    const tabs = () => renderer.root.findAllByType('Pressable').filter((node: any) => node.props.accessibilityRole === 'tab');
    const switchTo = async (title: string) => act(async () => tabs().find((node: any) => node.findByType('Text').props.children === title).props.onPress());
    await switchTo('记忆');
    expect(renderer.root.findByType('Composer').props.draft).toBe('原有草稿'); expect(mounts).toBe(1);
    const panel = renderer.root.findByType('ObservationPanel'); expect(panel.props.mode).toBe('memory'); expect(panel.props.active).toBe(true);
    await act(async () => panel.props.onEditMemory('偏好', { revision: 2, value: '新偏好', kind: 'preference', expiresAt: null }));
    const refreshKey = panel.props.refreshKey;
    const confirm = renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityLabel === '保存记忆');
    await act(async () => confirm.props.onPress());
    expect(requests).toHaveLength(0);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('workspace-session', 'testloop-dot-memory-edit', expect.objectContaining({
        dotSessionId: 'dot-session', scope: 'dot', operation: { action: 'remember', key: '偏好', revision: 2, value: '新偏好', kind: 'preference', expiresAt: null },
    }));
    expect(JSON.stringify(renderer.toJSON())).toContain('记忆已保存');
    expect(renderer.root.findAllByType('TextInput')).toHaveLength(0);
    expect(renderer.root.findByType('ObservationPanel').props.refreshKey).toBeGreaterThan(refreshKey);
    expect(renderer.root.findByType('Composer').props.draft).toBe('原有草稿'); expect(mounts).toBe(1);
    await act(async () => renderer.unmount());
});

it('saves and explicitly confirms forgetting only the selected user-level memory', async () => {
    let request: { text: string } | null = null;
    let renderer!: ReturnType<typeof create>;
    const props = { session: { id: 'dot-session', presence: 'online', metadata: { codexThreadId: 'native-thread' } } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
        children: (value: any) => { request = value; return React.createElement('Composer'); } };
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    const panel = renderer.root.findByType('ObservationPanel');
    await act(async () => panel.props.onEditMemory('偏好', { revision: 1, value: '共享偏好', kind: 'preference', expiresAt: null }, 'user'));
    const send = renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityLabel === '保存记忆')!;
    await act(async () => send.props.onPress());
    expect(request).toBeNull();
    expect(mocks.rpc.mock.calls[0][2]).toMatchObject({ scope: 'user', operation: { action: 'remember', key: '偏好', revision: 1 } });
    await act(async () => renderer.root.findByType('ObservationPanel').props.onForgetMemory('偏好', 2, 'user'));
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    const forget = renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityLabel === '确认忘记')!;
    await act(async () => forget.props.onPress());
    expect(request).toBeNull();
    expect(mocks.rpc.mock.calls[1][2]).toMatchObject({ scope: 'user', operation: { action: 'forget', key: '偏好', revision: 2 } });
    await act(async () => renderer.unmount());
});

it('lets a new memory pick its kind instead of always saving a preference', async () => {
    let request: { text: string } | null = null;
    let renderer!: ReturnType<typeof create>;
    const props = { session: { id: 'dot-session', presence: 'online', metadata: { codexThreadId: 'native-thread' } } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
        children: (value: any) => { request = value; return React.createElement('Composer'); } };
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    const panel = renderer.root.findByType('ObservationPanel');
    await act(async () => panel.props.onAddMemory('user'));
    expect(renderer.root.findAllByType('Pressable').some((node: any) => node.props.accessibilityLabel === '记忆类型：事实')).toBe(true);
    const pressed = async (label: string) => { const node = renderer.root.findAllByType('Pressable').find((item: any) => item.props.accessibilityLabel === label)!;
        await act(async () => node.props.onPress()); };
    await pressed('记忆类型：事实');
    const inputs = renderer.root.findAllByType('TextInput') as any[];
    const input = (label: string) => inputs.find(node => node.props.accessibilityLabel === label)!;
    await act(async () => input('记忆名称').props.onChangeText('交付节奏'));
    await act(async () => input('记忆内容').props.onChangeText('每周三提交'));
    await act(async () => input('记忆有效期').props.onChangeText('2099-01-01T00:00:00Z'));
    await pressed('保存记忆');
    expect(request).toBeNull();
    await vi.waitFor(() => expect(mocks.rpc.mock.calls.find(call => call[1] === 'testloop-dot-memory-edit')?.[2]).toMatchObject({ scope: 'user', operation: { action: 'remember', key: '交付节奏', kind: 'fact', value: '每周三提交', revision: 0, expiresAt: '2099-01-01T00:00:00.000Z' } }));
    expect(mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dot-observation')).toHaveLength(0);
    expect(mocks.confirm).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('explains why a memory cannot be added before the workspace projection is ready', async () => {
    mocks.data = { ready: false };
    let renderer!: ReturnType<typeof create>;
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
        children: () => React.createElement('Composer') };
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    const panel = renderer.root.findByType('ObservationPanel');
    await act(async () => panel.props.onAddMemory('dot'));
    expect(JSON.stringify(renderer.toJSON())).toContain('工作台数据还没就绪');
    await act(async () => renderer.unmount());
});

async function memoryForm(options: { add?: boolean; scope?: 'dot' | 'user' } = {}) {
    const requests: unknown[] = [];
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
        children: (request: unknown) => { if (request) requests.push(request); return React.createElement('Composer', { draft: '原聊天草稿' }); } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    const button = (label: string) => renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityLabel === label)!;
    const input = (label: string) => renderer.root.findAllByType('TextInput').find((node: any) => node.props.accessibilityLabel === label)!;
    if (options.add) {
        await act(async () => renderer.root.findByType('ObservationPanel').props.onAddMemory(options.scope ?? 'dot'));
        await act(async () => input('记忆名称').props.onChangeText('偏好'));
    } else {
        await act(async () => renderer.root.findByType('ObservationPanel').props.onEditMemory('偏好', { revision: 2, value: '旧偏好', kind: 'preference', expiresAt: null }));
    }
    await act(async () => input('记忆内容').props.onChangeText('用户的新草稿'));
    return { renderer, props, requests, button, input, text: () => JSON.stringify(renderer.toJSON()) };
}

const deletedReply = (request: any, revision = 3) => ({ ok: true, data: {
    schemaVersion: 1, dotId: request.dotId, asOf: '2026-11-17T00:00:00Z', snapshotId: 'sha256:' + 'a'.repeat(64),
    action: 'memory', section: 'versions', scope: request.scope,
    memory: { keyDigest: request.keyDigest, key: null, status: 'deleted', revision, deletedAt: '2026-11-17T00:00:00Z' },
    page: { items: [], total: 0, offset: 0, nextOffset: null } } });

it.each(['dot', 'user'] as const)('requires explicit confirmation and the current tombstone revision when recreating a forgotten memory: %s', async scope => {
    const success = mocks.rpc.getMockImplementation()!;
    mocks.rpc.mockImplementation(async (session, method, request) => {
        if (method === 'testloop-dot-observation') return deletedReply(request);
        if (method === 'testloop-dot-memory-edit' && request.operation.revision === 0) return { ok: false, error: 'memory_edit_revision_conflict' };
        return success(session, method, request);
    });
    const f = await memoryForm({ add: true, scope });
    const writes = () => mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dot-memory-edit');
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => f.button('保存记忆').props.onPress());
    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(writes()).toHaveLength(1);
    expect(writes()[0][2].operation.revision).toBe(0);
    expect(f.input('记忆内容').props.value).toBe('用户的新草稿');
    mocks.confirm.mockResolvedValueOnce(true);
    await act(async () => f.button('保存记忆').props.onPress());
    await vi.waitFor(() => expect(writes()).toHaveLength(3));
    expect(mocks.confirm).toHaveBeenLastCalledWith('重新添加同名记忆？', expect.stringContaining('第 3 版'), { confirmText: '创建' });
    expect(writes().map(call => call[2].operation.revision)).toEqual([0, 0, 3]);
    expect(writes()[2][2]).toMatchObject({ scope, operation: { action: 'remember', key: '偏好', revision: 3, value: '用户的新草稿' } });
    await act(async () => f.renderer.unmount());
});

it('keeps a confirmed recreation on the original request after losing its acknowledgement', async () => {
    const success = mocks.rpc.getMockImplementation()!;
    let lose = true;
    mocks.confirm.mockResolvedValue(true);
    mocks.rpc.mockImplementation(async (session, method, request) => {
        if (method === 'testloop-dot-observation') return deletedReply(request);
        if (method === 'testloop-dot-memory-edit' && request.operation.revision === 0) return { ok: false, error: 'memory_edit_revision_conflict' };
        if (method === 'testloop-dot-memory-edit' && lose) { lose = false; throw new Error('reply lost'); }
        return success(session, method, request);
    });
    const f = await memoryForm({ add: true });
    await act(async () => f.button('保存记忆').props.onPress());
    const sent = mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dot-memory-edit').at(-1)![2];
    expect(sent.operation.revision).toBe(3);
    expect(f.text()).toContain('尚未收到可核对的保存回执');
    await act(async () => f.button('重试上次记忆操作').props.onPress());
    await vi.waitFor(() => expect(mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dot-memory-edit')).toHaveLength(3));
    const calls = mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dot-memory-edit');
    expect(calls.map(call => call[2].operation.revision)).toEqual([0, 3, 3]);
    expect(calls[2][2]).toEqual(sent);
    expect(mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dot-observation')).toHaveLength(1);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    await act(async () => f.renderer.unmount());
});

it('re-reads and reconfirms a changed tombstone after the host rejects its stale CAS revision', async () => {
    const success = mocks.rpc.getMockImplementation()!;
    let revision = 3, firstWrite = true;
    mocks.confirm.mockResolvedValue(true);
    mocks.rpc.mockImplementation(async (session, method, request) => {
        if (method === 'testloop-dot-observation') return deletedReply(request, revision);
        if (method === 'testloop-dot-memory-edit' && request.operation.revision === 0) return { ok: false, error: 'memory_edit_revision_conflict' };
        if (method === 'testloop-dot-memory-edit' && request.operation.revision === 3 && firstWrite) {
            firstWrite = false; revision = 5; return { ok: false, error: 'memory_edit_revision_conflict' };
        }
        return success(session, method, request);
    });
    const f = await memoryForm({ add: true });
    await act(async () => f.button('保存记忆').props.onPress());
    expect(f.text()).toContain('这条记忆已有更新，未覆盖');
    await act(async () => f.button('保存记忆').props.onPress());
    const writes = mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dot-memory-edit');
    expect(writes.map(call => call[2].operation.revision)).toEqual([0, 3, 0, 5]);
    expect(mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dot-observation')).toHaveLength(2);
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(mocks.confirm).toHaveBeenLastCalledWith('重新添加同名记忆？', expect.stringContaining('第 5 版'), { confirmText: '创建' });
    await act(async () => f.renderer.unmount());
});

it('rejects UTF-8 JSON values over 4096 bytes locally without creating a retry attempt', async () => {
    const f = await memoryForm();
    await act(async () => f.input('记忆内容').props.onChangeText('中'.repeat(1365)));
    await act(async () => f.button('保存记忆').props.onPress());
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(f.text()).toContain('记忆内容或版本无法核对，请检查输入后重试。');
    expect(f.input('记忆内容').props.editable).toBe(true);
    expect(f.button('保存记忆')).toBeDefined();
    await act(async () => f.renderer.unmount());
});

it('keeps an uncertain write frozen and retries the same request without double dispatch', async () => {
    const success = mocks.rpc.getMockImplementation()!;
    let reject!: (error: Error) => void;
    mocks.rpc.mockImplementationOnce(() => new Promise((_, rejectRequest) => { reject = rejectRequest; }));
    const f = await memoryForm(), save = f.button('保存记忆');
    await act(async () => { save.props.onPress(); save.props.onPress(); });
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(f.button('保存记忆').props.disabled).toBe(true);
    const sent = mocks.rpc.mock.calls[0][2];
    await act(async () => reject(new Error('reply lost after saving')));
    expect(f.text()).toContain('尚未收到可核对的保存回执');
    expect(f.input('记忆内容').props.value).toBe('用户的新草稿');
    expect(f.input('记忆内容').props.editable).toBe(false);
    mocks.rpc.mockImplementation(success);
    await act(async () => f.button('重试上次记忆操作').props.onPress());
    expect(mocks.rpc.mock.calls[1][2]).toEqual(sent);
    expect(f.requests).toHaveLength(0);
    expect(f.text()).toContain('记忆已保存');
    expect(f.renderer.root.findAllByType('TextInput')).toHaveLength(0);
    await act(async () => f.renderer.unmount());
});

it('can close and reopen an uncertain memory operation without changing its request', async () => {
    mocks.rpc.mockRejectedValueOnce(new Error('reply lost'));
    const f = await memoryForm();
    await act(async () => f.button('保存记忆').props.onPress());
    const sent = mocks.rpc.mock.calls[0][2];
    await act(async () => f.button('关闭').props.onPress());
    expect(f.renderer.root.findAllByType('TextInput')).toHaveLength(0);
    await act(async () => f.button('恢复上次记忆操作').props.onPress());
    expect(f.input('记忆内容').props.value).toBe('用户的新草稿');
    await act(async () => f.button('重试上次记忆操作').props.onPress());
    expect(mocks.rpc.mock.calls[1][2]).toEqual(sent);
    await act(async () => f.renderer.unmount());
});

it('preserves an editable draft when the host refuses an outdated memory revision', async () => {
    mocks.rpc.mockResolvedValueOnce({ ok: false, error: 'memory_edit_revision_conflict' });
    const f = await memoryForm();
    await act(async () => f.button('保存记忆').props.onPress());
    expect(f.text()).toContain('这条记忆已有更新，未覆盖');
    expect(f.input('记忆内容').props.value).toBe('用户的新草稿');
    expect(f.input('记忆内容').props.editable).toBe(true);
    expect(f.text()).not.toContain('记忆已保存');
    expect(f.requests).toHaveLength(0);
    await act(async () => f.renderer.unmount());
});

it.each([{ active: false, ready: false }, { active: true, ready: false }])('records a completed write while the same Dot is temporarily unavailable: %j', async visibility => {
    const success = mocks.rpc.getMockImplementation()!;
    let resolve!: (receipt: unknown) => void;
    mocks.rpc.mockImplementationOnce(() => new Promise(resolveRequest => { resolve = resolveRequest; }));
    const f = await memoryForm();
    await act(async () => f.button('保存记忆').props.onPress());
    const sent = mocks.rpc.mock.calls[0];
    mocks.data = { ready: visibility.ready };
    await act(async () => f.renderer.update(React.createElement(DotSessionContent, { ...f.props, active: visibility.active })));
    await act(async () => resolve(await success(...sent)));
    mocks.data = null;
    await act(async () => f.renderer.update(React.createElement(DotSessionContent, f.props)));
    expect(f.text()).toContain('记忆已保存');
    expect(f.renderer.root.findAllByType('TextInput')).toHaveLength(0);
    await act(async () => f.renderer.root.findByType('ObservationPanel').props.onEditMemory('偏好', { revision: 3, value: '用户的新草稿', kind: 'preference', expiresAt: null }));
    await act(async () => f.input('记忆内容').props.onChangeText('再次编辑的内容'));
    await act(async () => f.button('保存记忆').props.onPress());
    expect(mocks.rpc.mock.calls[1][2].operation).toMatchObject({ revision: 3, value: '再次编辑的内容' });
    await act(async () => f.renderer.unmount());
});

it('freezes an unknown write received while inactive until the same request is verified', async () => {
    let reject!: (error: Error) => void;
    mocks.rpc.mockImplementationOnce(() => new Promise((_, rejectRequest) => { reject = rejectRequest; }));
    const f = await memoryForm();
    await act(async () => f.button('保存记忆').props.onPress());
    const sent = mocks.rpc.mock.calls[0][2];
    mocks.data = { ready: false };
    await act(async () => f.renderer.update(React.createElement(DotSessionContent, { ...f.props, active: false })));
    await act(async () => reject(new Error('reply lost')));
    mocks.data = null;
    await act(async () => f.renderer.update(React.createElement(DotSessionContent, f.props)));
    expect(f.input('记忆内容').props.editable).toBe(false);
    expect(f.text()).toContain('尚未收到可核对的保存回执');
    await act(async () => f.button('重试上次记忆操作').props.onPress());
    expect(mocks.rpc.mock.calls[1][2]).toEqual(sent);
    await act(async () => f.renderer.unmount());
});

it('restores a conflict draft after closing, refreshing and reopening the same scoped memory', async () => {
    mocks.rpc.mockResolvedValueOnce({ ok: false, error: 'memory_edit_revision_conflict' });
    const f = await memoryForm();
    await act(async () => f.button('保存记忆').props.onPress());
    await act(async () => f.button('关闭').props.onPress());
    await act(async () => f.renderer.root.findByType('ObservationPanel').props.onEditMemory('偏好', { revision: 1, value: '共享层原内容', kind: 'preference', expiresAt: null }, 'user'));
    expect(f.input('记忆内容').props.value).toBe('共享层原内容');
    await act(async () => f.button('关闭').props.onPress());
    await act(async () => f.renderer.root.findByType('ObservationPanel').props.onEditMemory('偏好', { revision: 3, value: '当前已保存的内容', kind: 'preference', expiresAt: null }, 'dot'));
    expect(f.input('记忆内容').props.value).toBe('用户的新草稿');
    expect(f.text()).toContain('当前已保存的内容');
    await act(async () => f.button('保存记忆').props.onPress());
    expect(mocks.rpc.mock.calls[1][2].operation).toMatchObject({ key: '偏好', revision: 3, value: '用户的新草稿' });
    await act(async () => f.renderer.unmount());
});

it.each(['account', 'session', 'signed-out'] as const)('ignores an in-flight memory receipt after the %s binding changes', async changed => {
    const success = mocks.rpc.getMockImplementation()!;
    let resolve!: (receipt: unknown) => void;
    mocks.rpc.mockImplementationOnce(() => new Promise(resolveRequest => { resolve = resolveRequest; }));
    const f = await memoryForm(), oldSave = f.button('保存记忆').props.onPress;
    await act(async () => oldSave());
    const sent = mocks.rpc.mock.calls[0];
    const next = changed === 'session' ? { ...f.props, session: { ...f.props.session, id: 'replacement-session' } } : f.props;
    if (changed === 'account') mocks.credentials = { token: 'other-account', secret: 'other-secret' };
    if (changed === 'signed-out') mocks.authenticated = false;
    await act(async () => f.renderer.update(React.createElement(DotSessionContent, next)));
    await act(async () => { resolve(await success(...sent)); oldSave(); });
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(f.text()).not.toContain('记忆已保存');
    expect(f.renderer.root.findAllByType('TextInput')).toHaveLength(0);
    await act(async () => f.renderer.unmount());
});

it('does not mistake a later authorization refusal for proof that the previous unknown write never happened', async () => {
    mocks.rpc.mockRejectedValueOnce(new Error('reply lost'));
    mocks.rpc.mockResolvedValueOnce({ ok: false, error: 'memory_edit_not_authorized' });
    const f = await memoryForm();
    await act(async () => f.button('保存记忆').props.onPress());
    await act(async () => f.button('重试上次记忆操作').props.onPress());
    expect(f.text()).toContain('上次请求结果仍待核对');
    expect(f.input('记忆内容').props.editable).toBe(false);
    expect(mocks.rpc.mock.calls[1][2]).toEqual(mocks.rpc.mock.calls[0][2]);
    await act(async () => f.renderer.unmount());
});

it('ignores a delayed save receipt after switching Dot and rejects the old save handler', async () => {
    const success = mocks.rpc.getMockImplementation()!;
    let resolve!: (receipt: unknown) => void;
    mocks.rpc.mockImplementationOnce(() => new Promise(resolveRequest => { resolve = resolveRequest; }));
    const f = await memoryForm(), save = f.button('保存记忆').props.onPress;
    await act(async () => save());
    const oldCall = mocks.rpc.mock.calls[0];
    const newDot = '55555555-5555-4555-8555-555555555555';
    const next = { ...f.props, session: { ...f.props.session, id: 'second-session' }, metadata: { ...f.props.metadata, dotId: newDot } };
    mocks.data = { projection: { snapshot: { dots: [{ id: newDot, sessionId: 'second-session' }] }, details: {} } };
    await act(async () => f.renderer.update(React.createElement(DotSessionContent, next)));
    await act(async () => { resolve(await success(...oldCall)); save(); });
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(f.text()).not.toContain('记忆已保存');
    expect(f.renderer.root.findAllByType('TextInput')).toHaveLength(0);
    await act(async () => f.renderer.root.findByType('ObservationPanel').props.onEditMemory('第二条', { revision: 4, value: '另一范围', kind: 'fact', expiresAt: null }));
    await act(async () => f.button('保存记忆').props.onPress());
    expect(mocks.rpc.mock.calls[1][2]).toMatchObject({ dotId: newDot, dotSessionId: 'second-session', operation: { key: '第二条', revision: 4 } });
    expect(f.requests).toHaveLength(0);
    await act(async () => f.renderer.unmount());
});

it.each(['web', 'ios'])('replaces old hosted fragments with one static report after the turn ends on %s', async platform => {
    mocks.platform = platform;
    const dotId = '22222222-2222-4222-8222-222222222222', workspaceId = '11111111-1111-4111-8111-111111111111';
    const task = { id: '66666666-6666-4666-8666-666666666666', title: '实际回报样例', kind: 'delegate',
        status: 'running', workSection: 'current', createRequestID: 'original-create', executionSessionId: 'actual-session',
        instruction: '核对报告', steps: [], result: '收到\n的\n输出', resultTruncated: true };
    mocks.data = { projection: { snapshot: { dots: [{ id: dotId, sessionId: 'dot-session' }] },
        details: { [dotId]: { data: { dotId, taskTotal: 1, tasks: [task], memory: null } } } } };
    const props = { session: { id: 'dot-session', presence: 'online' } as const, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId, workspaceSessionId: 'workspace-session', dotId }, children: () => null };
    const markdown = '保留已收到的输出，并中断原生旧轮。\n\n- https://example.com/path\n\n```text\n  a  b\n```';
    mocks.rpc.mockImplementation(async (_session, _method, request) => {
        const { paged: _paged, charOffset: _charOffset, maxChars: _maxChars, ...binding } = request;
        return { ...binding, ok: true, report: { status: 'ready', markdown, truncated: false } };
    });
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await pressControl(renderer, '工作');
    await pressControl(renderer, '查看工作项：实际回报样例');
    const text = () => JSON.stringify(renderer.root.findAllByType('Text').map((node: any) => node.props.children));
    expect(text()).toContain('本轮结束后显示完整回报');
    expect(text()).not.toContain('收到\\n的\\n输出');
    expect(mocks.rpc).not.toHaveBeenCalled();
    Object.assign(task, { recovery: '已记录执行终态，系统仍在收集原轮次的结果。', reason: 'CONTROL_TIMEOUT',
        timing: { startedAt: 100, endedAt: 1120 }, queueID: 'original', nextWakeAt: '2026-01-01T00:00:00Z' });
    mocks.data.stale = true;
    mocks.data.projection.details[dotId].asOf = '2026-01-01T00:00:00Z';
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    const modalText = () => JSON.stringify(renderer.root.findByType('Modal').findAllByType('Text').map((node: any) => node.props.children));
    expect(modalText()).toContain('执行已结束，等待收齐结果');
    expect(modalText()).toContain('工作状态可能已过期');
    expect(modalText()).toContain('计划检查时间已过');
    expect(modalText()).toContain('未知');
    expect(modalText()).not.toContain('本轮结束后显示完整回报');
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.data.stale = false;
    task.status = 'completed';
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(modalText()).not.toContain('工作状态可能已过期');
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('workspace-session', 'testloop-dots-read', expect.objectContaining({
        action: 'work-report', workspaceId, dotId, dotSessionId: 'dot-session', taskId: task.id }));
    expect(renderer.root.findByType('ReportMarkdown').props).toMatchObject({ markdown, preserveWhitespace: true });
    expect(text()).not.toContain('已截断');
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(renderer.root.findAllByType('ReportMarkdown')).toHaveLength(1);
    mocks.platform = 'ios';
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    const href = { pathname: '/session/[id]/file', params: { id: 'dot-session', preview: 'opaque-fixture-id' } };
    await act(async () => renderer.root.findByType('ReportMarkdown').props.onOpenFilePreview(href));
    expect(renderer.root.findByType('Modal').props.visible).toBe(false);
    expect(mocks.push).not.toHaveBeenCalled();
    await act(async () => renderer.root.findByType('Modal').props.onDismiss());
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith(href);
    await act(async () => renderer.unmount());
});

it('checks the bound Dot only, skips offline history on direct links and fails closed for a real timeout', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const metadata = { testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId } };
    mocks.sessions.old = { id: 'old', active: false, metadata };
    mocks.sessions.live = { id: 'live', active: true, metadata };
    mocks.sessions.dot = { metadata: { testloopDots: { schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'live',
        dotId: '22222222-2222-4222-8222-222222222222' } } };
    const input = { composer: { current: null }, send: { current: null }, hasImages: false };
    const props = { active: true, sessionId: 'done', input };
    const check = (dotSessionId?: string) => React.createElement(DotExecutionSupplement, { ...props, dotSessionId });
    mocks.rpc.mockImplementation(async (_id, _method, req) => ({ ...req, ok: true, work: null }));
    let renderer: any;
    await act(async () => { renderer = create(check()); });
    expect(mocks.rpc.mock.calls.map(([id]) => id)).toEqual(['live']);
    expect(renderer.toJSON()).toBeNull();
    mocks.sessions.old = { id: 'old', active: true, metadata };
    mocks.rpc.mockRejectedValueOnce(Error('dots_read_timeout'));
    await act(async () => renderer.update(check('dot')));
    expect(mocks.rpc.mock.calls.map(([id]) => id)).toEqual(['live', 'live']);
    expect(JSON.stringify(renderer.toJSON())).toContain('原任务核对失败');
    await act(async () => renderer.unmount());
});

it('binds execution composer to the original work and reconciles a lost acknowledgement without resending', async () => {
    const dotId = '22222222-2222-4222-8222-222222222222', workspaceId = '11111111-1111-4111-8111-111111111111';
    const dotSessionId = 'dot-session', workspaceSessionId = 'workspace-session', turnID = 'turnA', sendRequestID = 'original-send';
    mocks.sessions[dotSessionId] = { metadata: { testloopDots: { schemaVersion: 1, kind: 'dot', dotId, workspaceId, workspaceSessionId } } };
    const task = { id: '66666666-6666-4666-8666-666666666666', title: '兼容性', kind: 'delegate', status: 'running', needsReview: false,
        projectID: 'project', goalPhase: null, instruction: '验收', runId: null, reason: null, nextWakeAt: null, finishedAt: null,
        executionSessionId: 'actual-session', executionOutcome: null, businessVerification: 'unverified', steps: [], result: null,
        resultTruncated: false, turnID, sendRequestID };
    mocks.rpc.mockImplementation(async (_session, method, req) => {
        if (method === 'testloop-dots-read' && req.action === 'execution-work') return {
            ...req, ok: true, executionSessionId: task.executionSessionId, work: { ...task, taskId: task.id, dotId, dotSessionId },
        };
        if (req.operation === 'supplement') throw Error('lost');
        return { ok: true, data: { ...req, status: 'delivered' } };
    });
    let draft = '旧客户端';
    const input = { composer: { current: { getMessage: () => draft, clearMessage: () => { draft = ''; } } },
        send: { current: null as (() => void) | null }, hasImages: false };
    const props = { active: true, sessionId: task.executionSessionId, dotSessionId, taskId: task.id, turnID, sendRequestID, input };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotExecutionSupplement, props)); });
    expect(input.send.current).toBeTypeOf('function');
    await act(async () => { input.send.current!(); input.send.current!(); });
    const writes = () => mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dots-command').map(call => call[2]);
    expect(writes()).toEqual([expect.objectContaining({ operation: 'supplement', dotSessionId, taskId: task.id,
        turnID, sendRequestID, text: draft, delivery: 'immediate' })]);
    const { text, delivery, ...binding } = writes()[0];
    draft = '保留新草稿';
    await pressControl(renderer, '核对补充回执');
    expect(writes()[1]).toEqual({ ...binding, operation: 'supplement-receipt' });
    expect(draft).toBe('保留新草稿');
    expect(JSON.stringify(renderer.toJSON())).toContain('已送达当前轮次');
    for (const other of [{ sessionId: 'foreign-session' }, { turnID: 'newer-turn' }, { sendRequestID: 'other-send' }]) {
        await act(async () => renderer.update(React.createElement(DotExecutionSupplement, { ...props, ...other })));
        expect(input.send.current).toBeNull();
    }
    expect(writes()).toHaveLength(2);
    await act(async () => renderer.unmount());
});

it('handles pre-registration hosted_task_supplement_pending without querying the rejected requestID and releases after prior confirmation', async () => {
    const dotId = '22222222-2222-4222-8222-222222222222', workspaceId = '11111111-1111-4111-8111-111111111111';
    const dotSessionId = 'dot-session', workspaceSessionId = 'workspace-session', turnID = 'turnA', sendRequestID = 'original-send';
    mocks.sessions[dotSessionId] = { metadata: { testloopDots: { schemaVersion: 1, kind: 'dot', dotId, workspaceId, workspaceSessionId } } };
    const baseTask = { id: '66666666-6666-4666-8666-666666666666', title: '兼容性', kind: 'delegate', status: 'running', needsReview: false,
        projectID: 'project', goalPhase: null, instruction: '验收', runId: null, reason: null, nextWakeAt: null, finishedAt: null,
        executionSessionId: 'actual-session', executionOutcome: null, businessVerification: 'unverified', steps: [], result: null,
        resultTruncated: false, turnID, sendRequestID };
    let priorStatus: 'pending' | 'delivered' = 'pending';
    let readCount = 0;
    mocks.rpc.mockImplementation(async (_session, method, req) => {
        if (method === 'testloop-dots-read' && req.action === 'execution-work') {
            readCount++;
            return {
                ...req, ok: true, executionSessionId: baseTask.executionSessionId,
                work: {
                    ...baseTask, taskId: baseTask.id, dotId, dotSessionId,
                    // First read is stale (missing lastSupplement), refresh exposes the real registered prior pending supplement.
                    ...(readCount >= 2 ? { lastSupplement: { requestID: 'prior-sup-1', status: priorStatus, delivery: 'immediate', turnID, ...(priorStatus === 'pending' ? { reason: 'steer_unconfirmed' } : {}) } } : {}),
                },
            };
        }
        if (req.operation === 'supplement' && priorStatus === 'pending') {
            return { ok: false, error: 'hosted_task_supplement_pending' };
        }
        if (req.operation === 'supplement-receipt') {
            expect(req.requestID).toBe('prior-sup-1');
            priorStatus = 'delivered';
            return { ok: true, data: { ...req, status: 'delivered', turnID } };
        }
        return { ok: true, data: { ...req, status: 'delivered', turnID } };
    });
    let draft = '第二条补充';
    const input = { composer: { current: { getMessage: () => draft, clearMessage: () => { draft = ''; } } },
        send: { current: null as (() => void) | null }, hasImages: false };
    const props = { active: true, sessionId: baseTask.executionSessionId, dotSessionId, taskId: baseTask.id, turnID, sendRequestID, input };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotExecutionSupplement, props)); });
    await act(async () => { input.send.current!(); });
    // Rejected requestID must never be queried; draft is preserved; refresh exposes prior registered supplement.
    const writes = () => mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dots-command').map(call => call[2]);
    expect(writes()).toHaveLength(1);
    const rejectedID = writes()[0].requestID;
    expect(draft).toBe('第二条补充');
    expect(JSON.stringify(renderer.toJSON())).toContain('上一条补充尚待确认');
    await pressControl(renderer, '核对补充回执');
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({ operation: 'supplement-receipt', requestID: 'prior-sup-1' });
    expect(writes()[1].requestID).not.toBe(rejectedID);
    expect(JSON.stringify(renderer.toJSON())).toContain('已送达当前轮次');
    // Now state is released; sending the second supplement succeeds once.
    await act(async () => { input.send.current!(); });
    expect(writes()).toHaveLength(3);
    expect(writes()[2]).toMatchObject({ operation: 'supplement', text: '第二条补充', delivery: 'immediate' });
    expect(draft).toBe('');
    await act(async () => renderer.unmount());
});

it('keeps a fast stop in checking mode until the original turn is recognized', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    mocks.sessions.ws = { id: 'ws', metadata: { testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId } } };
    const work = { dotId: '22222222-2222-4222-8222-222222222222', dotSessionId: 'dot', taskId: '66666666-6666-4666-8666-666666666666',
        title: '验收', status: 'awaiting_user', reason: 'hosted_task_turn_interrupted', sendRequestID: 'send', turnID: 'old' };
    const input = { composer: { current: { getMessage: () => '继续说明', clearMessage: vi.fn() } },
        send: { current: null as (() => void) | null }, hasImages: false };
    const onMode = vi.fn();
    const props = { active: true, sessionId: 'execution', stopEpoch: 1, input, onMode };
    let reads = 0;
    mocks.rpc.mockImplementation(async (_session, method, req) => method === 'testloop-dots-read'
        ? { ...req, ok: true, work: ++reads === 1 ? null : reads === 2 ? { ...work, status: 'running', reason: null } : work }
        : { ok: true, data: { ...req, status: 'delivered', reason: 'continuation_submitted' } });
    vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout'] });
    let renderer!: ReturnType<typeof create>;
    try {
        await act(async () => { renderer = create(React.createElement(DotExecutionSupplement, props)); });
        expect(onMode).toHaveBeenLastCalledWith('checking');
        await act(async () => { await vi.advanceTimersToNextTimerAsync(); });
        expect(onMode).toHaveBeenLastCalledWith('checking');
        expect(input.send.current).toBeNull();
        await act(async () => { await vi.advanceTimersToNextTimerAsync(); });
        expect(onMode).toHaveBeenLastCalledWith('continue');
        await act(async () => { input.send.current!(); input.send.current!(); });
        const writes = mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dots-command');
        expect(writes.map(call => call[2])).toEqual([expect.objectContaining({ delivery: 'continue', text: '继续说明',
            turnID: 'old', sendRequestID: 'send', executionSessionId: 'execution' })]);
    } finally {
        await act(async () => renderer?.unmount());
        vi.useRealTimers();
    }
});

it.each(['web', 'ios', 'android'])('resolves an interrupted task on direct entry on %s and requires historical confirmation', async platform => {
    mocks.platform = platform;
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    mocks.sessions.ws = { id: 'ws', metadata: { testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId } } };
    const work = { dotId: '22222222-2222-4222-8222-222222222222', dotSessionId: 'dot', taskId: '66666666-6666-4666-8666-666666666666',
        title: '验收', status: 'awaiting_user', reason: 'hosted_task_continuation_unverified',
        sendRequestID: 'send', turnID: 'old', confirmableTurn: { turnID: 'manual', seq: 24 } };
    mocks.rpc.mockImplementation(async (_session, method, req) => method === 'testloop-dots-read'
        ? { ...req, ok: true, work } : { ok: true, data: { ...req, status: 'delivered', reason: 'continuation_confirmed' } });
    const clearMessage = vi.fn();
    const input = { composer: { current: { getMessage: () => '保留草稿', clearMessage } },
        send: { current: null as (() => void) | null }, hasImages: false };
    const props = { active: true, sessionId: 'execution', input };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotExecutionSupplement, props)); });
    const writes = () => mocks.rpc.mock.calls.filter(call => call[1] === 'testloop-dots-command').map(call => call[2]);
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await pressControl(renderer, '关联并继续跟踪');
    expect(writes()).toHaveLength(0);
    await pressControl(renderer, '关联并继续跟踪');
    expect(writes()).toEqual([expect.objectContaining({ delivery: 'confirm', executionSessionId: 'execution',
        turnID: 'old', confirmTurnID: 'manual', confirmSeq: 24, sendRequestID: 'send' })]);
    expect(clearMessage).not.toHaveBeenCalled();
    await act(async () => renderer.update(React.createElement(DotExecutionSupplement, { ...props, ordinary: true })));
    expect(input.send.current).toBeNull();
    await act(async () => renderer.unmount());
});

it('renders verification-required guidance and ignore action for ambiguous manual turns on recoverable failed work', async () => {
    mocks.platform = 'web';
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    mocks.sessions.ws = { id: 'ws', metadata: { testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId } } };
    const work = {
        dotId: '22222222-2222-4222-8222-222222222222',
        dotSessionId: 'dot',
        taskId: '66666666-6666-4666-8666-666666666666',
        title: '休眠修复',
        status: 'failed',
        reason: 'partial_success',
        failureKind: 'verification_required',
        canContinueInSession: true,
        sendRequestID: 'send',
        turnID: 'old-turn',
        confirmableTurn: { turnID: 'manual-turn', seq: 967, state: 'running', attribution: 'ambiguous' },
    };
    mocks.rpc.mockImplementation(async (_session, method, req) => method === 'testloop-dots-read'
        ? { ...req, ok: true, work }
        : { ok: true, data: { schemaVersion: 1, action: 'work-action', workspaceId, dotId: work.dotId, dotSessionId: work.dotSessionId, taskId: work.taskId, operation: 'ignore-manual-turn', turnID: 'manual-turn', status: 'ignored' } });
    const input = { composer: { current: { getMessage: () => '', clearMessage: vi.fn() } }, send: { current: null as (() => void) | null }, hasImages: false };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotExecutionSupplement, { active: true, sessionId: 'execution', input })); });
    const json = JSON.stringify(renderer.toJSON());
    expect(json).toContain('manual-turn');
    expect(json).toContain('验证后继续');
    expect(json).toContain('关联并继续跟踪');
    expect(json).toContain('忽略');
    await pressControl(renderer, '忽略');
    expect(mocks.rpc.mock.calls.some(call => call[1] === 'testloop-dots-command' && call[2]?.operation === 'ignore-manual-turn' && call[2]?.turnID === 'manual-turn')).toBe(true);
    await act(async () => renderer.unmount());
});

it.each(['web','ios'])('asks before resuming a reviewed queue entry on %s',async platform=>{
    mocks.platform = platform;
    const task={id:'11111111-1111-4111-8111-111111111111',title:'隔离代码任务',kind:'delegate',status:'queued',needsReview:false,projectID:'project',goalPhase:null,
        instruction:'写入独立文件',runId:null,reason:null,nextWakeAt:null,finishedAt:null,executionSessionId:'actual-session',executionOutcome:null,businessVerification:'unverified',steps:[],result:null,resultTruncated:false,
        queueReason:'execution_slot',canCancelQueued:true,cancelPending:false,sendRequestID:'original-send',execution:{mode:'worktree',directory:'/fixture/worktrees/task-a',branch:'dot-task/task-a',projectID:'project'}};
    Object.assign(task,{status:'blocked',canCancelQueued:false,queueReason:'manual_turn_completed_review_required',
        review:{canCancel:true,canResume:true,canConfirm:true,token:'a'.repeat(64),checkedAt:new Date().toISOString()}});
    const snapshot={dots:[{id:'22222222-2222-4222-8222-222222222222',sessionId:'dot-session'}]},detail={dotId:'22222222-2222-4222-8222-222222222222',taskTotal:1,tasks:[task],memory:null};
    mocks.data={projection:{snapshot,details:{'22222222-2222-4222-8222-222222222222':{asOf:'2026-11-09T00:00:00Z',data:detail}}}};
    let request:any,renderer!:ReturnType<typeof create>;
    const props={session:{id:'dot-session',presence:'online'} as any,active:true,metadata:{schemaVersion:1 as const,kind:'dot' as const,workspaceId:'11111111-1111-4111-8111-111111111111',workspaceSessionId:'workspace-session',dotId:'22222222-2222-4222-8222-222222222222'},children:(value:unknown)=>{request=value;return React.createElement('Composer');}};
    await act(async()=>{renderer=create(React.createElement(DotSessionContent,props));});
    await act(async()=>renderer.root.findAllByType('Pressable').find((node:any)=>node.props.accessibilityRole==='tab'&&node.findByType('Text').props.children==='工作').props.onPress());
    const open=()=>renderer.root.findAllByType('Pressable').find((node:any)=>node.props.accessibilityLabel==='查看工作项：隔离代码任务')!;await act(async()=>open().props.onPress());
    const text=()=>JSON.stringify(renderer.root.findAllByType('Text').map((node:any)=>node.props.children));
    expect(text()).toContain('确认已人工完成');
    expect(text()).toContain('取消未派发任务');
    expect(text()).not.toContain('关联已完成轮次');
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mocks.actOnWork.mockResolvedValue('pending');
    await pressControl(renderer,'继续执行');
    expect(mocks.actOnWork).not.toHaveBeenCalled();
    await pressControl(renderer,'继续执行');
    expect(mocks.actOnWork).toHaveBeenCalledWith(expect.objectContaining({operation:'queue-review', decision:'resume',
        sendRequestID:'original-send', confirmed:true,executionSessionId:'actual-session'}));
    await act(async()=>renderer.unmount());
});

it('shows queue/resource/location state and cancels by the original send without writing a conversation message',async()=>{
    const task={id:'11111111-1111-4111-8111-111111111111',title:'隔离代码任务',kind:'delegate',status:'queued',needsReview:false,projectID:'project',goalPhase:null,
        instruction:'写入独立文件',runId:null,reason:null,nextWakeAt:null,finishedAt:null,executionSessionId:'actual-session',executionOutcome:null,businessVerification:'unverified',steps:[],result:null,resultTruncated:false,
        queueReason:'execution_slot',canCancelQueued:true,cancelPending:false,sendRequestID:'original-send',execution:{mode:'worktree',directory:'/fixture/worktrees/task-a',branch:'dot-task/task-a',projectID:'project'}};
    const snapshot={dots:[{id:'22222222-2222-4222-8222-222222222222',sessionId:'dot-session'}]},detail={dotId:'22222222-2222-4222-8222-222222222222',taskTotal:1,tasks:[task],memory:null};
    mocks.data={projection:{snapshot,details:{'22222222-2222-4222-8222-222222222222':{asOf:'2026-11-09T00:00:00Z',data:detail}}}};
    let request:any,renderer!:ReturnType<typeof create>;
    const props={session:{id:'dot-session',presence:'online'} as any,active:true,metadata:{schemaVersion:1 as const,kind:'dot' as const,workspaceId:'11111111-1111-4111-8111-111111111111',workspaceSessionId:'workspace-session',dotId:'22222222-2222-4222-8222-222222222222'},children:(value:unknown)=>{request=value;return React.createElement('Composer');}};
    await act(async()=>{renderer=create(React.createElement(DotSessionContent,props));});
    await act(async()=>renderer.root.findAllByType('Pressable').find((node:any)=>node.props.accessibilityRole==='tab'&&node.findByType('Text').props.children==='工作').props.onPress());
    const open=()=>renderer.root.findAllByType('Pressable').find((node:any)=>node.props.accessibilityLabel==='查看工作项：隔离代码任务')!;await act(async()=>open().props.onPress());
    const text=()=>JSON.stringify(renderer.root.findAllByType('Text').map((node:any)=>node.props.children));
    expect(text()).toContain('已排队，尚未开始');
    expect(text()).not.toContain('dot-task/task-a');
    await pressControl(renderer, '查看技术详情');
    expect(text()).toContain('dot-task/task-a');expect(text()).toContain('/fixture/worktrees/task-a');
    for(const [reason,label] of [['project-limit','等待本项目执行名额'],['machine-limit','等待机器硬上限名额'],['resource-wait','等待共享排他资源']]) {
        task.queueReason=reason;
        await act(async()=>renderer.update(React.createElement(DotSessionContent,props)));
        expect(text()).toContain(label);
    }
    mocks.confirm.mockResolvedValueOnce(true);
    mocks.actOnWork.mockResolvedValueOnce('pending');
    const cancel = panelControl(renderer, '取消任务')!;
    await act(async () => { cancel.props.onPress(); cancel.props.onPress(); });
    expect(mocks.actOnWork).toHaveBeenCalledExactlyOnceWith({ operation: 'cancel', dotId: snapshot.dots[0].id,
        dotSessionId: 'dot-session', taskId: task.id, sendRequestID: 'original-send' });
    expect(text()).toContain('尚未确认取消');
    expect(request).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
    task.status='waiting-resource';task.queueReason='session_turn';await act(async()=>renderer.update(React.createElement(DotSessionContent,props)));await act(async()=>renderer.root.findAllByType('Pressable').find((node:any)=>node.props.accessibilityRole==='tab'&&node.findByType('Text').props.children==='工作').props.onPress());await act(async()=>open().props.onPress());expect(text()).toContain('等待执行资源');expect(text()).toContain('等待同会话前一交办结束');
    task.status='running';task.queueReason='';await act(async()=>renderer.update(React.createElement(DotSessionContent,props)));await act(async()=>renderer.root.findAllByType('Pressable').find((node:any)=>node.props.accessibilityRole==='tab'&&node.findByType('Text').props.children==='工作').props.onPress());await act(async()=>open().props.onPress());expect(text()).toContain('执行中');
    task.status='canceled';task.canCancelQueued=false;await act(async()=>renderer.update(React.createElement(DotSessionContent,props)));expect(text()).toContain('已取消');expect(renderer.root.findAllByType('Pressable').some((node:any)=>node.props.accessibilityLabel==='取消任务')).toBe(false);
    await act(async()=>renderer.unmount());
});

it.each(['web', 'ios'])('continues a proven archived work item once and keeps its continuation in the same sheet on %s', async platform => {
    mocks.platform = platform;
    const dotId = '22222222-2222-4222-8222-222222222222', workspaceId = '11111111-1111-4111-8111-111111111111';
    const task = { id: '66666666-6666-4666-8666-666666666666', title: '归档未送达样例', kind: 'delegate', status: 'failed', needsReview: false,
        projectID: 'project', goalPhase: null, instruction: '保留原始要求', runId: null, reason: null, nextWakeAt: null, finishedAt: '2026-12-01T00:00:00Z',
        executionSessionId: null, executionOutcome: null, businessVerification: 'unverified', steps: [], result: null, resultTruncated: false,
        canContinueInNewSession: true, canDismiss: false, sendRequestID: 'original-send', recovery: '原会话已归档，本次未送达。',
        continuation: undefined as undefined | { taskId: string; sessionId: string | null; createRequestID: string; sendRequestID?: string;
            status: string; statusLabel?: string; queueReason: string | null; execution?: { mode: string; directory: string; projectID: string } } };
    mocks.data = { projection: { snapshot: { dots: [{ id: dotId, sessionId: 'dot-session' }] },
        details: { [dotId]: { data: { dotId, taskTotal: 1, tasks: [task], memory: null } } } } };
    const props = { session: { id: 'dot-session', presence: 'online' } as const, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId, workspaceSessionId: 'workspace-session', dotId }, children: () => null };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    if (platform === 'ios') await act(async () => renderer.root.findAllByType('View').find((node: any) => node.props.onLayout)
        .props.onLayout({ nativeEvent: { layout: { width: 375 } } }));
    await pressControl(renderer, '工作');
    await pressControl(renderer, '展开历史工作');
    await pressControl(renderer, '查看工作项：归档未送达样例');
    const text = () => JSON.stringify(renderer.root.findAllByType('Text').map((node: any) => node.props.children));
    expect(text()).toContain('原会话已归档，本次未送达。');
    expect(mocks.modalMounts).toBe(1);

    mocks.actOnWork.mockRejectedValueOnce(new Error('dots_command_transport_unconfirmed'));
    await pressControl(renderer, 'dots.continueArchived');
    expect(text()).toContain('dots.continueArchivedUnknown');
    expect(task.continuation).toBeUndefined();

    let settle!: (value: string) => void;
    mocks.actOnWork.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    const control = panelControl(renderer, 'dots.continueArchived')!;
    await act(async () => { control.props.onPress(); control.props.onPress(); });
    expect(mocks.actOnWork).toHaveBeenCalledTimes(2);
    expect(mocks.actOnWork).toHaveBeenLastCalledWith({ operation: 'continue-archived', dotId, dotSessionId: 'dot-session',
        taskId: task.id, sendRequestID: 'original-send' });
    expect(text()).toContain('dots.continueArchivedPending');
    await act(async () => { settle('pending'); });
    expect(text()).toContain('dots.continueArchivedAccepted');

    task.canContinueInNewSession = false;
    task.continuation = { taskId: '77777777-7777-4777-8777-777777777777', sessionId: 'session_b', createRequestID: 'create_b', sendRequestID: 'send_b',
        status: 'running', statusLabel: '执行中', queueReason: null, execution: { mode: 'worktree', directory: '/fixture/new-session', projectID: 'project' } };
    mocks.sessions = { session_b: { id: 'session_b' } };
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(panelControl(renderer, 'dots.continueArchived')).toBeUndefined();
    expect(text()).toContain('dots.continuationTitle');
    expect(text()).toContain('create_b');
    expect(text()).toContain('send_b');
    expect(text()).toContain('/fixture/new-session');
    expect(mocks.modalMounts).toBe(1);
    expect(mocks.modalUnmounts).toBe(0);
    await pressControl(renderer, 'dots.openContinuation');
    expect(mocks.ready).toHaveBeenCalledWith('session_b');
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('session_b', {
        dotExecution: true, dotTaskId: task.continuation.taskId, dotSendRequestId: task.continuation.sendRequestID,
    });
    expect(mocks.modalMounts).toBe(1);
    await act(async () => renderer.unmount());
});

async function mountNarrowIosWork() {
    mocks.platform = 'ios';
    const dotId = '22222222-2222-4222-8222-222222222222';
    const props = { session: { id: 'dot-session', presence: 'online' } as const, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111',
            workspaceSessionId: 'workspace-session', dotId }, children: () => null };
    const tasks = [
        { id: 'queued', title: '同会话排队单', status: 'waiting-resource', executionSessionId: 'actual-session',
            sendRequestID: 'original-send', queueReason: 'session_turn', canCancelQueued: true },
        { id: 'dispatched', title: '同会话已派发单', status: 'running', executionSessionId: 'actual-session',
            sendRequestID: 'other-send', cancelUnavailable: true },
        { id: 'failed', title: '失败无会话单', status: 'failed', executionSessionId: null, canDismiss: true, reason: 'SPAWN_NOT_STARTED' },
        { id: 'unknown', title: '阻塞且未核实原请求', status: 'blocked', executionSessionId: null, reason: 'SPAWN_NOT_CONFIRMED' },
        { id: 'completed', title: '已完成单', status: 'completed', executionSessionId: 'actual-session' },
        { id: 'dismissed', title: '已移出单', status: 'failed', executionSessionId: null, dismissedAt: '2026-12-01T00:00:00Z', canRestore: true, reason: 'SPAWN_NOT_STARTED' },
    ].map(task => ({ ...task, kind: 'delegate', projectID: 'fixture-project', steps: [], businessVerification: 'unverified',
        instruction: '这是一条用于检查详情滚动的原始要求。'.repeat(28) }));
    mocks.data = { projection: { snapshot: { dots: [{ id: dotId, sessionId: props.session.id }] },
        details: { [dotId]: { data: { dotId, tasks, taskTotal: tasks.length, memory: null } } } } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await act(async () => renderer.root.findAllByType('View').find((node: any) => node.props.onLayout)
        .props.onLayout({ nativeEvent: { layout: { width: 375 } } }));
    await pressControl(renderer, '工作');
    return { renderer, dotId };
}

it('keeps one sheet mounted while a work item loads and reopens another on narrow iOS', async () => {
    mocks.platform = 'ios';
    const dotId = '22222222-2222-4222-8222-222222222222';
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const task = (id: string, title: string, status: string, workSection: 'current' | 'attention') => ({ id, title, kind: 'delegate',
        status, workSection, needsReview: false,
        projectID: 'fixture-project', goalPhase: null, instruction: `详情：${title}`, runId: null, reason: null, nextWakeAt: null,
        finishedAt: null, executionSessionId: null, executionOutcome: null, businessVerification: 'unverified', steps: [],
        result: null, resultTruncated: false });
    const first = task('aaaaaaaa-2222-4222-8222-222222222222', '推进中工作', 'running', 'current');
    const second = task('bbbbbbbb-2222-4222-8222-222222222222', '待处理工作', 'failed', 'attention');
    const base = { dotId, taskTotal: 2, tasks: [first, second], memory: null,
        workView: { currentTotal: 1, attentionTotal: 1, historyTotal: 0 } };
    const projection = (selectedTask?: unknown) => ({ projection: {
        snapshot: { dots: [{ id: dotId, sessionId: 'dot-session' }] },
        details: { [dotId]: { data: selectedTask ? { ...base, selectedTask } : base } } } });
    const props = { session: { id: 'dot-session', presence: 'online' } as const, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId, workspaceSessionId: 'workspace-session', dotId },
        children: () => null };
    mocks.data = projection();
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await act(async () => renderer.root.findAllByType('View').find((node: any) => node.props.onLayout)
        .props.onLayout({ nativeEvent: { layout: { width: 375 } } }));
    await pressControl(renderer, '工作');
    const text = () => JSON.stringify(renderer.root.findAllByType('Text').map((node: any) => node.props.children));

    await pressControl(renderer, '查看工作项：推进中工作');
    expect(mocks.selectWorkTask).toHaveBeenCalledWith(first.id);
    expect(mocks.modalMounts).toBe(1);
    expect(mocks.modalUnmounts).toBe(0);
    expect(text()).toContain('正在读取工作详情…');

    mocks.data = projection({ ...first });
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    // The loaded detail replaces the loading copy inside the same sheet. A second
    // Modal presented while the first is dismissing is dropped by iOS.
    expect(mocks.modalMounts).toBe(1);
    expect(mocks.modalUnmounts).toBe(0);
    expect(text()).toContain('详情：推进中工作');

    await pressControl(renderer, '关闭');
    expect(mocks.modalUnmounts).toBe(1);
    mocks.data = projection();
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));

    await pressControl(renderer, '查看工作项：待处理工作');
    expect(mocks.selectWorkTask).toHaveBeenCalledWith(second.id);
    expect(mocks.modalMounts).toBe(2);
    expect(text()).toContain('正在读取工作详情…');
    mocks.data = projection({ ...second });
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(mocks.modalMounts).toBe(2);
    expect(text()).toContain('详情：待处理工作');
    await act(async () => renderer.unmount());
});

it('shows a visible details affordance and identifies dismissible history on narrow iOS', async () => {
    const { renderer } = await mountNarrowIosWork();
    const copy = (label: string) => panelControl(renderer, label)?.findAllByType('Text').map((node: any) => node.props.children);
    expect(copy('查看工作项：同会话排队单')).toContain('详情 · 可取消');
    expect(copy('查看工作项：同会话已派发单')).toContain('详情');
    expect(panelControl(renderer, '查看工作项：失败无会话单')).toBeUndefined();
    await pressControl(renderer, '展开历史工作 · 1 项可移出');
    expect(copy('查看工作项：失败无会话单')).toContain('详情 · 可移出待办');
    expect(copy('查看工作项：已移出单')).toContain('已移出待办');
    await act(async () => renderer.unmount());
});

it('keeps eligible iOS work actions outside the detail scroll and uses native confirmation', async () => {
    const { renderer, dotId } = await mountNarrowIosWork();
    const { Modal } = await vi.importActual<typeof import('@/modal/ModalManager')>('@/modal/ModalManager');
    mocks.confirm.mockImplementation(Modal.confirm.bind(Modal));
    const nativeSheet = () => renderer.root.findByType('Modal').findByType('SafeAreaView');
    const insideScroll = () => nativeSheet().findByType('ScrollView').findAllByType('Pressable')
        .map((item: any) => item.props.accessibilityLabel);
    await pressControl(renderer, '查看工作项：同会话排队单');
    expect(nativeSheet().findByType('ScrollView').props.contentInsetAdjustmentBehavior).toBe('never');
    expect(insideScroll()).not.toContain('取消任务');
    await pressControl(renderer, '取消任务');
    const [cancelTitle, cancelMessage, cancelButtons] = mocks.nativeAlert.mock.calls[0];
    expect(cancelTitle).toBe('取消任务');
    expect(cancelMessage).toContain('同一会话的其他任务会继续');
    await act(async () => cancelButtons[0].onPress());
    expect(mocks.actOnWork).not.toHaveBeenCalled();
    mocks.actOnWork.mockResolvedValueOnce('pending');
    await pressControl(renderer, '取消任务');
    await act(async () => mocks.nativeAlert.mock.calls[1][2][1].onPress());
    expect(mocks.actOnWork).toHaveBeenCalledExactlyOnceWith({ operation: 'cancel', dotId,
        dotSessionId: 'dot-session', taskId: 'queued', sendRequestID: 'original-send' });
    await pressControl(renderer, '关闭');
    await pressControl(renderer, '查看工作项：同会话已派发单');
    expect(panelControl(renderer, '取消任务')).toBeUndefined();
    expect(panelControl(renderer, '移出待办')).toBeUndefined();
    await pressControl(renderer, '关闭');
    await pressControl(renderer, '展开历史工作 · 1 项可移出');
    for (const title of ['已完成单', '已移出单']) {
        await pressControl(renderer, `查看工作项：${title}`);
        expect(panelControl(renderer, '取消任务')).toBeUndefined();
        expect(panelControl(renderer, '移出待办')).toBeUndefined();
        await pressControl(renderer, '关闭');
    }
    await pressControl(renderer, '查看工作项：失败无会话单');
    expect(insideScroll()).not.toContain('移出待办');
    expect(panelControl(renderer, '查看执行会话')).toBeUndefined();
    mocks.actOnWork.mockResolvedValueOnce('dismissed');
    await pressControl(renderer, '移出待办');
    expect(mocks.nativeAlert).toHaveBeenCalledTimes(2);
    expect(mocks.actOnWork).toHaveBeenLastCalledWith({ operation: 'dismiss', dotId, dotSessionId: 'dot-session', taskId: 'failed' });
    expect(JSON.stringify(nativeSheet().findAllByType('Text').map((node: any) => node.props.children))).toContain('SPAWN_NOT_STARTED');
    await pressControl(renderer, '关闭');
    mocks.actOnWork.mockResolvedValueOnce('restored');
    await pressControl(renderer, '恢复到待办：已移出单');
    expect(mocks.actOnWork).toHaveBeenLastCalledWith({ operation: 'restore', dotId, dotSessionId: 'dot-session', taskId: 'dismissed' });
    await act(async () => renderer.unmount());
});

it('explains unavailable dismissal next to the iOS task controls without treating technical details as permission', async () => {
    const { renderer } = await mountNarrowIosWork();
    const explanation = '当前记录未确认可移出待办。可在「工作」中刷新核对。';
    const detailText = () => JSON.stringify(renderer.root.findByType('Modal').findAllByType('Text').map((node: any) => node.props.children));
    await pressControl(renderer, '查看工作项：阻塞且未核实原请求');
    await pressControl(renderer, '查看技术详情');
    expect(detailText()).toContain('fixture-project');
    expect(panelControl(renderer, '取消任务')).toBeUndefined();
    expect(panelControl(renderer, '移出待办')).toBeUndefined();
    expect(detailText()).toContain(explanation);
    expect(renderer.root.findByType('Modal').findByType('ScrollView').findAllByType('Text')
        .some((node: any) => node.props.children === explanation)).toBe(false);
    await pressControl(renderer, '关闭');
    await pressControl(renderer, '展开历史工作 · 1 项可移出');
    await pressControl(renderer, '查看工作项：失败无会话单');
    expect(panelControl(renderer, '查看技术详情')).toBeTruthy();
    expect(panelControl(renderer, '移出待办')).toBeTruthy();
    expect(detailText()).not.toContain(explanation);
    await pressControl(renderer, '关闭');
    await pressControl(renderer, '查看工作项：已移出单');
    expect(detailText()).toContain('已移出待办 · 原状态和原因保留');
    expect(detailText()).not.toContain(explanation);
    expect(mocks.actOnWork).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('dismisses the iOS task sheet before opening its original workspaces', async () => {
    mocks.platform = 'ios';
    const task = { id: 'task', title: '任务', kind: 'delegate', status: 'completed', sendRequestID: 'original',
        executionSessionId: 'actual-session', execution: { mode: 'worktree', projectID: 'project', directory: '/fixture',
            workspaceState: 'active', reclaimState: 'waiting', reclaimReason: 'WORKSPACE_NOT_IN_MAIN' },
        steps: [], businessVerification: 'unverified' };
    const dotId = '22222222-2222-4222-8222-222222222222';
    mocks.data = { projection: { snapshot: { dots: [{ id: dotId, sessionId: 'dot-session' }] },
        details: { [dotId]: { data: { dotId, tasks: [task], taskTotal: 1, memory: null } } } } };
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111',
            workspaceSessionId: 'workspace-session', dotId }, children: () => null };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    const press = (label: string) => renderer.root.findAllByType('Pressable').find((node: any) =>
        node.props.accessibilityLabel === label || (node.props.accessibilityRole === 'tab' && node.findByType('Text').props.children === label))!;
    await act(async () => press('工作').props.onPress());
    const row=press('查看工作项：任务');
    expect(row.findAllByType('Text').map((node:any)=>node.props.children)).toContain('已提交到本地分支（未合入主干）');
    task.execution.workspaceState='retired';
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(press('查看工作项：任务')).toBeUndefined();
    await pressControl(renderer, '展开历史工作');
    await pressControl(renderer, '查看工作项：任务');
    expect(renderer.root.findAllByType('Text').some((node: any) => node.props.children?.includes('工作站 · paired-host'))).toBe(true);
    await act(async () => press('workspaces.guidance.open').props.onPress());
    expect(renderer.root.findByType('Modal').props.visible).toBe(false);
    expect(mocks.push).not.toHaveBeenCalled();
    await act(async () => renderer.root.findByType('Modal').props.onDismiss());
    expect(renderer.root.findAllByType('Modal')).toHaveLength(0);
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith('/settings/project-workspaces?projectID=project&requestID=original&machineID=paired-host');
    await act(async () => renderer.unmount());
});

it('puts actionable and ongoing work first and preserves history and the original order', async () => {
    const dotId = '22222222-2222-4222-8222-222222222222';
    const tasks = [
        { id: 'live', title: '仍在执行', status: 'running' },
        { id: 'end', title: '已结束任务', status: 'completed', needsReview: true },
        { id: 'block', title: '权限待处理', status: 'blocked', reason: 'authorization_revoked' },
        { id: 'old', title: '过去失败', status: 'failed' },
    ].map(task => ({ ...task, kind: 'delegate', steps: [], instruction: '原始要求', executionSessionId: 'actual-session' }));
    const projection = { snapshot: { dots: [{ id: dotId, sessionId: 'dot-session', instruction: '核对发布权限和版本。' }] },
        details: { [dotId]: { asOf: '2026-11-05T00:00:00Z', data: { dotId, tasks, taskTotal: tasks.length, memory: null } } } };
    mocks.data = { projection };
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111',
            workspaceSessionId: 'workspace-session', dotId }, children: () => null };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await pressControl(renderer, '工作');
    const labels = () => renderer.root.findAllByType('Pressable').map((node: any) => node.props.accessibilityLabel)
        .filter((label: string | undefined) => label?.startsWith('查看工作项：'));
    expect(labels()).toEqual(['查看工作项：权限待处理', '查看工作项：仍在执行']);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('核对发布权限和版本。');
    expect(JSON.stringify(renderer.toJSON())).toContain('执行授权已失效，需要更新授权后继续');
    await pressControl(renderer, '展开历史工作');
    expect(labels()).toEqual(['查看工作项：权限待处理', '查看工作项：仍在执行', '查看工作项：已结束任务', '查看工作项：过去失败']);
    await pressControl(renderer, '查看工作项：已结束任务');
    expect(JSON.stringify(renderer.toJSON())).toContain('原始要求');
    expect(panelControl(renderer, '查看执行会话')).toBeTruthy();
    await pressControl(renderer, '关闭');
    await pressControl(renderer, '更多 Dot 操作');
    await pressControl(renderer, '活动');
    const activity = renderer.root.findByType('ObservationPanel');
    expect(activity.props).toMatchObject({ mode: 'activity', dotId, active: true });
    await act(async () => activity.props.onBasis());
    expect(renderer.root.findAllByType('ObservationPanel').map((node: any) => node.props.mode)).toEqual(['activity', 'basis']);
    await pressControl(renderer, '关闭');
    await pressControl(renderer, '工作');

    // An old projection may be present while the new Dot loads. Its rows must not render.
    const nextDot = '44444444-4444-4444-8444-444444444444';
    const next = { ...props, session: { ...props.session, id: 'other-session' }, metadata: { ...props.metadata, dotId: nextDot } };
    mocks.data = { projection, ready: false };
    await act(async () => renderer.update(React.createElement(DotSessionContent, next)));
    expect(labels()).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('核对发布权限和版本。');
    expect(JSON.stringify(renderer.toJSON())).toContain('正在读取此 Dot 的工作');
    mocks.data = { error: '读取失败' };
    await act(async () => renderer.update(React.createElement(DotSessionContent, next)));
    expect(JSON.stringify(renderer.toJSON())).toContain('读取失败');
    expect(JSON.stringify(renderer.toJSON())).not.toContain('当前没有待处理');
    mocks.data = { projection: { snapshot: { dots: [{ id: nextDot, sessionId: 'other-session' }] },
        details: { [nextDot]: { data: { dotId: nextDot, tasks: [], taskTotal: 0, memory: null } } } } };
    await act(async () => renderer.update(React.createElement(DotSessionContent, next)));
    expect(JSON.stringify(renderer.toJSON())).toContain('当前没有待处理或进行中的工作');
    await act(async () => renderer.unmount());
});

it('separates Dot instructions from receiving-agent instructions in DotAboutPanel and edits/clears supplement in a document', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111', dotId = '22222222-2222-4222-8222-222222222222';
    const first = { id: dotId, sessionId: 'dot-session', name: '交付助理', instruction: '仅给本 Dot 的长期职责',
        workerInstruction: '原接单补充\n  保留空格', workerInstructionVersion: 1 };
    const props = { session: { id: first.sessionId, presence: 'online' } as const, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId, workspaceSessionId: 'workspace-session', dotId },
        children: () => null };
    const baseSnapshot = { ok: true, workspaceId, instructionEditor: true, workerInstructionEditor: true, dots: [first] };
    mocks.data = { projection: { snapshot: baseSnapshot, details: {} } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await pressControl(renderer, '本 Dot');
    const byId = (testID: string) => renderer.root.findAll((node: any) => node.props?.testID === testID)[0];
    const allTexts = () => renderer.root.findAllByType('Text').flatMap((n: any) => Array.isArray(n.props.children) ? n.props.children : [n.props.children]).join(' ');

    expect(allTexts()).toContain('通用设置 · 所有 Dot 生效');
    expect(allTexts()).toContain('当前 Dot 设置');
    expect(allTexts()).not.toContain('v2');
    expect(byId('dot-about-instruction').props.children).toBe('仅给本 Dot 的长期职责');
    expect(allTexts()).not.toContain('原接单补充');
    await pressControl(renderer, '查看通用执行要求');
    expect(renderer.root.findByType('ReportMarkdown').props.markdown).toBe('账号接单默认\n  保留接单缩进');
    await pressControl(renderer, '编辑通用执行要求');
    expect(mocks.push).not.toHaveBeenCalled();
    expect(byId('worker-instructions-input').props.value).toBe(mocks.workerInstructions?.text);
    await pressControl(renderer, '取消');
    await pressControl(renderer, '关闭全文');

    // Edit & submit supplement in a document update, verify conflict draft preservation on rejection
    await pressControl(renderer, '查看执行要求');
    expect(renderer.root.findByType('ReportMarkdown').props.markdown).toBe(first.workerInstruction);
    await pressControl(renderer, '编辑执行要求');
    const workerBox = () => renderer.root.findAllByType('TextInput').find((node: any) => node.props.testID === 'dot-about-worker-instruction-editor')!.props;
    expect(workerBox().value).toBe('原接单补充\n  保留空格');
    await act(async () => { workerBox().onChangeText('补'.repeat(2001)); });
    expect(panelControl(renderer, '保存执行要求').props.disabled).toBe(true);
    await act(async () => { workerBox().onChangeText('更新后接单补充'); });
    mocks.submit.mockResolvedValueOnce(true);
    await pressControl(renderer, '保存执行要求');
    const submittedReqId = mocks.submit.mock.calls[0][0].requestId;
    expect(mocks.submit.mock.calls[0][0]).toEqual({
        schemaVersion: 1, requestId: submittedReqId, action: 'update', dotId, dotSessionId: first.sessionId,
        expectedWorkerInstruction: '原接单补充\n  保留空格', workerInstruction: '更新后接单补充',
    });

    // Intervening conflict keeps draft and shows alert message
    mocks.data = {
        projection: { snapshot: baseSnapshot, details: {} },
        resultFor: (id: string) => id === submittedReqId ? { status: 'rejected', error: 'dot_worker_instruction_intervening_edit' } : undefined,
    };
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(allTexts()).toContain('执行要求已在其他位置更新。草稿已保留，请核对当前正文。');
    expect(workerBox().value).toBe('更新后接单补充');

    // Clear supplement via empty text (normalizes to '')
    await act(async () => { workerBox().onChangeText('   '); });
    mocks.submit.mockResolvedValueOnce(true);
    await pressControl(renderer, '保存执行要求');
    expect(mocks.submit.mock.calls[1][0]).toEqual({
        schemaVersion: 1, requestId: expect.any(String), action: 'update', dotId, dotSessionId: first.sessionId,
        expectedWorkerInstruction: '原接单补充\n  保留空格', workerInstruction: '',
    });

    // Older hosts can expose an existing supplement without allowing changes.
    mocks.data = { projection: { snapshot: { ok: true, workspaceId, instructionEditor: true, dots: [first] }, details: {} } };
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    await pressControl(renderer, '查看执行要求');
    expect(renderer.root.findByType('ReportMarkdown').props.markdown).toBe(first.workerInstruction);
    expect(panelControl(renderer, '编辑执行要求')).toBeUndefined();
    await pressControl(renderer, '关闭全文');
    mocks.data = { projection: { snapshot: { ok: true, workspaceId, instructionEditor: true, dots: [{ ...first, workerInstruction: undefined }] }, details: {} } };
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(panelControl(renderer, '查看执行要求')).toBeUndefined();
    await act(async () => renderer.unmount());
});

it('displays frozen workerInstructions versions and texts on the original work card and omits them for legacy tasks', async () => {
    const dotId = '22222222-2222-4222-8222-222222222222';
    const otherDotId = '44444444-4444-4444-8444-444444444444';
    const taskWithWorker = {
        id: 'task-with-wi', title: '带接单指令任务', kind: 'delegate', status: 'completed', needsReview: false,
        instruction: '原任务用户需求', steps: [], businessVerification: 'unverified', result: null, resultTruncated: false,
        workerInstructions: {
            schemaVersion: 1,
            account: { text: '历史账号接单规则', version: 0 },
            dot: { text: '历史Dot补充规则', version: 1 },
            inputDigest: 'sha256:' + 'c'.repeat(64),
        },
    };
    const legacyTask = {
        id: 'task-legacy', title: '旧历史任务', kind: 'delegate', status: 'completed', needsReview: false,
        instruction: '旧需求无接单指令', steps: [], businessVerification: 'unverified', result: null, resultTruncated: false,
    };
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111',
            workspaceSessionId: 'workspace-session', dotId }, children: () => null };
    mocks.data = { projection: {
        snapshot: { ok: true, dots: [{ id: dotId, sessionId: 'dot-session', instruction: 'Dot职责' }] },
        details: { [dotId]: { data: { dotId, tasks: [taskWithWorker, legacyTask], taskTotal: 2, memory: null } } },
    } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await pressControl(renderer, '工作');
    await pressControl(renderer, '展开历史工作');

    // Open task with frozen workerInstructions
    await pressControl(renderer, '查看工作项：带接单指令任务');
    const modalText = () => renderer.root.findByType('Modal').findAllByType('Text').map((n: any) => Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? '')).join('\n');
    expect(modalText()).toContain('本次任务的执行要求');
    expect(modalText()).toContain('通用执行要求 · v0');
    expect(modalText()).toContain('历史账号接单规则');
    expect(modalText()).toContain('本 Dot 执行要求 · v1');
    expect(modalText()).toContain('历史Dot补充规则');
    expect(renderer.root.findByType('Modal').findAll((n: any) => typeof n.type === 'string' && n.props?.testID === 'dot-work-worker-instructions')).toHaveLength(1);
    await pressControl(renderer, '关闭');

    // Open legacy task without workerInstructions
    await pressControl(renderer, '查看工作项：旧历史任务');
    expect(renderer.root.findByType('Modal').findAll((n: any) => typeof n.type === 'string' && n.props?.testID === 'dot-work-worker-instructions')).toHaveLength(0);
    expect(modalText()).not.toContain('历史账号接单规则');
    await pressControl(renderer, '关闭');

    // Switching to another Dot must NOT leak Dot A's work card or workerInstructions
    await act(async () => renderer.update(React.createElement(DotSessionContent, {
        ...props, session: { id: 'other-session', presence: 'online' } as any,
        metadata: { ...props.metadata, dotId: otherDotId },
    })));
    expect(JSON.stringify(renderer.toJSON())).not.toContain('历史账号接单规则');
    expect(JSON.stringify(renderer.toJSON())).not.toContain('历史Dot补充规则');
    await act(async () => renderer.unmount());
});

it('shows understandable wait reason, stop-launch-watch and continue-launch controls for unverified creates', async () => {
    const dotId = '22222222-2222-4222-8222-222222222222';
    const task: any = {
        id: '33333333-3333-4333-8333-333333333333', title: '未确认创建任务', kind: 'delegate',
        status: 'observing', statusLabel: '派发交接待确认', workSection: 'attention', needsReview: false,
        createRequestID: 'ht_first_unverified_1', executionSessionId: null, reason: 'SPAWN_EXITED_UNVERIFIED',
        canCloseUnverifiedCreate: true, canDismiss: true,
        nextWakeAt: new Date(Date.now() + 60000).toISOString(),
        recovery: '执行进程已退出，会话注册结果仍待核实，任务正文尚未发出。',
        instruction: '原任务正文', steps: [], businessVerification: 'unverified', result: null, resultTruncated: false,
    };
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111',
            workspaceSessionId: 'workspace-session', dotId }, children: () => null };
    mocks.data = { projection: {
        snapshot: { ok: true, dots: [{ id: dotId, sessionId: 'dot-session', instruction: 'Dot职责' }] },
        details: { [dotId]: { data: { dotId, tasks: [task], taskTotal: 1, memory: null } } },
    } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await pressControl(renderer, '工作');
    await pressControl(renderer, '查看工作项：未确认创建任务');
    const modalText = () => renderer.root.findByType('Modal').findAllByType('Text')
        .map((n: any) => Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? '')).join('\n');
    expect(modalText()).toContain('执行进程已退出，会话注册结果未确认（SPAWN_EXITED_UNVERIFIED）；任务正文尚未发出。');
    expect(modalText()).toContain('下次核对回执');
    expect(modalText()).not.toContain('最早执行时间');

    mocks.confirm.mockResolvedValueOnce(true);
    mocks.actOnWork.mockResolvedValueOnce('canceled');
    await pressControl(renderer, '核对并终止等待');
    expect(mocks.actOnWork).toHaveBeenCalledExactlyOnceWith({
        operation: 'stop-launch-watch', dotId, dotSessionId: 'dot-session',
        taskId: task.id, createRequestID: 'ht_first_unverified_1',
    });

    // After stopping, task becomes canceled with safe continuation available
    task.status = 'canceled';
    task.statusLabel = '已终止等待 · 首消息未发';
    task.canCloseUnverifiedCreate = undefined;
    task.canContinueInNewSession = true;
    task.reason = 'hosted_task_launch_abandoned';
    task.queueReason = 'launch_abandoned_exited_unverified';
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(panelControl(renderer, '核对并终止等待')).toBeUndefined();
    mocks.actOnWork.mockResolvedValueOnce('pending');
    await pressControl(renderer, 'dots.continueArchived');
    expect(mocks.actOnWork).toHaveBeenLastCalledWith({
        operation: 'continue-launch', dotId, dotSessionId: 'dot-session',
        taskId: task.id, createRequestID: 'ht_first_unverified_1',
    });
    await act(async () => renderer.unmount());
});

it('edits, saves, cancels, restores and isolates per-Dot default dispatch settings in DotAboutPanel', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const dotAId = '22222222-2222-4222-8222-222222222222';
    const dotBId = '44444444-4444-4444-8444-444444444444';
    const editVersionA = 'sha256:' + 'a'.repeat(64);
    const editVersionA2 = 'sha256:' + 'b'.repeat(64);
    const editVersionB = 'sha256:' + 'c'.repeat(64);
    const dotA = {
        id: dotAId, sessionId: 'dot-a-session', name: '测试助理 A', instruction: '仅给本 Dot A 的职责',
        settings: { agent: 'codex' as const, model: 'chat-only-model', effort: 'high' as const },
    };
    const dotB = {
        id: dotBId, sessionId: 'dot-b-session', name: '测试助理 B', instruction: '仅给本 Dot B 的职责',
    };
    const targetA = { connectionID: 'conn-a', machineID: 'machine-a', name: '授权连接 A' };
    const targetB = { connectionID: 'conn-b', machineID: 'machine-b', name: '固定连接 B' };
    const catalogA = {
        defaultAgent: 'codex',
        agents: [
            { agent: 'codex', models: ['gpt-5-codex', 'gpt-5-mini'], defaultModel: 'gpt-5-codex', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
            { agent: 'claude', models: ['claude-sonnet-4-6', 'claude-opus-4-6'], defaultModel: 'claude-sonnet-4-6', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
        ],
    };
    const catalogFixed = {
        defaultAgent: 'codex',
        fixedAgent: true as const,
        agents: [
            { agent: 'codex', models: ['gpt-5-codex'], defaultModel: 'gpt-5-codex', efforts: ['medium'], defaultEffort: 'medium' },
        ],
    };
    mocks.loadDispatchOptions.mockImplementation(async (requestedDotId: string, selection?: { connectionID: string; machineID: string }) => {
        if (requestedDotId === dotAId) {
            return selection ? { catalog: catalogA } : { targets: [targetA] };
        }
        return selection ? { catalog: catalogFixed } : { targets: [targetB] };
    });

    const propsA = {
        session: { id: dotA.sessionId, presence: 'online' } as const,
        active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId, workspaceSessionId: 'workspace-session', dotId: dotAId },
        children: () => null,
    };
    const baseSnapshot = {
        ok: true, workspaceId, instructionEditor: true, workerInstructionEditor: true,
        editVersions: { [dotAId]: editVersionA, [dotBId]: editVersionB },
        dispatchByMachine: {} as Record<string, { machineID: string; defaults: { agent: string; model?: string; effort?: string } | null }[]>,
        dots: [dotA, dotB],
    };
    mocks.data = { projection: { snapshot: baseSnapshot, details: {} } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, propsA)); });
    await pressControl(renderer, '本 Dot');

    const allTexts = () => renderer.root.findAllByType('Text').flatMap((n: any) => Array.isArray(n.props.children) ? n.props.children : [n.props.children]).join(' ');
    const aboutPanel = renderer.root.find((n: any) => n.props?.testID === 'dot-about-panel');
    const childTestIds = aboutPanel.props.children.filter(Boolean).map((child: any) => child?.props?.testID);
    expect(childTestIds).not.toContain('dot-about-dispatch-section');
    expect(aboutPanel.findByProps({ testID: 'dot-about-worker-section' })).toBeTruthy();
    await pressControl(renderer, '执行机器与权限');

    // Read-only unset state clearly shows fallback and distinguishes from Dot's own chat model
    expect(allTexts()).toContain('默认派活设置');
    expect(allTexts()).toContain('不影响本 Dot 自身对话模型');
    expect(allTexts()).toContain('未单独配置，派活时使用执行端默认值。');
    expect(allTexts()).toContain('沿用执行端默认');
    expect(allTexts()).not.toContain('chat-only-model');
    expect(mocks.loadDispatchOptions).not.toHaveBeenCalled();

    // Only the executor and permission controls remain in the per-Dot editor.
    await pressControl(renderer, '编辑默认派活设置');
    expect(mocks.loadDispatchOptions).toHaveBeenCalledWith(dotAId);
    const picker = (title: string) => renderer.root.findAllByType('NativeOptionsPicker' as any).find((n: any) => n.props.title === title)!;
    expect(panelControl(renderer, '保存默认派活设置')!.props.disabled).toBe(true);
    await act(async () => { picker('派活执行器').props.onSelect('claude'); });
    expect(panelControl(renderer, '派活模型')).toBeUndefined();
    expect(picker('派活推理强度')).toBeUndefined();
    expect(panelControl(renderer, '保存默认派活设置')!.props.disabled).toBe(false);
    await pressControl(renderer, '取消默认派活编辑');
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(allTexts()).toContain('未单独配置，派活时使用执行端默认值。');

    // Re-enter edit mode, select values, simulate rejection preserving draft, then succeed
    await pressControl(renderer, '编辑默认派活设置');
    await act(async () => { picker('派活执行器').props.onSelect('claude'); });
    mocks.submit.mockResolvedValueOnce(true);
    await pressControl(renderer, '保存默认派活设置');
    const req1 = mocks.submit.mock.calls[0][0];
    expect(req1).toEqual({
        schemaVersion: 1,
        requestId: expect.any(String),
        action: 'update',
        dotId: dotAId,
        dotSessionId: dotA.sessionId,
        expectedEditVersion: editVersionA,
        dispatchChanges: [{ connectionID: 'conn-a', machineID: 'machine-a', defaults: { agent: 'claude' } }],
    });

    // Rejection preserves draft and displays actionable Chinese alert
    mocks.data = {
        projection: { snapshot: baseSnapshot, details: {} },
        resultFor: (id: string) => id === req1.requestId ? { status: 'rejected', error: 'hosted_task_dispatch_model_unavailable' } : undefined,
    };
    await act(async () => renderer.update(React.createElement(DotSessionContent, propsA)));
    expect(allTexts()).toContain('所选模型在目标机器上不可用。请在「设置 → Agents」核对。');
    expect(picker('派活执行器').props.selectedKey).toBe('claude');

    // Retry save (clear old mock receipt first since mocked randomUUID is constant) and receive applied receipt
    mocks.data = { projection: { snapshot: baseSnapshot, details: {} } };
    await act(async () => renderer.update(React.createElement(DotSessionContent, propsA)));
    mocks.submit.mockResolvedValueOnce(true);
    await pressControl(renderer, '保存默认派活设置');
    const req2 = mocks.submit.mock.calls[1][0];
    const savedSnapshot = {
        ...baseSnapshot,
        editVersions: { [dotAId]: editVersionA2, [dotBId]: editVersionB },
        dispatchByMachine: { [dotAId]: [{ machineID: 'machine-a', defaults: { agent: 'claude' } }] },
    };
    mocks.data = {
        projection: { snapshot: savedSnapshot, details: {} },
        resultFor: (id: string) => id === req2.requestId ? { status: 'applied', snapshot: savedSnapshot } : undefined,
    };
    await act(async () => renderer.update(React.createElement(DotSessionContent, propsA)));
    expect(panelControl(renderer, '执行机器与权限')).toBeTruthy();
    await pressControl(renderer, '执行机器与权限');
    expect(allTexts()).toContain('目标机器 · MiniNeo');
    expect(allTexts()).toContain('Claude Code');
    expect(allTexts()).toContain('请在「本 Dot」首页核对当前选模方式');

    // Switch to Dot B: strictly isolated, no Dot A leak, and respects fixedAgent lock
    const propsB = {
        ...propsA,
        session: { id: dotB.sessionId, presence: 'online' } as const,
        metadata: { ...propsA.metadata, dotId: dotBId },
    };
    await act(async () => renderer.update(React.createElement(DotSessionContent, propsB)));
    expect(allTexts()).not.toContain('claude-sonnet-4-6');
    await pressControl(renderer, '执行机器与权限');
    expect(allTexts()).toContain('未单独配置，派活时使用执行端默认值。');
    await pressControl(renderer, '编辑默认派活设置');
    expect(allTexts()).toContain('此机器只允许使用固定默认值。');
    expect(panelControl(renderer, '保存默认派活设置')!.props.disabled).toBe(true);

    // Switch back to Dot A, restore to inherit default, and save defaults: null
    await act(async () => renderer.update(React.createElement(DotSessionContent, propsA)));
    await pressControl(renderer, '执行机器与权限');
    await pressControl(renderer, '编辑默认派活设置');
    await pressControl(renderer, '恢复派活默认值');
    expect(panelControl(renderer, '保存默认派活设置')!.props.disabled).toBe(false);
    mocks.submit.mockResolvedValueOnce(true);
    await pressControl(renderer, '保存默认派活设置');
    expect(mocks.submit.mock.calls[2][0]).toEqual({
        schemaVersion: 1,
        requestId: expect.any(String),
        action: 'update',
        dotId: dotAId,
        dotSessionId: dotA.sessionId,
        expectedEditVersion: editVersionA2,
        dispatchChanges: [{ connectionID: 'conn-a', machineID: 'machine-a', defaults: null }],
    });
    await act(async () => renderer.unmount());
});

it('handles dispatch options read failure and retry plus concurrent editVersion conflict in DotAboutPanel', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const dotId = '22222222-2222-4222-8222-222222222222';
    const v1 = 'sha256:' + '1'.repeat(64);
    const v2 = 'sha256:' + '2'.repeat(64);
    const dot = { id: dotId, sessionId: 'dot-session', name: '故障助理', instruction: '职责' };
    const target = { connectionID: 'conn-a', machineID: 'machine-a', name: '连接 A' };
    mocks.loadDispatchOptions
        .mockResolvedValueOnce({ targets: [target] })
        .mockResolvedValueOnce({ unavailable: 'offline' })
        .mockResolvedValueOnce({ targets: [target] })
        .mockResolvedValueOnce({ catalog: { defaultAgent: 'codex', agents: [{ agent: 'codex', models: ['gpt-5-codex'], defaultModel: 'gpt-5-codex', efforts: ['medium', 'high'], defaultEffort: 'medium' }] } });

    const props = {
        session: { id: dot.sessionId, presence: 'online' } as const,
        active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId, workspaceSessionId: 'workspace-session', dotId },
        children: () => null,
    };
    mocks.data = {
        projection: {
            snapshot: { ok: true, workspaceId, instructionEditor: true, editVersions: { [dotId]: v1 }, dispatchByMachine: {}, dots: [dot] },
            details: {},
        },
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await pressControl(renderer, '本 Dot');
    await pressControl(renderer, '执行机器与权限');
    await pressControl(renderer, '编辑默认派活设置');

    const allTexts = () => renderer.root.findAllByType('Text').flatMap((n: any) => Array.isArray(n.props.children) ? n.props.children : [n.props.children]).join(' ');
    expect(allTexts()).toContain('机器离线或 Worker 暂不可用');
    expect(panelControl(renderer, '保存默认派活设置')!.props.disabled).toBe(true);

    // Retry loads options successfully
    const retryBtn = renderer.root.findAllByType('Pressable').find((n: any) =>
        n.findAllByType('Text').some((t: any) => t.props.children === '重试读取派活选项'))!;
    await act(async () => { retryBtn.props.onPress(); });
    const agentPicker = renderer.root.findAllByType('NativeOptionsPicker' as any).find((n: any) => n.props.title === '派活执行器')!;
    await act(async () => { agentPicker.props.onSelect('codex'); });
    expect(panelControl(renderer, '保存默认派活设置')!.props.disabled).toBe(false);

    // Remote editVersion changes while editing: disables save, keeps draft, offers rebase button
    mocks.data = {
        projection: {
            snapshot: { ok: true, workspaceId, instructionEditor: true, editVersions: { [dotId]: v2 }, dispatchByMachine: {}, dots: [dot] },
            details: {},
        },
    };
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    expect(allTexts()).toContain('此 Dot 配置已在其他位置更新');
    expect(panelControl(renderer, '保存默认派活设置')!.props.disabled).toBe(true);
    await pressControl(renderer, '以最新配置为基准继续编辑');
    expect(panelControl(renderer, '保存默认派活设置')!.props.disabled).toBe(false);
    await act(async () => renderer.unmount());
});

it.each(['web', 'ios', 'android'])('switches menus on %s while keeping work and the chat mounted', async platform => {
    mocks.platform = platform;
    let mounts = 0;
    function Composer() {
        React.useEffect(() => { mounts++; }, []);
        return null;
    }
    const props = { session: { id: 'dot-session', presence: 'online' } as any, active: true,
        metadata: { schemaVersion: 1 as const, kind: 'dot' as const, workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace-session', dotId: '22222222-2222-4222-8222-222222222222' },
        children: () => React.createElement(Composer) };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, props)); });
    await pressControl(renderer, '更多 Dot 操作');
    await pressControl(renderer, '活动');
    await act(async () => renderer.update(React.createElement(DotSessionContent, { ...props, simple: true })));
    expect(panelControl(renderer, '活动')).toBeUndefined();
    expect(renderer.root.findAllByType('ObservationPanel').some((node: any) => node.props.mode === 'activity')).toBe(false);
    await pressControl(renderer, '工作');
    await pressControl(renderer, '对话');
    await act(async () => renderer.update(React.createElement(DotSessionContent, props)));
    await pressControl(renderer, '更多 Dot 操作');
    expect(panelControl(renderer, '活动').props.accessibilityRole).toBe('button');
    await pressControl(renderer, '更多 Dot 操作');

    await act(async () => renderer.root.findAllByType('View').find((node: any) => node.props.onLayout)
        .props.onLayout({ nativeEvent: { layout: { width: 1200 } } }));
    await pressControl(renderer, '更多 Dot 操作');
    expect(panelControl(renderer, '活动').props.accessibilityRole).toBe('button');
    await act(async () => renderer.update(React.createElement(DotSessionContent, { ...props, simple: true })));
    expect(panelControl(renderer, '活动')).toBeUndefined();
    expect(mounts).toBe(1);
    expect(mocks.submit).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('keeps readable work references without internal IDs or dangling separators', () => {
    const title = '追查 SPAWN_EXITED_UNVERIFIED';
    expect(workReferenceLabel(title, 'dir_' + 'a'.repeat(64))).toBe(title);
    expect(workReferenceLabel(title + ' · dir_', '移动端')).toBe(title + ' · 移动端');
    expect(workReferenceLabel('22222222-2222-4222-8222-222222222222', 'Happy')).toBe('Happy');
    expect(workReferenceLabel('dir_', null)).toBe('工作回报');
    expect(workReferenceLabel('长'.repeat(238), '项目')).toBe('长'.repeat(238));
});

it('keeps blocked deliveries actionable, hides internal identifiers and limits pinned messages to valid menu actions', async () => {
    const dotId = '22222222-2222-4222-8222-222222222222';
    const tasks = Array.from({ length: 7 }, (_, index) => ({
        id: String(index), title: '验收工作' + index, status: 'completed', workSection: 'follow',
        resultPreview: index === 2 ? '候选列表已通过复审。' : undefined,
        projectID: 'dir_' + 'a'.repeat(64),
        execution: index === 0 ? { mode: 'worktree', deliveryBlocker: 'merge_conflict' } : undefined,
        inbox: { state: 'open', version: String(index), message: index === 1 ? { id: 'original' } : undefined },
    }));
    mocks.data = { ready: true, projection: {
        snapshot: { dots: [{ id: dotId, sessionId: 'dot-session' }] },
        details: { [dotId]: { data: { dotId, tasks, workView: { followTotal: 7, currentTotal: 0, attentionTotal: 0 } } } },
    } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, {
        session: { id: 'dot-session', presence: 'online' }, active: true,
        metadata: { schemaVersion: 1, kind: 'dot', workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace', dotId },
        children: () => null,
    })); });
    await pressControl(renderer, '工作');
    const text = () => JSON.stringify(renderer.root.findAllByType('Text').map((node: any) => node.props.children));
    expect(text()).toContain('交付需处理');
    expect(text()).not.toMatch(/dir_|已回报|验收工作6|推进中/);
    const preview = renderer.root.findByProps({ children: '候选列表已通过复审。' });
    expect(preview.props.numberOfLines).toBe(1);
    const expand = renderer.root.findAllByType('Pressable').find((node: any) => node.props.accessibilityState?.expanded === false
        && !node.props.accessibilityLabel);
    await act(async () => expand.props.onPress());
    expect(text()).toContain('验收工作6');
    await pressControl(renderer, '更多操作：验收工作1');
    expect(text()).toContain('标记已处理');
    expect(text()).not.toMatch(/打开执行会话|查看回报/);
    await pressControl(renderer, '查看原文');
    expect(mocks.push).toHaveBeenCalledWith(expect.objectContaining({ params: { id: 'dot-session', messageId: 'original' } }));
    await act(async () => renderer.unmount());
});

it.each(['cleared', 'unknown', 'missing', 'closed', 'retry', 'found'])('handles dispatch context on narrow iOS without changing work (%s)', async scenario => {
    mocks.platform = 'ios';
    const dotId = '22222222-2222-4222-8222-222222222222';
    const input = { kind: 'user', inputId: 'relay', inputSeq: 103, epoch: 4 };
    const task = { id: 'item', steps: [], title: '核对续办', workSection: 'follow', status: 'completed', executionSessionId: 'actual-session',
        inbox: { state: 'open', version: 'unchanged' }, dispatchContext: scenario === 'cleared' ? 'cleared' : scenario === 'unknown' ? undefined : input };
    const data = { dotId, tasks: [task], selectedTask: task, workView: { followTotal: 1, currentTotal: 0, attentionTotal: 0 } };
    mocks.data = { projection: { snapshot: { dots: [{ id: dotId, sessionId: 'dot-session', conversationEpoch: 4 }] },
        details: { [dotId]: { data } } } };
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(React.createElement(DotSessionContent, {
        session: { id: 'dot-session', presence: 'online' }, active: true,
        metadata: { schemaVersion: 1, kind: 'dot', workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'workspace', dotId },
        children: () => null,
    })); });
    await pressControl(renderer, '工作');
    await pressControl(renderer, '查看工作项：核对续办');
    for (const label of ['关闭', '以此继续', '已处理', '查看执行会话']) expect(panelControl(renderer, label)).toBeTruthy();
    if (scenario === 'unknown' || scenario === 'cleared') {
        expect(panelControl(renderer, '查看派发上下文').props.disabled).toBe(true);
        expect(JSON.stringify(renderer.toJSON())).toContain(scenario === 'cleared' ? '对话已清空' : '无法可靠关联');
        expect(mocks.locate).not.toHaveBeenCalled();
    } else {
        let finish!: (found: {} | null) => void;
        mocks.locate.mockReturnValue(new Promise(resolve => { finish = resolve; }));
        await pressControl(renderer, '查看派发上下文');
        expect(mocks.locate).toHaveBeenCalledWith('dot-session', 'relay', 103, expect.any(AbortSignal), expect.any(Function));
        expect(panelControl(renderer, '正在定位…').props.disabled).toBe(true);
        const signal = mocks.locate.mock.calls[0][3];
        if (scenario === 'closed' || scenario === 'retry') {
            await pressControl(renderer, '关闭');
            expect(signal.aborted).toBe(true);
        }
        if (scenario === 'retry') {
            await pressControl(renderer, '查看工作项：核对续办');
            mocks.locate.mockRejectedValueOnce(new Error('timeout'));
            await pressControl(renderer, '查看派发上下文');
            expect(JSON.stringify(renderer.toJSON())).toContain('请检查网络');
            mocks.locate.mockResolvedValueOnce(null);
            await pressControl(renderer, '重试定位');
        }
        await act(async () => finish(scenario === 'missing' ? null : {}));
        if (scenario === 'retry') expect(JSON.stringify(renderer.toJSON())).toContain('未找到本次派发');
        if (scenario === 'missing') expect(JSON.stringify(renderer.toJSON())).toContain('未找到本次派发');
        expect(Boolean(panelControl(renderer, '返回待继续'))).toBe(scenario === 'found');
    }
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.actOnWork).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

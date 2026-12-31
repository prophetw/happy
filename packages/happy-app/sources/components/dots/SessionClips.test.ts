import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { DotClipBody } from './DotClipBody';
import { SessionClips } from './SessionClips';

const mock = vi.hoisted(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const encryption = {};
    const dots = ['A', 'B'].map(name => ({ name, sessionId: 'workspace', workspaceId: 'w', dotId: name,
        dotSessionId: 'chat-' + name, encryption, serverUrl: 'relay' }));
    return { encryption, dots, directory: vi.fn(async (): Promise<{ dots: typeof dots; partial?: boolean }> => ({ dots })), note: vi.fn(), memory: vi.fn(), grant: vi.fn() };
});
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, View: 'View', Pressable: 'Pressable', Text: 'Text',
    TextInput: 'TextInput', KeyboardAvoidingView: 'KeyboardAvoidingView', ScrollView: 'ScrollView', Modal: 'Modal', ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: {} } }) }));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView', SafeAreaProvider: 'SafeAreaProvider' }));
vi.mock('../LongPressCopyable', () => ({ LongPressCopyable: 'LongPressCopyable' }));
vi.mock('expo-clipboard', () => ({}));
vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock('@/modal', () => ({ Modal: {} }));
vi.mock('@/sync/sync', () => ({ sync: { encryption: mock.encryption } }));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => 'relay' }));
vi.mock('./useDotFilePages', () => ({ readDotDirectory: mock.directory }));
vi.mock('@/sync/dotPlanSave', () => ({ sendNoteSave: mock.note }));
vi.mock('@/sync/dotPlans', () => ({ noteTags: async () => ['TODO'], noteDisplayTitle: () => '拓扑' }));
vi.mock('@/sync/dotObservation', () => ({ requestDotObservation: mock.grant, ObservationOverviewSchema: {} }));
vi.mock('@/sync/dotMemoryEdit', () => ({
    requestDotMemoryEdit: mock.memory, dotMemoryValueBytes: () => 42, DOT_MEMORY_VALUE_MAX_BYTES: 4096,
    dotMemoryEditRejected: () => false, dotMemoryEditError: () => '回执未确认',
}));

const text = '拓扑\n  A---B\n      |\n      C';
let renderer: ReturnType<typeof create>;
afterEach(() => {
    act(() => renderer?.unmount());
    vi.clearAllMocks();
});
const press = (label: string) => act(async () => {
    const item = renderer.root.findAllByType('Pressable').find((p: any) => p.findByType('Text').props.children === label);
    expect(item.props.disabled).toBeFalsy();
    await item.props.onPress();
});
async function open(label: string) {
    const body = React.createElement(DotClipBody, { id: 'm', sessionId: 's', kind: 'dot', at: 1,
        text: 'x' + text + 'y', children: null });
    act(() => { renderer = create(React.createElement(SessionClips, { sessionId: 's', active: true, children: body })); });
    act(() => renderer.root.findByType('LongPressCopyable').props.onSelect());
    act(() => renderer.root.findByType('TextInput').props.onSelectionChange({ nativeEvent: { selection: { start: 1, end: 1 + text.length } } }));
    await press(label);
    expect(mock.directory).not.toHaveBeenCalled();
    await act(async () => renderer.root.findByType('Modal').props.onDismiss());
}

it('cancels before writing and asks for a destination on each selection', async () => {
    await open('存随记');
    await press('取消');
    expect(mock.note).not.toHaveBeenCalled();
    act(() => renderer.root.findByType('LongPressCopyable').props.onSelect());
    act(() => renderer.root.findByType('TextInput').props.onSelectionChange({ nativeEvent: { selection: { start: 1, end: 1 + text.length } } }));
    await press('存随记');
    await act(async () => renderer.root.findByType('Modal').props.onDismiss());
    expect(mock.directory).toHaveBeenCalledTimes(2);
    await press('B');
    expect(mock.note).not.toHaveBeenCalled();
    act(() => renderer.root.findByProps({ accessibilityLabel: '随记标签' }).props.onChangeText('to'));
    act(() => renderer.root.findByProps({ accessibilityLabel: '使用标签 TODO' }).props.onPress());
    await press('保存随记');
    expect(mock.note).toHaveBeenCalledWith(mock.dots[1], expect.objectContaining({ body: text, tags: ['TODO'], target: 'dot' }));
});

it('checks global access before the first write and keeps scope, value and request ID on retry', async () => {
    mock.grant.mockRejectedValueOnce(Error('observation_user_memory_unavailable'))
        .mockResolvedValueOnce({ memory: { access: ['write'] } });
    mock.memory.mockRejectedValueOnce(Error('timeout'));
    await open('存记忆');
    await press('全局');
    expect(mock.memory).not.toHaveBeenCalled();
    expect(renderer.root.findByProps({ accessibilityLabel: '记忆内容' }).props.value).toBe(text);
    await press('保存记忆');
    await press('重试保存');
    expect(mock.memory.mock.calls[0]).toEqual(['workspace', expect.objectContaining({
        dotId: 'B', scope: 'user', operation: expect.objectContaining({ value: text }),
    })]);
    expect(mock.memory.mock.calls[1]).toEqual(mock.memory.mock.calls[0]);
});

it('never switches a named destination on failure', async () => {
    mock.memory.mockRejectedValueOnce(Error('timeout'));
    await open('存记忆');
    await press('A');
    await press('保存记忆');
    expect(mock.grant).not.toHaveBeenCalled();
    expect(mock.memory).toHaveBeenCalledTimes(1);
    expect(mock.memory).toHaveBeenCalledWith('workspace', expect.objectContaining({ scope: 'dot', dotId: 'A' }));
    expect(renderer.root.findByProps({ accessibilityRole: 'alert' }).props.children).toBe('回执未确认');
});

it('keeps available Dots and independent global save enabled when another workspace is offline', async () => {
    mock.directory.mockResolvedValueOnce({ dots: [mock.dots[0]], partial: true });
    await open('存随记');
    const texts = renderer.root.findAllByType('Text').map((node: any) => node.props.children);
    expect(texts).toContain('部分 Dot 未能加载，请检查工作台连接。');
    expect(texts).toContain('A');
    expect(texts).not.toContain('没有可用的 Dot，暂时无法保存。');
    await press('全局');
    await press('保存随记');
    expect(mock.note).toHaveBeenCalledWith(mock.dots[0], expect.objectContaining({ body: text, target: 'global' }));
});

it('allows retrying directory load and never silently redirects a failed note save', async () => {
    mock.directory.mockRejectedValueOnce(Error('network')).mockResolvedValueOnce({ dots: [mock.dots[0]], partial: false });
    mock.note.mockRejectedValueOnce(Error('assistant_dot_binding_changed'));
    await open('存随记');
    expect(renderer.root.findByProps({ accessibilityRole: 'alert' }).props.children).toBe('读取 Dot 列表失败，请检查连接后重试。');
    await press('重试加载');
    await press('A');
    await press('保存随记');
    expect(mock.note).toHaveBeenCalledTimes(1);
    expect(renderer.root.findByProps({ accessibilityRole: 'alert' }).props.children).toBe('目标工作台或 Dot 绑定已变化，未保存，请重新选择。');
});

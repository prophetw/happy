import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DotPlanPanel } from './DotPlanPanel';
import type { DotTodoScope } from '@/sync/dotTodos';

vi.mock('@/sync/dotGlobalInstructions', () => ({}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
const rpc = vi.hoisted(() => vi.fn());
vi.mock('react-native-mmkv', () => ({ MMKV: class extends Map {
    constructor() { super(); }
    getString(key: string) { return this.get(key); }
} }));
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { sessionRPC: rpc } }));
vi.mock('@/sync/dotsWorkspaceCommand', () => ({ dotsCommandRequest: (send: () => unknown) => send() }));
vi.mock('expo-crypto', async () => ({ randomUUID: (await import('node:crypto')).randomUUID }));
vi.mock('@/modal', () => ({ Modal: { confirm: vi.fn() } }));
vi.mock('@/components/markdown/MarkdownView', () => ({ MarkdownView: 'MarkdownView' }));
vi.mock('react-native', () => ({
    View: 'View', Text: 'Text', Pressable: 'Pressable', TextInput: 'TextInput', ScrollView: 'ScrollView',
    KeyboardAvoidingView: 'KeyboardAvoidingView', Modal: 'Modal', Platform: { OS: 'ios' }, AppState: { currentState: 'active' },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaProvider: 'Provider', SafeAreaView: 'SafeAreaView' }));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: {} } }) }));
vi.mock('./dotPanelColors', () => ({ dotPanelColors: () => ({}) }));

const id = '11111111-1111-4111-8111-111111111111';
const scope = { workspaceId: id, dotId: id, sessionId: 'ws', dotSessionId: 's', serverUrl: 'relay',
    encryption: { anonID: 'test', encryptRaw: async value => JSON.stringify(value), decryptRaw: async value => JSON.parse(value) },
} as DotTodoScope;
let renderer: any;
const button = (name: string) => renderer.root.findByProps({ accessibilityLabel: name });
const press = (name: string) => act(async () => { button(name).props.onPress(); });
const type = (text: string) => act(async () => { button('随记正文').props.onChangeText(text); });
const writes = () => rpc.mock.calls.map(call => call[2]).filter(value => value.command);
beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    rpc.mockReset().mockImplementation(async (_, __, input) => {
        const item = { id, revision: 2, body: '旧正文', title: '记录', updatedAt: '2026-12-28T12:00:00Z' };
        const result = input.operation === 'tags' ? { tags: ['TODO'] } : input.operation === 'list' ? { items: [item], nextOffset: null }
            : input.operation === 'read' ? { item } : { id, revision: (input.command.revision ?? 0) + 1 };
        return { ok: true, data: { ...input, ...result } };
    });
    await act(async () => { renderer = create(React.createElement(DotPlanPanel, { scope, dotName: '测试 B', visible: true })); });
});
afterEach(() => {
    act(() => renderer.unmount());
    vi.unstubAllGlobals();
});

it('reads only this Dot on entry and keeps the chosen scope on refresh', async () => {
    const lastList = () => rpc.mock.calls.map(call => call[2]).filter(value => value.operation === 'list').at(-1);
    expect(lastList()).not.toHaveProperty('scope');
    expect(button('本 Dot 随记').props.accessibilityState.selected).toBe(true);
    await press('全局随记');
    await press('刷新随记');
    expect(lastList().scope).toBe('global');
    await press('全部随记');
    expect(lastList().scope).toBe('all');
    await press('本 Dot 随记');
    expect(lastList()).not.toHaveProperty('scope');
});

it('moves the original and unsaved edit together, replays a lost response, then moves back', async () => {
    await press('查看随记：记录');
    const copy = vi.mocked((await import('expo-clipboard')).setStringAsync);
    copy.mockResolvedValueOnce(true);
    await press('复制随记 ID');
    expect(copy).toHaveBeenCalledWith(id);
    expect(button('复制随记 ID').findByType('Text').props.children).toBe('ID 已复制');
    await press('编辑随记');
    await type('编辑中');
    await press('转为全局');
    expect(writes()).toHaveLength(0);
    rpc.mockRejectedValueOnce(new Error('dots_command_transport_unconfirmed'));
    await press('确认移动');
    expect(button('随记正文').props.value).toBe('编辑中');
    act(() => renderer.unmount());
    await act(async () => { renderer = create(React.createElement(DotPlanPanel, { scope, dotName: '测试 B', visible: true })); });
    expect(button('随记正文').props.value).toBe('编辑中');
    await press('重试原操作');
    expect(writes()[0]).toEqual(writes()[1]);
    expect(writes()[0].command).toEqual({ id, revision: 2, scope: 'global', operation: 'update', changes: { title: '记录', body: '编辑中' } });
    await press('转为本 Dot');
    await press('确认移动');
    expect(writes()[2].command).toMatchObject({ id, revision: 3, scope: 'dot' });
});

it('defaults to private and lets the global filter create directly without an intermediate local write', async () => {
    await press('新建随记');
    await type('只在这里');
    await press('保存随记');
    await press('完成编辑随记');
    await press('关闭随记');
    await press('全局随记');
    await press('新建全局随记');
    await type('大家可见');
    await press('保存随记');
    expect(writes().map(w => w.command.scope ?? 'dot')).toEqual(['dot', 'global']);
});

it('saves tag-only changes, normalizes prefixes and clears the last tag', async () => {
    await press('查看随记：记录');
    await press('编辑随记');
    const add = async (value: string) => {
        act(() => button('随记标签').props.onChangeText(value));
        await press('添加标签');
    };
    await add(' #todo ');
    await add('TODO');
    await add('＃中文');
    await press('保存随记');
    expect(writes()[0].command.changes).toEqual({ title: '记录', body: '旧正文', tags: ['TODO', '中文'] });
    await press('移除标签 TODO');
    await press('移除标签 中文');
    await press('完成编辑随记');
    expect(writes()[1].command.changes.tags).toEqual([]);
});

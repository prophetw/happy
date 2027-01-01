import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const machines = vi.hoisted(() => ['A', 'B', 'C', 'D'].map(id => ({ id, active: true, activeAt: 0 })));
vi.mock('./apiSocket', () => ({ apiSocket: { machineRPC: rpc } }));
vi.mock('./storage', () => ({ useAllMachines: () => machines.map(machine => ({ ...machine })) }));
vi.mock('./machineChoices', () => ({
    collectMachineChoices: (items: typeof machines) => items.map(m => ({ name: m.id, happyMachine: m })),
}));
vi.mock('react-native', () => ({
    Platform: { OS: 'ios' }, ActivityIndicator: 'Spinner', Pressable: 'Pressable', TextInput: 'Input', View: 'View',
}));
vi.mock('expo-router', () => ({ Stack: { Screen: 'Screen' } }));
vi.mock('react-native-unistyles', () => ({
    StyleSheet: { create: () => ({}) },
    useUnistyles: () => ({
        theme: {
            dark: false,
            colors: {
                success: '#34C759',
                textSecondary: '#49454F',
                status: { default: '#8E8E93', connected: '#34C759' },
                box: {
                    warning: { text: '#FF9500', border: '#FF9500' },
                    error: { text: '#FF3B30', border: '#FF3B30' },
                },
            },
        },
    }),
}));
vi.mock('@/components/Item', () => ({ Item: ({ rightElement, icon, ...props }: any) => React.createElement('Item', props, icon, rightElement) }));
vi.mock('@/components/dots/DotDispatchDefaultsFields', () => ({ DotChoicePicker: 'Picker' }));
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Icon' }));
vi.mock('@/components/ItemList', () => ({ ItemList: 'List' }));
vi.mock('@/components/ItemGroup', () => ({ ItemGroup: 'Group' }));
vi.mock('@/components/StyledText', () => ({ Text: 'Text' }));
vi.mock('@/components/layout', () => ({ layout: {} }));
vi.mock('@/constants/Typography', () => ({ Typography: {} }));
vi.mock('@/modal', () => ({ Modal: {} }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: true }) }));

import Screen from '@/app/(app)/settings/providers';

const probe = { installed: true, authenticated: false };
const ok = {
    ok: true,
    state: { version: 1, profiles: [], bindings: { codex: null, claude: null }, updatedAt: 'now' },
    executors: { codex: probe, claude: probe },
    effectStatus: { mode: 'immediate_for_new_sessions', workerRunning: true, message: 'loaded' },
};
let view: ReturnType<typeof create>;
const render = () => React.createElement(Screen);
const text = () => JSON.stringify(view.toJSON());
const mount = async () => { await act(async () => { view = create(render()); }); };
const refresh = async () => { await act(async () => { view.update(render()); }); };
beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    for (const m of machines) Object.assign(m, { active: true, activeAt: 0 });
});
afterEach(async () => {
    await act(async () => { view?.unmount(); });
    rpc.mockReset();
    vi.unstubAllGlobals();
});

it('keeps one request across staggered heartbeats, preserves upgrade errors and retries manually', async () => {
    let reject!: (error: Error) => void;
    rpc.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; })).mockResolvedValueOnce(ok);
    await mount();
    for (let i = 1; i <= 12; i++) {
        machines[i % 4].activeAt = i * 5000;
        await refresh();
    }
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Spinner');
    expect(text()).toContain('读取中');
    expect(text()).not.toContain('尚未保存');
    await act(async () => { reject(new Error('RPC method not available')); });
    await refresh();
    expect(text()).toContain('请升级');
    expect(text()).not.toContain('尚未保存');
    await act(async () => { view.root.findByProps({ testID: 'provider-load-error' }).findByType('Pressable').props.onPress(); });
    await refresh();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(text()).toContain('尚未保存');
    expect(text()).not.toContain('Spinner');
});

it('ignores a late reply after a switch and retries only on reconnect after an ACK timeout', async () => {
    let resolve!: (value: unknown) => void;
    rpc.mockReturnValueOnce(new Promise(done => { resolve = done; }))
        .mockRejectedValueOnce(new Error('The computer did not respond')).mockResolvedValueOnce(ok);
    await mount();
    await act(async () => { view.root.findByProps({ title: '选择执行机' }).props.onSelect('machine:B'); });
    await act(async () => { resolve(ok); });
    expect(text()).toContain('未响应加密配置请求');
    expect(text()).not.toContain('尚未保存');
    machines[1].active = false;
    await refresh();
    machines[1].active = true;
    await refresh();
    expect(rpc.mock.calls.map(args => args[0])).toEqual(['A', 'B', 'B']);
    expect(text()).toContain('尚未保存');
});

it('shows a retryable error when list fields are missing instead of synthesizing empty profiles', async () => {
    rpc.mockResolvedValueOnce({ ...ok, state: { ...ok.state, profiles: undefined } });
    await mount();
    expect(text()).toContain('重试连接');
    expect(text()).not.toContain('尚未保存');
});

it('labels bound, unbound, keyless and officially authenticated states in text', async () => {
    const profile = (id: string, name: string, hasApiKey: boolean) => ({
        id, name, preset: 'deepseek-codex' as const, authMode: 'api_key' as const,
        protocol: 'openai-responses' as const, baseUrl: 'https://api.deepseek.com', headerStyle: 'bearer' as const,
        defaultModel: 'deepseek-flash', models: ['deepseek-flash'], hasApiKey, apiKeyHint: 'sk-…abcd', updatedAt: 'now',
    });
    rpc.mockResolvedValueOnce({
        ...ok,
        state: {
            version: 1,
            profiles: [profile('deepseek-codex', 'DeepSeek Codex', true), profile('spare', 'Spare', true), profile('nokey', 'No key', false)],
            bindings: { codex: 'deepseek-codex', claude: null },
            updatedAt: 'now',
        },
        executors: {
            codex: { installed: true, authenticated: true, authSource: 'provider:deepseek-codex' },
            claude: { installed: true, authenticated: true, authSource: 'claude-home' },
        },
    });
    await mount();
    expect(text()).toContain('已绑定 Codex');
    expect(text()).toContain('待绑定');
    expect(text()).toContain('已保存但尚未绑定');
    expect(text()).toContain('缺 Key');
    expect(text()).toContain('已认证 · 官方账号');
    expect(text()).toContain('无需自带 Key');
});

it('keeps saved model priority, header style and secrets when editing, clears a draft on machine change', async () => {
    const profile = { id: 'custom-gw', name: 'LiteLLM', preset: 'custom', protocol: 'anthropic-messages',
        baseUrl: 'https://gateway.example.com', authMode: 'api_key', headerStyle: 'x-api-key', hasApiKey: true,
        defaultModel: 'preferred', models: ['backup', 'preferred'], disableServerWebSearch: true, updatedAt: 'now' };
    const loaded = { ...ok, state: { ...ok.state, profiles: [profile], bindings: { codex: null, claude: profile.id } } };
    rpc.mockResolvedValueOnce(loaded).mockResolvedValueOnce({ ...loaded, profile }).mockResolvedValueOnce(ok);
    await mount();
    const field = (id: string) => view.root.findByProps({ testID: 'provider-' + id }).props;
    await act(async () => field('edit-custom-gw').onPress());
    expect(field('models-input').value).toBe('preferred, backup');
    expect(field('apikey-input').value).toBe('');
    expect(view.root.findByProps({ title: '认证头' }).props.value).toBe('x-api-key');
    await act(async () => field('save-btn').onPress());
    expect(rpc.mock.calls[1][2]).toMatchObject({ action: 'save', payload: {
        id: 'custom-gw', defaultModel: 'preferred', models: ['preferred', 'backup'], bindToHarness: 'claude',
        apiKey: undefined, headerStyle: 'x-api-key', disableServerWebSearch: true,
    } });
    await act(async () => field('apikey-input').onChangeText('fixture-draft'));
    await act(async () => view.root.findByProps({ title: '选择执行机' }).props.onSelect('machine:B'));
    expect(field('apikey-input').value).toBe('');
    expect(view.root.findAllByProps({ title: '认证头' })).toHaveLength(0);
    expect(view.root.findAllByProps({ title: '协议' })).toHaveLength(0);
});

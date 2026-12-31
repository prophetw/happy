import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DotDispatchOverride } from '@slopus/happy-wire';
import type { DotDispatchConfig } from '@/sync/dotsWorkspaceRead';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    directoryAccess: vi.fn(),
    machines: [
        { id: 'machine-a', metadata: { displayName: '4090Wsl2', homeDir: '/home/dev' } },
        { id: 'machine-b', metadata: { displayName: 'MiniNeo', homeDir: '/Users/dev' } },
        { id: 'machine-c', metadata: { displayName: 'NodeC' } },
    ] as any[],
}));

vi.mock('@/text', async () => {
    const { workspacesZh } = await import('@/text/workspaces');
    return { t: (key: string) => workspacesZh[key.split('.')[1] as keyof typeof workspacesZh] };
});

vi.mock('@expo/vector-icons', () => ({
    Ionicons: (props: object) => React.createElement('Ionicons', props),
}));

vi.mock('react-native', () => {
    const host = (name: string) => (props: any) => React.createElement(name, props, props.children);
    return {
        ActivityIndicator: host('ActivityIndicator'),
        Modal: ({ visible, children }: any) => (visible ? React.createElement('Modal', {}, children) : null),
        Platform: { OS: 'web', select: (map: Record<string, unknown>) => map.web ?? map.default },
        Pressable: host('Pressable'),
        ScrollView: host('ScrollView'),
        StyleSheet: { create: <T extends Record<string, unknown>>(s: T) => s },
        Switch: ({ value, onValueChange, ...rest }: any) => React.createElement('Switch', { value, onValueChange, ...rest }),
        Text: host('Text'),
        TextInput: host('TextInput'),
        View: host('View'),
    };
});

vi.mock('react-native-unistyles', () => ({
    useUnistyles: () => ({
        theme: {
            dark: false,
            colors: {
                text: '#111',
                textSecondary: '#666',
                textLink: '#2563eb',
                textDestructive: '#dc2626',
                surface: '#fff',
                surfaceHigh: '#f3f4f6',
                surfaceSelected: '#e0e7ff',
                divider: '#d1d5db',
                box: {
                    warning: { border: '#f59e0b' },
                    error: { border: '#dc2626' },
                },
                permission: {
                    acceptEdits: '#10b981',
                },
            },
        },
    }),
}));

vi.mock('expo-crypto', () => {
    let seq = 0;
    return { randomUUID: () => `11111111-1111-4111-8111-${String(++seq).padStart(12, '0')}` };
});

vi.mock('@/sync/storage', () => ({
    useAllMachines: () => mocks.machines,
    useMachine: (id: string) => mocks.machines.find(m => m.id === id) ?? null,
}));

vi.mock('@/sync/dotHostRead', () => ({
    directoryAccess: (...args: unknown[]) => mocks.directoryAccess(...args),
    dotHostReadError: (err: unknown) => (err instanceof Error ? err.message : 'host_read_error'),
}));

vi.mock('@/components/DirectoryPicker', () => ({
    DirectoryPicker: ({ onSelectDirectory }: any) => React.createElement(
        'Pressable',
        { accessibilityLabel: '浏览目录', onPress: () => onSelectDirectory('/home/dev/picked') },
        React.createElement('Text', {}, '浏览目录'),
    ),
}));

vi.mock('@/components/PickerSheet', () => ({
    PickerSheet: ({ visible, children, title }: any) => (visible ? React.createElement('PickerSheet', { title }, children) : null),
    PickerSheetOption: ({ label, onPress }: any) => React.createElement('Pressable', { accessibilityLabel: label, onPress }, React.createElement('Text', {}, label)),
}));

vi.mock('./DotDispatchDefaultsFields', () => ({
    DotChoicePicker: ({ title, value, label, choices, onSelect, disabled }: any) => React.createElement(
        'DotChoicePicker',
        { title, value, label, choices, onSelect, disabled },
    ),
}));

import { DotMachinesAndDispatchPanel, type DotMachinesDispatchEditor } from './DotMachinesAndDispatchPanel';
import { DotModelPolicy } from './DotModelPolicy';
import { DotComposerDispatchBar } from './DotComposerDispatchBar';

const allText = (root: any) => root.findAllByType('Text' as any)
    .map((node: any) => {
        const c = node.props.children;
        return Array.isArray(c) ? c.join('') : String(c ?? '');
    })
    .join('\n');

function sampleConfig(overrides?: Partial<DotDispatchConfig>): DotDispatchConfig {
    return {
        schemaVersion: 1,
        workspaceId: '11111111-1111-4111-8111-111111111111',
        requestId: '22222222-2222-4222-8222-222222222222',
        dotId: '33333333-3333-4333-8333-333333333333',
        ok: true,
        editVersion: 'sha256:' + 'a'.repeat(64),
        controllerMachineID: 'machine-a',
        defaultMachineID: null,
        allowedMachines: null,
        hasLegacyDispatchDefaults: false,
        shortcuts: [{ machineID: 'machine-a', projectID: 'dir_1', directory: '/home/dev/ops', alias: '运维目录' }],
        machines: [
            {
                workerID: 'worker-a',
                machineID: 'machine-a',
                name: '4090Wsl2',
                isController: true,
                online: true,
                ownerPaths: true,
                hostReadSupported: true,
                enabled: true,
                isDefault: false,
                taskBlocker: null,
                controlBlocker: null,
                allowedAgents: null,
                defaultDispatch: null,
                shortcuts: [{ machineID: 'machine-a', projectID: 'dir_1', directory: '/home/dev/ops', alias: '运维目录' }],
                access: { revision: 0, roots: null, denied: [] },
                rawCatalog: {
                    defaultAgent: 'codex',
                    agents: [
                        { agent: 'codex', models: ['gpt-5', 'gpt-5-mini'], permissionModes: ['default', 'read-only', 'yolo'], defaultModel: 'gpt-5', defaultPermissionMode: 'default', efforts: ['low', 'high'], defaultEffort: 'high' },
                        { agent: 'claude', models: ['claude-sonnet'], permissionModes: ['default', 'acceptEdits', 'bypassPermissions'], defaultModel: 'claude-sonnet', defaultPermissionMode: 'default', efforts: ['high'], defaultEffort: 'high' },
                    ],
                },
                catalog: {
                    defaultAgent: 'codex',
                    agents: [
                        { agent: 'codex', models: ['gpt-5', 'gpt-5-mini'], permissionModes: ['default', 'read-only', 'yolo'], defaultModel: 'gpt-5', defaultPermissionMode: 'default', efforts: ['low', 'high'], defaultEffort: 'high' },
                        { agent: 'claude', models: ['claude-sonnet'], permissionModes: ['default', 'acceptEdits', 'bypassPermissions'], defaultModel: 'claude-sonnet', defaultPermissionMode: 'default', efforts: ['high'], defaultEffort: 'high' },
                    ],
                },
            },
            {
                workerID: 'worker-b',
                machineID: 'machine-b',
                name: 'MiniNeo',
                isController: false,
                online: true,
                ownerPaths: true,
                hostReadSupported: true,
                enabled: true,
                isDefault: false,
                taskBlocker: 'DOT_EXECUTOR_NOT_ISOLATED',
                controlBlocker: 'DOT_EXECUTOR_NOT_ISOLATED',
                allowedAgents: null,
                defaultDispatch: null,
                shortcuts: [],
                access: { revision: 2, roots: ['/Users/dev/code'], denied: [] },
                catalogUnavailable: 'blocked',
            },
            {
                workerID: 'worker-c',
                machineID: 'machine-c',
                name: 'NodeC',
                isController: false,
                online: false,
                ownerPaths: true,
                hostReadSupported: true,
                enabled: true,
                isDefault: false,
                taskBlocker: 'WORKER_UNAVAILABLE',
                controlBlocker: 'WORKER_UNAVAILABLE',
                allowedAgents: null,
                defaultDispatch: null,
                shortcuts: [],
                catalogUnavailable: 'offline',
            },
        ],
        ...overrides,
    };
}

describe('DotModelPolicy', () => {
    it('checks only active fixed preferences against a known catalog, including locked machines', async () => {
        const config = sampleConfig({ automaticDispatch: true });
        const machine = config.machines[0];
        machine.fixedDispatch = { agent: 'codex', model: 'retired', effort: 'xhigh' };
        const save = vi.fn();
        const editor: DotMachinesDispatchEditor = {
            scope: {}, workspaceSessionId: 'ws', blocked: false, editVersion: config.editVersion,
            loadConfig: vi.fn(), save, resultFor: () => undefined, checkReceipt: vi.fn(),
        };
        let renderer: any;
        const render = async () => {
            const element = React.createElement(DotModelPolicy, { config, editor, onRefresh: vi.fn(), errorText: String });
            await act(async () => { if (renderer) renderer.update(element); else renderer = create(element); });
            return allText(renderer.root);
        };
        expect(await render()).not.toMatch(/失效|retired|xhigh/);
        config.automaticDispatch = false;
        expect(await render()).toContain('固定模型已失效');
        machine.fixedDispatch.model = 'gpt-5';
        expect(await render()).toContain('固定推理强度已失效');
        machine.fixedDispatch.effort = 'low';
        expect(await render()).not.toContain('失效');
        machine.catalog!.fixedAgent = true;
        expect(await render()).toContain('与机器锁定配置冲突');
        machine.online = false;
        expect(await render()).not.toMatch(/失效|锁定配置冲突/);
        expect(save).not.toHaveBeenCalled();
    });
});

describe('DotMachinesAndDispatchPanel', () => {
    beforeEach(() => {
        mocks.directoryAccess.mockReset().mockResolvedValue({});
    });

    it('renders controller badge, online/blocker/offline cards, inline isolation unblock, shortcuts and saves unified update', async () => {
        const config = sampleConfig();
        const save = vi.fn().mockResolvedValue(true);
        const loadConfig = vi.fn().mockResolvedValue(config);
        const editor: DotMachinesDispatchEditor = {
            scope: {},
            workspaceSessionId: 'ws-session',
            blocked: false,
            editVersion: config.editVersion,
            loadConfig,
            save,
            resultFor: () => undefined,
            checkReceipt: vi.fn().mockResolvedValue(undefined),
        };

        let renderer!: ReturnType<typeof create>;
        await act(async () => {
            renderer = create(React.createElement(DotMachinesAndDispatchPanel, { dotId: config.dotId, editor }));
        });

        const text = allText(renderer.root);
        expect(text).toContain('主控机');
        expect(text).toContain('默认使用：Codex · 跟随 Agents');
        expect(text).not.toContain('执行器默认值：gpt-5');
        expect(text).not.toContain('执行器默认值：High');
        expect(text).not.toContain('跟随 Worker');
        expect(text).toContain('在线 · 可接单');
        expect(text).toContain('在线 · 派活受阻（目录隔离拦截）');
        expect(text).toContain('离线 · 不可接单');
        expect(text).toContain('运维目录');
        expect(text).not.toContain('跟随机器授权');
        expect(text).not.toContain('此 Dot 允许的权限');
        expect(text).not.toContain('bypassPermissions');
        expect(renderer.root.findAll((node: any) => String(node.props.testID ?? '').startsWith('dot-mode-'))).toHaveLength(0);

        // Clicking inline unblock on machine-b calls directoryAccess set-access with roots: null.
        const unblockBtn = renderer.root.findByProps({ testID: 'dot-machine-unrestrict-machine-b' });
        await act(async () => { await unblockBtn.props.onPress(); });
        expect(mocks.directoryAccess).toHaveBeenCalledWith('ws-session', {
            action: 'set-access',
            dotId: config.dotId,
            machineID: 'machine-b',
            revision: 2,
            roots: null,
        });

        // Disable machine-c, set default machine-a, narrow agent on machine-a to codex, remove shortcut, then save.
        const toggleC = renderer.root.findByProps({ testID: 'dot-machine-toggle-machine-c' });
        await act(async () => { toggleC.props.onValueChange(false); });
        const defaultA = renderer.root.findByProps({ testID: 'dot-default-machine-machine-a' });
        await act(async () => { defaultA.props.onPress(); });
        const claudeChip = renderer.root.findByProps({ testID: 'dot-machine-agent-machine-a-claude' });
        await act(async () => { claudeChip.props.onPress(); });
        const removeShortcut = renderer.root.findByProps({ testID: 'dot-shortcut-remove-machine-a-/home/dev/ops' });
        await act(async () => { removeShortcut.props.onPress(); });

        const saveBtn = renderer.root.findByProps({ testID: 'dot-machines-save' });
        await act(async () => { await saveBtn.props.onPress(); });

        expect(save).toHaveBeenCalledTimes(1);
        const [, expectedVersion, payload] = save.mock.calls[0];
        expect(expectedVersion).toBe(config.editVersion);
        expect(payload).toEqual({
            allowedMachines: ['machine-a', 'machine-b'],
            defaultMachineID: 'machine-a',
            allowedAgentsChanges: [{ machineID: 'machine-a', agents: ['codex'] }],
            shortcuts: [],
        });

        await act(async () => renderer.unmount());
    });

    it('keeps existing permission restrictions when resetting executor selection and never sends permissionModes', async () => {
        const config = sampleConfig();
        config.machines[0]!.allowedAgents = ['codex'];
        config.machines[0]!.permissionModes = { codex: ['default'] };
        config.machines[0]!.catalog = {
            defaultAgent: 'codex',
            agents: [{
                agent: 'codex', models: ['gpt-5', 'gpt-5-mini'], permissionModes: ['default'],
                defaultModel: 'gpt-5', defaultPermissionMode: 'default', efforts: ['low', 'high'], defaultEffort: 'high',
            }],
        };
        const save = vi.fn().mockResolvedValue(true);
        let renderer!: ReturnType<typeof create>;
        await act(async () => {
            renderer = create(React.createElement(DotMachinesAndDispatchPanel, {
                dotId: config.dotId,
                editor: {
                    scope: {}, workspaceSessionId: 'ws-session', blocked: false, editVersion: config.editVersion,
                    loadConfig: vi.fn().mockResolvedValue(config), save, resultFor: () => undefined, checkReceipt: vi.fn().mockResolvedValue(undefined),
                },
            }));
        });
        const text = allText(renderer.root);
        expect(text).toContain('恢复全部执行器');
        expect(text).not.toContain('恢复全部执行器和权限');
        expect(text).not.toContain('保存或恢复执行器不会清除现有权限限制');
        await act(async () => {
            renderer.root.findByProps({ accessibilityLabel: '恢复 4090Wsl2 · machine-a 全部可用执行器' }).props.onPress();
        });
        await act(async () => { await renderer.root.findByProps({ testID: 'dot-machines-save' }).props.onPress(); });
        expect(save).toHaveBeenCalledWith(expect.any(String), config.editVersion, {
            allowedAgentsChanges: [{ machineID: 'machine-a', agents: null }],
        });
        const payload = save.mock.calls[0][2];
        expect(JSON.stringify(payload)).not.toContain('permissionModes');
        await act(async () => renderer.unmount());
    });

    it('selects, preserves, warns about revoked, and resets a per-machine default permission without crossing executors', async () => {
        const config = sampleConfig();
        config.machines[0]!.defaultDispatch = { agent: 'codex', model: 'gpt-5', effort: 'high' };
        const save = vi.fn().mockResolvedValue(true);
        let renderer!: ReturnType<typeof create>;
        const editor: DotMachinesDispatchEditor = {
            scope: {}, workspaceSessionId: 'ws-session', blocked: false, editVersion: config.editVersion,
            loadConfig: vi.fn().mockResolvedValue(config), save, resultFor: () => undefined, checkReceipt: vi.fn().mockResolvedValue(undefined),
        };
        await act(async () => {
            renderer = create(React.createElement(DotMachinesAndDispatchPanel, { dotId: config.dotId, editor }));
        });
        const picker = () => renderer.root.findAllByProps({ title: '默认权限' })[0]!;
        expect(allText(renderer.root)).not.toContain('默认模型 · 用户指定');
        expect(allText(renderer.root)).not.toContain('默认推理强度 · 用户指定');
        expect(picker().props.label).toBe('使用默认权限');
        expect(picker().props.choices.map((c: any) => c.label)).toEqual([
            '使用默认权限',
            '显式 Default（询问后执行）',
            '只读（禁止写入）',
            'YOLO（无沙箱免询问）',
        ]);
        // Choosing only a permission pins only the executor and permission.
        await act(async () => { picker().props.onSelect('read-only'); });
        await act(async () => {
            renderer.root.findByProps({ testID: 'dot-machines-save' }).props.onPress();
        });
        await act(async () => { await save.mock.results[0]!.value; });
        expect(save).toHaveBeenCalledWith(expect.any(String), config.editVersion, {
            machineDispatchChanges: [{
                machineID: 'machine-a',
                defaults: { agent: 'codex', permissionMode: 'read-only' },
            }],
        });
        // Switching executor drops the old executor's permission and exposes the new executor's catalog.
        const save2 = vi.fn().mockResolvedValue(true);
        let renderer2!: ReturnType<typeof create>;
        await act(async () => {
            renderer2 = create(React.createElement(DotMachinesAndDispatchPanel, {
                dotId: config.dotId,
                editor: { ...editor, loadConfig: vi.fn().mockResolvedValue(config), save: save2 },
            }));
        });
        const agentPicker = () => renderer2.root.findAllByProps({ title: '适用执行器' })[0]!;
        await act(async () => { agentPicker().props.onSelect('claude'); });
        expect(allText(renderer2.root)).toContain('跟随 Agents');
        expect(allText(renderer2.root)).not.toContain('执行器默认值：gpt-5');
        const claudePermission = () => renderer2.root.findAllByProps({ title: '默认权限' })[0]!;
        expect(claudePermission().props.label).toBe('使用默认权限');
        expect(claudePermission().props.choices.map((c: any) => c.label)).toEqual([
            '使用默认权限',
            '显式 Default（不覆盖设置）',
            '自动接受编辑',
            'YOLO（跳过权限询问）',
        ]);
        await act(async () => {
            renderer2.root.findByProps({ testID: 'dot-machines-save' }).props.onPress();
        });
        await act(async () => { await save2.mock.results[0]!.value; });
        expect(save2.mock.calls[0][2]).toEqual({
            machineDispatchChanges: [{ machineID: 'machine-a', defaults: { agent: 'claude' } }],
        });

        // A revoked saved permission is called out and prompts instead of silently falling back.
        const revoked = sampleConfig();
        revoked.machines[0]!.defaultDispatch = { agent: 'codex', permissionMode: 'bypassPermissions' };
        let renderer3!: ReturnType<typeof create>;
        await act(async () => {
            renderer3 = create(React.createElement(DotMachinesAndDispatchPanel, {
                dotId: revoked.dotId,
                editor: { ...editor, loadConfig: vi.fn().mockResolvedValue(revoked) },
            }));
        });
        expect(allText(renderer3.root)).toContain('已保存的默认权限「YOLO（跳过权限询问）」当前不在该执行器的生效授权范围内');
        const revokedPicker = renderer3.root.findAllByProps({ title: '默认权限' })[0]!;
        expect(revokedPicker.props.invalid).toBe(true);
        expect(revokedPicker.props.label).toContain('已失效');
        // Reselecting inherit clears only the permission while keeping explicit agent/model/effort.
        const save3 = vi.fn().mockResolvedValue(true);
        let renderer4!: ReturnType<typeof create>;
        const saved = sampleConfig();
        saved.machines[0]!.defaultDispatch = { agent: 'codex', model: 'gpt-5', effort: 'high', permissionMode: 'read-only' };
        await act(async () => {
            renderer4 = create(React.createElement(DotMachinesAndDispatchPanel, {
                dotId: saved.dotId,
                editor: { ...editor, loadConfig: vi.fn().mockResolvedValue(saved), save: save3 },
            }));
        });
        const savedPicker = renderer4.root.findAllByProps({ title: '默认权限' })[0]!;
        expect(savedPicker.props.label).toBe('只读（禁止写入）');
        await act(async () => { savedPicker.props.onSelect(''); });
        await act(async () => {
            renderer4.root.findByProps({ testID: 'dot-machines-save' }).props.onPress();
        });
        await act(async () => { await save3.mock.results[0]!.value; });
        expect(save3.mock.calls[0][2]).toEqual({
            machineDispatchChanges: [{ machineID: 'machine-a', defaults: { agent: 'codex' } }],
        });
        // Top-level restore clears the whole default back to Worker.
        const save4 = vi.fn().mockResolvedValue(true);
        let renderer5!: ReturnType<typeof create>;
        await act(async () => {
            renderer5 = create(React.createElement(DotMachinesAndDispatchPanel, {
                dotId: saved.dotId,
                editor: { ...editor, loadConfig: vi.fn().mockResolvedValue(saved), save: save4 },
            }));
        });
        await act(async () => {
            renderer5.root.findByProps({ testID: 'dot-machine-reset-default-machine-a' }).props.onPress();
        });
        await act(async () => {
            renderer5.root.findByProps({ testID: 'dot-machines-save' }).props.onPress();
        });
        await act(async () => { await save4.mock.results[0]!.value; });
        expect(save4.mock.calls[0][2]).toEqual({
            machineDispatchChanges: [{ machineID: 'machine-a', defaults: null }],
        });
        await act(async () => {
            renderer.unmount(); renderer2.unmount(); renderer3.unmount(); renderer4.unmount(); renderer5.unmount();
        });
    });
});

describe('DotComposerDispatchBar', () => {
    it('uses the next dispatch for the flash and keeps the previous receipt in the picker', async () => {
        const config = sampleConfig();
        const machine = config.machines[0]!;
        machine.defaultDispatch = { agent: 'codex', model: 'gpt-5', effort: 'high', speed: 'fast' };
        const bar = (override: DotDispatchOverride | null, confirmed?: string) => React.createElement(DotComposerDispatchBar, {
            config, override, onChange: vi.fn(),
            lastSpeedReceipt: { turnId: 'prior', requested: 'fast', sent: 'priority', confirmed },
        });
        let renderer!: ReturnType<typeof create>;
        await act(async () => { renderer = create(bar(null)); });
        const flashes = () => renderer.root.findAllByType('Ionicons');
        const trigger = () => renderer.root.findByProps({ testID: 'dot-composer-dispatch-trigger' });
        expect(flashes()).toHaveLength(1);
        expect(flashes()[0].props).toMatchObject({ name: 'flash', accessibilityLabel: '派活速度已选择 Fast' });
        expect(trigger().props.accessibilityLabel).toContain('已选择 Fast');
        expect(allText(renderer.root)).not.toMatch(/Fast|标准|⚡|上轮/);

        await act(async () => renderer.update(bar({ speed: 'standard' })));
        expect(flashes()).toHaveLength(0);
        expect(trigger().props.accessibilityLabel).not.toContain('Fast');
        expect(allText(renderer.root)).not.toMatch(/Fast|标准|⚡|上轮/);
        expect(allText(renderer.root)).toContain('gpt-5');
        expect(allText(renderer.root)).toContain('/high');
        await act(async () => { trigger().props.onPress(); });
        expect(allText(renderer.root)).toContain('上轮选择 Fast · 已发 priority · 服务端未确认');
        expect(allText(renderer.root)).toContain('4090Wsl2 · machine-a');
        await act(async () => renderer.update(bar({ speed: 'standard' }, 'default')));
        expect(allText(renderer.root)).toContain('上轮选择 Fast · 已发 priority · 服务端确认 default');
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-reset' }).props.onPress(); });
        await act(async () => renderer.update(bar(null)));
        expect(flashes()).toHaveLength(1);
        await act(async () => renderer.update(bar({ effort: 'low' })));
        expect(flashes()).toHaveLength(1);
        expect(allText(renderer.root)).toContain('/low');
        await act(async () => renderer.update(bar({ agent: 'claude' })));
        expect(flashes()).toHaveLength(0);
        expect(allText(renderer.root)).not.toContain('gpt-5');
        await act(async () => renderer.unmount());
    });

    it('allows single-turn selection, disables offline/blocked machines, and clears cleanly', async () => {
        const config = sampleConfig();
        let current: DotDispatchOverride | null = null;
        const onChange = vi.fn((next: DotDispatchOverride | null) => { current = next; });

        let renderer!: ReturnType<typeof create>;
        await act(async () => {
            renderer = create(React.createElement(DotComposerDispatchBar, {
                config,
                override: current,
                onChange,
            }));
        });

        // Open picker modal.
        await act(async () => { renderer.root.findByProps({ testID: 'dot-composer-dispatch-trigger' }).props.onPress(); });

        // Blocked machine-b and offline machine-c must be disabled in single-turn selector!
        expect(renderer.root.findByProps({ testID: 'dot-override-machine-machine-a' }).props.disabled).toBe(false);
        expect(renderer.root.findByProps({ testID: 'dot-override-machine-machine-b' }).props.disabled).toBe(true);
        expect(renderer.root.findByProps({ testID: 'dot-override-machine-machine-c' }).props.disabled).toBe(true);

        // Select machine-a, shortcut /home/dev/ops, agent codex, model gpt-5-mini, effort low, then apply.
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-machine-machine-a' }).props.onPress(); });
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-dir-/home/dev/ops' }).props.onPress(); });
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-agent-codex' }).props.onPress(); });
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-model-gpt-5-mini' }).props.onPress(); });
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-effort-low' }).props.onPress(); });
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-apply' }).props.onPress(); });

        expect(onChange).toHaveBeenLastCalledWith({
            machineID: 'machine-a',
            directory: '/home/dev/ops',
            agent: 'codex',
            model: 'gpt-5-mini',
            effort: 'low',
        });

        // Re-render with active override and clear it.
        await act(async () => {
            renderer.update(React.createElement(DotComposerDispatchBar, {
                config,
                override: current,
                onChange,
            }));
        });
        expect(allText(renderer.root)).toContain('本次：');
        expect(allText(renderer.root)).toContain('gpt-5-mini');

        await act(async () => { renderer.root.findByProps({ testID: 'dot-composer-dispatch-clear' }).props.onPress(); });
        expect(onChange).toHaveBeenLastCalledWith(null);

        await act(async () => renderer.unmount());
    });

    it('displays human-readable AGY labels while persisting stable slug IDs and warns on unavailable saved defaults', async () => {
        const agyConfig = sampleConfig();
        agyConfig.machines[0] = {
            ...agyConfig.machines[0]!,
            defaultDispatch: { agent: 'agy', model: 'Gemini 4 Neon (High)', effort: 'high' },
            rawCatalog: {
                defaultAgent: 'codex',
                agents: [
                    {
                        agent: 'agy',
                        models: ['default', 'gemini-4-neon-high'],
                        efforts: ['high'],
                        defaultModel: 'default',
                        defaultEffort: '',
                        modelOptions: [
                            { model: 'gemini-4-neon-high', label: 'Gemini Neon (High)', aliases: ['Gemini Neon (High)'], efforts: ['high'], defaultEffort: '' },
                        ],
                    },
                ],
            },
        };
        agyConfig.machines[0]!.catalog = agyConfig.machines[0]!.rawCatalog;
        agyConfig.machines[1] = {
            ...agyConfig.machines[1]!,
            enabled: false,
            taskBlocker: 'DOT_MACHINE_NOT_ALLOWED',
            controlBlocker: null,
        };
        agyConfig.allowedMachines = ['machine-a', 'machine-c'];

        const save = vi.fn(async () => true);
        let renderer!: ReturnType<typeof create>;
        await act(async () => {
            renderer = create(React.createElement(DotMachinesAndDispatchPanel, {
                dotId: 'dot-1',
                editor: {
                    scope: {},
                    workspaceSessionId: 'ws-sess',
                    blocked: false,
                    editVersion: agyConfig.editVersion,
                    loadConfig: vi.fn(async () => agyConfig),
                    save,
                    resultFor: () => undefined,
                    checkReceipt: vi.fn(async () => {}),
                },
            }));
        });

        // Legacy saved default "Gemini 4 Neon (High)" renders as current display label "Gemini Neon (High)" without unavailable alert.
        const text = allText(renderer.root);
        expect(text).toContain('跟随 Agents');
        expect(text).not.toContain('当前不在该机可用目录中');
        // Management page still shows disabled machine-b and allows toggling it back on!
        expect(text).toContain('MiniNeo');
        expect(text).toContain('本 Dot 已停用');
        const toggleB = renderer.root.findByProps({ testID: 'dot-machine-toggle-machine-b' });
        expect(toggleB.props.value).toBe(false);
        await act(async () => { toggleB.props.onValueChange(true); });
        const saveBtn = renderer.root.findByProps({ testID: 'dot-machines-save' });
        await act(async () => { await saveBtn.props.onPress(); });
        expect(save).toHaveBeenCalledWith(expect.any(String), agyConfig.editVersion, {
            allowedMachines: ['machine-a', 'machine-b', 'machine-c'],
        });

        // Inactive historical models are only reviewed in the Dot overview.
        agyConfig.machines[0]!.defaultDispatch = { agent: 'agy', model: 'Gemini Unknown (High)', effort: 'high' };
        let rendererBad!: ReturnType<typeof create>;
        await act(async () => {
            rendererBad = create(React.createElement(DotMachinesAndDispatchPanel, {
                dotId: 'dot-1',
                editor: {
                    scope: {},
                    workspaceSessionId: 'ws-sess',
                    blocked: false,
                    editVersion: agyConfig.editVersion,
                    loadConfig: vi.fn(async () => agyConfig),
                    save: vi.fn(async () => true),
                    resultFor: () => undefined,
                    checkReceipt: vi.fn(async () => {}),
                },
            }));
        });
        expect(allText(rendererBad.root)).not.toContain('Gemini Unknown (High)');

        await act(async () => {
            renderer.unmount();
            rendererBad.unmount();
        });
    });

    it('labels inherited Dot vs Worker permission, applies a single-turn override, and warns when the saved default is revoked', async () => {
        const config = sampleConfig();
        config.machines[0]!.defaultDispatch = { agent: 'codex', permissionMode: 'read-only' };
        const onOncePermissionChange = vi.fn();
        let renderer!: ReturnType<typeof create>;
        await act(async () => {
            renderer = create(React.createElement(DotComposerDispatchBar, {
                config,
                override: null,
                onChange: vi.fn(),
                oncePermission: undefined,
                onOncePermissionChange,
            }));
        });
        await act(async () => { renderer.root.findByProps({ testID: 'dot-composer-dispatch-trigger' }).props.onPress(); });
        expect(allText(renderer.root)).toContain('继承本机默认（本 Dot：只读（禁止写入））');
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-permission-inherit' }).props.onPress(); });
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-permission-yolo' }).props.onPress(); });
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-apply' }).props.onPress(); });
        expect(onOncePermissionChange).toHaveBeenLastCalledWith('yolo');
        await act(async () => renderer.unmount());

        const revoked = sampleConfig();
        revoked.machines[0]!.defaultDispatch = { agent: 'codex', permissionMode: 'bypassPermissions' };
        await act(async () => {
            renderer = create(React.createElement(DotComposerDispatchBar, {
                config: revoked,
                override: null,
                onChange: vi.fn(),
                oncePermission: undefined,
                onOncePermissionChange,
            }));
        });
        await act(async () => { renderer.root.findByProps({ testID: 'dot-composer-dispatch-trigger' }).props.onPress(); });
        expect(allText(renderer.root)).toContain('已保存的默认权限当前不可用或已撤销');
        expect(renderer.root.findByProps({ testID: 'dot-override-apply' }).props.disabled).toBe(true);
        await act(async () => { renderer.root.findByProps({ testID: 'dot-override-permission-read-only' }).props.onPress(); });
        expect(renderer.root.findByProps({ testID: 'dot-override-apply' }).props.disabled).toBe(false);
        await act(async () => renderer.unmount());
    });
});

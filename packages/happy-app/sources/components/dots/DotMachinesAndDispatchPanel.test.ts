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
                        { agent: 'codex', models: ['gpt-5', 'gpt-5-mini'], efforts: ['low', 'high'], defaultModel: 'gpt-5', defaultEffort: 'high' },
                        { agent: 'claude', models: ['claude-sonnet'], efforts: ['high'], defaultModel: 'claude-sonnet', defaultEffort: 'high' },
                    ],
                },
                catalog: {
                    defaultAgent: 'codex',
                    agents: [
                        { agent: 'codex', models: ['gpt-5', 'gpt-5-mini'], efforts: ['low', 'high'], defaultModel: 'gpt-5', defaultEffort: 'high' },
                        { agent: 'claude', models: ['claude-sonnet'], efforts: ['high'], defaultModel: 'claude-sonnet', defaultEffort: 'high' },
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
        expect(text).toContain('在线 · 可接单');
        expect(text).toContain('在线 · 派活受阻（目录隔离拦截）');
        expect(text).toContain('离线 · 不可接单');
        expect(text).toContain('运维目录');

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
});

describe('DotComposerDispatchBar', () => {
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
        expect(text).toContain('Gemini Neon (High)');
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

        // Truly unavailable saved model surfaces explicit warning in UI.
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
        expect(allText(rendererBad.root)).toContain('已保存的默认模型「Gemini Unknown (High)」当前不在该机可用目录中');

        await act(async () => {
            renderer.unmount();
            rendererBad.unmount();
        });
    });
});

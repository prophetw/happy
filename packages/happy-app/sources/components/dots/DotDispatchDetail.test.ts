import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { create, act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    readDispatch: vi.fn(),
    readDispatchPage: vi.fn(),
    dispatchMessage: vi.fn(),
    readDotOriginMessage: vi.fn(),
    setStringAsync: vi.fn(async () => true),
}));

vi.mock('react-native', () => ({
    Platform: { OS: 'web', select: (x: any) => x.web ?? x.default },
    View: (p: any) => React.createElement('View', p, p.children),
    Text: (p: any) => React.createElement('Text', p, p.children),
    Pressable: (p: any) => React.createElement('Pressable', p, p.children),
}));
vi.mock('react-native-unistyles', () => ({
    useUnistyles: () => ({
        theme: {
            dark: false,
            colors: {
                text: '#111',
                textSecondary: '#666',
                surface: '#fff',
                surfaceHigh: '#f5f5f5',
                surfaceSelected: '#e5e7eb',
                divider: '#e5e5e5',
            },
        },
    }),
}));
vi.mock('@expo/vector-icons', () => ({
    Ionicons: (p: any) => React.createElement('Ionicons', p),
}));
vi.mock('expo-clipboard', () => ({
    setStringAsync: mocks.setStringAsync,
}));
vi.mock('expo-crypto', () => ({
    randomUUID: () => '00000000-0000-4000-8000-000000000001',
}));
vi.mock('@/sync/dotsWorkspaceRead', () => ({
    readDispatch: mocks.readDispatch,
    readDispatchPage: mocks.readDispatchPage,
}));
vi.mock('@/sync/dispatchMessage', () => ({
    dispatchMessage: mocks.dispatchMessage,
    readDotOriginMessage: mocks.readDotOriginMessage,
}));

import { DotDispatchDetail } from './DotDispatchDetail';
import type { DispatchRound } from '@/sync/dotsWorkspaceRead';
import type { TestloopDotWork } from '@/sync/testloopDots';

const noteRead = '11111111-1111-4111-8111-111111111111';
const noteUnknown = '22222222-2222-4222-8222-222222222222';
const round1Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const round2Id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const textOf = (inst: any): string => {
    const out: string[] = [];
    const walk = (node: any) => {
        if (typeof node === 'string' || typeof node === 'number') out.push(String(node));
        else if (Array.isArray(node)) node.forEach(walk);
        else if (node && typeof node === 'object' && node.children) node.children.forEach(walk);
    };
    walk(inst);
    return out.join(' ');
};

const flush = async () => {
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

const baseProps = () => ({
    workspace: 'ws_1',
    binding: {
        workspaceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        dotId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        dotSessionId: 'dot_sess_1',
        taskId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    },
    execution: 'exec_sess_1',
    machineLabel: '4090Wsl2 [主控机]',
    directory: '/home/dev/code/testLoop',
    selection: 'fallback selection',
    current: () => true,
    back: vi.fn(),
    onLocateOrigin: vi.fn(async () => ''),
    action: (label: string, press: () => void, disabled?: boolean) =>
        React.createElement('Pressable', { onPress: press, disabled, accessibilityLabel: label }, React.createElement('Text', {}, label)),
    body: { color: '#111' },
    muted: { color: '#666' },
    heading: { color: '#000', fontWeight: '700' as const },
    surface: '#f5f5f5',
});

describe('DotDispatchDetail', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders timeline, attention summary with jump-to-node, model override, note honesty, round switch, and prompt segments', async () => {
        const delegation = `请检查地图 [[随记:global:${noteRead}]] [[随记:global:${noteUnknown}]]`;
        const wiHeader = '\n\n【接单指令（系统附带执行指导）】\n';
        const wiDot = '<happy_worker_instructions source="dot" version="3">\n先核对地图版本\n</happy_worker_instructions>';
        const hostText = delegation + wiHeader + wiDot;
        const workerRule = '\n\n【共享目录协作规则】开工先看 Git 状态。';
        const execText = hostText + workerRule;

        const round1: DispatchRound = {
            id: round1Id,
            kind: 'initial',
            primary: true,
            at: '2026-12-31T10:00:00.000Z',
            state: 'delivered',
            total: hostText.length,
            instructionChars: delegation.length,
            preview: delegation.slice(0, 60),
            preference: false,
            sections: [
                { kind: 'delegation', start: 0, end: delegation.length, chars: delegation.length },
                { kind: 'worker_instructions_header', start: delegation.length, end: delegation.length + wiHeader.length, chars: wiHeader.length },
                { kind: 'worker_instruction_dot', start: delegation.length + wiHeader.length, end: hostText.length, chars: wiDot.length, version: 3 },
            ],
            origin: { source: 'user', epoch: 0, inputSeq: 9, inputId: 'user_msg_9' },
            rounds: [
                { id: round1Id, kind: 'initial', index: 0, at: '2026-12-31T10:00:00.000Z', state: 'delivered' },
                { id: round2Id, kind: 'supplement', index: 1, at: '2026-12-31T10:05:00.000Z', state: 'delivered' },
            ],
            index: 0,
            count: 2,
            next: round2Id,
            notes: [{ id: noteRead, revision: 2 }, { id: noteUnknown }],
            sessionId: 'exec_sess_1',
            position: { seq: 12, messageId: 'm12' },
            turn: 'turn_1',
        };
        const round2: DispatchRound = {
            id: round2Id,
            kind: 'supplement',
            primary: false,
            at: '2026-12-31T10:05:00.000Z',
            state: 'delivered',
            total: '只检查图例'.length,
            preview: '只检查图例',
            preference: false,
            sections: [{ kind: 'delegation', start: 0, end: '只检查图例'.length, chars: '只检查图例'.length }],
            origin: { source: 'panel' },
            rounds: round1.rounds,
            deliveryMode: 'immediate',
            index: 1,
            count: 2,
            previous: round1Id,
            notes: [{ id: noteRead }],
        };

        mocks.readDispatch.mockImplementation(async (_ws, _b, _req, sendId) => sendId === round2Id ? round2 : round1);
        mocks.readDispatchPage.mockResolvedValue(hostText);
        mocks.dispatchMessage.mockResolvedValue({
            text: execText,
            seq: 12,
            reads: new Map([[noteRead, { called: true, success: true, revision: 2 }]]),
        });
        mocks.readDotOriginMessage.mockResolvedValue({ id: 'user_msg_9', seq: 9, text: '用户原话：查一下地图' });

        const task = {
            id: baseProps().binding.taskId,
            title: '地图检查',
            kind: 'delegate',
            status: 'completed',
            needsReview: true,
            projectID: 'projectA',
            goalPhase: null,
            instruction: delegation,
            workerInstructions: { schemaVersion: 1, dot: { text: '先核对地图版本', version: 3 }, inputDigest: 'sha256:' + 'a'.repeat(64) },
            dispatchSource: 'override',
            dispatchSelection: {
                suggestion: { agent: 'codex', model: 'gpt-5-mini', effort: 'low' },
                host: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
                worker: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
                sources: { agent: 'auto', model: 'single', effort: 'single' },
            },
            timing: { admittedAt: 1000, resourceAt: 1500, startedAt: 2000, endedAt: 5000, deliveredAt: 5500 },
            execution: { mode: 'legacy', directory: '/home/dev/code/testLoop', projectID: 'projectA' },
            runId: null,
            reason: null,
            nextWakeAt: null,
            finishedAt: '2026-12-31T10:01:00.000Z',
            executionSessionId: 'exec_sess_1',
            executionOutcome: 'completed',
            businessVerification: 'unverified',
            steps: [],
            result: '核对完毕',
            resultTruncated: false,
        } as unknown as TestloopDotWork;

        let tree!: ReturnType<typeof create>;
        await act(async () => {
            tree = create(React.createElement(DotDispatchDetail, { ...baseProps(), task }));
        });
        await flush();

        const rootText = textOf(tree.root);
        expect(rootText).toContain('值得关注');
        expect(rootText).toContain('模型由「本轮单次覆盖」覆盖建议');
        expect(rootText).toContain('revision 2');
        expect(rootText).toContain('是否读取无法确认');
        expect(rootText).not.toContain('未读取');

        // Clicking attention item expands model node
        const modelAlert = tree.root.findByProps({ testID: 'dispatch-attention-model-override' });
        await act(async () => { modelAlert.props.onPress(); });
        expect(textOf(tree.root.findByProps({ testID: 'dispatch-node-model' }))).toContain('本轮单次覆盖 · 覆盖建议');

        // Switch to Final Prompt View
        const promptTab = tree.root.findByProps({ testID: 'dispatch-tab-prompt' });
        await act(async () => { promptTab.props.onPress(); });
        await flush();
        const promptViewText = textOf(tree.root.findByProps({ testID: 'dispatch-prompt-view' }));
        expect(promptViewText).toContain('仅为可观测输入');
        expect(promptViewText).toContain('Dot 实际交办');
        expect(promptViewText).toContain('本 Dot 接单指令 v3');
        expect(promptViewText).toContain('共享目录协作规则');

        // Switch to round 2 (supplement) via round tab and confirm isolation
        const round2Tab = tree.root.findByProps({ testID: 'dispatch-round-tab-1' });
        await act(async () => { round2Tab.props.onPress(); });
        await flush();
        const timelineTab = tree.root.findByProps({ testID: 'dispatch-tab-timeline' });
        await act(async () => { timelineTab.props.onPress(); });
        await flush();
        const r2Text = textOf(tree.root);
        expect(r2Text).toContain('补充 · 2');
        expect(r2Text).toContain('无法定位本轮会话消息');
        expect(r2Text).not.toContain('revision 2');
    });

    it('renders honest empty state for legacy task without inferring current config', async () => {
        mocks.readDispatch.mockResolvedValue(null);
        let tree!: ReturnType<typeof create>;
        await act(async () => {
            tree = create(React.createElement(DotDispatchDetail, baseProps()));
        });
        await flush();
        const text = textOf(tree.root);
        expect(text).toContain('未记录派发正文，轮次和接收情况未知。');
        expect(text).toContain('不按当前配置推算');
    });
});

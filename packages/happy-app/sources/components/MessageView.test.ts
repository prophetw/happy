vi.mock('./dots/DotOutputImages', () => ({ DotOutputImages: () => null }));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView', SafeAreaProvider: 'SafeAreaProvider' }));
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Clipboard from 'expo-clipboard';
import type { AgentTextMessage, Message, ToolCallMessage, UserTextMessage } from '@/sync/typesMessage';

vi.hoisted(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
vi.mock('react-native', async () => {
    const ReactModule = await import('react');
    const host = (name: string) => (props: any) => ReactModule.createElement(name, props, props.children);
    return {
        Modal: host('Modal'), TextInput: host('TextInput'), View: host('View'), Text: host('Text'), Pressable: host('Pressable'),
        Platform: { OS: 'ios', select: (values: any) => values.ios ?? values.default },
    };
});
vi.mock('react-native-unistyles', () => {
    const errorBox = { background: '#FFF0F0', border: '#FF3B30', text: '#FF3B30' };
    return {
        useUnistyles: () => ({ theme: { dark: false, colors: { text: '#000', textSecondary: 'secondary', box: { error: errorBox } } } }),
        StyleSheet: { create: (factory: (theme: any) => unknown) => factory({ colors: { input: {}, textSecondary: 'secondary', box: { error: errorBox } } }) },
    };
});
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('@/sync/sync', () => ({ sync: { sendMessage: vi.fn(async () => true) } }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
const storageState = vi.hoisted(() => ({ sessions: {} as Record<string, any> }));
vi.mock('@/sync/storage', () => {
    const storage = ((selector: (state: any) => unknown) => selector(storageState)) as any;
    storage.getState = () => storageState;
    return { useSetting: () => 'default', storage };
});
vi.mock('@/utils/userMessageBubbleColor', () => ({ resolveUserMessageBubbleColor: () => ({}) }));
vi.mock('@/utils/messageTimestamp', () => ({
    formatMessageTimestamp: vi.fn(() => 'message.timestamp'),
    formatTurnDuration: vi.fn(() => 'message.duration'),
}));
vi.mock('./layout', () => ({ layout: { maxWidth: 800 } }));
vi.mock('./markdown/MarkdownView', () => ({ MarkdownView: 'MarkdownView' }));
vi.mock('./tools/ToolView', () => ({ ToolView: 'ToolView' }));
vi.mock('./LongPressCopyable', async () => {
    const ReactModule = await import('react');
    return { LongPressCopyable: (props: any) => ReactModule.createElement('LongPressCopyable', props, props.children) };
});

const verify = vi.hoisted(() => vi.fn());
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { sessionRPC: verify } }));
import { DotClipContext } from './dots/DotClipBody';
import { MessageView } from './MessageView';
import { ToolCallRendererContext } from './tools/ToolCallRendererContext';
import { sync } from '@/sync/sync';
import { formatMessageTimestamp } from '@/utils/messageTimestamp';

const renderers: ReturnType<typeof create>[] = [];
const base: UserTextMessage = {
    kind: 'user-text', id: 'message', localId: 'local', createdAt: Date.now(), text: 'hello',
};

function render(message: Message, renderer?: ReturnType<typeof create>, extraProps?: Record<string, unknown>) {
    const element = React.createElement(MessageView, { message, sessionId: 'session', metadata: null, ...extraProps });
    if (renderer) {
        act(() => renderer.update(element));
        return renderer;
    }
    let next!: ReturnType<typeof create>;
    act(() => { next = create(element); });
    renderers.push(next);
    return next;
}

function labels(renderer: ReturnType<typeof create>) {
    // The send timestamp is a permanent fixture of the frame; these assertions
    // are about status/author labels, so it is filtered out.
    return renderer.root.findAllByType('Text')
        .map((node: any) => node.props.children)
        .filter((children: any) => children !== 'message.timestamp');
}

afterEach(() => {
    storageState.sessions = {};
    act(() => renderers.splice(0).forEach((renderer) => renderer.unmount()));
    vi.useRealTimers();
    vi.mocked(sync.sendMessage).mockReset();
    vi.mocked(sync.sendMessage).mockResolvedValue(true);
});

it('hands off one iOS selection after dismissal and never sends it', () => {
    const handle = vi.fn();
    let renderer!: ReturnType<typeof create>;
    const message = { ...base, text: '前文\n摘录🙂\n第二行\n后文', serverId: 'persisted' };
    act(() => {
        renderer = create(React.createElement(DotClipContext.Provider, { value: { act: handle } },
            React.createElement(MessageView, { sessionId: 'session', message, metadata: null })));
    });
    renderers.push(renderer);
    act(() => renderer.root.findByType('LongPressCopyable').props.onSelect());
    const input = renderer.root.findByType('TextInput');
    act(() => input.props.onSelectionChange({ nativeEvent: { selection: { start: 3, end: message.text.lastIndexOf('\n') } } }));
    const save = renderer.root.findAllByType('Pressable').find((p: any) => p.findAllByType('Text')
        .some((label: any) => label.props.children === '加入待继续'));
    act(() => { save.props.onPress(); save.props.onPress(); });
    expect(handle).not.toHaveBeenCalled();
    act(() => renderer.root.findByType('Modal').props.onDismiss());
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith('加入待继续', expect.objectContaining({ kind: 'user', id: 'persisted' }), '摘录🙂\n第二行');
    expect(sync.sendMessage).not.toHaveBeenCalled();
});

it.each(['user-text', 'agent-text'] as const)('retains the ordinary iOS %s selection without a hosted server ID', kind => {
    const selected = '正文\n\n    WAN\n     |\n  +--+--+';
    const message = { ...base, kind, text: '前文\n' + selected + '\n后文' };
    const handle = vi.fn();
    let renderer!: ReturnType<typeof create>;
    act(() => {
        renderer = create(React.createElement(DotClipContext.Provider, { value: { act: handle, ordinary: true } },
            React.createElement(MessageView, { sessionId: 'session', message, metadata: null })));
    });
    renderers.push(renderer);
    act(() => renderer.root.findByType('LongPressCopyable').props.onSelect());
    const input = renderer.root.findByType('TextInput');
    act(() => input.props.onSelectionChange({ nativeEvent: { selection: { start: 3, end: 3 + selected.length } } }));
    const modal = renderer.root.findByType('Modal');
    const actions = modal.findAllByType('Pressable');
    expect(actions.map((p: any) => p.findByType('Text').props.children)).toEqual(['关闭', '复制', '存随记', '存记忆']);
    act(() => actions[3].props.onPress());
    expect(handle).not.toHaveBeenCalled();
    act(() => modal.props.onDismiss());
    expect(handle).toHaveBeenCalledWith('存记忆', expect.objectContaining({ sessionId: 'session' }), selected);
    expect(sync.sendMessage).not.toHaveBeenCalled();
});

describe('user message frame', () => {
    it.each([undefined, false])('does not flash status or dim an idle/new-chat send (%s)', (queuedWhileBusy) => {
        const message = { ...base, pending: true, meta: { queuedWhileBusy } };
        const renderer = render(message);
        const body = renderer.root.findByType('LongPressCopyable').parent.parent;
        expect(labels(renderer)).toEqual(['']);
        expect(body.props.style).not.toContainEqual({ opacity: 0.45 });

        render({ ...message, pending: false }, renderer);
        expect(labels(renderer)).toEqual(['']);
        expect(renderer.root.findByType('LongPressCopyable').parent.parent).toBe(body);
    });

    it.each([undefined, false])('shows Sending after the grace period when an idle/new-chat send is still unacknowledged (%s)', (queuedWhileBusy) => {
        vi.useFakeTimers();
        const message = { ...base, createdAt: Date.now(), pending: true, meta: { queuedWhileBusy } };
        const renderer = render(message);
        const body = renderer.root.findByType('LongPressCopyable').parent.parent;
        expect(labels(renderer)).toEqual(['']);

        act(() => vi.advanceTimersByTime(1_999));
        expect(labels(renderer)).toEqual(['']);
        act(() => vi.advanceTimersByTime(1));
        expect(labels(renderer)).toContain('message.sending');
        expect(renderer.root.findByType('LongPressCopyable').parent.parent).toBe(body);

        render({ ...message, pending: false }, renderer);
        expect(labels(renderer)).toEqual(['']);
    });

    it.each([
        'hello',
        '<command-name>/review</command-name><command-message>review</command-message><command-args>changes</command-args>',
        '<command-name>/goal</command-name><command-message>goal</command-message><command-args>ship it</command-args>',
    ])('shows the busy-send status until acceptance and preserves the bubble (%s)', (text) => {
        const message = { ...base, text, pending: true, meta: { queuedWhileBusy: true } };
        const renderer = render(message);
        const bubble = renderer.root.findByType('LongPressCopyable');
        expect(labels(renderer)).toContain('message.sendsAfterThisTurn');
        expect(labels(renderer)).not.toContain('message.sending');

        render({ ...message, pending: false }, renderer);
        expect(labels(renderer)).not.toContain('message.sendsAfterThisTurn');
        expect(renderer.root.findByType('LongPressCopyable')).toBe(bubble);
    });

    it('puts the other participant’s name above their message', () => {
        const renderer = render({ ...base, author: { id: 'other', name: 'Alex', owner: false } });
        const author = renderer.root.findAllByType('Text')
            .find((node: any) => node.props.children === 'Alex')!;
        expect(author).toBeDefined();
        const container = author.parent.parent;
        expect(container.children[0]).toBe(author.parent);
        expect(container.children[1].findByType('MarkdownView').props.markdown).toBe('hello');
    });

    it.each([undefined, { id: 'owner', name: 'You', owner: true }])('does not label the reader’s own messages (%j)', (author) => {
        expect(labels(render({ ...base, author }))).toEqual(['']);
    });

    it('still shows send failures for an idle send', () => {
        expect(labels(render({ ...base, sendError: 'Unavailable', meta: { queuedWhileBusy: false } })))
            .toContain('message.sendFailed');
    });

    it('shows the send timestamp below the user bubble', () => {
        const renderer = render(base);
        const all = renderer.root.findAllByType('Text').map((node: any) => node.props.children);
        expect(all).toContain('message.timestamp');
    });

    it('renders hosted retry status as a prominent red alert badge on native and web platforms', () => {
        vi.useFakeTimers();
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        storageState.sessions.session = {
            active: true,
            agentState: {
                hostedInputStatus: {
                    started: ['srv-1'],
                    queued: ['srv-2'],
                    busy: true,
                    retrying: true,
                    rateLimited: true,
                    retry: { reason: 'rate_limit', attempt: 1, maxAttempts: 5, delayMs: 25_000, retryAt: now + 25_000 },
                },
            },
        };

        const startedRenderer = render({ ...base, id: 'm1', serverId: 'srv-1', pending: false });
        const startedStatus = startedRenderer.root.findByProps({ testID: 'hosted-input-status' });
        expect(startedStatus.props.accessibilityRole).toBe('alert');
        expect(startedStatus.props.numberOfLines).toBe(2);
        expect(startedStatus.props.children).toContain('message.hostedRetryingRateLimit');
        expect(startedStatus.props.children).toContain('message.hostedRetryAttempt');
        expect(startedStatus.props.children).toContain('message.hostedRetryIn');
        expect(startedStatus.props.style).toContainEqual(expect.objectContaining({ color: '#FF3B30', fontSize: 13 }));
        expect(startedStatus.parent.props.style).toMatchObject({ backgroundColor: '#FFF0F0', borderColor: '#FF3B30', borderWidth: 1 });

        const queuedRenderer = render({ ...base, id: 'm2', serverId: 'srv-2', pending: false });
        const queuedStatus = queuedRenderer.root.findByProps({ testID: 'hosted-input-status' });
        expect(queuedStatus.props.accessibilityRole).toBe('alert');
        expect(queuedStatus.props.children).toContain('message.hostedWaitingForTurn · message.hostedRetryingRateLimit');
        expect(queuedStatus.parent.props.style).toMatchObject({ backgroundColor: '#FFF0F0', borderColor: '#FF3B30', borderWidth: 1 });
    });

    it('renders non-retry hosted status without red alert styling', () => {
        storageState.sessions.session = {
            active: true,
            agentState: {
                hostedInputStatus: {
                    started: ['srv-1'],
                    queued: ['srv-2'],
                    busy: true,
                    retrying: false,
                    rateLimited: false,
                    retry: null,
                },
            },
        };
        const renderer = render({ ...base, id: 'm2', serverId: 'srv-2', pending: false });
        const status = renderer.root.findByProps({ testID: 'hosted-input-status' });
        expect(status.props.accessibilityRole).toBeUndefined();
        expect(status.props.numberOfLines).toBe(1);
        expect(status.props.children).toBe('message.hostedWaitingForTurn');
        expect(status.parent.props.style).toBeUndefined();
    });
});

describe('agent text block', () => {
    const agentBase: AgentTextMessage = {
        kind: 'agent-text', id: 'reply', localId: null, createdAt: Date.now(), text: 'done',
    };

    it('shows turn duration and completion time on the final reply', () => {
        const renderer = render(agentBase, undefined, { durationMs: 4800 });
        const all = renderer.root.findAllByType('Text').map((node: any) => node.props.children);
        expect(all).toContain('message.duration · message.timestamp');
    });

    it('shows only the completion time when no duration is attached', () => {
        const renderer = render(agentBase);
        const all = renderer.root.findAllByType('Text').map((node: any) => node.props.children);
        expect(all).toContain('message.timestamp');
        expect(all.join('')).not.toContain('message.duration');
    });

    it('places this turn’s output speed next to duration and copy in the reply footer', () => {
        const renderer = render({ ...agentBase, tokensPerSecond: 50 }, undefined, { durationMs: 4800 });
        const speed = renderer.root.findAllByType('Text')
            .find((node: any) => node.props.children === 'agentInput.context.outputSpeed')!;
        expect(speed).toBeDefined();
        const footer = renderer.root.findByProps({ accessibilityLabel: 'agentInput.context.outputSpeed' }).parent.parent;
        expect(footer.findAllByType('Text').map((node: any) => node.props.children))
            .toContain('message.duration · message.timestamp');
        expect(footer.findByProps({ accessibilityLabel: 'common.copy' })).toBeDefined();
    });

    it('shows generation and first-token wait in the final reply footer', () => {
        const renderer = render({ ...agentBase, generationMetrics: { tokensPerSecond: 50, timeToFirstTokenMs: 8000 } });
        expect(renderer.root.findByProps({ accessibilityLabel: 'agentInput.context.generationSpeed · agentInput.context.firstTokenWait' })).toBeDefined();
    });

    it('omits speed for historical replies without a usage sample', () => {
        expect(labels(render(agentBase))).not.toContain('agentInput.context.outputSpeed');
    });

    it('timestamps the reply with the turn completion time, not the text block time', () => {
        const timestampSpy = vi.mocked(formatMessageTimestamp);
        timestampSpy.mockClear();
        const renderer = render(agentBase, undefined, { durationMs: 4800, turnCompletedAt: 4242 });
        const all = renderer.root.findAllByType('Text').map((node: any) => node.props.children);
        expect(all).toContain('message.duration · message.timestamp');
        expect(timestampSpy).toHaveBeenCalledWith(4242);
    });

    it('renders nothing for thinking messages', () => {
        const renderer = render({ ...agentBase, isThinking: true });
        expect(renderer.root.findAllByType('Text')).toEqual([]);
    });
});

describe('verified tool preview', () => {
    const command = '确认工具 173622e9-cfe9-4e54-a6aa-45733ac1b91b';
    const message: AgentTextMessage = { kind: 'agent-text', id: 'preview', seq: 8, localId: null, createdAt: 1,
        meta: { sentFrom: 'testloop-assistant' },
        text: `工具操作需要确认：Notes.write\n参数：{}\n\n<options>\n<option>${command}</option>\n</options>` };
    const props = { previewState: 'check', metadata: { testloopDots: { kind: 'dot', workspaceSessionId: 'workspace', dotId: 'dot' } } };
    const show = async (row = message) => {
        const renderer = render(row, undefined, props);
        await act(async () => {});
        return renderer;
    };
    const button = (renderer: ReturnType<typeof render>) => renderer.root.findAllByType('Pressable')
        .find((n: any) => n.props.accessibilityLabel === '确认这次操作');
    beforeEach(() => {
        verify.mockReset().mockResolvedValue({ status: 'ready', remainingMs: 5000 });
        vi.mocked(sync.sendMessage).mockReset().mockResolvedValue(true);
    });
    it('checks the exact sequence and sends once even on a fast double tap', async () => {
        const renderer = await show();
        expect(verify).toHaveBeenCalledWith('workspace', 'testloop-mcp-connections', expect.objectContaining({ seq: 8, text: message.text }));
        const press = button(renderer)!.props.onPress;
        await act(async () => { await Promise.all([press(), press()]); });
        expect(sync.sendMessage).toHaveBeenCalledTimes(1);
        expect(sync.sendMessage).toHaveBeenCalledWith('session', command, expect.objectContaining({ source: 'option' }));
        expect(button(renderer)).toBeUndefined();
        expect(JSON.stringify(renderer.toJSON())).not.toContain(command);
    });
    it.each(['false', 'rejected', 'accepted'])('retries only a definite failure (%s)', async outcome => {
        const renderer = await show();
        vi.mocked(sync.sendMessage).mockImplementationOnce(async (_id, _text, options) => {
            if (outcome === 'false') return false;
            if (outcome === 'accepted') options?.onAccepted?.();
            throw Error('fixture');
        });
        await act(async () => button(renderer)!.props.onPress());
        if (outcome === 'accepted') expect(button(renderer)).toBeUndefined();
        else {
            await act(async () => button(renderer)!.props.onPress());
            expect(sync.sendMessage).toHaveBeenCalledTimes(2);
        }
    });
    it('expires by the host interval independent of the handset clock', async () => {
        vi.useFakeTimers();
        try {
            const renderer = await show();
            expect(button(renderer)).toBeDefined();
            act(() => vi.advanceTimersByTime(5000));
            expect(button(renderer)).toBeUndefined();
        } finally { vi.useRealTimers(); }
    });
    it('never promotes a copied message and checks again at click', async () => {
        expect(button(await show({ ...message, meta: undefined }))).toBeUndefined();
        expect(verify).not.toHaveBeenCalled();
        const renderer = await show();
        verify.mockResolvedValueOnce({ status: 'replaced' });
        await act(async () => button(renderer)!.props.onPress());
        expect(sync.sendMessage).not.toHaveBeenCalled();
        expect(button(renderer)).toBeUndefined();
    });
    it('ignores a late verification after switching sessions', async () => {
        const renderer = await show();
        let release!: (value: unknown) => void;
        verify.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
        act(() => { void button(renderer)!.props.onPress(); });
        render(message, renderer, { ...props, sessionId: 'other' });
        await act(async () => release({ status: 'ready', remainingMs: 1000 }));
        expect(sync.sendMessage).not.toHaveBeenCalled();
    });
});

describe('tool call renderer context', () => {
    const toolMessage: ToolCallMessage = {
        kind: 'tool-call', id: 'tool-1', localId: null, createdAt: Date.now(),
        tool: {
            name: 'McpTool', state: 'completed', input: { server: 'dot_memory', tool: 'dot_memory_recall', arguments: {} },
            createdAt: Date.now(), startedAt: Date.now(), completedAt: Date.now(), description: null,
        },
        children: [],
    };

    function renderWith(renderer: ((context: any) => React.ReactNode) | null) {
        const message = React.createElement(MessageView, { message: toolMessage, sessionId: 'session', metadata: null });
        return renderer ? React.createElement(ToolCallRendererContext.Provider, { value: renderer }, message) : message;
    }

    it('lets a provider replace a selected tool row', () => {
        const custom = React.createElement('MemoryHint');
        let renderer!: ReturnType<typeof create>;
        act(() => { renderer = create(renderWith(() => custom)); }); renderers.push(renderer);
        expect(renderer.root.findAllByType('MemoryHint')).toHaveLength(1);
        expect(renderer.root.findAllByType('ToolView')).toHaveLength(0);
    });

    it('falls back to ToolView when the renderer returns undefined and without a provider', () => {
        let renderer!: ReturnType<typeof create>;
        act(() => { renderer = create(renderWith(() => undefined)); }); renderers.push(renderer);
        expect(renderer.root.findAllByType('ToolView')).toHaveLength(1);
        act(() => { renderer.update(renderWith(null)); });
        expect(renderer.root.findAllByType('ToolView')).toHaveLength(1);
        expect(renderer.root.findAllByType('MemoryHint')).toHaveLength(0);
    });
});

describe('agent message copy button', () => {
    const agent: AgentTextMessage = { kind: 'agent-text', id: 'agent', localId: null, createdAt: Date.now(), text: 'first part' };

    it('shows on every agent text row and copies that row’s own text', async () => {
        const renderer = render(agent);
        const button = renderer.root.findByType('Pressable');
        await act(async () => { await button.props.onPress(); });
        expect(Clipboard.setStringAsync).toHaveBeenCalledWith('first part');
    });

    it('stays mounted as the text streams in', () => {
        const renderer = render(agent);
        const button = renderer.root.findByType('Pressable');
        render({ ...agent, text: 'first part, then more' }, renderer);
        expect(renderer.root.findByType('Pressable')).toBe(button);
    });

    it('does not show on thinking rows', () => {
        expect(render({ ...agent, isThinking: true }).root.findAllByType('Pressable')).toHaveLength(0);
    });
});

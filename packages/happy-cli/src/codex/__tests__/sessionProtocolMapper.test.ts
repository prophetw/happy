import { describe, expect, it, vi } from 'vitest';
import { createId, isCuid } from '@paralleldrive/cuid2';
import {
    mapCodexMcpMessageToSessionEnvelopes,
    mapCodexProcessorMessageToSessionEnvelopes,
    mapCodexThreadToSessionEnvelopes,
} from '../utils/sessionProtocolMapper';

describe('mapCodexMcpMessageToSessionEnvelopes', () => {
    it.each([
        ['serverOverloaded', 'rateLimited', 'rate_limit', true],
        [{ streamDisconnected: { httpStatusCode: 502 } }, 'networkError', 'network', true],
        ['usageLimitExceeded', 'usageLimitExceeded', 'quota', true],
        [undefined, 'unknown', undefined, undefined],
    ])('normalizes the provider failure type %j in the turn-end event', (codexErrorInfo, errorCode, failureKind, retryable) => {
        const result = mapCodexMcpMessageToSessionEnvelopes({
            type: 'task_complete', status: 'failed',
            error: { message: 'Request failed.', codexErrorInfo },
        }, { currentTurnId: 'turn-1' });
        expect(result.envelopes.at(-1)?.ev).toMatchObject({ t: 'turn-end', status: 'failed', errorCode,
            ...(failureKind ? { failureKind, retryable } : {}) });
    });

    it('keeps replies visible across repeated continuations without task_started', () => {
        let state = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, { currentTurnId: null });
        const turns = new Set([state.currentTurnId]);
        for (let i = 0; i < 2; i++) {
            state = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_complete' }, state);
            expect(state.currentTurnId).toBeNull();
            state = mapCodexMcpMessageToSessionEnvelopes({ type: 'agent_message', message: 'Continuing' }, state);
            expect(state.envelopes.map(e => e.ev.t)).toEqual(['turn-start', 'text']);
            expect(state.envelopes.every(e => e.turn === state.currentTurnId)).toBe(true);
            expect(turns.has(state.currentTurnId)).toBe(false);
            turns.add(state.currentTurnId);
            const next = mapCodexMcpMessageToSessionEnvelopes({ type: 'agent_message', message: 'More work' }, state);
            expect(next.envelopes.map(e => e.ev.t)).toEqual(['text']);
            expect(next.currentTurnId).toBe(state.currentTurnId);
            state = next;
        }
        const ended = mapCodexMcpMessageToSessionEnvelopes({ type: 'turn_aborted' }, state);
        expect(ended.envelopes.at(-1)?.turn).toBe(state.currentTurnId);
        expect(ended.currentTurnId).toBeNull();
    });

    it('opens a turn for orphan tool output but not ignored events or usage updates', () => {
        const state = { currentTurnId: null };
        expect(mapCodexMcpMessageToSessionEnvelopes({ type: 'unknown' }, state).envelopes).toEqual([]);
        const usage = mapCodexMcpMessageToSessionEnvelopes({ type: 'token_count', total: { input_tokens: 10, output_tokens: 2 } }, state);
        expect(usage.currentTurnId).toBeNull();
        expect(usage.envelopes).toHaveLength(1);
        expect(usage.envelopes[0].usage).toMatchObject({ input_tokens: 10, output_tokens: 2 });
        expect(usage.envelopes.every(e => !e.turn)).toBe(true);
        const tool = mapCodexMcpMessageToSessionEnvelopes({ type: 'exec_command_begin', call_id: 'orphan-call', command: ['echo', 'ok'] }, state);
        expect(tool.envelopes[0].ev.t).toBe('turn-start');
        expect(tool.envelopes.some(e => e.ev.t === 'tool-call-start')).toBe(true);
        expect(tool.envelopes.every(e => e.turn === tool.currentTurnId)).toBe(true);
    });

    it('starts and ends turns for task lifecycle events', () => {
        const started = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, { currentTurnId: null });

        expect(started.envelopes).toHaveLength(1);
        expect(started.envelopes[0].ev.t).toBe('turn-start');
        expect(started.envelopes[0].turn).toBe(started.currentTurnId);
        expect(started.envelopes[0].turn).not.toBe(started.envelopes[0].id);

        const ended = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_complete' }, { currentTurnId: started.currentTurnId });
        expect(ended.envelopes).toHaveLength(1);
        expect(ended.envelopes[0].ev.t).toBe('turn-end');
        if (ended.envelopes[0].ev.t === 'turn-end') {
            expect(ended.envelopes[0].ev.status).toBe('completed');
        }
        expect(ended.envelopes[0].turn).toBe(started.currentTurnId);
        expect(ended.currentTurnId).toBeNull();
    });

    it('maps abort lifecycle with cancelled turn-end status', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'turn_aborted' },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].ev).toEqual({
            t: 'turn-end',
            status: 'cancelled',
        });
        expect(result.currentTurnId).toBeNull();
    });

    it.each(['interrupted', 'failed', 'completed'])('closes only outstanding main tools before a %s turn ends', status => {
        const map = mapCodexMcpMessageToSessionEnvelopes;
        const start = map({ type: 'task_started', turn_id: 'old' }, { currentTurnId: null });
        const first = map({ type: 'mcp_tool_call_begin', call_id: 'machines' }, start);
        const second = map({ type: 'mcp_tool_call_begin', call_id: 'other' }, first);
        const done = map({ type: 'mcp_tool_call_end', call_id: 'other', result: 'ok' }, second);
        const end = map({ type: status === 'interrupted' ? 'turn_aborted' : 'task_complete', status }, done);
        expect(end.envelopes).toMatchObject([
            { turn: 'old', ev: { t: 'tool-call-end', call: 'machines', isError: true,
                result: status === 'interrupted' ? 'Operation cancelled' : 'Turn ended without a tool result' } },
            { turn: 'old', ev: { t: 'turn-end' } },
        ]);
        const next = map({ type: 'task_started', turn_id: 'next' }, end);
        const late = map({ type: 'mcp_tool_call_end', call_id: 'machines', result: 'late' }, next);
        expect(late.envelopes).toMatchObject([{ turn: 'old', ev: { t: 'tool-call-end', call: 'machines' } }]);
        expect(map({ type: 'task_complete' }, late).envelopes).toMatchObject([{ turn: 'next', ev: { t: 'turn-end' } }]);
    });

    it('maps agent text messages with turn context', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: 'hello' },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].turn).toBe('turn-1');
        expect(result.envelopes[0].ev).toEqual({ t: 'text', text: 'hello' });
    });

    it('drops control-only background task notifications from live agent text', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'agent_message',
                message: `<task-notification>
<task-id>agent-123</task-id>
<status>completed</status>
<result>already rendered in the subagent sidechain</result>
<usage><subagent_tokens>29207</subagent_tokens></usage>
</task-notification>`,
                agent_thread_id: 'provider-child-thread',
            },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toEqual([]);
        expect(result.startedSubagents.size).toBe(0);
    });

    it('maps parent call linkage to subagent field', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: 'subagent hello', parent_call_id: 'parent-call-1' },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(2);
        const subagent = result.envelopes[1].subagent;
        expect(typeof subagent).toBe('string');
        expect(isCuid(subagent!)).toBe(true);
        expect(result.envelopes[0]).toMatchObject({
            subagent,
            ev: { t: 'start' },
        });
        expect(subagent).not.toBe('parent-call-1');
    });

    it('maps Codex collab-agent calls to a session subagent without leaking provider ids', () => {
        const collab = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'collab_agent_begin',
                call_id: 'collab-1',
                tool: 'spawnAgent',
                status: 'inProgress',
                sender_thread_id: 'parent-thread',
                receiver_thread_ids: ['provider-child-thread'],
                prompt: 'Inspect auth flow',
                model: 'gpt-test',
            },
            { currentTurnId: 'turn-1' }
        );

        expect(collab.envelopes).toHaveLength(2);
        const toolCall = collab.envelopes[0];
        expect(toolCall.ev.t).toBe('tool-call-start');
        if (toolCall.ev.t === 'tool-call-start') {
            expect(toolCall.ev.name).toBe('CodexSubagent');
            expect(toolCall.ev.args.sessionSubagent).toEqual(expect.any(String));
            expect(isCuid(String(toolCall.ev.args.sessionSubagent))).toBe(true);
            expect(toolCall.ev.args.sessionSubagent).not.toBe('provider-child-thread');
            expect(toolCall.ev.args).not.toHaveProperty('senderThreadId');
            expect(toolCall.ev.args).not.toHaveProperty('receiverThreadIds');
            expect(toolCall.ev.args.sessionSubagents).toEqual([toolCall.ev.args.sessionSubagent]);
            expect(toolCall.ev.args.agentStates).toEqual([]);
        }

        const sessionSubagent = collab.envelopes[1].subagent;
        expect(sessionSubagent).toBeDefined();
        expect(isCuid(sessionSubagent!)).toBe(true);
        expect(sessionSubagent).toBe(
            toolCall.ev.t === 'tool-call-start' ? toolCall.ev.args.sessionSubagent : undefined
        );
        expect(collab.envelopes[1].ev).toEqual({ t: 'start', title: 'Inspect auth flow' });

        const child = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'agent_message',
                message: 'found auth handler',
                agent_thread_id: 'provider-child-thread',
            },
            {
                currentTurnId: 'turn-1',
                startedSubagents: collab.startedSubagents,
                activeSubagents: collab.activeSubagents,
                providerSubagentToSessionSubagent: collab.providerSubagentToSessionSubagent,
                subagentTitles: collab.subagentTitles,
            }
        );

        expect(child.envelopes).toHaveLength(1);
        expect(child.envelopes[0].subagent).toBe(sessionSubagent);
        expect(child.envelopes[0].ev).toEqual({ t: 'text', text: 'found auth handler' });
    });

    it('keeps Codex provider subagent mapping stable across turns', () => {
        const state = { currentTurnId: null };

        const firstTurn = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, state);
        Object.assign(state, {
            currentTurnId: firstTurn.currentTurnId,
            startedSubagents: firstTurn.startedSubagents,
            activeSubagents: firstTurn.activeSubagents,
            providerSubagentToSessionSubagent: firstTurn.providerSubagentToSessionSubagent,
            subagentTitles: firstTurn.subagentTitles,
            collabReceiverThreadIdsByCall: firstTurn.collabReceiverThreadIdsByCall,
            collabToolByCall: firstTurn.collabToolByCall,
        });

        const firstChild = mapCodexMcpMessageToSessionEnvelopes({
            type: 'agent_message',
            message: 'first child output',
            agent_thread_id: 'provider-child-thread',
        }, state);
        const firstSubagent = firstChild.envelopes.at(-1)?.subagent;
        expect(firstSubagent).toBeDefined();
        expect(isCuid(firstSubagent!)).toBe(true);

        const firstEnd = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_complete' }, {
            ...state,
            startedSubagents: firstChild.startedSubagents,
            activeSubagents: firstChild.activeSubagents,
            providerSubagentToSessionSubagent: firstChild.providerSubagentToSessionSubagent,
            subagentTitles: firstChild.subagentTitles,
            collabReceiverThreadIdsByCall: firstChild.collabReceiverThreadIdsByCall,
            collabToolByCall: firstChild.collabToolByCall,
        });
        const secondTurn = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, {
            currentTurnId: firstEnd.currentTurnId,
            startedSubagents: firstEnd.startedSubagents,
            activeSubagents: firstEnd.activeSubagents,
            providerSubagentToSessionSubagent: firstEnd.providerSubagentToSessionSubagent,
            subagentTitles: firstEnd.subagentTitles,
            collabReceiverThreadIdsByCall: firstEnd.collabReceiverThreadIdsByCall,
            collabToolByCall: firstEnd.collabToolByCall,
        });
        const secondChild = mapCodexMcpMessageToSessionEnvelopes({
            type: 'agent_message',
            message: 'second child output',
            agent_thread_id: 'provider-child-thread',
        }, {
            currentTurnId: secondTurn.currentTurnId,
            startedSubagents: secondTurn.startedSubagents,
            activeSubagents: secondTurn.activeSubagents,
            providerSubagentToSessionSubagent: secondTurn.providerSubagentToSessionSubagent,
            subagentTitles: secondTurn.subagentTitles,
            collabReceiverThreadIdsByCall: secondTurn.collabReceiverThreadIdsByCall,
            collabToolByCall: secondTurn.collabToolByCall,
        });

        expect(secondChild.envelopes.at(-1)?.subagent).toBe(firstSubagent);
    });

    it('uses remembered receiver threads when collab-agent end payload is sparse', () => {
        const spawn = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'collab_agent_begin',
                call_id: 'spawn-1',
                tool: 'spawnAgent',
                status: 'inProgress',
                receiver_thread_ids: ['provider-child-thread'],
                prompt: 'Inspect auth flow',
            },
            { currentTurnId: 'turn-1' }
        );
        const sessionSubagent = spawn.envelopes.find((envelope) => envelope.ev.t === 'start')?.subagent;
        expect(sessionSubagent).toBeDefined();

        const closeBegin = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'collab_agent_begin',
                call_id: 'close-1',
                tool: 'closeAgent',
                status: 'inProgress',
                receiver_thread_ids: ['provider-child-thread'],
            },
            {
                currentTurnId: 'turn-1',
                startedSubagents: spawn.startedSubagents,
                activeSubagents: spawn.activeSubagents,
                providerSubagentToSessionSubagent: spawn.providerSubagentToSessionSubagent,
                subagentTitles: spawn.subagentTitles,
                collabReceiverThreadIdsByCall: spawn.collabReceiverThreadIdsByCall,
                collabToolByCall: spawn.collabToolByCall,
            }
        );

        const closeEnd = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'collab_agent_end',
                call_id: 'close-1',
                status: 'completed',
            },
            {
                currentTurnId: 'turn-1',
                startedSubagents: closeBegin.startedSubagents,
                activeSubagents: closeBegin.activeSubagents,
                providerSubagentToSessionSubagent: closeBegin.providerSubagentToSessionSubagent,
                subagentTitles: closeBegin.subagentTitles,
                collabReceiverThreadIdsByCall: closeBegin.collabReceiverThreadIdsByCall,
                collabToolByCall: closeBegin.collabToolByCall,
            }
        );

        expect(closeEnd.envelopes).toEqual(expect.arrayContaining([
            expect.objectContaining({
                subagent: sessionSubagent,
                ev: { t: 'stop' },
            }),
        ]));
    });

    it('maps subagent-scoped Codex reasoning into the matching sidechain', () => {
        const started = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'subagent_activity',
                kind: 'started',
                agent_thread_id: 'provider-child-thread',
                agent_path: 'Auth explorer',
            },
            { currentTurnId: 'turn-1' }
        );
        const sessionSubagent = started.envelopes.find((envelope) => envelope.ev.t === 'start')?.subagent;

        const reasoning = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'agent_reasoning',
                text: 'checking auth flow',
                agent_thread_id: 'provider-child-thread',
            },
            {
                currentTurnId: 'turn-1',
                startedSubagents: started.startedSubagents,
                activeSubagents: started.activeSubagents,
                providerSubagentToSessionSubagent: started.providerSubagentToSessionSubagent,
                subagentTitles: started.subagentTitles,
                collabReceiverThreadIdsByCall: started.collabReceiverThreadIdsByCall,
                collabToolByCall: started.collabToolByCall,
            }
        );

        expect(reasoning.envelopes).toHaveLength(1);
        expect(reasoning.envelopes[0]).toMatchObject({
            subagent: sessionSubagent,
            ev: { t: 'text', text: 'checking auth flow', thinking: true },
        });
    });

    it('emits sanitized visible status messages from collab-agent states', () => {
        const started = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'collab_agent_begin',
                call_id: 'collab-1',
                tool: 'spawnAgent',
                status: 'inProgress',
                receiver_thread_ids: ['provider-child-thread'],
                prompt: 'Inspect auth flow',
            },
            { currentTurnId: 'turn-1' }
        );
        const sessionSubagent = started.envelopes.find((envelope) => envelope.ev.t === 'start')?.subagent;

        const ended = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'collab_agent_end',
                call_id: 'collab-1',
                tool: 'spawnAgent',
                status: 'completed',
                agents_states: {
                    'provider-child-thread': { status: 'completed', message: 'found auth handler' },
                },
            },
            {
                currentTurnId: 'turn-1',
                startedSubagents: started.startedSubagents,
                activeSubagents: started.activeSubagents,
                providerSubagentToSessionSubagent: started.providerSubagentToSessionSubagent,
                subagentTitles: started.subagentTitles,
                collabReceiverThreadIdsByCall: started.collabReceiverThreadIdsByCall,
                collabToolByCall: started.collabToolByCall,
            }
        );

        const service = ended.envelopes.find((envelope) => envelope.ev.t === 'service');
        expect(service).toMatchObject({
            subagent: sessionSubagent,
            ev: { t: 'service', text: 'Codex subagent completed: found auth handler' },
        });
    });

    it('maps Codex subagent activity markers to lifecycle envelopes', () => {
        const started = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'subagent_activity',
                kind: 'started',
                agent_thread_id: 'provider-child-thread',
                agent_path: 'Auth explorer',
            },
            { currentTurnId: 'turn-1' }
        );

        expect(started.envelopes).toHaveLength(2);
        expect(started.envelopes[0].ev).toEqual({ t: 'start', title: 'Auth explorer' });
        expect(started.envelopes[0].subagent).toBeDefined();
        expect(isCuid(started.envelopes[0].subagent!)).toBe(true);
        expect(started.envelopes[1]).toMatchObject({
            subagent: started.envelopes[0].subagent,
            ev: { t: 'service', text: 'Codex subagent started: Auth explorer' },
        });

        const interrupted = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'subagent_activity',
                kind: 'interrupted',
                agent_thread_id: 'provider-child-thread',
            },
            {
                currentTurnId: 'turn-1',
                startedSubagents: started.startedSubagents,
                activeSubagents: started.activeSubagents,
                providerSubagentToSessionSubagent: started.providerSubagentToSessionSubagent,
                subagentTitles: started.subagentTitles,
            }
        );

        expect(interrupted.envelopes).toHaveLength(2);
        expect(interrupted.envelopes[0]).toMatchObject({
            subagent: started.envelopes[0].subagent,
            ev: { t: 'service', text: 'Codex subagent interrupted' },
        });
        expect(interrupted.envelopes[1].ev).toEqual({ t: 'stop' });
        expect(interrupted.envelopes[1].subagent).toBe(started.envelopes[0].subagent);
    });

    it('emits stop for active subagents before turn-end', () => {
        const subagent = createId();
        const activeSubagents = new Set<string>([subagent]);
        const startedSubagents = new Set<string>([subagent]);
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete' },
            { currentTurnId: 'turn-1', activeSubagents, startedSubagents }
        );

        expect(result.envelopes).toHaveLength(2);
        expect(result.envelopes[0]).toMatchObject({
            subagent,
            ev: { t: 'stop' },
        });
        expect(result.envelopes[1].ev).toEqual({
            t: 'turn-end',
            status: 'completed',
        });
    });

    it('maps exec command begin to tool-call-start', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'exec_command_begin',
                call_id: 'call-1',
                command: 'ls -la',
                cwd: '/tmp',
            },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        const envelope = result.envelopes[0];
        expect(envelope.ev.t).toBe('tool-call-start');
        if (envelope.ev.t === 'tool-call-start') {
            expect(envelope.ev.call).toBe('call-1');
            expect(envelope.ev.name).toBe('CodexBash');
            expect(envelope.ev.title).toContain('Run `ls -la`');
            expect(envelope.ev.args).toEqual({ command: 'ls -la', cwd: '/tmp' });
        }
    });

    it.each([
        [{ output: 'hello\n', exit_code: 0 }, 'hello\n', false],
        [{ output: 'permission denied\n', exit_code: 2 }, 'permission denied\n', true],
        [{ aggregated_output: 'combined\n', stdout: 'duplicate', stderr: 'duplicate', exit_code: 0 }, 'combined\n', false],
        [{ stdout: 'partial\n', stderr: 'failed\n', exit_code: 1 }, 'partial\nfailed\n', true],
        [{ output: '', exit_code: 0 }, '', false],
        [{ output: '', exit_code: 2 }, 'Command exited with code 2', true],
        [{ error: 'execution denied', status: 'declined' }, 'execution denied', true],
        [{ output: 'stopped\n', status: 'failed' }, 'stopped\n', true],
    ] as const)('attaches command output and failure status to its tool call: %j', (fields, output, isError) => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'exec_command_end', call_id: 'call-1', ...fields },
            { currentTurnId: 'turn-1' },
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0]).toMatchObject({
            turn: 'turn-1',
            ev: { t: 'tool-call-end', call: 'call-1', result: output, isError,
                ...('exit_code' in fields ? { exitCode: fields.exit_code } : {}) },
        });
    });

    it('maps live MCP tool call begin and end to one tool call', () => {
        const begin = mapCodexMcpMessageToSessionEnvelopes({
            type: 'mcp_tool_call_begin',
            call_id: 'thread-main:item-1',
            callId: 'thread-main:item-1',
            server: 'happy-control',
            tool: 'status',
            arguments: { task_id: 't-1' },
            status: 'inProgress',
        }, { currentTurnId: 'turn-1' });

        expect(begin.envelopes).toHaveLength(1);
        expect(begin.envelopes[0].ev).toEqual({
            t: 'tool-call-start',
            call: 'thread-main:item-1',
            name: 'McpTool',
            title: 'happy-control.status',
            description: 'happy-control.status',
            args: { server: 'happy-control', tool: 'status', arguments: { task_id: 't-1' } },
        });

        const end = mapCodexMcpMessageToSessionEnvelopes({
            type: 'mcp_tool_call_end',
            call_id: 'thread-main:item-1',
            callId: 'thread-main:item-1',
            server: 'happy-control',
            tool: 'status',
            status: 'completed',
            result: {
                content: [{ type: 'text', text: '{"state":"completed"}' }],
                structuredContent: { state: 'completed', task_id: 't-1' },
            },
        }, begin);

        expect(end.envelopes).toHaveLength(1);
        const endEvent = end.envelopes[0].ev;
        expect(endEvent.t).toBe('tool-call-end');
        if (endEvent.t === 'tool-call-end') {
            expect(endEvent.call).toBe('thread-main:item-1');
            expect(endEvent.isError).toBe(false);
            expect(typeof endEvent.result).toBe('string');
            expect(JSON.parse(endEvent.result!)).toEqual({ state: 'completed', task_id: 't-1' });
            expect(endEvent.result).not.toContain('[object Object]');
        }
    });

    it.each([
        ['camelCase', { content: [{ type: 'text', text: 'text fallback' }], structuredContent: { state: 'completed' } }, { state: 'completed' }],
        ['snake_case', { content: [{ type: 'text', text: 'text fallback' }], structured_content: { state: 'completed' } }, { state: 'completed' }],
        ['Ok wrapper', { Ok: { content: [{ type: 'text', text: 'text fallback' }], structuredContent: { state: 'completed' } } }, { state: 'completed' }],
    ] as const)('prefers structured MCP results from live %s results', (_label, result, structured) => {
        const mapped = mapCodexMcpMessageToSessionEnvelopes({
            type: 'mcp_tool_call_end',
            call_id: 'call-1',
            status: 'completed',
            result,
        }, { currentTurnId: 'turn-1' });

        const endEvent = mapped.envelopes[0].ev;
        expect(endEvent.t).toBe('tool-call-end');
        if (endEvent.t === 'tool-call-end') {
            expect(endEvent.isError).toBe(false);
            expect(JSON.parse(endEvent.result!)).toEqual(structured);
        }
    });

    it('keeps complete MCP content JSON text when structured content is absent', () => {
        const text = '{"task_id":"t_1","state":"completed"}';
        const mapped = mapCodexMcpMessageToSessionEnvelopes({
            type: 'mcp_tool_call_end',
            call_id: 'call-1',
            status: 'completed',
            result: { content: [{ type: 'text', text }] },
        }, { currentTurnId: 'turn-1' });

        const endEvent = mapped.envelopes[0].ev;
        expect(endEvent.t).toBe('tool-call-end');
        if (endEvent.t === 'tool-call-end') {
            expect(endEvent.result).toBe(text);
            expect(JSON.parse(endEvent.result!)).toEqual({ task_id: 't_1', state: 'completed' });
        }
    });

    it.each([
        [{ status: 'failed', error: { message: 'task failed' } }, 'task failed'],
        [{ status: 'declined', error: 'permission denied' }, 'permission denied'],
        [{ status: 'completed', result: { content: [{ type: 'text', text: 'mcp_tool_unavailable' }], isError: true } }, 'mcp_tool_unavailable'],
        [{ status: 'completed', result: { Err: { message: 'wrapped failure' } } }, 'wrapped failure'],
    ] as const)('marks live MCP tool failure results with an error: %j', (fields, expected) => {
        const mapped = mapCodexMcpMessageToSessionEnvelopes({
            type: 'mcp_tool_call_end',
            call_id: 'call-1',
            ...fields,
        }, { currentTurnId: 'turn-1' });

        expect(mapped.envelopes).toHaveLength(1);
        expect(mapped.envelopes[0]).toMatchObject({
            ev: { t: 'tool-call-end', call: 'call-1', result: expected, isError: true },
        });
    });

    it('maps token_count messages to usage-only session envelopes', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'token_count', total_tokens: 10 },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0]).toMatchObject({
            role: 'agent',
            usage: {
                input_tokens: 10,
                output_tokens: 0,
            },
            ev: { t: 'service', text: '' },
        });
        // Usage-only envelopes deliberately carry no turn id: app versions
        // without the usage-only-service filter render turn-bearing agent
        // service envelopes as blank chat rows.
        expect(result.envelopes[0].turn).toBeUndefined();
        expect(result.currentTurnId).toBe('turn-1');
    });

    it('normalizes camelCase token_count usage fields', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'token_count',
                inputTokens: 1200,
                outputTokens: 50,
                cacheCreationInputTokens: 20,
                cacheReadInputTokens: 300,
            },
            { currentTurnId: null }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0]).toMatchObject({
            role: 'agent',
            usage: {
                input_tokens: 1200,
                cache_creation_input_tokens: 20,
                cache_read_input_tokens: 300,
                output_tokens: 50,
            },
            ev: { t: 'service', text: '' },
        });
        expect(result.envelopes[0].turn).toBeUndefined();
    });

    it('uses nested codex last token usage for current context', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'token_count',
                total: {
                    totalTokens: 1157682,
                    inputTokens: 1151131,
                    cachedInputTokens: 1030784,
                    outputTokens: 6551,
                    reasoningOutputTokens: 276,
                },
                last: {
                    totalTokens: 126098,
                    inputTokens: 123958,
                    cachedInputTokens: 113536,
                    outputTokens: 2140,
                    reasoningOutputTokens: 44,
                },
                modelContextWindow: 258400,
            },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0]).toMatchObject({
            role: 'agent',
            usage: {
                input_tokens: 10422,
                cache_read_input_tokens: 113536,
                output_tokens: 2140,
                context_window: 258400,
            },
            ev: { t: 'service', text: '' },
        });
        expect(result.envelopes[0].turn).toBeUndefined();
    });
});

describe('mapCodexProcessorMessageToSessionEnvelopes', () => {
    it.each(['task_complete', 'turn_aborted'])('retains one synthetic turn for processor output until %s', (endType) => {
        const started = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, { currentTurnId: null });
        const ended = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_complete' }, started);
        const reasoning = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'reasoning', message: 'Continuing', id: 'reasoning-1',
        }, ended);
        expect(reasoning.currentTurnId).toEqual(expect.any(String));
        expect(reasoning.currentTurnId).not.toBe(started.currentTurnId);
        expect(reasoning.envelopes.map(envelope => envelope.ev.t)).toEqual(['turn-start', 'text']);

        const diff = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'tool-call', name: 'CodexDiff', callId: 'diff-1',
            input: { unified_diff: '+continued' }, id: 'diff-start',
        }, reasoning);
        const result = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'tool-call-result', callId: 'diff-1', output: { status: 'completed' }, id: 'diff-end',
        }, diff);
        const reply = mapCodexMcpMessageToSessionEnvelopes({ type: 'agent_message', message: 'Done' }, result);
        const completed = mapCodexMcpMessageToSessionEnvelopes({ type: endType }, reply);
        const envelopes = [...reasoning.envelopes, ...diff.envelopes, ...result.envelopes, ...reply.envelopes, ...completed.envelopes];
        expect(envelopes.map(envelope => envelope.ev.t)).toEqual([
            'turn-start', 'text', 'tool-call-start', 'tool-call-end', 'text', 'turn-end',
        ]);
        expect(envelopes.every(envelope => envelope.turn === reasoning.currentTurnId)).toBe(true);
        expect(completed.currentTurnId).toBeNull();
    });

    it('opens a synthetic turn when a diff is the first continuation output', () => {
        const result = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'tool-call', name: 'CodexDiff', callId: 'diff-1',
            input: { unified_diff: '+continued' }, id: 'diff-start',
        }, { currentTurnId: null });
        expect(result.currentTurnId).toEqual(expect.any(String));
        expect(result.envelopes.map(envelope => envelope.ev.t)).toEqual(['turn-start', 'tool-call-start']);
        expect(result.envelopes.every(envelope => envelope.turn === result.currentTurnId)).toBe(true);
    });

    it('maps reasoning tool lifecycle to start/text/end session events', () => {
        const { envelopes: startEvents } = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'tool-call',
            callId: 'reasoning-1',
            name: 'CodexReasoning',
            input: { title: 'Plan changes' },
            id: 'legacy-id-1',
        }, { currentTurnId: 'turn-1' });

        expect(startEvents).toHaveLength(1);
        expect(startEvents[0].ev.t).toBe('tool-call-start');

        const { envelopes: endEvents } = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'tool-call-result',
            callId: 'reasoning-1',
            output: { content: 'Step 1, Step 2', status: 'completed' },
            id: 'legacy-id-2',
        }, { currentTurnId: 'turn-1' });

        expect(endEvents).toHaveLength(2);
        expect(endEvents[0].ev.t).toBe('text');
        if (endEvents[0].ev.t === 'text') {
            expect(endEvents[0].ev.thinking).toBe(true);
        }
        expect(endEvents[1].ev).toEqual({ t: 'tool-call-end', call: 'reasoning-1' });
    });

    it('maps reasoning text to thinking text event', () => {
        const { envelopes: events } = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'reasoning',
            message: 'Working through options',
            id: 'legacy-id-3',
        }, { currentTurnId: 'turn-1' });

        expect(events).toHaveLength(1);
        expect(events[0].ev).toEqual({
            t: 'text',
            text: 'Working through options',
            thinking: true,
        });
    });
});

describe('mapCodexThreadToSessionEnvelopes', () => {
    it('backfills Codex thread turns as session envelopes with codex item ids', () => {
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [{
                id: 'turn-1',
                startedAt: 100,
                completedAt: 101,
                status: 'completed',
                items: [
                    { id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'hello codex' }] },
                    { id: 'agent-1', type: 'agentMessage', text: 'hello human' },
                ],
            }],
        });

        expect(envelopes.map((envelope) => envelope.ev.t)).toEqual([
            'turn-start',
            'text',
            'text',
            'turn-end',
        ]);
        expect(envelopes[1]).toMatchObject({
            role: 'user',
            id: 'user-1',
            codexItemId: 'user-1',
            ev: { t: 'text', text: 'hello codex' },
        });
        expect(envelopes[2]).toMatchObject({
            role: 'agent',
            id: 'agent-1',
            turn: 'turn-1',
            codexItemId: 'agent-1',
            ev: { t: 'text', text: 'hello human' },
        });
    });

    it('drops backfilled task-notification wrappers while preserving following user text', () => {
        const notification = `<task-notification>
<task-id>agent-123</task-id>
<status>completed</status>
<result>already rendered in the subagent sidechain</result>
</task-notification>`;
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [{
                id: 'turn-1',
                startedAt: 100,
                completedAt: 101,
                status: 'completed',
                items: [
                    { id: 'notification-only', type: 'userMessage', content: [{ type: 'text', text: notification }] },
                    {
                        id: 'notification-with-text',
                        type: 'userMessage',
                        content: [{ type: 'text', text: `${notification}\nContinue with the fix` }],
                    },
                    { id: 'agent-notification', type: 'agentMessage', text: notification },
                ],
            }],
        });

        const textEnvelopes = envelopes.filter((envelope) => envelope.ev.t === 'text');
        expect(textEnvelopes).toHaveLength(1);
        expect(textEnvelopes[0]).toMatchObject({
            role: 'user',
            codexItemId: 'notification-with-text',
            ev: { t: 'text', text: 'Continue with the fix' },
        });
    });

    it('backfills Codex command execution items as tool calls', () => {
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [{
                id: 'turn-1',
                startedAt: 100,
                items: [
                    {
                        id: 'cmd-1',
                        type: 'commandExecution',
                        command: 'pnpm test',
                        cwd: '/tmp/project',
                        aggregatedOutput: 'ok',
                    },
                ],
            }],
        });

        expect(envelopes.map((envelope) => envelope.ev.t)).toEqual([
            'turn-start',
            'tool-call-start',
            'tool-call-end',
            'turn-end',
        ]);
        expect(envelopes[1]).toMatchObject({
            role: 'agent',
            turn: 'turn-1',
            ev: { t: 'tool-call-start', call: 'cmd-1', name: 'CodexBash' },
        });
        expect(envelopes[2]).toMatchObject({
            role: 'agent',
            turn: 'turn-1',
            ev: { t: 'tool-call-end', call: 'cmd-1', result: 'ok', isError: false },
        });
    });

    it('backfills failed commands with output attached to the matching call', () => {
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [{
                id: 'turn-1',
                startedAt: 100,
                items: [{
                    id: 'cmd-failed', type: 'commandExecution', command: 'cat missing.txt',
                    aggregatedOutput: 'No such file\n', exitCode: 1, status: 'failed',
                }],
            }],
        });

        expect(envelopes.find(envelope => envelope.ev.t === 'tool-call-end')?.ev).toEqual({
            t: 'tool-call-end', call: 'cmd-failed', result: 'No such file\n', isError: true, exitCode: 1,
        });
        expect(envelopes.some(envelope => envelope.ev.t === 'text')).toBe(false);
    });

    it('backfills Codex collab-agent items with session subagent linkage', () => {
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [{
                id: 'turn-1',
                startedAt: 100,
                completedAt: 101,
                status: 'completed',
                items: [
                    {
                        id: 'collab-1',
                        type: 'collabAgentToolCall',
                        tool: 'spawnAgent',
                        status: 'completed',
                        senderThreadId: 'parent-thread',
                        receiverThreadIds: ['provider-child-thread'],
                        prompt: 'Inspect auth flow',
                        model: 'gpt-test',
                        reasoningEffort: null,
                        agentsStates: {},
                    },
                    {
                        id: 'activity-1',
                        type: 'subAgentActivity',
                        kind: 'interacted',
                        agentThreadId: 'provider-child-thread',
                        agentPath: 'Auth explorer',
                    },
                ],
            }],
        });

        const toolCall = envelopes.find((envelope) => envelope.ev.t === 'tool-call-start');
        expect(toolCall).toBeDefined();
        if (toolCall?.ev.t === 'tool-call-start') {
            expect(toolCall.ev.name).toBe('CodexSubagent');
            expect(isCuid(String(toolCall.ev.args.sessionSubagent))).toBe(true);
            expect(toolCall.ev.args.sessionSubagent).not.toBe('provider-child-thread');
        }

        const starts = envelopes.filter((envelope) => envelope.ev.t === 'start');
        expect(starts).toHaveLength(1);
        expect(starts[0].subagent).toBe(
            toolCall?.ev.t === 'tool-call-start' ? toolCall.ev.args.sessionSubagent : undefined
        );
        expect(envelopes.some((envelope) => {
            return envelope.ev.t === 'stop' && envelope.subagent === starts[0].subagent;
        })).toBe(true);
    });

    it('does not close in-progress historical collab-agent items or active turns', () => {
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [{
                id: 'turn-active',
                startedAt: 100,
                status: 'inProgress',
                items: [
                    {
                        id: 'collab-active',
                        type: 'collabAgentToolCall',
                        tool: 'spawnAgent',
                        status: 'inProgress',
                        receiverThreadIds: ['provider-child-thread'],
                        prompt: 'Inspect auth flow',
                    },
                ],
            }],
        });

        expect(envelopes.map((envelope) => envelope.ev.t)).toEqual([
            'turn-start',
            'tool-call-start',
            'start',
        ]);
    });

    it('backfills subagent-scoped historical reasoning and agent messages into sidechains', () => {
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [{
                id: 'turn-1',
                startedAt: 100,
                completedAt: 101,
                status: 'completed',
                items: [
                    {
                        id: 'activity-1',
                        type: 'subAgentActivity',
                        kind: 'started',
                        agentThreadId: 'provider-child-thread',
                        agentPath: 'Auth explorer',
                    },
                    {
                        id: 'reasoning-1',
                        type: 'reasoning',
                        summary: ['checking auth flow'],
                        agentThreadId: 'provider-child-thread',
                    } as any,
                    {
                        id: 'agent-1',
                        type: 'agentMessage',
                        text: 'found auth handler',
                        agentThreadId: 'provider-child-thread',
                    } as any,
                ],
            }],
        });

        const start = envelopes.find((envelope) => envelope.ev.t === 'start');
        expect(start?.subagent).toBeDefined();
        expect(isCuid(start!.subagent!)).toBe(true);

        const reasoning = envelopes.find((envelope) => envelope.codexItemId === 'reasoning-1');
        expect(reasoning).toMatchObject({
            subagent: start?.subagent,
            ev: { t: 'text', text: 'checking auth flow', thinking: true },
        });

        const text = envelopes.find((envelope) => envelope.codexItemId === 'agent-1');
        expect(text).toMatchObject({
            subagent: start?.subagent,
            ev: { t: 'text', text: 'found auth handler' },
        });
    });

    it('uses stable session subagent ids across historical replay turns', () => {
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [
                {
                    id: 'turn-1',
                    startedAt: 100,
                    completedAt: 101,
                    status: 'completed',
                    items: [{
                        id: 'collab-1',
                        type: 'collabAgentToolCall',
                        tool: 'spawnAgent',
                        status: 'completed',
                        receiverThreadIds: ['provider-child-thread'],
                        prompt: 'Inspect auth flow',
                    }],
                },
                {
                    id: 'turn-2',
                    startedAt: 102,
                    completedAt: 103,
                    status: 'completed',
                    items: [{
                        id: 'activity-2',
                        type: 'subAgentActivity',
                        kind: 'interacted',
                        agentThreadId: 'provider-child-thread',
                    }],
                },
            ],
        });

        const subagents = envelopes
            .filter((envelope) => envelope.ev.t === 'start')
            .map((envelope) => envelope.subagent);
        expect(subagents).toHaveLength(2);
        expect(subagents[1]).toBe(subagents[0]);
        expect(isCuid(subagents[0]!)).toBe(true);
    });

    it('backfills historical MCP tool calls with their structured result', () => {
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [{
                id: 'turn-1',
                startedAt: 100,
                completedAt: 101,
                status: 'completed',
                items: [{
                    id: 'mcp-1',
                    type: 'mcpToolCall',
                    server: 'happy-control',
                    tool: 'wait',
                    status: 'completed',
                    arguments: { task_id: 't-1' },
                    result: {
                        content: [{ type: 'text', text: '{"state":"completed"}' }],
                        structuredContent: { state: 'completed', summary: 'done' },
                    },
                }],
            }],
        });

        expect(envelopes.map((envelope) => envelope.ev.t)).toEqual([
            'turn-start', 'tool-call-start', 'tool-call-end', 'turn-end',
        ]);
        const start = envelopes.find((envelope) => envelope.ev.t === 'tool-call-start');
        expect(start?.ev).toEqual({
            t: 'tool-call-start',
            call: 'mcp-1',
            name: 'McpTool',
            title: 'happy-control.wait',
            description: 'happy-control.wait',
            args: { server: 'happy-control', tool: 'wait', arguments: { task_id: 't-1' } },
        });

        const end = envelopes.find((envelope) => envelope.ev.t === 'tool-call-end');
        expect(end?.ev.t).toBe('tool-call-end');
        if (end?.ev.t === 'tool-call-end') {
            expect(end.ev.isError).toBe(false);
            expect(JSON.parse(end.ev.result!)).toEqual({ state: 'completed', summary: 'done' });
            expect(end.ev.result).not.toContain('[object Object]');
        }
        expect(JSON.stringify(envelopes)).not.toContain('[object Object]');
    });

    it('backfills historical MCP tool call errors as readable results', () => {
        const envelopes = mapCodexThreadToSessionEnvelopes({
            turns: [{
                id: 'turn-1',
                startedAt: 100,
                completedAt: 101,
                status: 'completed',
                items: [{
                    id: 'mcp-failed',
                    type: 'mcpToolCall',
                    server: 'happy-control',
                    tool: 'wait',
                    status: 'failed',
                    arguments: { task_id: 't-1' },
                    error: { message: 'wait failed' },
                    result: {
                        content: [{ type: 'text', text: 'mcp_tool_unavailable' }],
                        isError: true,
                    },
                }],
            }],
        });

        const end = envelopes.find((envelope) => envelope.ev.t === 'tool-call-end');
        expect(end?.ev).toEqual({
            t: 'tool-call-end',
            call: 'mcp-failed',
            result: 'wait failed',
            isError: true,
        });
    });

    it('uses one fallback timestamp pair for historical tool items without provider timestamps', () => {
        const dateSpy = vi
            .spyOn(Date, 'now')
            .mockReturnValueOnce(10_000)
            .mockReturnValueOnce(20_000);

        try {
            const envelopes = mapCodexThreadToSessionEnvelopes({
                turns: [{
                    id: 'turn-without-times',
                    items: [
                        {
                            id: 'cmd-1',
                            type: 'commandExecution',
                            command: 'pnpm test',
                            aggregatedOutput: 'ok',
                        },
                    ],
                }],
            });

            expect(envelopes.map((envelope) => envelope.time)).toEqual([
                10_000,
                10_000,
                20_000,
                20_000,
            ]);
        } finally {
            dateSpy.mockRestore();
        }
    });
});

describe('late main-thread tool completion after turn failure', () => {
    it('binds late exec_command_end to its original failed turn without synthesizing a new turn-start', () => {
        const started = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_started', thread_id: 'thread-1', turn_id: 'turn-quota-1' },
            { currentTurnId: null },
        );
        const toolBegin = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'exec_command_begin', call_id: 'thread-1:call-42', command: 'pnpm test', cwd: '/repo' },
            started,
        );
        const failed = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'task_complete',
                thread_id: 'thread-1',
                turn_id: 'turn-quota-1',
                status: 'failed',
                error: { codexErrorInfo: 'usageLimitExceeded' },
            },
            toolBegin,
        );
        expect(failed.currentTurnId).toBeNull();
        expect(failed.envelopes.at(-1)?.ev).toMatchObject({
            t: 'turn-end',
            status: 'failed',
            errorCode: 'usageLimitExceeded',
        });

        // Late main-thread exec_command_end arrives ~10s after turn-end without turn_id
        const lateEnd = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'exec_command_end',
                call_id: 'thread-1:call-42',
                output: 'late stdout',
                exit_code: 0,
            },
            failed,
        );

        expect(lateEnd.currentTurnId).toBeNull();
        expect(lateEnd.envelopes.map((e) => e.ev.t)).toEqual(['tool-call-end']);
        expect(lateEnd.envelopes[0]).toMatchObject({
            turn: 'turn-quota-1',
            ev: { t: 'tool-call-end', call: 'thread-1:call-42', result: 'late stdout' },
        });
    });

    it('keeps a late tool-call-end bound to the original turn even after a new turn has started', () => {
        const s1 = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_started', thread_id: 'thread-1', turn_id: 'turn-old' },
            { currentTurnId: null },
        );
        const s2 = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'exec_command_begin', call_id: 'thread-1:call-old', command: 'sleep 10' },
            s1,
        );
        const s3 = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete', thread_id: 'thread-1', turn_id: 'turn-old', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } },
            s2,
        );
        const s4 = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_started', thread_id: 'thread-1', turn_id: 'turn-new' },
            s3,
        );
        const lateEnd = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'exec_command_end', call_id: 'thread-1:call-old', output: 'done late', exit_code: 0 },
            s4,
        );

        expect(lateEnd.currentTurnId).toBe('turn-new');
        expect(lateEnd.envelopes.map((e) => e.ev.t)).toEqual(['tool-call-end']);
        expect(lateEnd.envelopes[0]).toMatchObject({
            turn: 'turn-old',
            ev: { t: 'tool-call-end', call: 'thread-1:call-old', result: 'done late' },
        });
    });

    it('does not synthesize a turn-start for orphan tool-call-end events when idle, while preserving real auto-continuation and subagents', () => {
        const orphan = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'exec_command_end', call_id: 'thread-1:unknown-call', output: 'orphan', exit_code: 0 },
            { currentTurnId: null },
        );
        expect(orphan.currentTurnId).toBeNull();
        expect(orphan.envelopes.map((e) => e.ev.t)).toEqual(['tool-call-end']);
        expect(orphan.envelopes[0]?.turn).toBeUndefined();

        // Real main-thread automatic continuation still synthesizes a turn-start
        const autoCont = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: 'Continuing automatically' },
            orphan,
        );
        expect(autoCont.currentTurnId).toEqual(expect.any(String));
        expect(autoCont.envelopes.map((e) => e.ev.t)).toEqual(['turn-start', 'text']);

        // Subagent events while main thread is idle keep their own sidechain turn without opening main turn
        const subagentIdle = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'exec_command_end', agent_thread_id: 'sub-thread-1', turn_id: 'sub-turn-1', call_id: 'sub-call-1', output: 'sub-ok', exit_code: 0 },
            { currentTurnId: null },
        );
        expect(subagentIdle.currentTurnId).toBeNull();
        expect(subagentIdle.envelopes.some((e) => e.ev.t === 'turn-start')).toBe(false);
        expect(subagentIdle.envelopes.find((e) => e.ev.t === 'tool-call-end')?.turn).toBe('sub-turn-1');
    });

    it('does not reopen a completed turn when a late event explicitly carries that completed turn_id', () => {
        const s1 = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_started', thread_id: 'thread-1', turn_id: 'turn-done' },
            { currentTurnId: null },
        );
        const s2 = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete', thread_id: 'thread-1', turn_id: 'turn-done', status: 'failed' },
            s1,
        );
        const latePatchEnd = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'patch_apply_end', call_id: 'thread-1:patch-1', turn_id: 'turn-done', status: 'completed' },
            s2,
        );
        expect(latePatchEnd.currentTurnId).toBeNull();
        expect(latePatchEnd.envelopes.map((e) => e.ev.t)).toEqual(['tool-call-end']);
        expect(latePatchEnd.envelopes[0]?.turn).toBe('turn-done');
    });
});

import { describe, expect, it } from 'vitest';
import {
    isMeaningfulSessionMessage,
    mergeActivityTimestamp,
    normalizeActivityTimestamp,
    resolveSessionActivityAt,
} from './sessionActivity';

describe('sessionActivity helpers', () => {
    it('normalizes and merges positive finite timestamps monotonically', () => {
        expect(normalizeActivityTimestamp(0)).toBeUndefined();
        expect(normalizeActivityTimestamp(-5)).toBeUndefined();
        expect(normalizeActivityTimestamp(Number.NaN)).toBeUndefined();
        expect(normalizeActivityTimestamp(Number.POSITIVE_INFINITY)).toBeUndefined();
        expect(normalizeActivityTimestamp('123')).toBeUndefined();
        expect(normalizeActivityTimestamp(123)).toBe(123);
        expect(mergeActivityTimestamp(undefined, 200, 150, 300, Number.NaN)).toBe(300);
        expect(mergeActivityTimestamp(undefined, 0)).toBeUndefined();
    });

    it('prefers server-verified timestamps over local guesses and prevents regression', () => {
        expect(resolveSessionActivityAt({ publishedAt: 900, localSentAt: 300, createdAt: 100 })).toBe(900);
        expect(resolveSessionActivityAt({ publishedAt: 200, localSentAt: 800, createdAt: 100 })).toBe(200);
        expect(resolveSessionActivityAt({ publishedAt: 200, observedAt: 900, localSentAt: 50, createdAt: 100 })).toBe(900);
        expect(resolveSessionActivityAt({ publishedAt: 900, observedAt: 200, createdAt: 100 })).toBe(900);
        expect(resolveSessionActivityAt({ localSentAt: 300, createdAt: 100 })).toBe(300);
        expect(resolveSessionActivityAt({ publishedAt: 0, observedAt: Number.NaN, createdAt: 100 })).toBe(100);
    });

    it('classifies meaningful chat messages and ignores protocol/noise frames', () => {
        expect(isMeaningfulSessionMessage({ role: 'user', content: { type: 'text', text: '你好' } })).toBe(true);
        expect(isMeaningfulSessionMessage({ role: 'user', content: { type: 'text', text: '   ' } })).toBe(false);
        expect(isMeaningfulSessionMessage({
            role: 'user',
            content: { type: 'text', text: '<task-notification><status>ok</status></task-notification>' },
        })).toBe(false);

        expect(isMeaningfulSessionMessage({
            role: 'session',
            content: { type: 'session', data: { id: 'm1', time: 1, role: 'agent', turn: 't1', ev: { t: 'text', text: '回复' } } },
        })).toBe(true);
        expect(isMeaningfulSessionMessage({
            role: 'session',
            content: { type: 'session', data: { id: 'm2', time: 1, role: 'agent', turn: 't1', ev: { t: 'text', text: '思考中', thinking: true } } },
        })).toBe(false);
        expect(isMeaningfulSessionMessage({
            role: 'session',
            content: { type: 'session', data: { id: 'm3', time: 1, role: 'agent', turn: 't1', subagent: 'sub', ev: { t: 'text', text: '子代理' } } },
        })).toBe(false);
        for (const ev of [
            { t: 'turn-start' },
            { t: 'turn-end', status: 'completed' },
            { t: 'service', text: 'status notice' },
            { t: 'tool-call-start', call: 'c1', name: 'bash', title: 'bash', description: 'run', args: {} },
            { t: 'tool-call-end', call: 'c1', result: 'ok' },
            { t: 'file', ref: 'r1', name: 'a.png', size: 10 },
            { t: 'user-message-accepted', ref: 'u1' },
            { t: 'user-message-rejected', ref: 'u1', reason: 'bad' },
        ]) {
            expect(isMeaningfulSessionMessage({
                role: 'session',
                content: { type: 'session', data: { id: 'm', time: 1, role: 'agent', turn: 't1', ev } },
            })).toBe(false);
        }

        expect(isMeaningfulSessionMessage({
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: 'hi' } },
        })).toBe(true);
        expect(isMeaningfulSessionMessage({
            role: 'agent',
            content: { type: 'codex', data: { type: 'reasoning', message: 'hmm' } },
        })).toBe(false);
        expect(isMeaningfulSessionMessage({
            role: 'agent',
            content: { type: 'acp', data: { type: 'message', message: 'hi' } },
        })).toBe(true);
        expect(isMeaningfulSessionMessage({
            role: 'agent',
            content: { type: 'acp', data: { type: 'tool-call', name: 'read' } },
        })).toBe(false);
        expect(isMeaningfulSessionMessage({
            role: 'agent',
            content: { type: 'event', data: { type: 'ready' } },
        })).toBe(false);
        expect(isMeaningfulSessionMessage({
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } },
            },
        })).toBe(true);
        expect(isMeaningfulSessionMessage({
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hmm' }] } },
            },
        })).toBe(false);
        expect(isMeaningfulSessionMessage({
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', isMeta: true, message: { content: [{ type: 'text', text: 'meta' }] } },
            },
        })).toBe(false);
    });
});

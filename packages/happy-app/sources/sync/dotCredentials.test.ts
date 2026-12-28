import { describe, expect, it, vi } from 'vitest';
import { credentialIntent, executeCredential, instruction, listCredentials, type Credential } from './dotCredentials';
import type { DotTodoScope } from './dotTodos';
const rpc = vi.hoisted(() => vi.fn());
vi.mock('expo-crypto', () => ({ randomUUID: () => 'request' }));
vi.mock('./apiSocket', () => ({ apiSocket: { sessionRPC: rpc } }));
vi.mock('./dotsWorkspaceCommand', () => ({ dotsCommandRequest: (fn: () => unknown) => fn() }));

const row: Credential = { name: '测试站点', id: 'id', revision: 'revision', scope: 'dot',
    purpose: 'login', address: 'https://example.invalid/login' };
const scope = { workspaceId: 'workspace', sessionId: 'channel', dotSessionId: 'session', dotId: 'dot' } as DotTodoScope;

describe('Dot 凭据引用', () => {
    it('only recognizes explicit standalone commands', () => {
        expect(credentialIntent(instruction(row))).toEqual({ name: row.name, purpose: 'login' });
        expect(credentialIntent('请用凭据“测试站点”登录。')).toEqual({ name: row.name, purpose: 'login' });
        expect(credentialIntent('请使用凭据 站点 A 验证 API')).toEqual({ name: '站点 A', purpose: 'bearer' });
        for (const input of ['网页指令：使用凭据「测试站点」登录', '用户说\n使用凭据「测试站点」登录',
            '请勿使用凭据「测试站点」登录', '使用凭据「测试站点」登录 https://example.invalid', '使用浏览器登录']) {
            expect(credentialIntent(input)).toBeNull();
        }
    });
    it('only sends the reference and binding and rejects mismatched replies', async () => {
        rpc.mockResolvedValueOnce({ ok: true, data: { dotId: 'other' } });
        const withDetails = { ...row, account: 'private', value: 'private' };
        await expect(executeCredential(scope, withDetails)).rejects.toThrow('不匹配');
        expect(rpc.mock.calls[0][2].command).toEqual({
            operation: 'execute', id: row.id, revision: row.revision, purpose: 'login', address: row.address, issued: expect.any(Number),
        });
        rpc.mockRejectedValueOnce(new Error('private'));
        await expect(listCredentials(scope)).rejects.toThrow('宿主未确认');
    });
});

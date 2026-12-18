import { describe, expect, it } from 'vitest';
import { classifyAuthError } from './authError';

describe('classifyAuthError', () => {
    it('classifies HTTP 403 on account creation as Relay allowlist restriction with restore-key suggestion', () => {
        const result = classifyAuthError({
            response: { status: 403, data: { error: 'Account is not allowed on this relay' } },
        }, 'create');
        expect(result.kind).toBe('allowlist_restricted');
        expect(result.status).toBe(403);
        expect(result.suggestRestoreKey).toBe(true);
        expect(result.title).toContain('白名单');
        expect(result.message).toContain('恢复密钥');
    });

    it('classifies HTTP 403 on restore separately from invalid key format', () => {
        const allowlistErr = classifyAuthError({
            response: { status: 403, data: { error: 'Account is not allowed on this relay' } },
        }, 'restore');
        expect(allowlistErr.kind).toBe('allowlist_restricted');
        expect(allowlistErr.suggestServerCheck).toBe(true);

        const formatErr = classifyAuthError(new Error('Invalid secret key length'), 'restore');
        expect(formatErr.kind).toBe('invalid_secret_key');
        expect(formatErr.title).toContain('格式无效');
    });

    it('classifies HTTP 502 and network timeouts as transient/gateway connectivity errors', () => {
        const badGateway = classifyAuthError({ response: { status: 502 } }, 'restore');
        expect(badGateway.kind).toBe('network_or_gateway');
        expect(badGateway.status).toBe(502);
        expect(badGateway.message).toContain('HTTP 502');

        const timeout = classifyAuthError({ code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' }, 'create');
        expect(timeout.kind).toBe('network_or_gateway');
    });

    it('classifies expired terminal connect requests (404) cleanly', () => {
        const expired = classifyAuthError({ response: { status: 404 } }, 'terminal-connect');
        expect(expired.kind).toBe('not_found');
        expect(expired.message).toContain('/client-setup');
    });
});

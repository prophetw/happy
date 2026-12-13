import { afterEach, expect, it, vi } from 'vitest';
import { returnSessionId, sessionAfterLogin, webSessionCredentials } from './webSessionLink';

const credentials = { token: 'test', secret: 'A'.repeat(43) };
afterEach(() => vi.unstubAllGlobals());

it('only returns to a local session and rejects ambiguous parameters', () => {
    expect(sessionAfterLogin('s_1-A')).toEqual({ pathname: '/session/[id]', params: { id: 's_1-A' } });
    for (const value of [undefined, '', ['s'], '/restore', '..', '//other.test', 's?x', 's%2Fother']) {
        expect(returnSessionId(value)).toBeUndefined();
        expect(sessionAfterLogin(value)).toBe('/');
    }
});

it('ignores rejected credentials before starting sync without treating a network error as logout', async () => {
    const fetch = vi.fn().mockResolvedValueOnce({ status: 401 }).mockResolvedValueOnce({ status: 200 })
        .mockResolvedValueOnce({ status: 503 }).mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetch);
    const check = () => webSessionCredentials(credentials, 'https://example.invalid');
    expect(await webSessionCredentials({ ...credentials, secret: 'invalid' }, '')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(await check()).toBeNull();
    expect(await check()).toBe(credentials);
    expect(await check()).toBe(credentials);
    expect(await check()).toBe(credentials);
    expect(fetch).toHaveBeenCalledWith('https://example.invalid/v1/account/profile', expect.objectContaining({
        redirect: 'error', headers: { Authorization: 'Bearer test' },
    }));
});

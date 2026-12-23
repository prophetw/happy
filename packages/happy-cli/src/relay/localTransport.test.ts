import { afterEach, expect, it, vi } from 'vitest';
import { fingerprint, relayTransportUrl, verifyLocalTransport } from './localTransport';

const publicUrl = 'https://relay.example/team';
const localUrl = 'http://127.0.0.1:18194/home-relay';
const pin = {
    localUrl, binding: fingerprint(['host', publicUrl, 'credential', localUrl]),
    identity: fingerprint(['instance', 'key', 'account']),
};
vi.mock('node:fs', () => ({ readFileSync: (path: string) => path === '/etc/machine-id' ? 'host' : JSON.stringify(pin) }));
afterEach(() => vi.unstubAllGlobals());

it('only routes the verified home binding, preserving relay switches and credentials', async () => {
    const request = vi.fn(async () => Response.json({ identity: { version: 1, publicKey: 'key', accountId: 'account', relayId: 'instance' } }));
    vi.stubGlobal('fetch', request);
    await verifyLocalTransport('/home', publicUrl, 'credential');
    expect(relayTransportUrl(publicUrl, 'credential')).toBe(localUrl);
    expect(relayTransportUrl(publicUrl, 'other')).toBe(publicUrl);
    expect(relayTransportUrl(publicUrl + '2', 'credential')).toBe(publicUrl + '2');
    await verifyLocalTransport('/home', publicUrl, 'other');
    expect(request).toHaveBeenCalledTimes(1);
    expect(relayTransportUrl(publicUrl, 'credential')).toBe(publicUrl);
});

it.each(['publicKey', 'accountId', 'relayId'])('rejects a different %s', async field => {
    vi.stubGlobal('fetch', async () => Response.json({ identity: {
        version: 1, publicKey: 'key', accountId: 'account', relayId: 'instance', [field]: 'other',
    } }));
    await verifyLocalTransport('/home', publicUrl, 'credential');
    expect(relayTransportUrl(publicUrl, 'credential')).toBe(publicUrl);
});

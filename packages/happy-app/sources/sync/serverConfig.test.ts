import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const values = vi.hoisted(() => new Map<string, string | boolean>());
vi.mock('react-native-mmkv', () => ({ MMKV: class {
    getString(key: string) { return values.get(key) as string | undefined; }
    getBoolean(key: string) { return values.get(key) as boolean | undefined; }
    set(key: string, value: string | boolean) { values.set(key, value); }
    delete(key: string) { values.delete(key); }
} }));

import { isLocalDotWeb, getDefaultServerUrl, getPublicRelayUrl, getServerUrl, isLoopbackServerUrl, isUsingCustomServer, rewriteLoopbackHost, setServerUrl, validateServerUrl } from './serverConfig';

beforeEach(() => {
    values.clear();
    vi.stubEnv('EXPO_PUBLIC_HAPPY_SERVER_URL', '');
    vi.stubEnv('EXPO_PUBLIC_HAPPY_PUBLIC_RELAY_URL', '');
    vi.stubEnv('EXPO_PUBLIC_DOT_SETUP', '');
    vi.stubGlobal('__HAPPY_CONFIG__', undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('custom server configuration', () => {
    it('exposes local Dot onboarding only in a native launcher with Host support', () => {
        vi.stubGlobal('window', {});
        for (const [runtimeMode, localDot, expected] of [['windows', true, true], ['windows', undefined, false], ['wsl2', true, false]]) {
            vi.stubGlobal('__HAPPY_CONFIG__', { localSetupAvailable: true, runtimeMode, localDot });
            expect(isLocalDotWeb()).toBe(expected);
        }
    });
    it('keeps the default and restores it when the override is cleared', () => {
        expect(getServerUrl()).toBe('https://api.cluster-fluster.com');
        expect(isUsingCustomServer()).toBe(false);
        setServerUrl(' https://example.com:8193/relay/// ');
        expect(getServerUrl()).toBe('https://example.com:8193/relay');
        setServerUrl(null);
        expect(getServerUrl()).toBe('https://api.cluster-fluster.com');
    });

    it('preserves persisted, injected and environment configuration precedence', () => {
        vi.stubEnv('EXPO_PUBLIC_HAPPY_SERVER_URL', 'http://localhost:3005/relay/');
        expect(getServerUrl()).toBe('http://localhost:3005/relay');
        vi.stubGlobal('__HAPPY_CONFIG__', { serverUrl: 'https://injected.example/relay/' });
        expect(getServerUrl()).toBe('https://injected.example/relay');
        setServerUrl('https://saved.example/team/relay/');
        expect(getServerUrl()).toBe('https://saved.example/team/relay');
    });

    it('locks the setup build to its own Relay regardless of saved server settings', () => {
        vi.stubEnv('EXPO_PUBLIC_DOT_SETUP', '1');
        vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:18189' } });
        setServerUrl('https://saved.example/relay');
        expect(getDefaultServerUrl()).toBe('http://127.0.0.1:18189/home-relay');
        expect(getServerUrl()).toBe(getDefaultServerUrl());
    });

    it('accepts a prefix but rejects URL components that cannot be API base URLs', () => {
        expect(validateServerUrl('https://example.com:8193/relay/').valid).toBe(true);
        expect(validateServerUrl('https://example.com/relay?token=x').valid).toBe(false);
        expect(validateServerUrl('https://example.com/relay#x').valid).toBe(false);
        expect(validateServerUrl('https://user:pass@example.com').valid).toBe(false);
    });

    it.each(['localhost', '127.0.0.1', '[::1]'])('keeps a proxy prefix when rewriting local file URLs from %s', (host) => {
        setServerUrl('https://example.com:8193/relay');
        expect(rewriteLoopbackHost(`http://${host}:3005/v1/sessions/id/attachments/blob?signature=x`))
            .toBe('https://example.com:8193/relay/v1/sessions/id/attachments/blob?signature=x');
    });

    it('does not add a prefix twice or rewrite external signed storage URLs', () => {
        setServerUrl('https://example.com:8193/relay');
        expect(rewriteLoopbackHost('http://localhost:3005/relay/files/avatar'))
            .toBe('https://example.com:8193/relay/files/avatar');
        const external = 'https://storage.example/blob?signature=x';
        expect(rewriteLoopbackHost(external)).toBe(external);
    });

    it('resolves non-loopback publicRelayUrl for mobile clients even when desktop Web uses local loopback proxy', () => {
        vi.stubGlobal('__HAPPY_CONFIG__', {
            serverUrl: 'http://127.0.0.1:18765/home-relay',
            publicRelayUrl: 'https://szsp.suitbim.com.cn:7100/home-relay/',
        });
        expect(getServerUrl()).toBe('http://127.0.0.1:18765/home-relay');
        expect(isLoopbackServerUrl(getServerUrl())).toBe(true);
        expect(getPublicRelayUrl()).toBe('https://szsp.suitbim.com.cn:7100/home-relay');
    });

    it('never returns a loopback address from getPublicRelayUrl', () => {
        vi.stubGlobal('__HAPPY_CONFIG__', {
            serverUrl: 'http://127.0.0.1:18765/home-relay',
            publicRelayUrl: 'http://localhost:18765/home-relay',
        });
        expect(getPublicRelayUrl()).toBeNull();
    });
});

it('scopes the personal Web gateway to its verified origins and preserves mobile and custom URLs', () => {
    const external = 'https://szsp.suitbim.com.cn:7100/home-relay';
    vi.stubEnv('EXPO_PUBLIC_HAPPY_SERVER_URL', external);
    vi.stubGlobal('__HAPPY_CONFIG__', { serverUrl: external });
    for (const origin of ['http://127.0.0.1:18194', 'https://desktop-8ut4p0p.taild92624.ts.net']) {
        vi.stubGlobal('window', { location: { origin, pathname: '/happy/' } });
        expect(getServerUrl()).toBe(origin + '/home-relay');
        expect(getPublicRelayUrl()).toBe(external);
    }
    setServerUrl('https://custom.example/relay');
    expect(getServerUrl()).toBe('https://custom.example/relay');
    expect(getPublicRelayUrl()).toBe(getServerUrl());
    setServerUrl(null);
    vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:9999', pathname: '/happy/' } });
    expect(getServerUrl()).toBe(external);
});

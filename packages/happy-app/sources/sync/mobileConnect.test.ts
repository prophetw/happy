import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64 } from '@/encryption/base64';

const values = vi.hoisted(() => new Map<string, string | boolean>());
vi.mock('react-native-mmkv', () => ({ MMKV: class {
    getString(key: string) { return values.get(key) as string | undefined; }
    getBoolean(key: string) { return values.get(key) as boolean | undefined; }
    set(key: string, value: string | boolean) { values.set(key, value); }
    delete(key: string) { values.delete(key); }
} }));

import {
    OFFICIAL_ANDROID_STORE_URL,
    OFFICIAL_IOS_STORE_URL,
    buildServerConnectDeepLink,
    getMobileDownloadConfig,
    parseAccountPairingLink,
    parseServerConnectInput,
    sanitizeExternalHttpsUrl,
} from './mobileConnect';

beforeEach(() => {
    values.clear();
    vi.stubGlobal('__HAPPY_CONFIG__', undefined);
    vi.stubEnv('EXPO_PUBLIC_HAPPY_ANDROID_APK_URL', '');
    vi.stubEnv('EXPO_PUBLIC_HAPPY_IOS_TESTFLIGHT_URL', '');
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe('mobileConnect protocol helpers', () => {
    it('builds and parses server deep links with HTTPS, port 7100, path prefix, and trailing slash', () => {
        const deepLink = buildServerConnectDeepLink('https://szsp.suitbim.com.cn:7100/home-relay/');
        expect(deepLink).toBe('happy://server?url=https%3A%2F%2Fszsp.suitbim.com.cn%3A7100%2Fhome-relay');

        expect(parseServerConnectInput(deepLink)).toEqual({
            ok: true,
            relayUrl: 'https://szsp.suitbim.com.cn:7100/home-relay',
            isLoopback: false,
        });

        expect(parseServerConnectInput('happy:///server?url=https%3A%2F%2Fszsp.suitbim.com.cn%3A7100%2Fhome-relay%2F')).toEqual({
            ok: true,
            relayUrl: 'https://szsp.suitbim.com.cn:7100/home-relay',
            isLoopback: false,
        });

        expect(parseServerConnectInput('https://szsp.suitbim.com.cn:7100/home-relay///')).toEqual({
            ok: true,
            relayUrl: 'https://szsp.suitbim.com.cn:7100/home-relay',
            isLoopback: false,
        });
    });

    it('rejects loopback relays when generating mobile server deep links', () => {
        expect(() => buildServerConnectDeepLink('http://127.0.0.1:18765/home-relay')).toThrow('LOOPBACK_RELAY_NOT_REACHABLE');
        expect(() => buildServerConnectDeepLink('http://localhost:3005/home-relay/')).toThrow('LOOPBACK_RELAY_NOT_REACHABLE');
        expect(parseServerConnectInput('happy://server?url=http%3A%2F%2F127.0.0.1%3A18765%2Fhome-relay')).toEqual({
            ok: true,
            relayUrl: 'http://127.0.0.1:18765/home-relay',
            isLoopback: true,
        });
    });

    it('rejects credentials, query, fragment, and wrong schemes in server connect links', () => {
        expect(parseServerConnectInput('happy://server?url=https%3A%2F%2Fuser%3Apass%40szsp.suitbim.com.cn%3A7100%2Fhome-relay').ok).toBe(false);
        expect(parseServerConnectInput('happy://server?url=https%3A%2F%2Fszsp.suitbim.com.cn%3A7100%2Fhome-relay%3Ftoken%3Dabc').ok).toBe(false);
        expect(parseServerConnectInput('happy://terminal?abc').ok).toBe(false);
        expect(parseServerConnectInput('javascript:alert(1)').ok).toBe(false);
    });

    it('parses valid 32-byte ephemeral account pairing links and rejects malformed ones', () => {
        const keyBytes = Uint8Array.from({ length: 32 }, (_, idx) => (idx + 7) & 0xff);
        const keyB64Url = encodeBase64(keyBytes, 'base64url');
        const link = `happy:///account?${keyB64Url}`;
        const parsed = parseAccountPairingLink(link);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
            expect(parsed.publicKeyBase64Url).toBe(keyB64Url);
            expect(parsed.publicKey.length).toBe(32);
            expect(Array.from(parsed.publicKey)).toEqual(Array.from(keyBytes));
        }

        expect(parseAccountPairingLink(`happy://terminal?${keyB64Url}`).ok).toBe(false);
        expect(parseAccountPairingLink('happy:///account?AAAA').ok).toBe(false);
        expect(parseAccountPairingLink(`happy:///account?${keyB64Url}&server=https://example.com`).ok).toBe(false);
    });

    it('provides verified official store defaults and validates optional download overrides', () => {
        expect(getMobileDownloadConfig()).toEqual({
            androidStoreUrl: OFFICIAL_ANDROID_STORE_URL,
            androidApkUrl: null,
            iosStoreUrl: OFFICIAL_IOS_STORE_URL,
            iosTestFlightUrl: null,
        });

        vi.stubGlobal('__HAPPY_CONFIG__', {
            mobileDownloads: {
                androidApkUrl: 'https://downloads.example.com/happy-signed.apk',
                iosTestFlightUrl: 'https://testflight.apple.com/join/AbCdEfGh',
            },
        });
        expect(getMobileDownloadConfig()).toEqual({
            androidStoreUrl: OFFICIAL_ANDROID_STORE_URL,
            androidApkUrl: 'https://downloads.example.com/happy-signed.apk',
            iosStoreUrl: OFFICIAL_IOS_STORE_URL,
            iosTestFlightUrl: 'https://testflight.apple.com/join/AbCdEfGh',
        });

        expect(sanitizeExternalHttpsUrl('http://insecure.example/app.apk')).toBeNull();
        expect(sanitizeExternalHttpsUrl('javascript:alert(1)')).toBeNull();
        expect(sanitizeExternalHttpsUrl('https://user:secret@example.com/app.apk')).toBeNull();
    });
});

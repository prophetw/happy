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
    SERVER_SETTINGS_DEEP_LINK,
    getMobileDownloadConfig,
    normalizeMobileRelayUrl,
    parseAccountPairingLink,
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

describe('mobileConnect helpers (existing mobile build compatible)', () => {
    it('normalizes mobile-reachable Relay URLs with HTTPS, port 7100, /home-relay/ prefix and trailing slashes', () => {
        expect(normalizeMobileRelayUrl('https://szsp.suitbim.com.cn:7100/home-relay/'))
            .toBe('https://szsp.suitbim.com.cn:7100/home-relay');
        expect(normalizeMobileRelayUrl(' https://szsp.suitbim.com.cn:7100/home-relay/// '))
            .toBe('https://szsp.suitbim.com.cn:7100/home-relay');
        expect(SERVER_SETTINGS_DEEP_LINK).toBe('happy://server');
    });

    it('rejects loopback relays and URLs with credentials/query/hash for mobile clients', () => {
        expect(() => normalizeMobileRelayUrl('http://127.0.0.1:18765/home-relay')).toThrow('LOOPBACK_RELAY_NOT_REACHABLE');
        expect(() => normalizeMobileRelayUrl('http://localhost:3005/home-relay/')).toThrow('LOOPBACK_RELAY_NOT_REACHABLE');
        expect(() => normalizeMobileRelayUrl('https://user:pass@szsp.suitbim.com.cn:7100/home-relay')).toThrow();
        expect(() => normalizeMobileRelayUrl('https://szsp.suitbim.com.cn:7100/home-relay?token=abc')).toThrow();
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

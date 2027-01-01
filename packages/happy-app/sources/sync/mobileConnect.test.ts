import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64 } from '@/encryption/base64';

const values = vi.hoisted(() => new Map<string, string | boolean>());
vi.mock('react-native-mmkv', () => ({ MMKV: class {
    getString(key: string) { return values.get(key) as string | undefined; }
    getBoolean(key: string) { return values.get(key) as boolean | undefined; }
    set(key: string, value: string | boolean) { values.set(key, value); }
    delete(key: string) { values.delete(key); }
} }));

import {
    ANDROID_APK,
    getWebEntries,
    windowsDownload,
    SERVER_SETTINGS_DEEP_LINK,
    normalizeMobileRelayUrl,
    parseAccountPairingLink,
} from './mobileConnect';

beforeEach(() => {
    values.clear();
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

    it('derives Web homepages dynamically from configured Relay and current origin without hardcoding personal hosts', () => {
        const fromRelay = getWebEntries({
            publicRelayUrl: 'https://szsp.suitbim.com.cn:7100/home-relay',
            currentHref: 'http://127.0.0.1:18765/connect-mobile',
        });
        expect(fromRelay.map(entry => entry.url)).toEqual([
            'https://szsp.suitbim.com.cn:7100/happy/',
        ]);
        const withCustomOrigin = getWebEntries({
            publicRelayUrl: 'https://szsp.suitbim.com.cn:7100/home-relay',
            currentHref: 'https://custom-lan.example.com/happy/connect-mobile',
        });
        expect(withCustomOrigin.map(entry => entry.url)).toEqual([
            'https://szsp.suitbim.com.cn:7100/happy/',
            'https://custom-lan.example.com/happy/',
        ]);
        for (const entry of withCustomOrigin) {
            expect(entry.url).not.toContain('desktop-8ut4p0p');
            expect(parseAccountPairingLink(entry.url).ok).toBe(false);
        }
    });

    it('uses the versioned installer URL with a stable download name and supports legacy ZIP releases', () => {
        const zip = { url: 'https://example.org/old.zip', bytes: 100 };
        const installer = { url: 'https://example.org/HappySetup-v1-x64.exe', bytes: 80 };
        expect(windowsDownload({ zip, installer })).toEqual({ ...installer, filename: 'HappySetup.exe' });
        expect(windowsDownload({ zip })).toEqual({ ...zip, filename: undefined });
    });

    it('pins the HTTPS download to the signed build and rejects it as an account link', () => {
        const { url, version, versionCode, bytes } = ANDROID_APK;
        expect(url).toBe(`https://szsp.suitbim.com.cn:7100/happy/assets/android/Happy-${version}-${versionCode}-121d47dead48.apk`);
        expect(bytes).toBe(295_379_187);
        expect(parseAccountPairingLink(url).ok).toBe(false);
    });
});

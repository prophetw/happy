import { normalizeServerUrl } from '@slopus/happy-wire/serverUrl';
import { decodeBase64 } from '@/encryption/base64';
import { getInjectedHappyConfig, isLoopbackServerUrl } from './serverConfig';

export const OFFICIAL_ANDROID_STORE_URL = 'https://play.google.com/store/apps/details?id=com.ex3ndr.happy';
export const OFFICIAL_IOS_STORE_URL = 'https://apps.apple.com/us/app/happy-claude-code-client/id6748571505';
/**
 * Natively supported by existing released Happy iOS & Android packages to open the
 * Server Configuration screen directly without requiring a mobile app update.
 */
export const SERVER_SETTINGS_DEEP_LINK = 'happy://server';
export const ACCOUNT_PAIR_LINK_PREFIX = 'happy:///account?';

export interface MobileDownloadConfig {
    androidStoreUrl: string;
    androidApkUrl: string | null;
    iosStoreUrl: string;
    iosTestFlightUrl: string | null;
}

export type AccountPairingParseResult =
    | { ok: true; publicKeyBase64Url: string; publicKey: Uint8Array }
    | { ok: false; error: string };

export function sanitizeExternalHttpsUrl(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:') return null;
        if (parsed.username || parsed.password) return null;
        return parsed.toString();
    } catch {
        return null;
    }
}

export function getMobileDownloadConfig(): MobileDownloadConfig {
    const injected = getInjectedHappyConfig()?.mobileDownloads;
    return {
        androidStoreUrl: sanitizeExternalHttpsUrl(injected?.androidStoreUrl) ?? OFFICIAL_ANDROID_STORE_URL,
        androidApkUrl:
            sanitizeExternalHttpsUrl(injected?.androidApkUrl) ??
            sanitizeExternalHttpsUrl(process.env.EXPO_PUBLIC_HAPPY_ANDROID_APK_URL),
        iosStoreUrl: sanitizeExternalHttpsUrl(injected?.iosStoreUrl) ?? OFFICIAL_IOS_STORE_URL,
        iosTestFlightUrl:
            sanitizeExternalHttpsUrl(injected?.iosTestFlightUrl) ??
            sanitizeExternalHttpsUrl(process.env.EXPO_PUBLIC_HAPPY_IOS_TESTFLIGHT_URL),
    };
}

/**
 * Validates and normalizes a mobile-reachable Relay URL (preserving HTTPS, non-default ports
 * such as :7100, and path prefixes such as /home-relay while trimming trailing slashes).
 * Rejects loopback hosts because a mobile device cannot reach desktop 127.0.0.1/localhost.
 */
export function normalizeMobileRelayUrl(relayUrl: string): string {
    const normalized = normalizeServerUrl(relayUrl);
    if (isLoopbackServerUrl(normalized)) {
        throw new Error('LOOPBACK_RELAY_NOT_REACHABLE');
    }
    return normalized;
}

/**
 * Parses an ephemeral `happy:///account?<base64url-32-byte-pubkey>` pairing link.
 * Strict 32-byte X25519 public key check preserves protocol compatibility with existing
 * released Web/iOS/Android packages without embedding any long-lived credentials.
 */
export function parseAccountPairingLink(raw: string): AccountPairingParseResult {
    const trimmed = raw.trim();
    if (!trimmed.startsWith(ACCOUNT_PAIR_LINK_PREFIX)) {
        return { ok: false, error: 'INVALID_ACCOUNT_LINK_PREFIX' };
    }
    const keyPart = trimmed.slice(ACCOUNT_PAIR_LINK_PREFIX.length).trim();
    if (!keyPart || !/^[A-Za-z0-9_-]{42,44}={0,2}$/.test(keyPart)) {
        return { ok: false, error: 'INVALID_ACCOUNT_PUBLIC_KEY' };
    }
    try {
        const publicKey = decodeBase64(keyPart, 'base64url');
        if (publicKey.length !== 32) {
            return { ok: false, error: 'INVALID_ACCOUNT_PUBLIC_KEY_LENGTH' };
        }
        return { ok: true, publicKeyBase64Url: keyPart, publicKey };
    } catch {
        return { ok: false, error: 'INVALID_ACCOUNT_PUBLIC_KEY' };
    }
}

import { normalizeServerUrl } from '@slopus/happy-wire/serverUrl';
import { decodeBase64 } from '@/encryption/base64';
import { getInjectedHappyConfig, isLoopbackServerUrl } from './serverConfig';

export const OFFICIAL_ANDROID_STORE_URL = 'https://play.google.com/store/apps/details?id=com.ex3ndr.happy';
export const OFFICIAL_IOS_STORE_URL = 'https://apps.apple.com/us/app/happy-claude-code-client/id6748571505';
export const SERVER_DEEP_LINK_PREFIX = 'happy://server?url=';
export const ACCOUNT_PAIR_LINK_PREFIX = 'happy:///account?';

export interface MobileDownloadConfig {
    androidStoreUrl: string;
    androidApkUrl: string | null;
    iosStoreUrl: string;
    iosTestFlightUrl: string | null;
}

export type ServerConnectParseResult =
    | { ok: true; relayUrl: string; isLoopback: boolean }
    | { ok: false; error: string };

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
 * Builds a credential-free deep link for switching a mobile client to the same Happy Relay.
 * Rejects loopback addresses because a phone cannot reach the desktop's 127.0.0.1/localhost.
 */
export function buildServerConnectDeepLink(relayUrl: string): string {
    const normalized = normalizeServerUrl(relayUrl);
    if (isLoopbackServerUrl(normalized)) {
        throw new Error('LOOPBACK_RELAY_NOT_REACHABLE');
    }
    return `${SERVER_DEEP_LINK_PREFIX}${encodeURIComponent(normalized)}`;
}

/**
 * Parses either a `happy://server?url=...` deep link or a direct HTTP(S) Relay URL
 * (supporting non-default ports like :7100, path prefixes like /home-relay, and trailing slashes).
 */
export function parseServerConnectInput(raw: string): ServerConnectParseResult {
    const trimmed = raw.trim();
    if (!trimmed) {
        return { ok: false, error: 'Server URL cannot be empty' };
    }

    let candidate = trimmed;
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('happy://')) {
        try {
            const parsed = new URL(trimmed);
            const pathPart = `${parsed.hostname}${parsed.pathname}`.replace(/^\/+|\/+$/g, '').toLowerCase();
            if (pathPart !== 'server') {
                return { ok: false, error: 'Not a Happy server configuration link' };
            }
            const param = parsed.searchParams.get('url') ?? parsed.searchParams.get('server');
            if (!param || !param.trim()) {
                return { ok: false, error: 'Missing server URL parameter' };
            }
            candidate = param.trim();
        } catch {
            return { ok: false, error: 'Invalid Happy server link' };
        }
    } else if (lower.startsWith('https://app.happy.engineering/server')) {
        try {
            const parsed = new URL(trimmed);
            const param = parsed.searchParams.get('url') ?? parsed.searchParams.get('server');
            if (!param || !param.trim()) {
                return { ok: false, error: 'Missing server URL parameter' };
            }
            candidate = param.trim();
        } catch {
            return { ok: false, error: 'Invalid Happy server link' };
        }
    }

    try {
        const normalized = normalizeServerUrl(candidate);
        return {
            ok: true,
            relayUrl: normalized,
            isLoopback: isLoopbackServerUrl(normalized),
        };
    } catch (error) {
        return {
            ok: false,
            error: error instanceof TypeError ? 'Invalid URL format' : (error as Error).message,
        };
    }
}

/**
 * Parses an ephemeral `happy:///account?<base64url-32-byte-pubkey>` pairing link.
 * Strict 32-byte X25519 public key check preserves protocol compatibility across Web/iOS/Android.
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

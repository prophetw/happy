import { normalizeServerUrl } from '@slopus/happy-wire/serverUrl';
import { decodeBase64 } from '@/encryption/base64';
import { getPublicRelayUrl, isLoopbackServerUrl } from './serverConfig';

type WindowsFile = { url: string; bytes: number };

export function windowsDownload(release: { installer?: WindowsFile; zip: WindowsFile }) {
    return release.installer
        ? { ...release.installer, filename: 'HappySetup.exe' }
        : { ...release.zip, filename: undefined };
}

export interface WebEntry {
    key: string;
    label: string;
    url: string;
}

/**
 * Derive Web portal entry URL(s) dynamically from the actual configured Relay
 * and current non-loopback browser origin (never hardcoding personal Tailscale hosts).
 */
export function getWebEntries(options?: {
    publicRelayUrl?: string | null;
    currentHref?: string | null;
}): WebEntry[] {
    const entries: WebEntry[] = [];
    const seen = new Set<string>();
    const pushEntry = (key: string, label: string, rawUrl: string) => {
        try {
            const parsed = new URL(rawUrl);
            if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || isLoopbackServerUrl(parsed.origin)) {
                return;
            }
            const url = `${parsed.origin}/happy/`;
            if (seen.has(url)) return;
            seen.add(url);
            entries.push({ key, label, url });
        } catch {
            // Ignore malformed URLs.
        }
    };

    const relayUrl = options && 'publicRelayUrl' in options ? options.publicRelayUrl : getPublicRelayUrl();
    if (relayUrl) {
        pushEntry('public', '当前服务网页版', relayUrl);
    }

    const currentHref = options && 'currentHref' in options
        ? options.currentHref
        : (typeof window !== 'undefined' ? window.location?.href : null);
    if (currentHref) {
        pushEntry('current', '当前访问入口', currentHref);
    }

    return entries;
}

// Keep the link and display metadata pinned to the same verified release.
export const ANDROID_APK = {
    sha256: '121d47dead48d5d4d6b9695dde39fc490794bf5cde05205fcb4d274456954c82',
    sourceSHA: '9750e5a74209a9d3f7e4c6fbefbe0af6be221237',
    url: 'https://szsp.suitbim.com.cn:7100/happy/assets/android/Happy-1.8.0-3-121d47dead48.apk',
    version: '1.8.0',
    versionCode: 3,
    bytes: 295_379_187,
} as const;

/**
 * Natively supported by existing released Happy iOS & Android packages to open the
 * Server Configuration screen directly without requiring a mobile app update.
 */
export const SERVER_SETTINGS_DEEP_LINK = 'happy://server';
export const ACCOUNT_PAIR_LINK_PREFIX = 'happy:///account?';

export type AccountPairingParseResult =
    | { ok: true; publicKeyBase64Url: string; publicKey: Uint8Array }
    | { ok: false; error: string };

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

import { MMKV } from 'react-native-mmkv';
import { normalizeServerUrl } from '@slopus/happy-wire/serverUrl';

// Separate MMKV instance for server config that persists across logouts
const serverConfigStorage = new MMKV({ id: 'server-config' });

const SERVER_KEY = 'custom-server-url';
const LOG_SERVER_KEY = 'log-server-url';
const USE_CUSTOM_SERVER_FOR_VOICE_KEY = 'use-custom-server-for-voice';
const RELAY_IDENTITY_PREFIX = 'relay-identity-v1:';
const DEFAULT_SERVER_URL = 'https://api.cluster-fluster.com';

export interface VerifiedRelayIdentity {
    relayId: string;
    publicKey: string;
    accountId: string;
}

const serverUrlListeners = new Set<() => void>();

export function subscribeServerUrl(listener: () => void): () => void {
    serverUrlListeners.add(listener);
    return () => { serverUrlListeners.delete(listener); };
}

function notifyServerUrlListeners(): void {
    for (const listener of serverUrlListeners) {
        try { listener(); } catch {}
    }
}

function relayIdentityStorageKey(serverUrl: string, accountId: string): string {
    return `${RELAY_IDENTITY_PREFIX}${normalizeServerUrl(serverUrl)}|${accountId}`;
}

export function getVerifiedRelayIdentity(serverUrl: string, accountId: string): VerifiedRelayIdentity | null {
    if (!serverUrl || !accountId) return null;
    try {
        const raw = serverConfigStorage.getString(relayIdentityStorageKey(serverUrl, accountId));
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<VerifiedRelayIdentity> | null;
        if (
            !parsed ||
            typeof parsed.relayId !== 'string' || !parsed.relayId ||
            typeof parsed.publicKey !== 'string' || !parsed.publicKey ||
            parsed.accountId !== accountId
        ) {
            return null;
        }
        return { relayId: parsed.relayId, publicKey: parsed.publicKey, accountId: parsed.accountId };
    } catch {
        return null;
    }
}

export function setVerifiedRelayIdentity(serverUrl: string, identity: VerifiedRelayIdentity): void {
    try {
        serverConfigStorage.set(
            relayIdentityStorageKey(serverUrl, identity.accountId),
            JSON.stringify({
                relayId: identity.relayId,
                publicKey: identity.publicKey,
                accountId: identity.accountId,
            }),
        );
    } catch {
        // Best-effort cache; live probe still verifies on switch.
    }
}

export interface HappyInjectedConfig {
    serverUrl?: string;
    publicRelayUrl?: string;
    defaultProjectDir?: string;
    localProvidersApi?: boolean;
    localDot?: boolean;
    localSetupAvailable?: boolean;
    runtimeMode?: 'windows' | 'wsl2';
    mobileDownloads?: {
        androidStoreUrl?: string;
        androidApkUrl?: string;
        iosStoreUrl?: string;
        iosTestFlightUrl?: string;
    };
}

export function getInjectedHappyConfig(): HappyInjectedConfig | undefined {
    const cfg = (globalThis as { __HAPPY_CONFIG__?: unknown }).__HAPPY_CONFIG__;
    return cfg && typeof cfg === 'object' ? (cfg as HappyInjectedConfig) : undefined;
}

/**
 * Returns true when Happy Web is served by the local Windows client launcher
 * (where /client-setup and /api/local/* are available on the same loopback origin).
 */
export function isLocalClientWeb(): boolean {
    if (typeof window === 'undefined') return false;
    const cfg = getInjectedHappyConfig();
    return Boolean(cfg && (cfg.localSetupAvailable === true || cfg.localProvidersApi === true));
}

export function isLocalDotWeb(): boolean {
    return isLocalClientWeb() && getInjectedHappyConfig()?.runtimeMode === 'windows'
        && getInjectedHappyConfig()?.localDot === true;
}

export function getLocalDefaultProjectDir(): string | null {
    if (typeof window === 'undefined') return null;
    const raw = getInjectedHappyConfig()?.defaultProjectDir;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

export function openLocalClientSetup(): boolean {
    if (!isLocalClientWeb() || typeof window === 'undefined') return false;
    window.location.assign('/client-setup');
    return true;
}

export function isLoopbackServerUrl(url: string): boolean {
    try {
        const host = new URL(url.trim()).hostname.toLowerCase();
        return (
            host === 'localhost' ||
            host === '127.0.0.1' ||
            host === '::1' ||
            host === '[::1]' ||
            host === '0.0.0.0' ||
            /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
            host.endsWith('.localhost')
        );
    } catch {
        return false;
    }
}

export function isDotSetupWeb(): boolean {
    return process.env.EXPO_PUBLIC_DOT_SETUP === '1' && typeof window !== 'undefined';
}

// Only the personal /happy/ export shares these verified gateway origins.
// Never infer an API host from an arbitrary page, launcher or custom server.
function personalGateway() {
    const external = 'https://szsp.suitbim.com.cn:7100/home-relay';
    const injected = getInjectedHappyConfig()?.serverUrl;
    if (typeof window === 'undefined' || !window.location?.pathname?.startsWith('/happy/') ||
        (injected && injected !== external) || process.env.EXPO_PUBLIC_HAPPY_SERVER_URL !== external) return;
    const origin = window.location.origin;
    if (origin === 'https://desktop-8ut4p0p.taild92624.ts.net' || origin === 'http://127.0.0.1:18194') {
        return origin + '/home-relay';
    }
}

export function getDefaultServerUrl(): string {
    if (isDotSetupWeb()) return `${window.location.origin}/home-relay`;
    return personalGateway() ?? normalizeServerUrl(getInjectedHappyConfig()?.serverUrl || process.env.EXPO_PUBLIC_HAPPY_SERVER_URL || DEFAULT_SERVER_URL);
}

/**
 * Returns a mobile-reachable Relay URL (never loopback).
 * Local Windows web launchers proxy via 127.0.0.1 for the desktop browser while
 * injecting the external Relay URL in `publicRelayUrl` so phones can connect.
 */
export function getPublicRelayUrl(): string | null {
    const candidates = [
        getInjectedHappyConfig()?.publicRelayUrl,
        !serverConfigStorage.getString(SERVER_KEY) && personalGateway() ? process.env.EXPO_PUBLIC_HAPPY_SERVER_URL : undefined,
        getServerUrl(),
        process.env.EXPO_PUBLIC_HAPPY_PUBLIC_RELAY_URL,
    ];
    for (const candidate of candidates) {
        if (typeof candidate !== 'string' || !candidate.trim()) continue;
        try {
            const normalized = normalizeServerUrl(candidate);
            if (!isLoopbackServerUrl(normalized)) {
                return normalized;
            }
        } catch {
            continue;
        }
    }
    return null;
}

export function getServerUrl(): string {
    // A selected private run must not silently reuse a previously persisted
    // server (including another loopback run). Production ignores this path.
    if (__DEV__ && process.env.EXPO_PUBLIC_HARNESS_MODE === '1') {
        const configured = process.env.EXPO_PUBLIC_HAPPY_SERVER_URL;
        if (!configured) throw new Error('Harness startup requires its explicit server URL.');
        const parsed = new URL(configured);
        if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname)
            || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
            throw new Error('Harness startup requires a plain loopback HTTP origin.');
        }
        return parsed.origin;
    }
    if (isDotSetupWeb()) return getDefaultServerUrl();
    return normalizeServerUrl(serverConfigStorage.getString(SERVER_KEY) || getDefaultServerUrl());
}

export function rewriteLoopbackHost(url: string): string {
    try {
        const target = new URL(url);
        if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.hostname)) {
            return url;
        }
        const reachable = new URL(getServerUrl());
        target.protocol = reachable.protocol;
        target.host = reachable.host;
        const basePath = reachable.pathname.replace(/\/+$/, '');
        if (basePath && target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) {
            target.pathname = `${basePath}${target.pathname}`;
        }
        return target.toString();
    } catch {
        return url;
    }
}

export function setServerUrl(url: string | null): void {
    if (url && url.trim()) {
        serverConfigStorage.set(SERVER_KEY, normalizeServerUrl(url));
    } else {
        serverConfigStorage.delete(SERVER_KEY);
    }
    notifyServerUrlListeners();
}

export function shouldUseCustomServerForVoice(): boolean {
    return isUsingCustomServer() && serverConfigStorage.getBoolean(USE_CUSTOM_SERVER_FOR_VOICE_KEY) === true;
}

export function setUseCustomServerForVoice(enabled: boolean): void {
    if (enabled) {
        serverConfigStorage.set(USE_CUSTOM_SERVER_FOR_VOICE_KEY, true);
    } else {
        serverConfigStorage.delete(USE_CUSTOM_SERVER_FOR_VOICE_KEY);
    }
}

export function getVoiceServerUrl(): string {
    return shouldUseCustomServerForVoice() ? getServerUrl() : DEFAULT_SERVER_URL;
}

export function getLogServerUrl(): string | null {
    return serverConfigStorage.getString(LOG_SERVER_KEY) ||
           process.env.EXPO_PUBLIC_LOG_SERVER_URL ||
           null;
}

export function setLogServerUrl(url: string | null): void {
    if (url && url.trim()) {
        serverConfigStorage.set(LOG_SERVER_KEY, url.trim());
    } else {
        serverConfigStorage.delete(LOG_SERVER_KEY);
    }
}

export function isUsingCustomServer(): boolean {
    return getServerUrl() !== DEFAULT_SERVER_URL;
}

export function getServerInfo(): { hostname: string; port?: number; isCustom: boolean } {
    const url = getServerUrl();
    const isCustom = isUsingCustomServer();
    
    try {
        const parsed = new URL(url);
        const port = parsed.port ? parseInt(parsed.port) : undefined;
        return {
            hostname: parsed.hostname,
            port,
            isCustom
        };
    } catch {
        // Fallback if URL parsing fails
        return {
            hostname: url,
            port: undefined,
            isCustom
        };
    }
}

export function validateServerUrl(url: string): { valid: boolean; error?: string } {
    if (!url || !url.trim()) {
        return { valid: false, error: 'Server URL cannot be empty' };
    }
    
    try {
        normalizeServerUrl(url);
        return { valid: true };
    } catch (error) {
        return { valid: false, error: error instanceof TypeError ? 'Invalid URL format' : (error as Error).message };
    }
}

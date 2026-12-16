import { normalizeServerUrl } from '@slopus/happy-wire/serverUrl';

export type ServerConnectionResult = { valid: true } | {
    valid: false;
    error: 'connection' | 'timeout' | 'pna' | 'response' | 'server';
};

function isPrivateOrTailnetHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
        host === 'localhost' ||
        host === '::1' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.ts.net')
    ) {
        return true;
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!ipv4) return false;
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    return (
        a === 127 ||
        a === 10 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127)
    );
}

/** Detect likely browser Private/Local Network Access block (public Web page -> private/Tailscale target). */
export function isLikelyBrowserPrivateNetworkBlock(targetUrl: string): boolean {
    if (typeof window === 'undefined' || !window.location?.hostname) return false;
    try {
        const target = new URL(targetUrl);
        if (target.origin === window.location.origin) return false;
        const pageIsPrivate = isPrivateOrTailnetHost(window.location.hostname);
        const targetIsPrivate = isPrivateOrTailnetHost(target.hostname);
        return !pageIsPrivate && targetIsPrivate;
    } catch {
        return false;
    }
}

/** Prefer structured health checks, retaining the banner probe for older servers. */
export async function checkServerConnection(value: string): Promise<ServerConnectionResult> {
    const baseUrl = normalizeServerUrl(value);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
        const health = await fetch(`${baseUrl}/health`, {
            headers: { Accept: 'application/json' },
            signal: controller.signal,
            cache: 'no-store',
        });
        if (health.ok) {
            const body = await health.json();
            return body?.service === 'happy-server' && body?.status === 'ok'
                ? { valid: true }
                : { valid: false, error: 'server' };
        }
        // Do not let a banner hide an unhealthy server (for example health 503).
        if (health.status !== 404 && health.status !== 405) {
            return { valid: false, error: 'response' };
        }
        const response = await fetch(baseUrl, {
            headers: { Accept: 'text/plain' },
            signal: controller.signal,
            cache: 'no-store',
        });
        if (!response.ok) return { valid: false, error: 'response' };
        return (await response.text()).includes('Welcome to Happy Server!')
            ? { valid: true }
            : { valid: false, error: 'server' };
    } catch (error) {
        if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
            return { valid: false, error: 'timeout' };
        }
        if (isLikelyBrowserPrivateNetworkBlock(baseUrl)) {
            return { valid: false, error: 'pna' };
        }
        return { valid: false, error: 'connection' };
    } finally {
        clearTimeout(timeout);
    }
}

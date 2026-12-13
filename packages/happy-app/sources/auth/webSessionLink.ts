import type { AuthCredentials } from './tokenStorage';
import { decodeBase64 } from '@/encryption/base64';

// Carry only a session identifier through the two restore screens. No URL
// supplied by a deep link can become the post-login navigation target.
export function returnSessionId(value: unknown): string | undefined {
    return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

export function sessionAfterLogin(value: unknown) {
    const id = returnSessionId(value);
    return id ? { pathname: '/session/[id]' as const, params: { id } } : '/';
}

// The sync engine starts once. Starting it with a rejected token leaves its
// session-list retry pending forever and prevents a subsequent login.
export async function webSessionCredentials(credentials: AuthCredentials, serverUrl: string) {
    if (typeof credentials.token !== 'string' || !credentials.token) return null;
    try {
        if (decodeBase64(credentials.secret, 'base64url').length !== 32) return null;
    } catch {
        return null;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
        const response = await fetch(`${serverUrl}/v1/account/profile`, {
            headers: { Authorization: `Bearer ${credentials.token}` },
            signal: controller.signal, redirect: 'error', cache: 'no-store',
        });
        if (response.status === 401) return null;
    } catch {
        // A temporary outage is not proof of expiry. Preserve normal offline recovery.
    } finally {
        clearTimeout(timeout);
    }
    return credentials;
}

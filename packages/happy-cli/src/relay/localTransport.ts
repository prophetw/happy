import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeServerUrl } from '@slopus/happy-wire/serverUrl';

// An opt-in in this Happy home binds one host, external URL and credential.
// Keep the external URL in access.key, relay switches and sleep checkpoints.
type Route = { serverUrl: string; token: string; localUrl: string };
let route: Route | undefined;

export function relayTransportUrl(serverUrl: string, token: string): string {
    return route?.serverUrl === serverUrl && route.token === token ? route.localUrl : serverUrl;
}

export function fingerprint(parts: string[]) {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export async function verifyLocalTransport(home: string, serverUrl: string, token: string) {
    route = undefined;
    try {
        const pin = JSON.parse(readFileSync(join(home, 'relay-local.json'), 'utf8'));
        const host = readFileSync('/etc/machine-id', 'utf8').trim();
        const localUrl = normalizeServerUrl(pin.localUrl);
        if (!host || new URL(localUrl).hostname !== '127.0.0.1' ||
            pin.binding !== fingerprint([host, serverUrl, token, localUrl])) return;
        const response = await fetch(localUrl + '/v1/relay', {
            headers: { Authorization: 'Bearer ' + token },
            redirect: 'error', signal: AbortSignal.timeout(2000),
        });
        if (!response.ok) return;
        const { identity } = await response.json() as { identity?: { version: number; relayId: string; publicKey: string; accountId: string } };
        if (identity?.version !== 1 || !identity.accountId || !identity.relayId || !identity.publicKey) return;
        if (pin.identity === fingerprint([identity.relayId, identity.publicKey, identity.accountId])) {
            route = { serverUrl, token, localUrl };
        }
    } catch {
        // Missing, stale or unreachable local gateway: use the original binding.
    }
}

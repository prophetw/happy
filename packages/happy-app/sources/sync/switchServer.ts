import { io } from 'socket.io-client';
import { randomUUID } from 'expo-crypto';
import { type AuthCredentials, TokenStorage } from '@/auth/tokenStorage';
import { authGetToken } from '@/auth/authGetToken';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { apiSocket, getHappyClientId } from './apiSocket';
import { storage } from './storage';
import { getServerUrl, setServerUrl, getDefaultServerUrl } from './serverConfig';
import { queueRelayMigrations, startRelayMigrations, type RelayMigrationParticipant } from './relayMigrations';
import { sync } from './sync';
import { getServerSocketEndpoint, normalizeServerUrl } from '@slopus/happy-wire/serverUrl';
import { loadRegisteredPushToken, clearRelayPersistence } from './persistence';
import { unregisterPushTokenOnce } from './apiPush';
import {
    isSameVerifiedRelay,
    probeRelayEndpoint,
    resolveCurrentRelayIdentity,
    type VerifiedRelayIdentity,
} from './relayIdentity';

export interface SwitchServerCallbacks {
    reload: (credentials: AuthCredentials | null) => Promise<void>;
    onSameRelaySwitch?: (credentials: AuthCredentials) => void;
}

export interface SwitchServerResult {
    mode: 'unchanged' | 'same-relay' | 'cross-relay';
}

let switchInFlight = false;

async function verifyTargetHttpRead(serverUrl: string, token: string, timeoutMs = 10_000): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(`${serverUrl}/v1/sessions`, {
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                'X-Happy-Client': getHappyClientId(),
            },
            signal: controller.signal,
            redirect: 'error',
            cache: 'no-store',
        });
        if (!response.ok) {
            throw new Error(`Target server could not read sessions (HTTP ${response.status}).`);
        }
        const body = await response.json() as { sessions?: unknown } | null;
        if (!body || !Array.isArray(body.sessions)) {
            throw new Error('Target server returned an invalid sessions response.');
        }
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            throw new Error('Timed out while verifying the new server.');
        }
        throw error;
    } finally {
        clearTimeout(timeout);
    }
}

async function verifyTargetSocket(serverUrl: string, token: string, timeoutMs = 15_000): Promise<void> {
    const endpoint = getServerSocketEndpoint(serverUrl);
    const socket = io(endpoint.origin, {
        path: endpoint.path, auth: { token, clientType: 'user-scoped' },
        transports: ['websocket'], reconnection: false, autoConnect: false, forceNew: true,
    });
    try {
        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Cannot connect to the new server.')), timeoutMs);
            socket.once('connect', () => { clearTimeout(timeout); resolve(); });
            socket.once('connect_error', () => { clearTimeout(timeout); reject(new Error('The new server rejected the connection.')); });
            socket.connect();
        });
    } finally {
        socket.disconnect();
    }
}

async function authenticateAndProbeTarget(
    secret: string,
    serverUrl: string,
): Promise<{ token: string; identity: VerifiedRelayIdentity | null }> {
    const token = await authGetToken(decodeBase64(secret, 'base64url'), serverUrl);
    const probe = await probeRelayEndpoint(serverUrl, token);
    return { token, identity: probe.identity };
}

export async function switchServer(
    input: string | null,
    credentials: AuthCredentials | null,
    reloadOrCallbacks: ((credentials: AuthCredentials | null) => Promise<void>) | SwitchServerCallbacks,
): Promise<SwitchServerResult> {
    if (switchInFlight) {
        throw new Error('A server switch is already in progress.');
    }
    const callbacks: SwitchServerCallbacks = typeof reloadOrCallbacks === 'function'
        ? { reload: reloadOrCallbacks }
        : reloadOrCallbacks;

    const serverUrl = normalizeServerUrl(input ?? getDefaultServerUrl());
    const oldServerUrl = getServerUrl();
    if (serverUrl === oldServerUrl) {
        if (input === null) setServerUrl(null);
        return { mode: 'unchanged' };
    }

    switchInFlight = true;
    try {
        if (!credentials) {
            setServerUrl(input === null ? null : serverUrl);
            await callbacks.reload(null);
            return { mode: 'cross-relay' };
        }

        const [{ token, identity: targetIdentity }, oldIdentity] = await Promise.all([
            authenticateAndProbeTarget(credentials.secret, serverUrl),
            resolveCurrentRelayIdentity(oldServerUrl, credentials.token),
        ]);

        // Confirmed same Relay instance (matching Ed25519 key, DB relayId, and account):
        // smoothly switch ONLY this client's HTTP/WS endpoint without touching devices,
        // sessions, history, drafts, push registration, or relay-migrations.
        if (isSameVerifiedRelay(oldIdentity, targetIdentity)) {
            await verifyTargetHttpRead(serverUrl, token);
            const handoff = await apiSocket.prepareEndpoint({ endpoint: serverUrl, token });
            const next: AuthCredentials = { ...credentials, token };
            let savedCredentials = false;
            let savedServerUrl = false;
            let appliedSync = false;
            try {
                if (!await TokenStorage.setCredentials(next)) {
                    throw new Error('Could not save the new server login.');
                }
                savedCredentials = true;
                setServerUrl(input === null ? null : serverUrl);
                savedServerUrl = true;
                sync.applySameRelaySwitch(next, serverUrl);
                appliedSync = true;
                callbacks.onSameRelaySwitch?.(next);
                handoff.commit();
                return { mode: 'same-relay' };
            } catch (error) {
                handoff.abort();
                if (savedServerUrl) setServerUrl(oldServerUrl);
                if (savedCredentials) {
                    if (!await TokenStorage.setCredentials(credentials)) {
                        throw new Error('Could not restore the original login after the switch failed.');
                    }
                }
                if (appliedSync) {
                    sync.applySameRelaySwitch(credentials, oldServerUrl);
                    callbacks.onSameRelaySwitch?.(credentials);
                }
                throw error;
            }
        }

        // Confirmed different Relay, or legacy Relay without verifiable instance identity:
        // keep full cross-Relay isolation and live migration flow.
        await verifyTargetSocket(serverUrl, token);

        const { machines, sessions } = storage.getState();
        const encryption = sync.encryption;
        const dataKey = (key: Uint8Array | null) => key ? encodeBase64(key) : null;
        const participants: RelayMigrationParticipant[] = [
            ...Object.values(machines).filter(machine => machine.active).map(machine => ({
                kind: 'machine' as const, entityId: machine.id,
                name: machine.metadata?.displayName || machine.metadata?.host || machine.id,
                dataKey: dataKey(encryption.getMachineDataKey(machine.id)),
            })),
            ...Object.values(sessions).filter(session => session.active).map(session => ({
                kind: 'session' as const, entityId: session.id,
                name: [session.metadata?.host, session.metadata?.name || session.id].filter(Boolean).join(' / '),
                dataKey: dataKey(encryption.getSessionDataKey(session.id)),
            })),
        ];
        let undoQueue: () => void;
        try {
            undoQueue = await queueRelayMigrations({
                id: randomUUID(), source: { serverUrl: oldServerUrl, token: credentials.token },
                target: { serverUrl, token }, participants, encryption,
            });
        } catch (error) {
            startRelayMigrations(encryption, oldServerUrl);
            throw error;
        }
        const next = { ...credentials, token };
        try {
            if (!await TokenStorage.setCredentials(next)) throw new Error('Could not save the new server login.');
            const pushToken = loadRegisteredPushToken();
            // Old relay cleanup is bounded by unregisterPushTokenOnce and is not
            // a prerequisite for moving the App or reconnecting computers.
            if (pushToken) void unregisterPushTokenOnce(credentials, pushToken, oldServerUrl)
                .catch(() => { console.warn('Relay switched; the old server could not clear its push registration.'); });
            apiSocket.disconnect();
            setServerUrl(input === null ? null : serverUrl);
            clearRelayPersistence();
            await callbacks.reload(next);
            return { mode: 'cross-relay' };
        } catch (error) {
            undoQueue();
            setServerUrl(oldServerUrl);
            if (!await TokenStorage.setCredentials(credentials)) throw new Error('Could not restore the original login after the switch failed.');
            apiSocket.connect();
            startRelayMigrations(encryption, oldServerUrl);
            throw error;
        }
    } finally {
        switchInFlight = false;
    }
}

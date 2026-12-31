import { relayRequest } from './rest/workerTiming';
import axios from 'axios';
import { io } from 'socket.io-client';
import { getServerSocketEndpoint } from '@slopus/happy-wire/serverUrl';
import { decryptMachine, decryptSession, decryptField, type DecryptedMachine, type DecryptedSession, type RawMachine, type RawSession, type RawMessage } from '../api';
import { decodeBase64, encodeBase64, encrypt, decrypt } from '../encryption';
import type { Credentials } from '../credentials';
import type { Connection } from './rest/schema';

import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import type { ResolvedTaskOptions } from './rest/options';

export type TaskResumeContext = {
    grantID?: string;
    directory: string;
    afterSeq: number;
    options?: ResolvedTaskOptions;
    workspace?: { id: string; temporaryDirectory: string; port: number; restriction?: 'text' | 'inspect'; idleSleep?: boolean };
    beforeLaunch: (parked?: boolean, codeBuddySelection?: { model: string; effort: string }) => Promise<void>;
};

export type MessagePage = { messages: { id: string; seq: number; localId: string | null; content: unknown }[]; hasMore: boolean };
export type TransportSession = DecryptedSession & {
    /** Local daemon launch record used to corroborate scheduling ownership after resume. */
    daemonProcessID?: number;
};
export interface Transport {
    resolveDotFile?(text: string, binding: { workspaceId: string; dotId: string }, directory: string,
        sessionID: string, signal?: AbortSignal): Promise<string>;
    machines(): Promise<DecryptedMachine[]>;
    /** Fresh Relay record for a known ID. List-only transports still use pagination. */
    sessionById?(id: string, signal?: AbortSignal): Promise<TransportSession | undefined>;
    sessions(cursor?: string, limit?: number, signal?: AbortSignal): Promise<{ sessions: TransportSession[]; nextCursor: string | null }>;
    /** In-process daemon inventory for scheduling. Remote command authorization still uses Relay metadata. */
    localSessions?(): TransportSession[];
    /** True only when the local process owner can prove the session has stopped. */
    localSessionStopped?(sessionID: string): boolean;
    /** Local daemon only. A handoff is pending until owner exit and metadata are verified. */
    taskSleepState?(sessionID: string, metadata?: unknown): 'pending' | {
        workspaceID: string; grantID: string; userID: string; ownerPid: number; afterSeq: number; throughSeq: number;
    } | undefined;
    /** Private daemon hook. Resolves with the original ID only after its reconnect webhook. */
    resumeSession?(session: TransportSession, context: TaskResumeContext): Promise<string | undefined>;
    /** Owner account's Dot dispatch visibility policy. Absent = offer everything. */
    dispatchModels?(requireFresh?: boolean): Promise<DotDispatchModelsPolicy | undefined>;
    rpc(machine: DecryptedMachine, input: Record<string, unknown>, grant?: Pick<Connection, 'options' | 'codebuddyLaunch'>): Promise<Record<string, unknown>>;
    messages(session: DecryptedSession, cursor: number, limit: number, signal?: AbortSignal): Promise<MessagePage>;
    messagesBefore?(session: DecryptedSession, before: number, limit: number, signal?: AbortSignal): Promise<MessagePage>;
    /** Session-key RPC. A timeout is an uncertain delivery and cannot trigger a queued send. */
    communication?(session: DecryptedSession, input: Record<string, unknown>, beforeSend: () => Promise<void>): Promise<Record<string, unknown>>;
    steer?(session: DecryptedSession, input: Record<string, unknown>, beforeSend: () => Promise<void>): Promise<Record<string, unknown>>;
    send(session: DecryptedSession, requestID: string, text: string, model?: string, speed?: 'standard' | 'fast'): Promise<{ id: string; seq: number }>;
}
export class ControlError extends Error {
    constructor(readonly code: string) { super(code); }
}

/** Existing relay protocol only; never sends decrypted metadata/keys to callers. */
export function relayTransport(serverUrl: string, creds: Credentials): Transport {
    const http = axios.create({ baseURL: serverUrl, timeout: 15_000, headers: {
        Authorization: `Bearer ${creds.token}`, 'X-Happy-Client': 'automation/1',
    } });
    return {
        ...recordMessageTransport(serverUrl, creds.token),
        async machines() {
            const { data } = await http.get<RawMachine[]>('/v1/machines');
            return data.map(m => decryptMachine(m, creds));
        },
        async sessions(cursor, limit = 100, signal) {
            const { data } = await http.get<{ sessions: RawSession[]; nextCursor: string | null }>('/v2/sessions', { params: { cursor, limit }, signal });
            return { sessions: data.sessions.map(s => decryptSession(s, creds)), nextCursor: data.nextCursor };
        },
        async rpc(machine, input) {
            return encryptedRpc(serverUrl, creds.token, machine.encryption, machine.id + ':automation-control', input);
        },
    };
}

async function encryptedRpc(serverUrl: string, token: string, encryption: DecryptedSession['encryption'],
    method: string, input: Record<string, unknown>, beforeSend?: () => Promise<void>) {
    const endpoint = getServerSocketEndpoint(serverUrl);
    const socket = io(endpoint.origin, { path: endpoint.path, auth: { token }, transports: ['websocket'], reconnection: false, autoConnect: false });
    try {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new ControlError('UNAVAILABLE')), 10_000);
            socket.once('connect', () => { clearTimeout(timer); resolve(); });
            socket.once('connect_error', () => { clearTimeout(timer); reject(new ControlError('UNAVAILABLE')); });
            socket.connect();
        });
        await beforeSend?.();
        const params = encodeBase64(encrypt(encryption.key, encryption.variant, input));
        const ack = await socket.timeout(beforeSend ? 5_000 : 60_000).emitWithAck('rpc-call', { method, params });
        if (!ack?.ok || typeof ack.result !== 'string') throw new ControlError('UNAVAILABLE_OR_UNSUPPORTED');
        const result = decrypt(encryption.key, encryption.variant, decodeBase64(ack.result));
        if (!result || typeof result !== 'object' || Array.isArray(result) || !('version' in result) || result.version !== 1) throw new ControlError('UNSUPPORTED_VERSION');
        return result as Record<string, unknown>;
    } finally { socket.close(); }
}

/** Record-key-only transport for a trusted daemon; no account secret is needed. */
export function recordMessageTransport(serverUrl: string, token: string): Required<Pick<Transport, 'messages' | 'messagesBefore' | 'send' | 'steer' | 'communication'>> {
    const http = axios.create({ baseURL: serverUrl, timeout: 15000, maxRedirects: 0, headers: {
        Authorization: `Bearer ${token}`, 'X-Happy-Client': 'automation-worker/1',
    } });
    async function read(session: DecryptedSession, cursor: { after_seq: number } | { before_seq: number }, limit: number, signal?: AbortSignal) {
        const { data } = await relayRequest(() => http.get<{ messages: RawMessage[]; hasMore: boolean }>(`/v3/sessions/${encodeURIComponent(session.id)}/messages`, { params: { ...cursor, limit }, signal }));
        return { hasMore: data.hasMore, messages: data.messages.map(m => ({
            id: m.id, seq: m.seq, localId: m.localId ?? null, content: decryptField(m.content.c, session.encryption),
        })) };
    }
    return {
        messages: (session, cursor, limit, signal) => read(session, { after_seq: cursor }, limit, signal),
        messagesBefore: (session, before, limit, signal) => read(session, { before_seq: before }, limit, signal),
        communication: (session, input, beforeSend) => encryptedRpc(serverUrl, token, session.encryption, session.id + ':communication', input, beforeSend),
        steer: (session, input, beforeSend) => encryptedRpc(serverUrl, token, session.encryption, session.id + ':dot-steer', input, beforeSend),
        async send(session, requestID, text, model?: string, speed?: 'standard' | 'fast') {
            // Keep the dispatch recipient out of model input and chat text.
            const header = /^\[happy-note-v1 ([\w-]{1,128}) ([\da-f-]{36}) ([\da-f-]{36}) ([A-Za-z0-9+/]{43}=)\]\n/.exec(text);
            const noteRoute = header && { workspaceSession: header[1], taskId: header[2], sendId: header[3], publicKey: header[4] };
            if (header) text = text.slice(header[0].length);
            const content = encodeBase64(encrypt(session.encryption.key, session.encryption.variant, {
                // The daemon has already verified and applied the launch selection.
                // Only an explicitly validated continuation model may be carried here;
                // permission mode and effort are never overridden by message metadata.
                role: 'user', content: { type: 'text', text },
                meta: { sentFrom: 'happy-automation', ...(noteRoute ? { noteRoute } : {}), ...(speed ? { speed } : {}), ...(model ? { model, modelOneShot: true } : {}) },
            }));
            const { data } = await relayRequest(() => http.post<{ messages: { id: string; seq: number; localId: string }[] }>(`/v3/sessions/${encodeURIComponent(session.id)}/messages`, {
                messages: [{ content, localId: `automation:${requestID}` }],
            }));
            const message = data.messages.find(m => m.localId === `automation:${requestID}`);
            if (!message) throw new ControlError('INVALID_RELAY_RESPONSE');
            return { id: message.id, seq: message.seq };
        },
    };
}

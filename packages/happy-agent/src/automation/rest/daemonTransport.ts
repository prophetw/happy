import { relayRequest } from './workerTiming';
import axios, { type AxiosInstance } from 'axios';
import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { decryptField, type RawSession } from '../../api';
import type { DecryptedMachine, DecryptedSession } from '../../api';
import { ControlError, recordMessageTransport, type Transport } from '../relay';
import { DotFileInvalidError, resolveDotFile } from './dotFile';
import type { Connection } from './schema';

export type DaemonTransportBindings = {
    serverUrl: string;
    /** Existing in-process daemon identity. Never sent to the gateway or connector. */
    token: string;
    machine: () => DecryptedMachine;
    /** Only records whose per-session keys the daemon already possesses. */
    sessions: () => DecryptedSession[];
    localSessionStopped?: (sessionID: string) => boolean;
    taskSleepState?: Transport['taskSleepState'];
    resumeSession?: Transport['resumeSession'];
    /** Account-level Dot dispatch visibility policy, read by the local daemon. */
    dispatchModels?: (requireFresh?: boolean) => Promise<DotDispatchModelsPolicy | undefined>;
    control: (input: unknown, grant?: Pick<Connection, 'options' | 'codebuddyLaunch'>) => Promise<unknown>;
};
function sessionProcessID(localMetadata: unknown, relayMetadata: unknown, machineID: string): number | undefined {
    const local = localMetadata as { machineId?: unknown; path?: unknown; hostPid?: unknown; startedBy?: unknown; startedFromDaemon?: unknown } | null;
    const relay = relayMetadata as { machineId?: unknown; path?: unknown } | null;
    if (local?.startedBy === 'daemon' && local.startedFromDaemon === true && local.machineId === machineID
        && relay?.machineId === machineID && typeof local.path === 'string' && local.path === relay.path
        && typeof local.hostPid === 'number' && Number.isSafeInteger(local.hostPid) && local.hostPid > 0) return local.hostPid;
    return undefined;
}
/** Adapter seam for run.ts's machine, tracked/persisted session records and existing control callback. */
export function createDaemonTransport(bindings: DaemonTransportBindings): Transport {
    let relay: { serverUrl: string; token: string; http: AxiosInstance; records: ReturnType<typeof recordMessageTransport> } | undefined;
    const currentRelay = () => {
        const { serverUrl, token } = bindings;
        if (!relay || relay.serverUrl !== serverUrl || relay.token !== token) {
            const http = axios.create({ baseURL: serverUrl, timeout: 15000, maxRedirects: 0, headers: { Authorization: `Bearer ${token}`, 'X-Happy-Client': 'automation-worker/1' } });
            relay = { serverUrl, token, http, records: recordMessageTransport(serverUrl, token) };
        }
        return relay;
    };
    function decode(raw: RawSession, local: DecryptedSession, machineID: string) {
        const metadata = decryptField(raw.metadata, local.encryption);
        return { ...local, active: raw.active, activeAt: raw.activeAt, seq: raw.seq,
            metadata, daemonProcessID: sessionProcessID(local.metadata, metadata, machineID),
            agentState: decryptField(raw.agentState, local.encryption) };
    }
    return {
        resolveDotFile: (text, binding, directory, sessionID, signal) =>
            resolveDotFile(text, binding, bindings.machine().encryption.key, async path => {
                const fetch = () => currentRelay().http.get<Buffer>(path, {
                    responseType: 'arraybuffer', maxContentLength: 10 * 1024 * 1024, signal,
                });
                try { return (await relayRequest(fetch)).data; }
                catch (error) {
                    if (axios.isAxiosError(error) && error.response && [400, 401, 403, 404, 410].includes(error.response.status)) {
                        throw new DotFileInvalidError(`Attachment unavailable (${error.response.status})`);
                    }
                    if (signal?.aborted || !axios.isAxiosError(error) || error.response) throw error;
                    return (await relayRequest(fetch)).data;
                }
            }, directory, sessionID),
        messages: (...args) => currentRelay().records.messages(...args),
        messagesBefore: (...args) => currentRelay().records.messagesBefore(...args),
        send: (...args) => currentRelay().records.send(...args),
        communication: (...args) => currentRelay().records.communication(...args),
        steer: (...args) => currentRelay().records.steer(...args),
        machines: async () => [bindings.machine()],
        localSessions: () => bindings.sessions().filter(s => s.encryption.variant === 'dataKey'),
        localSessionStopped: bindings.localSessionStopped,
        taskSleepState: bindings.taskSleepState,
        resumeSession: bindings.resumeSession,
        dispatchModels: bindings.dispatchModels,
        sessionById: async (id, signal) => {
            if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new ControlError('INVALID_REQUEST');
            let raw: RawSession;
            try {
                const { data } = await relayRequest(() => currentRelay().http.get<{ session: RawSession }>(`/v1/sessions/${id}`, { signal }));
                raw = data.session;
            } catch (error) {
                if (axios.isAxiosError(error) && error.response?.status === 404) return undefined;
                throw error;
            }
            if (raw?.id !== id) throw new ControlError('INVALID_RELAY_RESPONSE');
            // Resolve the local record after the network wait, just like the list path.
            const local = bindings.sessions().find(s => s.id === id);
            if (local?.encryption.variant !== 'dataKey') return undefined;
            return decode(raw, local, bindings.machine().id);
        },
        sessions: async (cursor, limit = 100, signal) => {
            if (cursor !== undefined && !/^cursor_v1_[A-Za-z0-9_-]+$/.test(cursor)) throw new ControlError('INVALID_CURSOR');
            const { data } = await relayRequest(() => currentRelay().http.get<{ sessions: RawSession[]; nextCursor: string | null }>('/v2/sessions', { params: { cursor, limit }, signal }));
            const known = new Map(bindings.sessions().map(s => [s.id, s]));
            const machineID = bindings.machine().id;
            return { nextCursor: data.nextCursor, sessions: data.sessions.flatMap(raw => {
                const local = known.get(raw.id); if (!local || local.encryption.variant !== 'dataKey') return [];
                return [decode(raw, local, machineID)];
            }) };

        },
        rpc: async (machine, input, grant) => {
            if (machine.id !== bindings.machine().id || input.version !== 1 || !['capabilities', 'create', 'withdraw-create', 'request', 'status', 'cancel', 'options'].includes(String(input.operation))) throw new ControlError('UNSUPPORTED_VERSION');
            const result = await bindings.control(input, grant);
            if (!result || typeof result !== 'object' || !('version' in result) || result.version !== 1) throw new ControlError('UNSUPPORTED_VERSION');
            return result as Record<string, unknown>;
        },
    };
}

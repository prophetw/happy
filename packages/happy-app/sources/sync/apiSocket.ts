import { io, Socket } from 'socket.io-client';
import { getServerSocketEndpoint } from '@slopus/happy-wire/serverUrl';
import { AppState, Platform } from 'react-native';
import Constants from 'expo-constants';
import { TokenStorage } from '@/auth/tokenStorage';
import { Encryption } from './encryption/encryption';
import { storage } from './storage';

export function getHappyClientId(): string {
    let platform: string = Platform.OS; // 'ios' | 'android' | 'web'
    if (platform === 'web' && typeof window !== 'undefined' && '__TAURI__' in window) {
        platform = 'desktop';
    }
    const version = Constants.expoConfig?.version || '0.0.0';
    return `${platform}/${version}`;
}

/**
 * Compute the current "active" or "background" state for the current platform.
 * Mobile uses AppState. Web/desktop uses document.visibilityState + window focus —
 * "active" means the tab is visible AND has focus, so a backgrounded tab or an
 * unfocused window correctly counts as background and won't suppress mobile pushes.
 */
export function getCurrentAppState(): 'active' | 'background' {
    if (Platform.OS === 'web') {
        if (typeof document === 'undefined') {
            return 'active';
        }
        const visible = document.visibilityState === 'visible';
        const focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
        return visible && focused ? 'active' : 'background';
    }
    return AppState.currentState === 'active' ? 'active' : 'background';
}

//
// Types
//

export interface SyncSocketConfig {
    endpoint: string;
    token: string;
}

export interface SyncSocketState {
    isConnected: boolean;
    connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
    lastError: Error | null;
}

export interface PreparedSocketHandoff {
    commit: () => void;
    abort: () => void;
}

export type SyncSocketListener = (state: SyncSocketState) => void;

// Comfortably past the server's worst honest case: a 15s wait for a
// reconnecting daemon to rejoin the room, then a 30s call.
const RPC_ACK_TIMEOUT_MS = 50_000;
// Session startup: 15s daemon reconnect grace + 50s relay call + transport margin.
const SESSION_STARTUP_RPC_ACK_TIMEOUT_MS = 70_000;

/**
 * Runs one step of an RPC and, if it throws, says which step that was.
 *
 * A TypeError raised inside a minified dependency reads like
 * "undefined is not an object (evaluating 'this.#i')" — true, and useless,
 * because nothing in it says where. The step's name and the throw site's top
 * frame are carried out with the message so the report places itself.
 */
async function labelRpcStep<T>(step: string, run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (error) {
        if (!(error instanceof Error)) throw new Error(`${step}: ${String(error)}`);
        const frame = error.stack?.split('\n')[1]?.trim();
        throw new Error(frame ? `${step}: ${error.message} (at ${frame})` : `${step}: ${error.message}`);
    }
}

//
// Main Class
//

class ApiSocket {

    // State
    private socket: Socket | null = null;
    private config: SyncSocketConfig | null = null;
    private encryption: Encryption | null = null;
    private messageHandlers: Map<string, (data: any) => void> = new Map();
    private reconnectedListeners: Set<() => void> = new Set();
    private statusListeners: Set<(status: 'disconnected' | 'connecting' | 'connected' | 'error') => void> = new Set();
    private currentStatus: 'disconnected' | 'connecting' | 'connected' | 'error' = 'disconnected';

    //
    // Initialization
    //

    initialize(config: SyncSocketConfig, encryption: Encryption) {
        this.config = config;
        this.encryption = encryption;
        this.connect();
    }

    //
    // Connection Management
    //

    private createSocket(config: SyncSocketConfig, options?: { autoConnect?: boolean; forceNew?: boolean }): Socket {
        const endpoint = getServerSocketEndpoint(config.endpoint);
        return io(endpoint.origin, {
            path: endpoint.path,
            // A callback, not an object literal: socket.io re-invokes it for
            // every connect AND reconnect, so appState is read fresh each time.
            // With a literal, a socket that first connected while foregrounded
            // would keep announcing `active` on later reconnects, and the server
            // would suppress pushes for a backgrounded user until the follow-up
            // `app-state` event landed.
            auth: (cb) => cb({
                token: this.config && this.socket && this.config.endpoint === config.endpoint
                    ? this.config.token
                    : config.token,
                clientType: 'user-scoped' as const,
                happyClient: getHappyClientId(),
                appState: getCurrentAppState(),
                viewingSessionId: storage.getState().currentViewingSessionId,
                alwaysPushToPhone: storage.getState().settings.alwaysPushToPhone === true,
            }),
            transports: ['websocket'],
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            reconnectionAttempts: Infinity,
            ...(options?.autoConnect === false ? { autoConnect: false } : {}),
            ...(options?.forceNew ? { forceNew: true } : {}),
        });
    }

    private detachSocket(socket: Socket | null) {
        if (!socket) return;
        socket.removeAllListeners?.();
        socket.offAny?.();
        socket.disconnect();
    }

    connect() {
        if (!this.config || this.socket) {
            return;
        }

        this.updateStatus('connecting');
        const socket = this.createSocket(this.config);
        this.socket = socket;
        this.setupEventHandlers(socket);
    }

    /**
     * Prepare a live WebSocket connection to a verified same-Relay endpoint
     * while keeping the current connection active. On commit, atomically swaps
     * the active socket, silences and closes the previous socket, and triggers
     * reconnect catch-up listeners without ever flashing disconnected/error.
     */
    async prepareEndpoint(config: SyncSocketConfig, timeoutMs = 15_000): Promise<PreparedSocketHandoff> {
        const candidate = this.createSocket(config, { autoConnect: false, forceNew: true });
        let settled = false;
        let committed = false;
        let aborted = false;

        try {
            await new Promise<void>((resolve, reject) => {
                const cleanup = () => {
                    clearTimeout(timer);
                    candidate.off('connect', onConnect);
                    candidate.off('connect_error', onConnectError);
                };
                const onConnect = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve();
                };
                const onConnectError = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(new Error('The new server rejected the connection.'));
                };
                const timer = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(new Error('Cannot connect to the new server.'));
                }, timeoutMs);
                candidate.once('connect', onConnect);
                candidate.once('connect_error', onConnectError);
                candidate.connect();
            });
        } catch (error) {
            this.detachSocket(candidate);
            throw error;
        }

        return {
            commit: () => {
                if (committed || aborted) return;
                committed = true;
                const previous = this.socket;
                this.config = { ...config };
                this.socket = candidate;
                this.setupEventHandlers(candidate);
                this.updateStatus(candidate.connected ? 'connected' : 'connecting');
                if (previous && previous !== candidate) {
                    this.detachSocket(previous);
                }
                if (candidate.connected) {
                    this.reconnectedListeners.forEach(listener => listener());
                }
            },
            abort: () => {
                if (committed || aborted) return;
                aborted = true;
                this.detachSocket(candidate);
            },
        };
    }

    disconnect() {
        const previous = this.socket;
        this.socket = null;
        this.detachSocket(previous);
        this.updateStatus('disconnected');
    }

    //
    // Listener Management
    //

    get recovered() {
        return this.socket?.recovered === true;
    }

    onReconnected = (listener: () => void) => {
        this.reconnectedListeners.add(listener);
        return () => this.reconnectedListeners.delete(listener);
    };

    onStatusChange = (listener: (status: 'disconnected' | 'connecting' | 'connected' | 'error') => void) => {
        this.statusListeners.add(listener);
        // Immediately notify with current status
        listener(this.currentStatus);
        return () => this.statusListeners.delete(listener);
    };

    //
    // Message Handling
    //

    onMessage(event: string, handler: (data: any) => void) {
        this.messageHandlers.set(event, handler);
        return () => this.messageHandlers.delete(event);
    }

    offMessage(event: string, handler: (data: any) => void) {
        this.messageHandlers.delete(event);
    }

    /**
     * The server answers every rpc-call it hears, but an emit made while the
     * socket is down is buffered by socket.io and its ack never arrives, so a
     * bare emitWithAck waits for the rest of the app's life. The server's own
     * budget includes a 15s daemon reconnect grace window, then a 30s ordinary
     * call or a 50s session startup call. Bound the app's wait beyond that so
     * a buffered request cannot leave the caller waiting forever.
     */
    private async rpcCall(method: string, params: unknown): Promise<any> {
        // disconnect() nulls the socket, so this is a state a caller can really
        // reach. Read it once and say what happened, rather than letting a
        // property access on null surface as a TypeError.
        const socket = this.socket;
        if (!socket) {
            throw new Error('Not connected to the server');
        }
        const isSessionStartup = method.endsWith(':spawn-happy-session') || method.endsWith(':resume-happy-session');
        return await socket
            .timeout(isSessionStartup ? SESSION_STARTUP_RPC_ACK_TIMEOUT_MS : RPC_ACK_TIMEOUT_MS)
            .emitWithAck('rpc-call', { method, params })
            .catch(() => {
                throw new Error('The computer did not respond');
            });
    }

    /**
     * RPC call for sessions - uses session-specific encryption
     */
    async sessionRPC<R, A>(sessionId: string, method: string, params: A): Promise<R> {
        const sessionEncryption = this.encryption!.getSessionEncryption(sessionId);
        if (!sessionEncryption) {
            throw new Error(`Session encryption not found for ${sessionId}`);
        }

        // Four unrelated things happen here — encrypt, emit, wait, decrypt —
        // and a raw TypeError out of any of them arrives at the caller saying
        // only what it could not read, never which one was running. Naming the
        // step costs nothing on the way through and turns an unplaceable
        // message into an address.
        const encrypted = await labelRpcStep(
            'encrypting the request',
            () => sessionEncryption.encryptRaw(params),
        );
        const result = await labelRpcStep(
            'sending the request',
            () => this.rpcCall(`${sessionId}:${method}`, encrypted),
        );
        if (result.ok) {
            return await labelRpcStep(
                'reading the answer',
                () => sessionEncryption.decryptRaw(result.result),
            ) as R;
        }
        throw new Error(result.error || 'RPC call failed');
    }

    /**
     * RPC call for machines - uses legacy/global encryption (for now)
     */
    async machineRPC<R, A>(machineId: string, method: string, params: A): Promise<R> {
        const machineEncryption = this.encryption!.getMachineEncryption(machineId);
        if (!machineEncryption) {
            throw new Error(`Machine encryption not found for ${machineId}`);
        }

        const result = await this.rpcCall(
            `${machineId}:${method}`,
            await machineEncryption.encryptRaw(params),
        );

        if (result.ok) {
            return await machineEncryption.decryptRaw(result.result) as R;
        }
        throw new Error(result.error || 'RPC call failed');
    }

    /**
     * Sends app focus state to server for push notification routing.
     * Session focus and the phone preference determine push suppression.
     */
    sendAppState(state: string) {
        this.socket?.emit('app-state', {
            state,
            viewingSessionId: storage.getState().currentViewingSessionId,
            alwaysPushToPhone: storage.getState().settings.alwaysPushToPhone === true,
        });
    }

    send(event: string, data: any) {
        this.socket!.emit(event, data);
        return true;
    }

    async emitWithAck<T = any>(event: string, data: any): Promise<T> {
        if (!this.socket) {
            throw new Error('Socket not connected');
        }
        return await this.socket.emitWithAck(event, data);
    }

    //
    // HTTP Requests
    //

    async request(path: string, options?: RequestInit): Promise<Response> {
        if (!this.config) {
            throw new Error('SyncSocket not initialized');
        }

        const credentials = await TokenStorage.getCredentials();
        if (!credentials) {
            throw new Error('No authentication credentials');
        }

        const url = `${this.config.endpoint}${path}`;
        const headers = {
            'Authorization': `Bearer ${credentials.token}`,
            'X-Happy-Client': getHappyClientId(),
            ...options?.headers
        };

        return fetch(url, {
            ...options,
            headers
        });
    }

    //
    // Token Management
    //

    updateToken(newToken: string) {
        if (this.config && this.config.token !== newToken) {
            this.config.token = newToken;

            if (this.socket) {
                this.disconnect();
                this.connect();
            }
        }
    }

    //
    // Private Methods
    //

    private isVerboseLogging(): boolean {
        try {
            return storage.getState().localSettings.verboseLogging;
        } catch {
            return false;
        }
    }

    private updateStatus(status: 'disconnected' | 'connecting' | 'connected' | 'error') {
        if (this.currentStatus !== status) {
            this.currentStatus = status;
            this.statusListeners.forEach(listener => listener(status));
        }
    }

    private setupEventHandlers(socket: Socket) {
        // Connection events — ignore late events from any previously replaced socket.
        socket.on('connect', () => {
            if (this.socket !== socket) return;
            if (this.isVerboseLogging()) {
                console.log('🔌 SyncSocket: Connected, recovered: ' + socket.recovered);
                console.log('🔌 SyncSocket: Socket ID:', socket.id);
            }
            this.updateStatus('connected');
            if (!socket.recovered) {
                this.reconnectedListeners.forEach(listener => listener());
            }
        });

        socket.on('disconnect', (reason) => {
            if (this.socket !== socket) return;
            if (this.isVerboseLogging()) {
                console.log('🔌 SyncSocket: Disconnected', reason);
            }
            this.updateStatus('disconnected');
        });

        // Error events
        socket.on('connect_error', (error) => {
            if (this.socket !== socket) return;
            if (this.isVerboseLogging()) {
                console.error('🔌 SyncSocket: Connection error', error);
            }
            this.updateStatus('error');
        });

        socket.on('error', (error) => {
            if (this.socket !== socket) return;
            if (this.isVerboseLogging()) {
                console.error('🔌 SyncSocket: Error', error);
            }
            this.updateStatus('error');
        });

        // Message handling
        socket.onAny((event, data) => {
            if (this.socket !== socket) return;
            if (this.isVerboseLogging()) {
                console.log(`📥 SyncSocket: Received event '${event}':`, JSON.stringify(data).substring(0, 200));
            }
            const handler = this.messageHandlers.get(event);
            if (handler) {
                handler(data);
            }
        });
    }
}

//
// Singleton Export
//

export const apiSocket = new ApiSocket();

import type { DotGlobalInstructions, SessionEnvelope } from '@slopus/happy-wire';
import type { Metadata } from '../api/types';
import type { InputItem } from './codexAppServerTypes';
import type { PreparedHostedImage } from './hostedDotAttachments';
import type { HostedDotConfig, HostedState } from './hostedDotState';
import type { HostedModelRetryReason } from './hostedModelRetry';

export type HostedModelOption = {
    code: string;
    value: string;
    description?: string;
    serviceTiers?: string[];
    thinkingLevels: string[];
    defaultThinkingLevel: string;
    isDefault?: boolean;
    /** Explicit underlying model code when `code === 'default'`, avoiding client label parsing. */
    resolvedCode?: string;
};

export type HostedDotInputFailure = { code: string; reason: string; failureKind?: string; retryable?: boolean; retryAt?: string; failureActions?: string[] };
export type HostedDotTerminalTurn = { status: 'completed' | 'failed' | 'interrupted'; failure?: HostedDotInputFailure };
export type HostedDotSettings = { model: string; effort: HostedDotConfig['effort']; speed?: 'standard' | 'fast' };
export type HostedDotInputRow = HostedState['inputs'][number];

export type HostedDotRetryUpdate = {
    reason?: HostedModelRetryReason;
    attempt?: number;
    maxAttempts?: number;
    delayMs?: number;
};

export interface HostedDotBackendHost {
    readonly dir: string;
    readonly config: HostedDotConfig;
    readonly state: HostedState;
    getSettings(): HostedDotSettings;
    reportSpeed?(receipt: NonNullable<Metadata['codexSpeed']>): void;
    getRunningInput(): HostedDotInputRow | undefined;
    isStopping(): boolean;
    hasActiveTurn(): boolean;
    persist(): void;
    notificationTransaction(dispatch: () => void): void;
    addOutput(envelope: SessionEnvelope): boolean;
    finishInput(row: HostedDotInputRow, terminal: HostedDotTerminalTurn): void;
    rejectInput(row: HostedDotInputRow, failure: HostedDotInputFailure): void;
    markUnconfirmed(row: HostedDotInputRow, code: string, showNotice?: boolean): void;
    failureNotice(id: string, text: string, ref?: string): SessionEnvelope;
    beginRetryWait(row: HostedDotInputRow, update: HostedDotRetryUpdate): void;
    clearRetryWait(row?: HostedDotInputRow): void;
    onTurnStarted(row: HostedDotInputRow, turnId: string): void;
    refreshInputStatus(): void;
    onTransportLost(): void;
    wakeLoop(): void;
    saveModelsCatalog(options: HostedModelOption[]): void;
    currentInstructions(global: DotGlobalInstructions): string;
    readGlobalInstructions(): Promise<DotGlobalInstructions>;
    initialInstructions(): Promise<string | undefined>;
    instructionSetting(): string | undefined;
    canRotate(policyChange: boolean): boolean;
    admissionPermits(activeTurn: boolean): boolean;
    readPreparedImages(inputItems: ReadonlyArray<InputItem>): PreparedHostedImage[];
}

export const hostedProjectGatewayNames = (servers: Record<string, unknown>) =>
    Object.keys(servers).filter(name => name.startsWith('happy_mcp-'));

export interface HostedDotBackend {
    readonly runner: 'codex' | 'claude' | 'agy';
    readonly supportsSteering: boolean;
    readonly supportsBootstrap: boolean;
    connect(initialServers: Record<string, unknown>): Promise<void>;
    readModels(): Promise<HostedModelOption[]>;
    recoverNativeThread(initialServers: Record<string, unknown>): Promise<void>;
    reconcileNativeThread(allowTimeoutBlock?: boolean): Promise<void>;
    applyTaskServers(next: Record<string, unknown>, initialServers: Record<string, unknown>): Promise<boolean>;
    ensureProjectGateways?(servers: Record<string, unknown>): Promise<void>;
    rotateNativeThreadIfNeeded(
        taskServers: Record<string, unknown>,
        instructions?: string,
    ): Promise<{ metadataDirty: boolean }>;
    applySettings(next: HostedDotSettings): Promise<void>;
    reconnectAndResume(taskServers: Record<string, unknown>): Promise<boolean>;
    ensureMemoryPolicy(): Promise<void>;
    startTurn(params: {
        row: HostedDotInputRow;
        promptText: string;
        inputItems: InputItem[];
        settings: HostedDotSettings;
    }): Promise<void>;
    steerTurn?(params: {
        row: HostedDotInputRow;
        promptText: string;
        inputItems: InputItem[];
    }): Promise<void>;
    abortTurn(opts?: { gracePeriodMs?: number; forceRestartOnTimeout?: boolean }): Promise<void>;
    describeInputFailure?(error: unknown, phase: 'start' | 'steer' | 'model'): HostedDotInputFailure | null;
    sessionMetadataPatch(settings: HostedDotSettings): Partial<Metadata>;
    sleepReady(): Promise<boolean>;
    disconnect(): Promise<void>;
}

import { z } from 'zod';
import {
    modelProviderProfileSchema,
    modelProvidersStateSchema,
    modelProviderTestResultSchema,
    MODEL_PROVIDER_PRESETS,
    MODEL_PROVIDER_PROTOCOLS,
    MODEL_PROVIDERS_MACHINE_RPC,
    describeProtocolCompatibility,
    describeProviderTestError,
    getCompatibleHarnessesForProtocol,
    getModelProviderPreset,
    isProtocolCompatibleWithHarness,
    sanitizeProviderErrorText,
    validateProviderBaseUrl,
    validateProviderModelId,
    type ModelProviderBindings,
    type ModelProviderHeaderStyle,
    type ModelProviderPreset,
    type ModelProviderPresetId,
    type ModelProviderProfile,
    type ModelProviderProtocol,
    type ModelProvidersRpcRequest,
    type ModelProvidersState,
    type ModelProviderTestResult,
    type ProviderManagedHarness,
} from '@slopus/happy-wire/modelProviders';
import { apiSocket } from './apiSocket';

export {
    MODEL_PROVIDER_PRESETS,
    MODEL_PROVIDER_PROTOCOLS,
    MODEL_PROVIDERS_MACHINE_RPC,
    describeProtocolCompatibility,
    describeProviderTestError,
    getCompatibleHarnessesForProtocol,
    getModelProviderPreset,
    isProtocolCompatibleWithHarness,
    validateProviderBaseUrl,
    validateProviderModelId,
};

export type {
    ModelProviderBindings,
    ModelProviderHeaderStyle,
    ModelProviderPreset,
    ModelProviderPresetId,
    ModelProviderProfile,
    ModelProviderProtocol,
    ModelProvidersRpcRequest,
    ModelProvidersState,
    ModelProviderTestResult,
    ProviderManagedHarness,
};

export interface ExecutorProbeInfo {
    installed: boolean;
    bundled?: boolean;
    path?: string | null;
    version?: string | null;
    authenticated: boolean;
    canListModels?: boolean;
    modelsCount?: number;
    models?: string[];
    modelCatalogStatus?: 'available' | 'empty' | 'unavailable' | 'skipped_unauthenticated';
    executable?: boolean;
    unavailableReason?: string | null;
    authMode?: 'api_key' | 'official_login' | 'none';
    boundProviderId?: string | null;
    boundProviderName?: string | null;
    boundModel?: string | null;
    authSource?: string;
    supportedProtocols?: string[];
}

export interface ProviderEffectStatus {
    mode: 'worker_stopped' | 'immediate_for_new_sessions' | 'restart_recommended';
    workerRunning: boolean;
    pid?: number | null;
    runningSessionCount?: number;
    message: string;
    claudeInstalled?: boolean;
}

export interface LocalProvidersResponse {
    ok: boolean;
    runtimeMode?: 'windows' | 'wsl2';
    state: ModelProvidersState;
    presets?: ModelProviderPreset[];
    executors: {
        codex?: ExecutorProbeInfo;
        claude?: ExecutorProbeInfo;
        agy?: ExecutorProbeInfo;
        codebuddy?: ExecutorProbeInfo;
    };
    effectStatus: ProviderEffectStatus;
    error?: string;
    message?: string;
}

export type ModelProvidersResponse = LocalProvidersResponse;

export type ProviderTarget =
    | { kind: 'machine'; machineId: string }
    | { kind: 'local-launcher' };

export interface SaveLocalProviderPayload {
    id?: string;
    name: string;
    preset: ModelProviderPresetId;
    protocol: ModelProviderProtocol;
    baseUrl: string;
    headerStyle?: ModelProviderHeaderStyle;
    defaultModel: string;
    models: string[];
    disableServerWebSearch?: boolean;
    apiKey?: string;
    clearApiKey?: boolean;
    bindToHarness?: ProviderManagedHarness | 'none';
}

export interface TestLocalProviderPayload {
    profileId?: string;
    protocol: ModelProviderProtocol;
    baseUrl: string;
    headerStyle?: ModelProviderHeaderStyle;
    defaultModel: string;
    apiKey?: string;
}

/**
 * Only return true when explicitly served by the Windows local launcher
 * (`window.__HAPPY_CONFIG__.localProvidersApi === true`).
 * Regular Happy Web (including local dev servers and remote deployments)
 * must use the E2E-encrypted `machineRPC` channel instead of browser localhost.
 */
export function canUseLocalProvidersApi(): boolean {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    const cfg = (globalThis as { __HAPPY_CONFIG__?: unknown }).__HAPPY_CONFIG__;
    return Boolean(
        cfg
        && typeof cfg === 'object'
        && (cfg as { localProvidersApi?: unknown }).localProvidersApi === true,
    );
}

export function getLocalLauncherRuntimeMode(): 'windows' | 'wsl2' {
    if (typeof window === 'undefined') return 'windows';
    const cfg = (globalThis as { __HAPPY_CONFIG__?: unknown }).__HAPPY_CONFIG__;
    if (cfg && typeof cfg === 'object' && (cfg as { runtimeMode?: unknown }).runtimeMode === 'wsl2') {
        return 'wsl2';
    }
    return 'windows';
}

export function parseModelListInput(raw: string): { ok: true; models: string[]; defaultModel: string } | { ok: false; error: string } {
    const parts = raw
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    if (parts.length === 0) {
        return { ok: false, error: '请填写至少一个模型 ID（例如 deepseek-flash）。' };
    }
    const deduped: string[] = [];
    for (const part of parts) {
        const checked = validateProviderModelId(part);
        if (!checked.ok) return { ok: false, error: checked.error };
        if (!deduped.includes(checked.model)) deduped.push(checked.model);
    }
    return { ok: true, models: deduped.slice(0, 64), defaultModel: deduped[0] };
}

function formatMachineRpcError(err: unknown): Error {
    const raw = err instanceof Error ? err.message : String(err ?? 'RPC call failed');
    const clean = sanitizeProviderErrorText(raw);
    if (/method not found|rpc method not available/i.test(clean)) {
        return new Error('目标执行机运行的 Happy Daemon 尚未支持「大模型供应商」加密配置接口（model-providers），请升级该执行机的 Happy CLI / Worker 并重启守护进程。');
    }
    if (/did not respond|not connected|timed out|timeout|target disconnected/i.test(clean)) {
        return new Error('目标执行机未响应加密配置请求，请确认该机器在线且 Happy Daemon / Worker 正在运行。');
    }
    if (/machine encryption not found|unauthorized|forbidden|decrypt/i.test(clean)) {
        return new Error('当前登录态未持有目标执行机的端到端加密密钥或无权访问该执行机，请刷新页面或重新登录后重试。');
    }
    return new Error(clean || '执行机端到端加密配置调用失败。');
}

const executorSchema = z.object({
    installed: z.boolean(),
    authenticated: z.boolean(),
    canListModels: z.boolean().optional(),
    modelsCount: z.number().int().nonnegative().optional(),
    models: z.array(z.string()).optional(),
    modelCatalogStatus: z.enum(['available', 'empty', 'unavailable', 'skipped_unauthenticated']).optional(),
    executable: z.boolean().optional(),
    unavailableReason: z.string().nullish(),
    version: z.string().nullish(),
    authSource: z.string().optional(),
    bundled: z.boolean().optional(),
});

const providerResponseSchema = z.object({
    ok: z.literal(true),
    runtimeMode: z.enum(['windows', 'wsl2']).optional(),
    // The shared storage schema defaults missing profiles to an empty list.
    // A partial RPC response must not look like a successfully loaded empty state.
    state: modelProvidersStateSchema.extend({
        profiles: modelProvidersStateSchema.shape.profiles.removeDefault(),
        bindings: modelProvidersStateSchema.shape.bindings.removeDefault(),
    }),
    executors: z.object({
        codex: executorSchema,
        claude: executorSchema,
        agy: executorSchema.optional(),
        codebuddy: executorSchema.optional(),
    }),
    effectStatus: z.object({
        mode: z.enum(['worker_stopped', 'immediate_for_new_sessions', 'restart_recommended']),
        workerRunning: z.boolean(),
        message: z.string(),
        pid: z.number().int().nullish(),
        runningSessionCount: z.number().int().nonnegative().optional(),
    }),
});
const savedProviderSchema = providerResponseSchema.extend({ profile: modelProviderProfileSchema });

async function callMachineProvidersRpc<T>(
    machineId: string,
    request: ModelProvidersRpcRequest,
): Promise<T> {
    let result: any;
    try {
        result = await apiSocket.machineRPC<any, ModelProvidersRpcRequest>(
            machineId,
            MODEL_PROVIDERS_MACHINE_RPC,
            request,
        );
    } catch (err) {
        throw formatMachineRpcError(err);
    }
    if (typeof result?.error === 'string' && /method not found|rpc method not available/i.test(result.error)) {
        throw formatMachineRpcError(result.error);
    }
    if (result?.ok === false && typeof result.error === 'string') {
        const message = typeof result.message === 'string' && result.message.trim()
            ? sanitizeProviderErrorText(result.message)
            : describeProviderTestError(result.error);
        throw new Error(message);
    }
    const schema = request.action === 'test' ? modelProviderTestResultSchema
        : request.action === 'save' ? savedProviderSchema : providerResponseSchema;
    if (result?.error != null || !schema.safeParse(result).success) {
        throw new Error('执行机返回的供应商数据不完整或格式错误。请重试，若仍失败请检查 Happy CLI / Worker 版本。');
    }
    return result as T;
}

export async function fetchMachineProviders(machineId: string): Promise<ModelProvidersResponse> {
    return callMachineProvidersRpc<ModelProvidersResponse>(machineId, { version: 1, action: 'list' });
}

export async function saveMachineProvider(
    machineId: string,
    payload: SaveLocalProviderPayload,
): Promise<ModelProvidersResponse & { profile: ModelProviderProfile }> {
    return callMachineProvidersRpc<ModelProvidersResponse & { profile: ModelProviderProfile }>(machineId, {
        version: 1,
        action: 'save',
        payload,
    });
}

export async function bindMachineProvider(
    machineId: string,
    harness: ProviderManagedHarness,
    profileId: string | null,
): Promise<ModelProvidersResponse> {
    return callMachineProvidersRpc<ModelProvidersResponse>(machineId, {
        version: 1,
        action: 'bind',
        harness,
        profileId,
    });
}

export async function deleteMachineProvider(
    machineId: string,
    id: string,
): Promise<ModelProvidersResponse> {
    return callMachineProvidersRpc<ModelProvidersResponse>(machineId, {
        version: 1,
        action: 'delete',
        id,
    });
}

export async function testMachineProvider(
    machineId: string,
    payload: TestLocalProviderPayload,
): Promise<ModelProviderTestResult> {
    return callMachineProvidersRpc<ModelProviderTestResult>(
        machineId,
        { version: 1, action: 'test', payload },
    );
}

async function localJsonRequest<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(path, {
        cache: 'no-store',
        redirect: 'error',
        ...init,
        headers: {
            ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
            ...(init?.headers ?? {}),
        },
    });
    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) {
        const errCode = parsed?.error || `HTTP_${res.status}`;
        const errMsg = parsed?.message || describeProviderTestError(errCode, res.status);
        throw new Error(errMsg);
    }
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('本机配置接口返回格式无效。');
    }
    return parsed as T;
}

export async function fetchLocalProviders(): Promise<LocalProvidersResponse> {
    return localJsonRequest<LocalProvidersResponse>('/api/local/providers', { method: 'GET' });
}

export async function saveLocalProvider(payload: SaveLocalProviderPayload): Promise<LocalProvidersResponse & { profile: ModelProviderProfile }> {
    return localJsonRequest<LocalProvidersResponse & { profile: ModelProviderProfile }>('/api/local/providers', {
        method: 'POST',
        body: JSON.stringify(payload),
    });
}

export async function bindLocalProvider(
    harness: ProviderManagedHarness,
    profileId: string | null,
): Promise<LocalProvidersResponse> {
    return localJsonRequest<LocalProvidersResponse>('/api/local/providers/bind', {
        method: 'POST',
        body: JSON.stringify({ harness, profileId }),
    });
}

export async function deleteLocalProvider(id: string): Promise<LocalProvidersResponse> {
    return localJsonRequest<LocalProvidersResponse>('/api/local/providers/delete', {
        method: 'POST',
        body: JSON.stringify({ id }),
    });
}

export async function testLocalProvider(payload: TestLocalProviderPayload): Promise<ModelProviderTestResult> {
    return localJsonRequest<ModelProviderTestResult>('/api/local/providers/test', {
        method: 'POST',
        body: JSON.stringify(payload),
    });
}

export async function fetchProvidersForTarget(target: ProviderTarget): Promise<ModelProvidersResponse> {
    return target.kind === 'machine'
        ? fetchMachineProviders(target.machineId)
        : fetchLocalProviders();
}

export async function saveProviderForTarget(
    target: ProviderTarget,
    payload: SaveLocalProviderPayload,
): Promise<ModelProvidersResponse & { profile: ModelProviderProfile }> {
    return target.kind === 'machine'
        ? saveMachineProvider(target.machineId, payload)
        : saveLocalProvider(payload);
}

export async function bindProviderForTarget(
    target: ProviderTarget,
    harness: ProviderManagedHarness,
    profileId: string | null,
): Promise<ModelProvidersResponse> {
    return target.kind === 'machine'
        ? bindMachineProvider(target.machineId, harness, profileId)
        : bindLocalProvider(harness, profileId);
}

export async function deleteProviderForTarget(
    target: ProviderTarget,
    id: string,
): Promise<ModelProvidersResponse> {
    return target.kind === 'machine'
        ? deleteMachineProvider(target.machineId, id)
        : deleteLocalProvider(id);
}

export async function testProviderForTarget(
    target: ProviderTarget,
    payload: TestLocalProviderPayload,
): Promise<ModelProviderTestResult> {
    return target.kind === 'machine'
        ? testMachineProvider(target.machineId, payload)
        : testLocalProvider(payload);
}

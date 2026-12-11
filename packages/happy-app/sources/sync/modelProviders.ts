import {
    MODEL_PROVIDER_PRESETS,
    MODEL_PROVIDER_PROTOCOLS,
    describeProtocolCompatibility,
    describeProviderTestError,
    getCompatibleHarnessesForProtocol,
    getModelProviderPreset,
    isLoopbackHostname,
    isProtocolCompatibleWithHarness,
    validateProviderBaseUrl,
    validateProviderModelId,
    type ModelProviderBindings,
    type ModelProviderHeaderStyle,
    type ModelProviderPreset,
    type ModelProviderPresetId,
    type ModelProviderProfile,
    type ModelProviderProtocol,
    type ModelProvidersState,
    type ModelProviderTestResult,
    type ProviderManagedHarness,
} from '@slopus/happy-wire/modelProviders';

export {
    MODEL_PROVIDER_PRESETS,
    MODEL_PROVIDER_PROTOCOLS,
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
    authMode?: 'api_key' | 'official_login';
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
    message: string;
    claudeInstalled?: boolean;
}

export interface LocalProvidersResponse {
    ok: boolean;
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
}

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

export function canUseLocalProvidersApi(): boolean {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    const cfg = (globalThis as { __HAPPY_CONFIG__?: unknown }).__HAPPY_CONFIG__;
    if (cfg && typeof cfg === 'object' && (cfg as { localProvidersApi?: unknown }).localProvidersApi === true) {
        return true;
    }
    try {
        return isLoopbackHostname(new URL(window.location.origin).hostname);
    } catch {
        return false;
    }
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

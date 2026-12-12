import { z } from 'zod';

/**
 * Shared model provider contracts for Happy Web settings, Windows first-run
 * setup, WSL2 worker bootstrap, and Hosted Dot provider projection.
 *
 * Security invariants:
 * - Raw API keys never belong in non-secret profile snapshots or logs.
 * - Protocols are explicit; no harness silently falls back to an unsupported
 *   wire API.
 * - Base URLs must be clean https:// URLs (or loopback http:// for local
 *   proxies) with no embedded credentials, query string, or hash.
 */

export const MODEL_PROVIDER_PROTOCOLS = [
    'openai-responses',
    'anthropic-messages',
    'openai-chat',
] as const;
export type ModelProviderProtocol = typeof MODEL_PROVIDER_PROTOCOLS[number];

export const MODEL_PROVIDER_AUTH_MODES = ['api_key', 'official_login'] as const;
export type ModelProviderAuthMode = typeof MODEL_PROVIDER_AUTH_MODES[number];

export const MODEL_PROVIDER_PRESET_IDS = [
    'deepseek-codex',
    'deepseek-claude',
    'openai',
    'anthropic',
    'custom',
] as const;
export type ModelProviderPresetId = typeof MODEL_PROVIDER_PRESET_IDS[number];

export const MODEL_PROVIDER_HEADER_STYLES = ['bearer', 'x-api-key'] as const;
export type ModelProviderHeaderStyle = typeof MODEL_PROVIDER_HEADER_STYLES[number];

export const PROVIDER_MANAGED_HARNESSES = ['codex', 'claude'] as const;
export type ProviderManagedHarness = typeof PROVIDER_MANAGED_HARNESSES[number];

export const MODEL_PROVIDER_LAUNCH_MODEL_REGEX = /^[A-Za-z0-9_.:\[\]() -]{1,256}$/;

export const HARNESS_SUPPORTED_PROTOCOLS: Readonly<Record<ProviderManagedHarness, readonly ModelProviderProtocol[]>> = Object.freeze({
    codex: ['openai-responses'],
    claude: ['anthropic-messages'],
});

export interface ModelProviderPreset {
    id: ModelProviderPresetId;
    label: string;
    vendor: 'deepseek' | 'openai' | 'anthropic' | 'custom';
    description: string;
    protocol: ModelProviderProtocol;
    defaultBaseUrl: string;
    headerStyle: ModelProviderHeaderStyle;
    defaultModel: string;
    suggestedModels: readonly string[];
    disableServerWebSearch?: boolean;
    docsUrl?: string;
}

export const MODEL_PROVIDER_PRESETS: readonly ModelProviderPreset[] = Object.freeze([
    {
        id: 'deepseek-codex',
        label: 'DeepSeek (Codex / OpenAI Responses)',
        vendor: 'deepseek',
        description: '直连 DeepSeek 官方 Responses 端点，复用 Windows 包内置 Codex，填 Key 即可使用。',
        protocol: 'openai-responses',
        defaultBaseUrl: 'https://api.deepseek.com',
        headerStyle: 'bearer',
        defaultModel: 'deepseek-flash',
        suggestedModels: ['deepseek-flash', 'deepseek-v4-pro'],
        disableServerWebSearch: true,
        docsUrl: 'https://api-docs.deepseek.com/quick_start/agent_integrations/codex/',
    },
    {
        id: 'deepseek-claude',
        label: 'DeepSeek (Claude Code / Anthropic Messages)',
        vendor: 'deepseek',
        description: '直连 DeepSeek 官方 Anthropic 兼容端点，需在执行机安装 Claude Code。',
        protocol: 'anthropic-messages',
        defaultBaseUrl: 'https://api.deepseek.com/anthropic',
        headerStyle: 'bearer',
        defaultModel: 'deepseek-flash',
        suggestedModels: ['deepseek-flash', 'deepseek-v4-pro'],
        docsUrl: 'https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code/',
    },
    {
        id: 'openai',
        label: 'OpenAI (Codex / OpenAI Responses)',
        vendor: 'openai',
        description: 'OpenAI 官方 API 平台（按 Token 计费，与 ChatGPT Plus/Pro 订阅分账）。',
        protocol: 'openai-responses',
        defaultBaseUrl: 'https://api.openai.com/v1',
        headerStyle: 'bearer',
        defaultModel: 'gpt-6.1-sol',
        suggestedModels: ['gpt-6.1-sol', 'gpt-6.2-sol'],
        docsUrl: 'https://platform.openai.com/docs/api-reference/responses',
    },
    {
        id: 'anthropic',
        label: 'Anthropic (Claude Code / Messages)',
        vendor: 'anthropic',
        description: 'Anthropic Console 官方 API（按 Token 计费，与 Claude Pro/Max 订阅分账）。',
        protocol: 'anthropic-messages',
        defaultBaseUrl: 'https://api.anthropic.com',
        headerStyle: 'x-api-key',
        defaultModel: 'default',
        suggestedModels: ['default', 'claude-sonnet-4-5', 'claude-opus-4-1'],
        docsUrl: 'https://docs.anthropic.com/en/api/messages',
    },
    {
        id: 'custom',
        label: '自定义供应商 / 兼容网关',
        vendor: 'custom',
        description: '填写自定义 Base URL、协议与模型；仅匹配执行器原生支持的协议，不做静默降级。',
        protocol: 'openai-responses',
        defaultBaseUrl: '',
        headerStyle: 'bearer',
        defaultModel: '',
        suggestedModels: [],
    },
]);

export function getModelProviderPreset(id: string): ModelProviderPreset | undefined {
    return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === id);
}

export function getCompatibleHarnessesForProtocol(protocol: ModelProviderProtocol): ProviderManagedHarness[] {
    return PROVIDER_MANAGED_HARNESSES.filter((harness) =>
        HARNESS_SUPPORTED_PROTOCOLS[harness].includes(protocol),
    );
}

export function isProtocolCompatibleWithHarness(
    protocol: ModelProviderProtocol,
    harness: ProviderManagedHarness,
): boolean {
    return HARNESS_SUPPORTED_PROTOCOLS[harness].includes(protocol);
}

export function describeProtocolCompatibility(protocol: ModelProviderProtocol): {
    compatibleHarnesses: ProviderManagedHarness[];
    summary: string;
} {
    if (protocol === 'openai-responses') {
        return {
            compatibleHarnesses: ['codex'],
            summary: '可直接驱动 Codex CLI（OpenAI Responses）；Claude Code 无法直连此协议。',
        };
    }
    if (protocol === 'anthropic-messages') {
        return {
            compatibleHarnesses: ['claude'],
            summary: '可直接驱动 Claude Code（Anthropic Messages）；Codex CLI 无法直连此协议。',
        };
    }
    return {
        compatibleHarnesses: [],
        summary: 'OpenAI Chat Completions (/v1/chat/completions) 无法直连 Codex CLI（仅支持 Responses）或 Claude Code（仅支持 Anthropic Messages），仅用于连通测试或前置外部协议转换网关。',
    };
}

export function isLoopbackHostname(hostname: string): boolean {
    const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    return (
        h === 'localhost'
        || h === '127.0.0.1'
        || h === '::1'
        || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
        || h.endsWith('.localhost')
    );
}

function isMetadataOrBlockedHost(hostname: string): boolean {
    const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    return (
        h === '0.0.0.0'
        || h === '::'
        || h === '169.254.169.254'
        || h === 'metadata.google.internal'
        || h === 'metadata'
        || /^169\.254\./.test(h)
        || /^fe80:/i.test(h)
    );
}

const KNOWN_ENDPOINT_SUFFIXES = [
    '/v1/messages',
    '/messages',
    '/v1/responses',
    '/responses',
    '/v1/chat/completions',
    '/chat/completions',
] as const;

export type BaseUrlValidationResult =
    | { ok: true; normalizedUrl: string; origin: string; warning?: string }
    | { ok: false; code: string; error: string };

/**
 * Validates and normalizes a model provider Base URL.
 * Rejects non-HTTPS non-loopback URLs, embedded credentials, queries, hashes,
 * control characters, cloud metadata IPs, and accidental full endpoint suffixes.
 */
export function validateProviderBaseUrl(
    rawUrl: string,
    protocol?: ModelProviderProtocol,
): BaseUrlValidationResult {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) {
        return { ok: false, code: 'BASE_URL_REQUIRED', error: '请填写 Base URL。' };
    }
    if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
        return { ok: false, code: 'INVALID_BASE_URL', error: 'Base URL 不能包含空白或控制字符。' };
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return { ok: false, code: 'INVALID_BASE_URL', error: 'Base URL 格式无效，请填写完整的 https:// 地址。' };
    }
    if (parsed.username || parsed.password) {
        return { ok: false, code: 'BASE_URL_CREDENTIALS_FORBIDDEN', error: 'Base URL 不允许内嵌用户名或密码。' };
    }
    if (parsed.search || parsed.hash) {
        return { ok: false, code: 'BASE_URL_QUERY_FORBIDDEN', error: 'Base URL 不允许携带 query 参数或 #hash。' };
    }
    if (isMetadataOrBlockedHost(parsed.hostname)) {
        return { ok: false, code: 'BASE_URL_HOST_BLOCKED', error: '禁止向本机未指定地址或云元数据地址发送凭证。' };
    }
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp = parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname);
    if (!isHttps && !isLoopbackHttp) {
        return {
            ok: false,
            code: 'BASE_URL_HTTPS_REQUIRED',
            error: 'Base URL 必须使用 https://（仅本机代理允许 http://127.0.0.1 或 http://localhost）。',
        };
    }

    const cleanedPath = parsed.pathname.replace(/\/+$/, '');
    const lowerPath = cleanedPath.toLowerCase();
    for (const suffix of KNOWN_ENDPOINT_SUFFIXES) {
        if (lowerPath.endsWith(suffix)) {
            const suggested = `${parsed.origin}${cleanedPath.slice(0, cleanedPath.length - suffix.length)}`;
            return {
                ok: false,
                code: 'BASE_URL_CONTAINS_ENDPOINT_SUFFIX',
                error: `Base URL 不应包含具体接口路径 "${suffix}"，请填写前缀地址（例如 ${suggested || parsed.origin}）。`,
            };
        }
    }

    let warning: string | undefined;
    if (protocol === 'anthropic-messages' && lowerPath.endsWith('/v1')) {
        warning = 'Anthropic SDK 会自动拼接 /v1/messages，通常 Base URL 不应以 /v1 结尾（如 https://api.deepseek.com/anthropic）。';
    }

    const normalizedUrl = cleanedPath ? `${parsed.origin}${cleanedPath}` : parsed.origin;
    return { ok: true, normalizedUrl, origin: parsed.origin, ...(warning ? { warning } : {}) };
}

export function maskApiKeyHint(apiKey: string | null | undefined): string | undefined {
    const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!trimmed) return undefined;
    if (trimmed.length < 12) return '****';
    const prefix = trimmed.startsWith('sk-ant-')
        ? 'sk-ant-'
        : trimmed.startsWith('sk-')
            ? 'sk-'
            : trimmed.slice(0, 3);
    const suffix = trimmed.slice(-4);
    return `${prefix}****${suffix}`;
}

export function sanitizeProviderErrorText(raw: string): string {
    return String(raw ?? '')
        .replace(/Bearer\s+[A-Za-z0-9._~+/-]{8,}/gi, 'Bearer [REDACTED]')
        .replace(/sk-(?:ant-)?[A-Za-z0-9_-]{12,}/g, 'sk-[REDACTED]')
        .replace(/(x-api-key|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1: [REDACTED]')
        .slice(0, 400);
}

export function validateProviderModelId(model: string): { ok: true; model: string } | { ok: false; error: string } {
    const trimmed = String(model ?? '').trim();
    if (!trimmed) {
        return { ok: false, error: '请填写至少一个模型 ID。' };
    }
    if (trimmed.includes('/')) {
        return {
            ok: false,
            error: '模型 ID 不能包含 "/"（为兼容现有手机端与派发校验，请填不含斜杠的模型名，如 deepseek-flash）。',
        };
    }
    if (!MODEL_PROVIDER_LAUNCH_MODEL_REGEX.test(trimmed)) {
        return {
            ok: false,
            error: '模型 ID 包含非法字符（仅支持字母、数字及 _ . : [ ] ( ) - 与空格，长度 1-256）。',
        };
    }
    return { ok: true, model: trimmed };
}

export const modelProviderProtocolSchema = z.enum(MODEL_PROVIDER_PROTOCOLS);
export const modelProviderAuthModeSchema = z.enum(MODEL_PROVIDER_AUTH_MODES);
export const modelProviderPresetIdSchema = z.enum(MODEL_PROVIDER_PRESET_IDS);
export const modelProviderHeaderStyleSchema = z.enum(MODEL_PROVIDER_HEADER_STYLES);

export const modelProviderProfileSchema = z.object({
    id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    name: z.string().trim().min(1).max(80),
    preset: modelProviderPresetIdSchema,
    authMode: modelProviderAuthModeSchema,
    protocol: modelProviderProtocolSchema,
    baseUrl: z.string().max(512),
    headerStyle: modelProviderHeaderStyleSchema.default('bearer'),
    defaultModel: z.string().regex(MODEL_PROVIDER_LAUNCH_MODEL_REGEX),
    models: z.array(z.string().regex(MODEL_PROVIDER_LAUNCH_MODEL_REGEX)).min(1).max(64),
    disableServerWebSearch: z.boolean().optional(),
    hasApiKey: z.boolean(),
    apiKeyHint: z.string().max(32).optional(),
    updatedAt: z.string().min(1).max(64),
}).strict();
export type ModelProviderProfile = z.infer<typeof modelProviderProfileSchema>;

export const modelProviderBindingsSchema = z.object({
    codex: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).nullable().default(null),
    claude: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).nullable().default(null),
}).strict();
export type ModelProviderBindings = z.infer<typeof modelProviderBindingsSchema>;

export const modelProvidersStateSchema = z.object({
    version: z.literal(1),
    generation: z.number().int().nonnegative().default(1),
    profiles: z.array(modelProviderProfileSchema).max(32).default([]),
    bindings: modelProviderBindingsSchema.default({ codex: null, claude: null }),
    migratedFromLegacy: z.boolean().optional(),
    updatedAt: z.string().min(1).max(64),
}).strict();
export type ModelProvidersState = z.infer<typeof modelProvidersStateSchema>;

export const modelProviderSaveInputSchema = z.object({
    id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
    name: z.string().trim().min(1).max(80),
    preset: modelProviderPresetIdSchema,
    protocol: modelProviderProtocolSchema,
    baseUrl: z.string().max(512),
    headerStyle: modelProviderHeaderStyleSchema.optional(),
    defaultModel: z.string().min(1).max(256),
    models: z.array(z.string().min(1).max(256)).max(64).optional(),
    disableServerWebSearch: z.boolean().optional(),
    apiKey: z.string().max(4096).optional(),
    clearApiKey: z.boolean().optional(),
    confirmOriginChange: z.boolean().optional(),
    bindToHarness: z.enum(['codex', 'claude', 'none']).optional(),
}).strict();
export type ModelProviderSaveInput = z.infer<typeof modelProviderSaveInputSchema>;

export const MODEL_PROVIDERS_MACHINE_RPC = 'model-providers';

export const modelProviderTestInputSchema = z.object({
    profileId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
    protocol: modelProviderProtocolSchema,
    baseUrl: z.string().max(512),
    headerStyle: modelProviderHeaderStyleSchema.optional(),
    defaultModel: z.string().min(1).max(256),
    apiKey: z.string().max(4096).optional(),
}).strict();
export type ModelProviderTestInput = z.infer<typeof modelProviderTestInputSchema>;

export const modelProvidersRpcRequestSchema = z.discriminatedUnion('action', [
    z.object({ version: z.literal(1), action: z.literal('list') }).strict(),
    z.object({ version: z.literal(1), action: z.literal('save'), payload: modelProviderSaveInputSchema }).strict(),
    z.object({
        version: z.literal(1),
        action: z.literal('bind'),
        harness: z.enum(PROVIDER_MANAGED_HARNESSES),
        profileId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).nullable(),
    }).strict(),
    z.object({
        version: z.literal(1),
        action: z.literal('delete'),
        id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    }).strict(),
    z.object({ version: z.literal(1), action: z.literal('test'), payload: modelProviderTestInputSchema }).strict(),
]);
export type ModelProvidersRpcRequest = z.infer<typeof modelProvidersRpcRequestSchema>;

export const modelProviderTestResultSchema = z.object({
    ok: z.boolean(),
    code: z.string(),
    message: z.string(),
    httpStatus: z.number().int().nullable().optional(),
    latencyMs: z.number().int().nonnegative().optional(),
    endpointTested: z.string().optional(),
    protocol: modelProviderProtocolSchema,
    compatibleHarnesses: z.array(z.enum(PROVIDER_MANAGED_HARNESSES)),
    detectedModels: z.array(z.string()).optional(),
});
export type ModelProviderTestResult = z.infer<typeof modelProviderTestResultSchema>;

export function describeProviderTestError(
    code: string,
    httpStatus?: number | null,
    detail?: string,
): string {
    const safeDetail = detail ? sanitizeProviderErrorText(detail) : '';
    const suffix = safeDetail ? `（${safeDetail}）` : '';
    switch (code) {
        case 'AUTH_FAILED_401':
            return 'API Key 无效或已失效（HTTP 401）。请核对密钥是否完整复制、未在控制台吊销，且与当前 Base URL 属于同一供应商。';
        case 'INSUFFICIENT_BALANCE_402':
            return '账户 API 余额不足（HTTP 402）。消费网页聊天与 API 余额相互独立，请前往对应开放平台充值后重试。';
        case 'FORBIDDEN_403':
            return `当前凭证无权访问该模型或接口（HTTP 403）。请检查账号权限或地区限制；不要把订阅登录转发到自定义 Base URL${suffix}。`;
        case 'ENDPOINT_MISMATCH_404':
            return '接口路径不匹配（HTTP 404）。请检查 Base URL 与所选协议是否一致（如 DeepSeek 接 Codex 填 https://api.deepseek.com + OpenAI Responses；接 Claude Code 填 https://api.deepseek.com/anthropic + Anthropic Messages）。';
        case 'INVALID_MODEL_400':
            return `模型名或请求参数不被供应商接受（HTTP 400）。请确认模型 ID 拼写正确（如 DeepSeek 用 deepseek-flash 或 deepseek-v4-pro）${suffix}。`;
        case 'RATE_LIMITED_429':
            return '触发供应商限流或并发上限（HTTP 429）。请稍后重试或切换其他可用模型。';
        case 'UPSTREAM_OVERLOADED_529':
            return '供应商服务暂时过载（HTTP 529）。请稍后重试。';
        case 'PROTOCOL_RESPONSE_MISMATCH':
            return `目标地址返回了 HTTP ${httpStatus ?? 200}，但响应内容不符合所选协议格式（可能填成了网页登录页或协议不匹配）${suffix}。`;
        case 'REDIRECT_FORBIDDEN':
            return '目标 Base URL 返回了重定向（3xx）。为防止把 API Key 重定向发送到第三方主机，连接测试已拒绝跟随重定向，请填写最终规范 HTTPS 地址。';
        case 'ORIGIN_CHANGED_REQUIRES_API_KEY':
            return '检测到 Base URL 的主机/域名已变更。为防止把旧供应商的 API Key 误发到新主机，请重新输入新主机的 API Key。';
        case 'PROTOCOL_HARNESS_INCOMPATIBLE':
            return '当前所选协议无法被该执行器直连。Codex 仅支持 OpenAI Responses，Claude Code 仅支持 Anthropic Messages；OpenAI Chat Completions 需外部协议转换网关。';
        case 'API_KEY_REQUIRED':
            return '请先输入 API Key（或先保存带密钥的供应商配置）。';
        case 'NETWORK_TIMEOUT':
            return '连接测试超时。请检查本机/WSL2 网络、代理设置或目标 Base URL 是否可达。';
        case 'TLS_ERROR':
            return `TLS 证书校验失败。如使用企业/测试私有 HTTPS，请先配置自定义 CA 证书${suffix}。`;
        default:
            return `连接测试失败（${code}${httpStatus ? ` / HTTP ${httpStatus}` : ''}）${suffix}。`;
    }
}

export interface HostedDotProviderProjection {
    runner: ProviderManagedHarness;
    provider: string;
    providerConfig: Record<string, string | boolean>;
    environment: string[];
    model: string;
}

/**
 * Projects a unified provider profile to the exact strict providerConfig shape
 * already consumed by Hosted Dot (`hostedDotState.ts` / `hostedDotMain.ts` /
 * `hostedClaudeRunner.ts`), without bypassing config hashing or auth boundaries.
 */
export function projectHostedDotProviderConfig(
    profile: Pick<ModelProviderProfile, 'id' | 'name' | 'protocol' | 'baseUrl' | 'headerStyle' | 'defaultModel'>,
    targetRunner: ProviderManagedHarness,
): HostedDotProviderProjection {
    if (!isProtocolCompatibleWithHarness(profile.protocol, targetRunner)) {
        throw new Error('PROTOCOL_HARNESS_INCOMPATIBLE');
    }
    const baseCheck = validateProviderBaseUrl(profile.baseUrl, profile.protocol);
    if (!baseCheck.ok) {
        throw new Error(baseCheck.code);
    }
    const providerKey = profile.id.replace(/[^A-Za-z0-9_-]/g, '_');
    if (targetRunner === 'codex') {
        return {
            runner: 'codex',
            provider: providerKey,
            providerConfig: {
                [`model_providers.${providerKey}.name`]: profile.name,
                [`model_providers.${providerKey}.base_url`]: baseCheck.normalizedUrl,
                [`model_providers.${providerKey}.wire_api`]: 'responses',
                [`model_providers.${providerKey}.env_key`]: 'OPENAI_API_KEY',
            },
            environment: ['OPENAI_API_KEY'],
            model: profile.defaultModel,
        };
    }
    const authEnvKey = profile.headerStyle === 'x-api-key' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN';
    return {
        runner: 'claude',
        provider: providerKey,
        providerConfig: {
            base_url: baseCheck.normalizedUrl,
        },
        environment: [authEnvKey],
        model: profile.defaultModel,
    };
}

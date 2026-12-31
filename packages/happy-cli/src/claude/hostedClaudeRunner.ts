import { hostedChildrenIdle, linuxChildPids } from '../codex/taskSleepProcesses';
import { lstatSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
    getSessionInfo,
    getSessionMessages,
    query,
    type McpServerStatus,
    type McpStdioServerConfig,
    type Query,
    type SDKAssistantMessage,
    type SDKMessage,
    type SDKResultMessage,
    type SDKUserMessage,
    type SessionMessage,
    type Settings,
} from '@anthropic-ai/claude-agent-sdk';
import { classifyClaudeResult, createEnvelope, executorFailureWire, type ExecutorFailure, type SessionTurnEndStatus, type SessionUsage } from '@slopus/happy-wire';
import type { Metadata } from '../api/types';
import {
    type ClaudeHostedDotConfig,
    HostedTaskGateway,
    hash,
    hostedDotEffortSchema,
    hostedDotProviderConfigSchema,
    hostedThreadHasDispatchedInput,
    readPrivate,
} from '../codex/hostedDotState';
import type { InputItem } from '../codex/codexAppServerTypes';
import { hostedProjectGatewayNames } from '../codex/hostedDotBackend';
import type {
    HostedDotBackend,
    HostedDotBackendHost,
    HostedDotInputFailure,
    HostedDotInputRow,
    HostedDotSettings,
    HostedDotTerminalTurn,
    HostedModelOption,
} from '../codex/hostedDotBackend';
import { CodexSessionTextStream } from '../codex/utils/sessionTextStream';
import { unfinishedToolCall } from '../sessionProtocol/unfinishedToolCall';
import { claudeModelsFromSettings } from './utils/discoverModels';
import { claudeProviderAuthMessage } from './utils/providerAuth';
import { resolveClaudeCodeExecutable } from './sdk/claudeExecutable';

/** Deny every built-in Claude Code tool so the Hosted Dot stays toolless outside authorized MCP gateways. */
export const CLAUDE_BUILTIN_DISALLOWED_TOOLS = [
    'Bash',
    'Read',
    'Edit',
    'Write',
    'MultiEdit',
    'NotebookEdit',
    'Glob',
    'Grep',
    'WebFetch',
    'WebSearch',
    'Task',
    'Agent',
    'TodoWrite',
    'Skill',
    'SlashCommand',
    'ExitPlanMode',
    'EnterPlanMode',
    'AskUserQuestion',
    'TaskOutput',
    'TaskStop',
    'ToolSearch',
    'LSP',
    'ListMcpResourcesTool',
    'ReadMcpResourceTool',
    'CronCreate',
    'CronDelete',
    'CronList',
];

const CLAUDE_SAFE_INHERITED_ENV = [
    'PATH',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TERM',
    'TMPDIR',
    'TMP',
    'TEMP',
    'TZ',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
];

const SUPPORTED_EFFORTS = new Set<string>(hostedDotEffortSchema.options);
const SAFE_EFFORT_FALLBACK = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const CLAUDE_SETTINGS_ALLOWED_ENV_KEYS = new Set([
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_FABLE_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
    'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
    'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
    'CLAUDE_CODE_EFFORT_LEVEL',
    'CLAUDE_CODE_DISABLE_1M_CONTEXT',
    'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
    'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
]);

const ProbeConfigSchema = z.object({
    runner: z.literal('claude'),
    executable: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    model: z.string().min(1).optional(),
    effort: hostedDotEffortSchema.optional(),
    provider: z.string().optional(),
    providerConfig: hostedDotProviderConfigSchema,
    claudeHome: z.string().startsWith('/'),
    settingsFile: z.string().startsWith('/').optional(),
    environment: z.array(z.string()).default([]),
});

function assertNoSymlinkFilePath(filePath: string): void {
    const abs = resolve(filePath);
    const { root } = parse(abs);
    const parts = abs.slice(root.length).split('/').filter(Boolean);
    let current = root;
    for (const part of parts) {
        current = join(current, part);
        if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
            throw new Error('hosted_settings_symlink');
        }
    }
}

/** Extract only non-secret Claude model/picker/context settings, never copying tokens or URLs. */
export function readSanitizedClaudeSettings(settingsFile?: string): Settings | undefined {
    if (!settingsFile) return undefined;
    assertNoSymlinkFilePath(settingsFile);
    const raw = readPrivate(settingsFile);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('hosted_settings_invalid');
    }
    const obj = raw as Record<string, unknown>;
    const sanitized: Settings = {};
    if (typeof obj.model === 'string' && obj.model.trim()) {
        sanitized.model = obj.model.trim();
    }
    if (Array.isArray(obj.availableModels)) {
        sanitized.availableModels = obj.availableModels
            .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
            .map(item => item.trim());
    }
    if (obj.modelPicker && typeof obj.modelPicker === 'object' && !Array.isArray(obj.modelPicker)) {
        const picker = obj.modelPicker as { replaceBuiltInOptions?: unknown; options?: unknown };
        const options = Array.isArray(picker.options)
            ? picker.options.flatMap(entry => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
                const row = entry as { model?: unknown; label?: unknown; description?: unknown };
                if (typeof row.model !== 'string' || !row.model.trim()) return [];
                return [{
                    model: row.model.trim(),
                    ...(typeof row.label === 'string' && row.label.trim() ? { label: row.label.trim() } : {}),
                    ...(typeof row.description === 'string' && row.description.trim() ? { description: row.description.trim() } : {}),
                }];
            })
            : undefined;
        sanitized.modelPicker = {
            ...(typeof picker.replaceBuiltInOptions === 'boolean' ? { replaceBuiltInOptions: picker.replaceBuiltInOptions } : {}),
            options: options ?? [],
        };
    }
    if (obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)) {
        const safeEnv: Record<string, string> = {};
        for (const [key, value] of Object.entries(obj.env)) {
            if (CLAUDE_SETTINGS_ALLOWED_ENV_KEYS.has(key) && typeof value === 'string') {
                safeEnv[key] = value;
            }
        }
        if (Object.keys(safeEnv).length > 0) sanitized.env = safeEnv;
    }
    return sanitized;
}

export function assertIsolatedClaudeHome(claudeHome: string): void {
    const stat = lstatSync(claudeHome, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error('hosted_directory_symlink');
    if (resolve(claudeHome) === resolve(join(homedir(), '.claude'))) {
        throw new Error('hosted_requires_isolated_claude_home');
    }
}

function validateProviderOrigin(rawUrl: string): string {
    const url = new URL(rawUrl);
    if (url.username || url.password || url.search || url.hash
        || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
        throw new Error('hosted_provider_origin_invalid');
    }
    return rawUrl;
}

export function buildClaudeChildEnv(
    opts: {
        claudeHome: string;
        providerConfig: Record<string, string | boolean>;
        environment: readonly string[];
    },
    servers: Record<string, unknown> = {},
    settingsEnv: Record<string, string> = {},
): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(settingsEnv)) {
        if (CLAUDE_SETTINGS_ALLOWED_ENV_KEYS.has(key) && typeof value === 'string') {
            env[key] = value;
        }
    }
    for (const key of CLAUDE_SAFE_INHERITED_ENV) {
        if (process.env[key]) env[key] = process.env[key]!;
    }
    for (const key of opts.environment) {
        if (['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'HOME', 'HAPPY_HOME_DIR', 'NODE_OPTIONS'].includes(key)) {
            throw new Error('reserved_environment');
        }
        if (process.env[key]) env[key] = process.env[key]!;
    }
    for (const [name, value] of Object.entries(opts.providerConfig)) {
        if (name !== 'base_url') throw new Error('hosted_provider_setting_forbidden');
        env.ANTHROPIC_BASE_URL = validateProviderOrigin(String(value));
    }
    let maxToolTimeoutSec = 0;
    for (const value of Object.values(servers)) {
        const timeout = (value as { tool_timeout_sec?: unknown })?.tool_timeout_sec;
        if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > maxToolTimeoutSec) {
            maxToolTimeoutSec = timeout;
        }
    }
    if (maxToolTimeoutSec > 0) env.MCP_TOOL_TIMEOUT = String(Math.trunc(maxToolTimeoutSec * 1000));
    env.CLAUDE_CONFIG_DIR = opts.claudeHome;
    env.HOME = opts.claudeHome;
    env.DISABLE_AUTOUPDATER ??= '1';
    env.DISABLE_TELEMETRY ??= '1';
    env.DISABLE_ERROR_REPORTING ??= '1';
    return env;
}

function resolveClaudeDefaultEffort(
    env: Record<string, string>,
    configuredEffort: string | undefined,
    thinkingLevels: readonly string[],
): string {
    const envEffort = env.CLAUDE_CODE_EFFORT_LEVEL?.trim().toLowerCase();
    if (envEffort && thinkingLevels.includes(envEffort)) return envEffort;
    if (configuredEffort && thinkingLevels.includes(configuredEffort)) return configuredEffort;
    if (thinkingLevels.includes('high')) return 'high';
    return thinkingLevels[0]!;
}

export function buildClaudeHostedModelCatalog(params: {
    infos: Awaited<ReturnType<Query['supportedModels']>>;
    env: Record<string, string>;
    configuredModel?: string;
    configuredEffort?: string;
    settings?: Settings;
}): HostedModelOption[] {
    const { infos, env, configuredModel, configuredEffort, settings } = params;
    const sdkNonDefault = infos.filter(m => m.value !== 'default');
    const sdkByCode = new Map(sdkNonDefault.map(m => [m.value, m]));
    const effectiveSettings = settings ?? {};
    const configuredCatalog = claudeModelsFromSettings(effectiveSettings, env);

    const resolveLevels = (code?: string): string[] => {
        const sdkItem = code ? sdkByCode.get(code) : undefined;
        const rawLevels = sdkItem
            ? (sdkItem.supportsEffort === false ? ['none'] : (sdkItem.supportedEffortLevels?.length ? sdkItem.supportedEffortLevels : [...SAFE_EFFORT_FALLBACK]))
            : [...SAFE_EFFORT_FALLBACK];
        const filtered = rawLevels.filter(level => SUPPORTED_EFFORTS.has(level));
        return filtered.length > 0 ? filtered : ['none'];
    };

    const options: HostedModelOption[] = [];
    const seen = new Set<string>();
    const addOption = (code: string, value: string, description: string, rawLevels?: string[], isDefault = false, resolvedCode?: string) => {
        if (!code || seen.has(code)) return;
        seen.add(code);
        const thinkingLevels = rawLevels && rawLevels.length > 0 ? rawLevels : resolveLevels(code);
        const defaultThinkingLevel = resolveClaudeDefaultEffort(env, configuredEffort, thinkingLevels);
        options.push({
            code,
            value,
            description,
            thinkingLevels,
            defaultThinkingLevel,
            ...(isDefault ? { isDefault: true } : {}),
            ...(resolvedCode ? { resolvedCode } : {}),
        });
    };

    const preferredCode = configuredModel?.trim();
    const hasAllowlist = effectiveSettings.availableModels !== undefined;
    const hasCuratedPicker = Boolean(effectiveSettings.modelPicker?.options?.length);
    const hasSettingsModel = Boolean(effectiveSettings.model);
    const hasGateway = Boolean(env.ANTHROPIC_BASE_URL);
    const hasCustomConfiguredModel = Boolean(preferredCode && preferredCode !== 'default' && !sdkByCode.has(preferredCode));
    const isBareNative = !hasSettingsModel
        && !hasAllowlist
        && !hasCuratedPicker
        && !hasGateway
        && !configuredCatalog.currentCode
        && configuredCatalog.options.length === 0
        && !hasCustomConfiguredModel;

    if (isBareNative) {
        const defaultItem = infos.find(m => m.value === 'default');
        if (defaultItem) {
            addOption(
                'default',
                defaultItem.displayName || 'Default (recommended)',
                defaultItem.description || 'Claude Code default',
                resolveLevels(),
                true,
            );
        }
        for (const item of sdkNonDefault) {
            addOption(item.value, item.displayName || item.value, item.description || '', resolveLevels(item.value), !defaultItem && options.length === 0);
        }
        return options;
    }

    const effectiveDefaultCode = configuredCatalog.currentCode ?? (preferredCode && preferredCode !== 'default' ? preferredCode : null);
    const emitDefaultEntry = hasSettingsModel || hasAllowlist || hasCuratedPicker || preferredCode === 'default' || Boolean(configuredCatalog.currentCode);
    if (emitDefaultEntry) {
        const matchedRow = effectiveDefaultCode ? configuredCatalog.options.find(row => row.code === effectiveDefaultCode) : undefined;
        const defaultDisplay = matchedRow?.value ?? effectiveDefaultCode ?? 'Default model';
        addOption(
            'default',
            `默认 · ${defaultDisplay}`,
            'Claude Code default',
            resolveLevels(effectiveDefaultCode ?? undefined),
            true,
            effectiveDefaultCode ?? undefined,
        );
    }

    for (const row of configuredCatalog.options) {
        addOption(
            row.code,
            row.value,
            row.description ?? `Configured Claude model (${row.code})`,
            resolveLevels(row.code),
            !emitDefaultEntry && row.code === (configuredCatalog.currentCode ?? preferredCode),
        );
    }

    if (preferredCode && preferredCode !== 'default' && !hasAllowlist && !effectiveSettings.modelPicker?.replaceBuiltInOptions) {
        addOption(
            preferredCode,
            preferredCode,
            `Configured Claude model (${preferredCode})`,
            resolveLevels(preferredCode),
            options.length === 0,
        );
    }

    return options;
}

export function resolveRequestedClaudeModel(
    selectedModel: string,
    configModel: string,
    settings: Settings | undefined,
    env: Record<string, string>,
): string | undefined {
    if (selectedModel !== 'default') return selectedModel;
    const configuredCatalog = claudeModelsFromSettings(settings ?? {}, env);
    return configuredCatalog.currentCode ?? (configModel !== 'default' ? configModel : undefined);
}

// SDK supportedModels() and initializationResult() share the control handshake.
// A silent CLI can leave both pending even after a producer stop request.
async function waitForClaude<T>(result: Promise<T>, check?: () => void): Promise<T> {
    const deadline = performance.now() + 30_000;
    let timer: ReturnType<typeof setInterval> | undefined;
    const interrupted = new Promise<never>((_, reject) => {
        timer = setInterval(() => {
            try {
                check?.();
                if (performance.now() >= deadline) reject(Error('hosted_claude_initialization_timeout'));
            } catch (error) { reject(error); }
        }, 100);
    });
    try {
        return await Promise.race([result, interrupted]);
    } finally {
        clearInterval(timer);
        // A stop or disconnect can precede either SDK outcome between polls.
        check?.();
    }
}

export async function probeClaudeModelCatalog(rawProbe: unknown): Promise<HostedModelOption[]> {
    const runtime = ProbeConfigSchema.parse(rawProbe);
    assertIsolatedClaudeHome(runtime.claudeHome);
    process.env.CLAUDE_CONFIG_DIR = runtime.claudeHome;
    const settings = readSanitizedClaudeSettings(runtime.settingsFile);
    const env = buildClaudeChildEnv({
        claudeHome: runtime.claudeHome,
        providerConfig: runtime.providerConfig,
        environment: runtime.environment,
    }, {}, settings?.env as Record<string, string> | undefined);
    const executable = runtime.executable ?? resolveClaudeCodeExecutable();
    const pendingInput = (async function* (): AsyncGenerator<SDKUserMessage> {
        await new Promise<void>(() => {});
    })();
    const probe = query({
        prompt: pendingInput,
        options: {
            pathToClaudeCodeExecutable: executable,
            cwd: runtime.claudeHome,
            env,
            settingSources: [],
            ...(settings ? { settings } : {}),
            tools: [],
            disallowedTools: CLAUDE_BUILTIN_DISALLOWED_TOOLS,
            strictMcpConfig: true,
            verbatimPrompts: true,
            extraArgs: { 'disable-slash-commands': null },
            permissionMode: 'default',
        },
    });
    try {
        const infos = await waitForClaude(probe.supportedModels());
        const options = buildClaudeHostedModelCatalog({
            infos,
            env,
            configuredModel: runtime.model,
            configuredEffort: runtime.effort,
            settings,
        });
        if (options.length === 0) throw new Error('Claude returned an empty model catalog');
        return options;
    } finally {
        probe.close();
    }
}

class AsyncMessageQueue {
    private items: SDKUserMessage[] = [];
    private waiters: Array<(result: IteratorResult<SDKUserMessage>) => void> = [];
    private closed = false;

    push(message: SDKUserMessage): void {
        if (this.closed) throw new Error('hosted_claude_input_closed');
        const waiter = this.waiters.shift();
        if (waiter) {
            waiter({ value: message, done: false });
        } else {
            this.items.push(message);
        }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        while (this.waiters.length > 0) {
            this.waiters.shift()!({ value: undefined, done: true });
        }
    }

    async *stream(): AsyncGenerator<SDKUserMessage> {
        while (true) {
            if (this.items.length > 0) {
                yield this.items.shift()!;
                continue;
            }
            if (this.closed) return;
            const next = await new Promise<IteratorResult<SDKUserMessage>>(resolve => {
                this.waiters.push(resolve);
            });
            if (next.done) return;
            yield next.value;
        }
    }
}

function toClaudeMcpServers(rawServers: Record<string, unknown>): Record<string, McpStdioServerConfig> {
    const parsed = HostedTaskGateway.shape.servers.parse(rawServers);
    const result: Record<string, McpStdioServerConfig> = {};
    for (const [name, srv] of Object.entries(parsed)) {
        result[name] = {
            type: 'stdio',
            command: srv.command,
            args: [...srv.args],
            alwaysLoad: true,
        };
    }
    return result;
}

function projectMcpServers(servers: Record<string, McpStdioServerConfig>) {
    return Object.fromEntries(hostedProjectGatewayNames(servers).map(name => [name, servers[name]!]));
}

const expectedToolsArg = '--expected-tools=';

function matchesProjectCatalog(server: McpServerStatus, config: McpStdioServerConfig): boolean {
    const prefix = `mcp__${server.name}__`;
    const names = new Set(server.tools?.map(tool => tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name));
    const expected = config.args?.at(-1);
    // Older TestLoop versions publish no catalog contract. Require a real catalog
    // on the new Query in that case too.
    if (!expected?.startsWith(expectedToolsArg)) return names.size > 0;
    const entries = expected.slice(expectedToolsArg.length).split(',');
    const required = entries.filter(name => !name.startsWith('?'));
    const allowed = new Set(entries.map(name => name.startsWith('?') ? name.slice(1) : name));
    return names.size > 0 && required.every(name => names.has(name)) && [...names].every(name => allowed.has(name));
}

function isAuthorizedMcpTool(toolName: string, allowedServers: ReadonlySet<string>): boolean {
    for (const server of allowedServers) {
        if (toolName.startsWith(`mcp__${server}__`)) return true;
    }
    return false;
}

function toClaudeEffort(effort: ClaudeHostedDotConfig['effort']): 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined {
    if (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' || effort === 'max') {
        return effort;
    }
    if (effort === 'minimal') return 'low';
    if (effort === 'ultra') return 'max';
    return undefined;
}

function sanitizeUsage(raw: unknown): SessionUsage | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.input_tokens !== 'number' || typeof obj.output_tokens !== 'number') return undefined;
    const usage: SessionUsage = {
        input_tokens: Math.max(0, Math.trunc(obj.input_tokens)),
        output_tokens: Math.max(0, Math.trunc(obj.output_tokens)),
    };
    if (typeof obj.cache_creation_input_tokens === 'number' && obj.cache_creation_input_tokens >= 0) {
        usage.cache_creation_input_tokens = Math.trunc(obj.cache_creation_input_tokens);
    }
    if (typeof obj.cache_read_input_tokens === 'number' && obj.cache_read_input_tokens >= 0) {
        usage.cache_read_input_tokens = Math.trunc(obj.cache_read_input_tokens);
    }
    if (typeof obj.service_tier === 'string') {
        usage.service_tier = obj.service_tier;
    }
    return usage;
}

function boundedToolResultString(content: unknown): string | undefined {
    if (typeof content === 'string') return content.slice(0, 16_000);
    if (Array.isArray(content)) {
        const parts = content
            .map(part => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string')
                ? (part as { text: string }).text
                : JSON.stringify(part))
            .join('\n');
        return parts ? parts.slice(0, 16_000) : undefined;
    }
    if (content === undefined || content === null) return undefined;
    try {
        return JSON.stringify(content).slice(0, 16_000);
    } catch {
        return String(content).slice(0, 16_000);
    }
}

function sharedClaudeFailure(
    resultMsg: SDKResultMessage | undefined,
    assistantError: string | undefined,
    authMessage: string | null,
): ExecutorFailure | undefined {
    if (authMessage || assistantError === 'authentication_failed') return undefined;
    const subtype = resultMsg && 'subtype' in resultMsg ? resultMsg.subtype : undefined;
    return classifyClaudeResult({
        is_error: resultMsg?.is_error,
        subtype,
        apiErrorStatus: (resultMsg as { api_error_status?: number; apiErrorStatus?: number } | undefined)?.api_error_status
            ?? (resultMsg as { apiErrorStatus?: number } | undefined)?.apiErrorStatus,
        result: subtype === 'success' ? (resultMsg as { result?: string }).result : undefined,
        errors: resultMsg && subtype !== 'success' ? (resultMsg as { errors?: string[] }).errors : [],
        assistantError,
    }, Date.now());
}

function classifyClaudeFailure(
    resultMsg: SDKResultMessage | undefined,
    assistantError: string | undefined,
    authMessage: string | null,
): HostedDotInputFailure {
    if (authMessage || assistantError === 'authentication_failed') {
        return {
            code: 'hosted_claude_auth_failed',
            reason: authMessage ?? 'Claude Code 认证无效或已过期，请在隔离配置中检查认证后重试。',
        };
    }
    const subtype = resultMsg && 'subtype' in resultMsg ? resultMsg.subtype : undefined;
    const rawErrors = resultMsg
        ? (subtype === 'success' ? [(resultMsg as { result?: string }).result] : (resultMsg as { errors?: string[] }).errors)
        : [];
    const combined = (rawErrors ?? []).filter((v): v is string => typeof v === 'string').join(' ');
    const shared = sharedClaudeFailure(resultMsg, assistantError, authMessage);
    if (assistantError === 'billing_error' || shared?.failureKind === 'quota') {
        const failure = shared ?? { errorCode: 'usageLimitExceeded', failureKind: 'quota' as const, retryable: true };
        return {
            code: 'hosted_claude_billing_error',
            reason: 'Claude 账户额度或计费状态受限，无法完成这轮回复。',
            ...executorFailureWire(failure),
        };
    }
    if (assistantError === 'rate_limit' || shared?.failureKind === 'rate_limit' || /rate[_ ]?limit|too many requests|overloaded/i.test(combined)) {
        const failure = shared ?? { errorCode: 'rateLimited', failureKind: 'rate_limit' as const, retryable: true };
        return {
            code: 'hosted_model_usage_limit',
            reason: 'Claude 请求触发限流或配额上限，请稍后再试。',
            ...executorFailureWire(failure),
        };
    }
    if (/context[_ ]?window|prompt is too long|too many tokens|maximum context length/i.test(combined)) {
        return {
            code: 'hosted_model_context_limit',
            reason: '这条消息与现有对话超出了模型的上下文容量。请缩短消息，或开启新的对话再发送。',
        };
    }
    if (/image.*not supported|does not support image|multimodal|vision|unsupported image/i.test(combined)) {
        return {
            code: 'hosted_model_image_unsupported',
            reason: '当前模型不支持图片输入。请切换到支持图片的模型后重试。',
        };
    }
    if (shared?.failureKind === 'network') {
        return {
            code: 'hosted_model_network_error',
            reason: '连接模型服务失败，请检查网络后重试。',
            ...executorFailureWire(shared),
        };
    }
    if (shared?.failureKind === 'model_error') {
        return {
            code: 'hosted_model_unavailable',
            reason: '当前模型不可用，请切换其他可用模型后重试。',
            ...executorFailureWire(shared),
        };
    }
    return {
        code: 'hosted_model_failed',
        reason: 'Claude 未能完成这轮回复。请重试，或在新的对话中重新发送。',
        ...executorFailureWire(shared),
    };
}

type OpenTextBlock = { apiMsgKey: string; itemId: string; rawText: string; finalized: boolean };
type OpenThinkingBlock = { itemId: string; rawText: string; offset: number; finalized: boolean };
type ActiveTurnState = {
    turnId: string;
    row: HostedDotInputRow;
    started: boolean;
    msgSeq: number;
    apiMsgKey: string;
    openTextBlocks: Map<number, OpenTextBlock>;
    openThinkingBlocks: Map<number, OpenThinkingBlock>;
    streamedTextsByMsgId: Map<string, string[]>;
    streamedAnyText: boolean;
    emittedToolCalls: Set<string>;
    emittedToolResults: Set<string>;
    assistantError?: string;
    authMessage: string | null;
    latestUsage?: SessionUsage;
    settled: boolean;
    resolve: () => void;
    reject: (error: unknown) => void;
};

class ClaudeHostedBackend implements HostedDotBackend {
    readonly runner = 'claude' as const;
    readonly supportsSteering = false;
    readonly supportsBootstrap = false;

    private readonly config: ClaudeHostedDotConfig;
    private readonly workspaceDir: string;
    private readonly executable: string;
    private readonly textStream = new CodexSessionTextStream();
    private currentQuery: Query | undefined;
    private inputQueue: AsyncMessageQueue | undefined;
    private consumePromise: Promise<void> | undefined;
    private closingQueries = new WeakSet<Query>();
    private activeServers = new Set<string>();
    private activeMcpServers: Record<string, McpStdioServerConfig> = {};
    private activeServersRecord: Record<string, unknown> = {};
    private activeQuerySessionId: string | undefined;
    private activeTurn: ActiveTurnState | undefined;
    private cachedInstructions: string | undefined;
    private cachedEnv: Record<string, string> = {};
    private cachedSettings: Settings | undefined;
    private projectCatalogNeedsResume = false;
    private activeQuerySettings: HostedDotSettings | undefined;

    constructor(private readonly host: HostedDotBackendHost, config: ClaudeHostedDotConfig) {
        this.config = config;
        assertIsolatedClaudeHome(config.claudeHome);
        process.env.CLAUDE_CONFIG_DIR = config.claudeHome;
        this.workspaceDir = join(host.dir, 'workspace');
        this.executable = config.executable ?? resolveClaudeCodeExecutable();
    }

    private isToolAllowed(toolName: string): boolean {
        return isAuthorizedMcpTool(toolName, this.activeServers);
    }

    private addHostedOutput(envelope: ReturnType<typeof createEnvelope>): boolean {
        const added = this.host.addOutput(envelope);
        if (added) this.host.persist();
        return added;
    }

    private ensureTurnStarted(turn: ActiveTurnState): void {
        if (turn.started) return;
        turn.started = true;
        this.host.onTurnStarted(turn.row, turn.turnId);
        this.addHostedOutput(createEnvelope('agent', { t: 'turn-start' }, {
            id: `turn-start:${turn.turnId}`,
            turn: turn.turnId,
        }));
    }

    private finalizeTextBlock(turn: ActiveTurnState, threadId: string, block: OpenTextBlock): void {
        if (block.finalized) return;
        block.finalized = true;
        if (block.rawText.trim()) {
            const list = turn.streamedTextsByMsgId.get(block.apiMsgKey) ?? [];
            list.push(block.rawText);
            turn.streamedTextsByMsgId.set(block.apiMsgKey, list);
        }
        this.publishCodexMapped({
            type: 'agent_message',
            thread_id: threadId,
            turn_id: turn.turnId,
            item_id: block.itemId,
            message: block.rawText,
        });
    }

    private flushOpenStreamBlocks(turn: ActiveTurnState): void {
        const threadId = this.host.state.threadId ?? this.config.dotId;
        for (const block of turn.openTextBlocks.values()) {
            this.finalizeTextBlock(turn, threadId, block);
        }
        for (const block of turn.openThinkingBlocks.values()) {
            if (block.finalized) continue;
            block.finalized = true;
            if (block.rawText.trim()) {
                this.addHostedOutput(createEnvelope('agent', {
                    t: 'text',
                    text: block.rawText,
                    textOffset: 0,
                    textSnapshot: true,
                    thinking: true,
                }, {
                    id: `${threadId}:${turn.turnId}:${block.itemId}:snapshot`,
                    turn: turn.turnId,
                    codexItemId: `${threadId}:${block.itemId}`,
                }));
            }
        }
    }

    private publishCodexMapped(event: Record<string, unknown>): void {
        const threadId = this.host.state.threadId ?? this.config.dotId;
        const turnId = this.activeTurn?.turnId;
        const envelopes = this.textStream.map({
            thread_id: threadId,
            ...(turnId ? { turn_id: turnId } : {}),
            ...event,
        });
        if (!envelopes) return;
        for (const envelope of envelopes) {
            this.addHostedOutput(envelope);
        }
    }

    private async closeCurrentQuery(): Promise<void> {
        const q = this.currentQuery;
        const queue = this.inputQueue;
        const consumer = this.consumePromise;
        this.currentQuery = undefined;
        this.inputQueue = undefined;
        this.consumePromise = undefined;
        if (q) this.closingQueries.add(q);
        queue?.close();
        q?.close();
        if (consumer) {
            try {
                await consumer;
            } catch {
                // Closing intentionally.
            }
        }
    }

    // Session reads do not take an AbortSignal. Fence the result before using
    // it, including when stop and completion arrive in the same polling interval.
    private waitForRecovery<T>(result: Promise<T>): Promise<T> {
        const queue = this.inputQueue, threadId = this.host.state.threadId;
        return waitForClaude(result, () => {
            if (this.host.isStopping()) throw Error('hosted_claude_initialization_stopped');
            if (this.inputQueue !== queue || this.host.state.threadId !== threadId)
                throw Error('hosted_native_thread_mismatch');
        });
    }

    private async openQuery(opts: {
        mode: 'start' | 'resume';
        threadId: string;
        servers: Record<string, unknown>;
        instructions: string;
        settings?: HostedDotSettings;
    }): Promise<void> {
        if (this.currentQuery) throw Error('hosted_claude_already_connected');
        // Reserve the same queue disconnect() invalidates, even before a Query exists.
        const queue = new AsyncMessageQueue();
        if (opts.mode === 'resume') {
            this.inputQueue = queue;
            try {
                const info = await this.waitForRecovery(getSessionInfo(opts.threadId, { dir: this.workspaceDir }));
                if (this.inputQueue !== queue || info?.sessionId !== opts.threadId || this.host.state.threadId !== opts.threadId)
                    throw Error('hosted_native_thread_mismatch');
            } finally {
                if (this.inputQueue === queue) this.inputQueue = undefined;
            }
        }
        if (this.host.isStopping()) throw Error('hosted_claude_initialization_stopped');
        const mcpServers = toClaudeMcpServers(opts.servers);
        this.projectCatalogNeedsResume = false;
        this.activeMcpServers = mcpServers;
        this.activeServers = new Set(Object.keys(mcpServers));
        this.activeServersRecord = { ...opts.servers };
        this.activeQuerySessionId = undefined;
        this.cachedInstructions = opts.instructions;
        const settings = opts.settings ?? this.host.getSettings();
        const claudeSettings = readSanitizedClaudeSettings(this.config.settingsFile);
        const env = buildClaudeChildEnv({
            claudeHome: this.config.claudeHome,
            providerConfig: this.config.providerConfig,
            environment: this.config.environment,
        }, opts.servers, claudeSettings?.env as Record<string, string> | undefined);
        const requestedModel = resolveRequestedClaudeModel(settings.model, this.config.model, claudeSettings, env);
        const effectiveClaudeSettings = claudeSettings && requestedModel && claudeSettings.model !== requestedModel
            ? { ...claudeSettings, model: requestedModel }
            : claudeSettings;
        this.cachedEnv = env;
        this.cachedSettings = claudeSettings;
        this.activeQuerySettings = { ...settings };
        const q = query({
            prompt: queue.stream(),
            options: {
                pathToClaudeCodeExecutable: this.executable,
                cwd: this.workspaceDir,
                env,
                ...(requestedModel ? { model: requestedModel } : {}),
                effort: toClaudeEffort(settings.effort),
                ...(opts.mode === 'resume' ? { resume: opts.threadId } : { sessionId: opts.threadId }),
                systemPrompt: {
                    type: 'custom',
                    prompt: opts.instructions,
                    snapshot: false,
                },
                tools: [],
                disallowedTools: CLAUDE_BUILTIN_DISALLOWED_TOOLS,
                settingSources: [],
                ...(effectiveClaudeSettings ? { settings: effectiveClaudeSettings } : {}),
                strictMcpConfig: true,
                verbatimPrompts: true,
                extraArgs: { 'disable-slash-commands': null },
                permissionMode: 'default',
                includePartialMessages: true,
                mcpServers,
                canUseTool: async (toolName) => {
                    this.host.notificationTransaction(() => {
                        if (this.activeTurn) {
                            this.ensureTurnStarted(this.activeTurn);
                        }
                    });
                    if (this.isToolAllowed(toolName)) {
                        return { behavior: 'allow' };
                    }
                    return {
                        behavior: 'deny',
                        message: 'Hosted Dot has no file or shell tools; only authorized Happy MCP tools are allowed.',
                    };
                },
                hooks: {
                    PreToolUse: [{
                        hooks: [async (input) => {
                            this.host.notificationTransaction(() => {
                                if (this.activeTurn) {
                                    this.ensureTurnStarted(this.activeTurn);
                                }
                            });
                            const toolName = (input as { tool_name?: unknown }).tool_name;
                            if (typeof toolName === 'string' && this.isToolAllowed(toolName)) {
                                return {};
                            }
                            return {
                                decision: 'block',
                                reason: 'Hosted Dot has no file or shell tools; only authorized Happy MCP tools are allowed.',
                            };
                        }],
                    }],
                },
            },
        });
        this.currentQuery = q;
        this.inputQueue = queue;
        this.consumePromise = this.consumeQuery(q);
        try {
            // system/init follows the first prompt. Claude 2.1.348 reports the
            // registered PID in the control response available before input.
            const init = await this.waitForRecovery(q.initializationResult()) as { session_id?: string; pid?: number };
            if (this.currentQuery !== q || (init.session_id !== undefined && init.session_id !== opts.threadId))
                throw Error('hosted_native_thread_mismatch');
            if (opts.mode === 'resume' || this.host.state.nativeUnloaded) {
                if (this.host.state.threadId !== opts.threadId) throw Error('hosted_native_thread_mismatch');
                if (init.session_id === undefined) {
                    if (!Number.isSafeInteger(init.pid) || !init.pid) throw Error('hosted_native_thread_unconfirmed');
                    const registered = readPrivate(join(this.config.claudeHome, 'sessions', init.pid + '.json'));
                    if (registered.pid !== init.pid || registered.cwd !== this.workspaceDir || registered.sessionId !== opts.threadId)
                        throw Error('hosted_native_thread_mismatch');
                }
            }
        } catch (error) {
            if (this.currentQuery === q) await this.closeCurrentQuery();
            else q.close();
            throw error;
        }
        this.activeQuerySessionId = opts.threadId;
    }

    private async consumeQuery(q: Query): Promise<void> {
        let crashed = false;
        try {
            for await (const msg of q) {
                if (this.closingQueries.has(q)) break;
                this.host.notificationTransaction(() => {
                    this.handleSdkMessage(q, msg);
                });
            }
        } catch (error) {
            if (!this.closingQueries.has(q)) {
                crashed = true;
                this.host.notificationTransaction(() => {
                    // During initialization openQuery owns failure and retry.
                    if (this.currentQuery === q && this.activeQuerySessionId) {
                        this.host.onTransportLost();
                    }
                    if (this.activeTurn && !this.activeTurn.settled) {
                        const turn = this.activeTurn;
                        turn.settled = true;
                        this.activeTurn = undefined;
                        turn.reject(error);
                    }
                });
            }
        } finally {
            if (!this.closingQueries.has(q) && !crashed && this.currentQuery === q && this.activeQuerySessionId) {
                this.host.notificationTransaction(() => {
                    this.host.onTransportLost();
                    if (this.activeTurn && !this.activeTurn.settled) {
                        const turn = this.activeTurn;
                        turn.settled = true;
                        this.activeTurn = undefined;
                        turn.reject(new Error('hosted_native_transport_lost'));
                    }
                });
            }
            if (this.currentQuery === q) {
                this.currentQuery = undefined;
                this.inputQueue = undefined;
                this.consumePromise = undefined;
            }
            this.host.wakeLoop();
        }
    }

    private handleSdkMessage(q: Query, msg: SDKMessage): void {
        if (this.currentQuery !== q) return;
        const turn = this.activeTurn;
        if (!turn || turn.settled) return;
        const threadId = this.host.state.threadId ?? this.config.dotId;

        if (msg.type === 'rate_limit_event') {
            if (msg.rate_limit_info.status === 'rejected') {
                const resetsAt = msg.rate_limit_info.resetsAt;
                const targetMs = typeof resetsAt === 'number'
                    ? (resetsAt < 1e12 ? resetsAt * 1000 : resetsAt)
                    : undefined;
                const delayMs = targetMs !== undefined ? Math.max(0, targetMs - Date.now()) : undefined;
                this.host.beginRetryWait(turn.row, { reason: 'rate_limit', delayMs });
            } else {
                this.host.clearRetryWait(turn.row);
            }
            return;
        }

        if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
            this.ensureTurnStarted(turn);
            const ev = msg.event;
            if (ev.type === 'message_start') {
                turn.apiMsgKey = ev.message?.id || `${turn.turnId}:m${turn.msgSeq++}`;
                turn.openTextBlocks.clear();
                turn.openThinkingBlocks.clear();
                const usage = sanitizeUsage(ev.message?.usage);
                if (usage) turn.latestUsage = usage;
                this.host.clearRetryWait(turn.row);
            } else if (ev.type === 'content_block_start') {
                if (ev.content_block.type === 'text') {
                    const itemId = `${turn.apiMsgKey}:b${ev.index}`;
                    const initialText = typeof ev.content_block.text === 'string' ? ev.content_block.text : '';
                    turn.openTextBlocks.set(ev.index, { apiMsgKey: turn.apiMsgKey, itemId, rawText: initialText, finalized: false });
                    if (initialText) {
                        turn.streamedAnyText = true;
                        this.publishCodexMapped({
                            type: 'agent_message_delta',
                            thread_id: threadId,
                            turn_id: turn.turnId,
                            item_id: itemId,
                            delta: initialText,
                        });
                    }
                } else if (ev.content_block.type === 'thinking') {
                    const itemId = `${turn.apiMsgKey}:t${ev.index}`;
                    const initialThinking = typeof ev.content_block.thinking === 'string' ? ev.content_block.thinking : '';
                    turn.openThinkingBlocks.set(ev.index, {
                        itemId,
                        rawText: initialThinking,
                        offset: initialThinking.length,
                        finalized: false,
                    });
                    if (initialThinking) {
                        this.addHostedOutput(createEnvelope('agent', {
                            t: 'text',
                            text: initialThinking,
                            textOffset: 0,
                            thinking: true,
                        }, {
                            id: `${threadId}:${turn.turnId}:${itemId}:0`,
                            turn: turn.turnId,
                            codexItemId: `${threadId}:${itemId}`,
                        }));
                    }
                }
            } else if (ev.type === 'content_block_delta') {
                this.host.clearRetryWait(turn.row);
                if (ev.delta.type === 'text_delta' && ev.delta.text) {
                    const block = turn.openTextBlocks.get(ev.index) ?? {
                        apiMsgKey: turn.apiMsgKey,
                        itemId: `${turn.apiMsgKey}:b${ev.index}`,
                        rawText: '',
                        finalized: false,
                    };
                    turn.openTextBlocks.set(ev.index, block);
                    block.rawText += ev.delta.text;
                    turn.streamedAnyText = true;
                    this.publishCodexMapped({
                        type: 'agent_message_delta',
                        thread_id: threadId,
                        turn_id: turn.turnId,
                        item_id: block.itemId,
                        delta: ev.delta.text,
                    });
                } else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
                    const block = turn.openThinkingBlocks.get(ev.index) ?? {
                        itemId: `${turn.apiMsgKey}:t${ev.index}`,
                        rawText: '',
                        offset: 0,
                        finalized: false,
                    };
                    turn.openThinkingBlocks.set(ev.index, block);
                    this.addHostedOutput(createEnvelope('agent', {
                        t: 'text',
                        text: ev.delta.thinking,
                        textOffset: block.offset,
                        thinking: true,
                    }, {
                        id: `${threadId}:${turn.turnId}:${block.itemId}:${block.offset}`,
                        turn: turn.turnId,
                        codexItemId: `${threadId}:${block.itemId}`,
                    }));
                    block.rawText += ev.delta.thinking;
                    block.offset += ev.delta.thinking.length;
                }
            } else if (ev.type === 'content_block_stop') {
                const textBlock = turn.openTextBlocks.get(ev.index);
                if (textBlock) {
                    this.finalizeTextBlock(turn, threadId, textBlock);
                }
                const thinkingBlock = turn.openThinkingBlocks.get(ev.index);
                if (thinkingBlock && !thinkingBlock.finalized) {
                    thinkingBlock.finalized = true;
                    if (thinkingBlock.rawText.trim()) {
                        this.addHostedOutput(createEnvelope('agent', {
                            t: 'text',
                            text: thinkingBlock.rawText,
                            textOffset: 0,
                            textSnapshot: true,
                            thinking: true,
                        }, {
                            id: `${threadId}:${turn.turnId}:${thinkingBlock.itemId}:snapshot`,
                            turn: turn.turnId,
                            codexItemId: `${threadId}:${thinkingBlock.itemId}`,
                        }));
                    }
                }
            } else if (ev.type === 'message_stop') {
                this.flushOpenStreamBlocks(turn);
            }
            return;
        }

        if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
            this.ensureTurnStarted(turn);
            this.host.clearRetryWait(turn.row);
            const auth = claudeProviderAuthMessage(msg);
            if (auth) turn.authMessage = auth;
            if (msg.error) turn.assistantError = msg.error;
            const usage = sanitizeUsage(msg.message?.usage);
            if (usage) turn.latestUsage = usage;
            const isApiError = Boolean((msg as SDKAssistantMessage & { is_api_error_message?: boolean }).is_api_error_message || msg.error);
            if (!isApiError && Array.isArray(msg.message?.content)) {
                const apiKey = msg.message.id || `${turn.turnId}:a${turn.msgSeq++}`;
                for (let index = 0; index < msg.message.content.length; index++) {
                    const block = msg.message.content[index];
                    if (block.type === 'text' && typeof block.text === 'string') {
                        const streamedList = turn.streamedTextsByMsgId.get(apiKey);
                        const matchedStreamedIdx = streamedList ? streamedList.indexOf(block.text) : -1;
                        if (matchedStreamedIdx >= 0) {
                            streamedList!.splice(matchedStreamedIdx, 1);
                            continue;
                        }
                        const matchesOpenBlock = turn.openTextBlocks.has(index)
                            || [...turn.openTextBlocks.values()].some(b => b.apiMsgKey === apiKey && b.rawText === block.text);
                        if (!matchesOpenBlock) {
                            if (block.text.trim()) {
                                turn.streamedAnyText = true;
                                this.publishCodexMapped({
                                    type: 'agent_message',
                                    thread_id: threadId,
                                    turn_id: turn.turnId,
                                    item_id: `${apiKey}:b${index}`,
                                    message: block.text,
                                });
                            }
                        }
                    } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
                        if (!turn.emittedToolCalls.has(block.id)) {
                            turn.emittedToolCalls.add(block.id);
                            this.addHostedOutput(createEnvelope('agent', {
                                t: 'tool-call-start',
                                call: block.id,
                                name: block.name,
                                title: block.name,
                                description: block.name,
                                args: block.input && typeof block.input === 'object' && !Array.isArray(block.input)
                                    ? block.input as Record<string, unknown>
                                    : {},
                            }, {
                                id: `${threadId}:${turn.turnId}:tc:${block.id}`,
                                turn: turn.turnId,
                                ...(msg.uuid ? { claudeUuid: msg.uuid } : {}),
                            }));
                        }
                    }
                }
            }
            return;
        }

        if (msg.type === 'user' && !msg.parent_tool_use_id && Array.isArray(msg.message?.content)) {
            this.ensureTurnStarted(turn);
            for (const block of msg.message.content) {
                if (block && typeof block === 'object' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
                    if (!turn.emittedToolCalls.has(block.tool_use_id) || turn.emittedToolResults.has(block.tool_use_id)) continue;
                    turn.emittedToolResults.add(block.tool_use_id);
                    const result = boundedToolResultString(block.content);
                    this.addHostedOutput(createEnvelope('agent', {
                        t: 'tool-call-end',
                        call: block.tool_use_id,
                        ...(result !== undefined ? { result } : {}),
                        ...(block.is_error ? { isError: true } : {}),
                    }, {
                        id: `${threadId}:${turn.turnId}:tr:${block.tool_use_id}`,
                        turn: turn.turnId,
                    }));
                }
            }
            return;
        }

        if (msg.type === 'result') {
            this.ensureTurnStarted(turn);
            this.flushOpenStreamBlocks(turn);
            const auth = turn.authMessage ?? claudeProviderAuthMessage(msg);
            const usage = sanitizeUsage(msg.usage) ?? turn.latestUsage;
            const terminalReason = (msg as SDKResultMessage & { terminal_reason?: string }).terminal_reason;
            const interrupted = terminalReason === 'aborted_streaming' || terminalReason === 'aborted_tools';
            const errored = Boolean(auth || msg.is_error || msg.subtype !== 'success' || turn.assistantError || terminalReason === 'api_error');

            let terminal: HostedDotTerminalTurn;
            let turnEndStatus: SessionTurnEndStatus;
            if (interrupted) {
                terminal = { status: 'interrupted' };
                turnEndStatus = 'cancelled';
            } else if (errored) {
                terminal = {
                    status: 'failed',
                    failure: classifyClaudeFailure(msg, turn.assistantError, auth),
                };
                turnEndStatus = 'failed';
            } else {
                if (!turn.streamedAnyText && msg.subtype === 'success' && typeof msg.result === 'string' && msg.result.trim()) {
                    this.publishCodexMapped({
                        type: 'agent_message',
                        thread_id: threadId,
                        turn_id: turn.turnId,
                        item_id: `${turn.turnId}:result`,
                        message: msg.result,
                    });
                }
                terminal = { status: 'completed' };
                turnEndStatus = 'completed';
            }
            const sharedFailure = errored && !interrupted
                ? sharedClaudeFailure(msg, turn.assistantError, auth) : undefined;
            for (const call of turn.emittedToolCalls) {
                if (!turn.emittedToolResults.has(call)) {
                    this.addHostedOutput(unfinishedToolCall(turn.turnId, call, turnEndStatus));
                }
            }
            this.addHostedOutput(createEnvelope('agent', {
                t: 'turn-end',
                status: turnEndStatus,
                ...(sharedFailure ? { errorCode: sharedFailure.errorCode } : {}),
                ...executorFailureWire(sharedFailure),
            }, {
                id: `turn-end:${turn.turnId}`,
                turn: turn.turnId,
                ...(usage ? { usage } : {}),
            }));
            this.host.finishInput(turn.row, terminal);
            turn.settled = true;
            this.activeTurn = undefined;
            turn.resolve();
        }
    }

    async connect(initialServers: Record<string, unknown>): Promise<void> {
        const instructions = (await this.host.initialInstructions())
            ?? this.host.instructionSetting()
            ?? this.config.instruction;
        const resuming = Boolean(this.host.state.threadId && hostedThreadHasDispatchedInput(this.host.state));
        const threadId = resuming ? this.host.state.threadId! : randomUUID();
        await this.openQuery({ mode: resuming ? 'resume' : 'start', threadId, servers: initialServers, instructions });
    }

    async readModels(): Promise<HostedModelOption[]> {
        if (!this.currentQuery) throw new Error('hosted_claude_not_connected');
        const infos = await this.waitForRecovery(this.currentQuery.supportedModels());
        const hostSettings = this.host.getSettings();
        const configuredModel = hostSettings.model || this.config.model;
        const claudeSettings = readSanitizedClaudeSettings(this.config.settingsFile) ?? this.cachedSettings;
        const options = buildClaudeHostedModelCatalog({
            infos,
            env: this.cachedEnv,
            configuredModel,
            configuredEffort: hostSettings.effort || this.config.effort,
            settings: claudeSettings,
        });
        if (options.length === 0) throw new Error('Claude returned an empty model catalog');
        this.host.saveModelsCatalog(options);
        return options;
    }

    async recoverNativeThread(initialServers: Record<string, unknown>): Promise<void> {
        if (this.config.bootstrap) {
            throw new Error('hosted_bootstrap_unsupported');
        }
        const state = this.host.state;
        if (state.threadId && hostedThreadHasDispatchedInput(state)) {
            await this.reconcileNativeThread(true);
            return;
        }
        if (state.creating) throw new Error('hosted_thread_creation_unconfirmed');
        state.creating = true;
        this.host.persist();
        const instructions = (await this.host.initialInstructions())
            ?? this.host.currentInstructions({ version: 0, text: '' });
        const freshThreadId = this.activeQuerySessionId ?? randomUUID();
        if (!this.currentQuery) {
            await this.openQuery({
                mode: 'start',
                threadId: freshThreadId,
                servers: initialServers,
                instructions,
            });
        }
        state.threadId = this.activeQuerySessionId ?? freshThreadId;
        state.threadInstructionsDigest = hash(instructions);
        state.threadTurns = 0;
        state.creating = false;
        this.host.persist();
    }

    async reconcileNativeThread(_allowTimeoutBlock = false): Promise<void> {
        const state = this.host.state;
        const unresolved = state.inputs.filter(r => ['dispatching', 'accepted', 'unknown'].includes(r.status));
        if (!unresolved.length) return;
        if (!state.threadId) {
            for (const row of unresolved) this.host.markUnconfirmed(row, 'hosted_input_unconfirmed');
            this.host.persist();
            return;
        }
        const messages = await this.waitForRecovery(getSessionMessages(state.threadId, {
            dir: this.workspaceDir,
            includeSystemMessages: true,
        }));
        const knownTurnIds = new Set(
            state.inputs.filter(r => r.epoch === state.epoch && r.turnId).map(r => r.turnId!),
        );
        let confirmed = false;
        for (const row of unresolved) {
            if (!row.turnId) {
                this.host.markUnconfirmed(row, 'hosted_input_unconfirmed');
                continue;
            }
            const userIndices = messages
                .map((m, idx) => (m.type === 'user' && m.uuid === row.turnId ? idx : -1))
                .filter(idx => idx >= 0);
            if (userIndices.length !== 1) {
                this.host.markUnconfirmed(row, 'hosted_input_unconfirmed');
                continue;
            }
            const startIdx = userIndices[0] + 1;
            let endIdx = messages.length;
            for (let i = startIdx; i < messages.length; i++) {
                const candidate = messages[i];
                if (candidate.type !== 'user') continue;
                const isKnownPrompt = Boolean(candidate.uuid && candidate.uuid !== row.turnId && knownTurnIds.has(candidate.uuid));
                const content = (candidate.message as { content?: unknown } | undefined)?.content;
                const isToolResultOnly = Array.isArray(content) && content.length > 0
                    && content.every(part => part && typeof part === 'object' && (part as { type?: unknown }).type === 'tool_result');
                if (isKnownPrompt || !isToolResultOnly) {
                    endIdx = i;
                    break;
                }
            }
            const slice = messages.slice(startIdx, endIdx);
            const settled = this.reconcileTurnSlice(state.threadId, row, slice);
            if (!settled) {
                this.host.markUnconfirmed(row, 'hosted_input_unconfirmed');
            } else {
                confirmed = true;
            }
        }
        if (state.inputs.some(r => r.status === 'unknown')) {
            state.status = 'blocked';
            if (state.error !== 'hosted_input_journal_full') state.error = 'hosted_input_unconfirmed';
        } else if (confirmed && ['hosted_input_unconfirmed', 'hosted_steer_unconfirmed'].includes(state.error ?? '')) {
            state.status = 'ready';
            state.error = null;
        }
        this.host.persist();
    }

    private reconcileTurnSlice(threadId: string, row: HostedDotInputRow, slice: SessionMessage[]): boolean {
        const turnId = row.turnId!;
        const assistantMessages = slice.filter(m => m.type === 'assistant' && !m.parent_tool_use_id);
        if (assistantMessages.length === 0) return false;

        const toolCalls = new Map<string, { name: string; args: Record<string, unknown>; uuid?: string }>();
        const toolResults = new Set<string>();
        const lastAssistant = assistantMessages.at(-1)!;
        const lastPayload = lastAssistant.message as { stop_reason?: string | null; content?: unknown[] } | undefined;
        const lastError = (lastAssistant as { error?: string }).error;

        if (lastError === 'authentication_failed' || lastError === 'billing_error') {
            this.host.addOutput(createEnvelope('agent', { t: 'turn-start' }, { id: `turn-start:${turnId}`, turn: turnId }));
            this.host.addOutput(createEnvelope('agent', { t: 'turn-end', status: 'failed' }, { id: `turn-end:${turnId}`, turn: turnId }));
            this.host.finishInput(row, {
                status: 'failed',
                failure: classifyClaudeFailure(undefined, lastError, null),
            });
            return true;
        }

        const stopReason = lastPayload?.stop_reason;
        if (stopReason !== 'end_turn' && stopReason !== 'max_tokens' && stopReason !== 'stop_sequence') {
            return false;
        }

        for (const msg of slice) {
            if (msg.parent_tool_use_id) continue;
            if (msg.type === 'assistant') {
                const body = msg.message as { content?: unknown[] } | undefined;
                for (const block of body?.content ?? []) {
                    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_use') {
                        const tb = block as { id?: unknown; name?: unknown; input?: unknown };
                        if (typeof tb.id === 'string' && typeof tb.name === 'string') {
                            toolCalls.set(tb.id, {
                                name: tb.name,
                                args: tb.input && typeof tb.input === 'object' && !Array.isArray(tb.input)
                                    ? tb.input as Record<string, unknown>
                                    : {},
                                uuid: msg.uuid,
                            });
                        }
                    }
                }
            } else if (msg.type === 'user') {
                const body = msg.message as { content?: unknown[] } | undefined;
                for (const block of body?.content ?? []) {
                    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result') {
                        const tr = block as { tool_use_id?: unknown };
                        if (typeof tr.tool_use_id === 'string') toolResults.add(tr.tool_use_id);
                    }
                }
            }
        }
        for (const id of toolCalls.keys()) {
            if (!toolResults.has(id)) return false;
        }

        this.host.addOutput(createEnvelope('agent', { t: 'turn-start' }, { id: `turn-start:${turnId}`, turn: turnId }));
        for (const msg of slice) {
            if (msg.parent_tool_use_id) continue;
            if (msg.type === 'assistant') {
                const body = msg.message as { id?: string; content?: unknown[]; usage?: unknown } | undefined;
                const msgId = body?.id || msg.uuid || turnId;
                const blocks = body?.content ?? [];
                for (let idx = 0; idx < blocks.length; idx++) {
                    const block = blocks[idx];
                    if (!block || typeof block !== 'object') continue;
                    const typed = block as { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown };
                    if (typed.type === 'text' && typeof typed.text === 'string' && typed.text.trim()) {
                        const itemId = `${msgId}:b${idx}`;
                        this.host.addOutput(createEnvelope('agent', {
                            t: 'text',
                            text: typed.text,
                            textOffset: 0,
                            textSnapshot: true,
                        }, {
                            id: `${threadId}:${turnId}:${itemId}:snapshot`,
                            turn: turnId,
                            codexItemId: `${threadId}:${itemId}`,
                            ...(msg.uuid ? { claudeUuid: msg.uuid } : {}),
                        }));
                    } else if (typed.type === 'tool_use' && typeof typed.id === 'string' && typeof typed.name === 'string') {
                        this.host.addOutput(createEnvelope('agent', {
                            t: 'tool-call-start',
                            call: typed.id,
                            name: typed.name,
                            title: typed.name,
                            description: typed.name,
                            args: typed.input && typeof typed.input === 'object' && !Array.isArray(typed.input)
                                ? typed.input as Record<string, unknown>
                                : {},
                        }, {
                            id: `${threadId}:${turnId}:tc:${typed.id}`,
                            turn: turnId,
                            ...(msg.uuid ? { claudeUuid: msg.uuid } : {}),
                        }));
                    }
                }
            } else if (msg.type === 'user') {
                const body = msg.message as { content?: unknown[] } | undefined;
                for (const block of body?.content ?? []) {
                    if (!block || typeof block !== 'object') continue;
                    const tr = block as { type?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown };
                    if (tr.type === 'tool_result' && typeof tr.tool_use_id === 'string') {
                        const result = boundedToolResultString(tr.content);
                        this.host.addOutput(createEnvelope('agent', {
                            t: 'tool-call-end',
                            call: tr.tool_use_id,
                            ...(result !== undefined ? { result } : {}),
                            ...(tr.is_error ? { isError: true } : {}),
                        }, {
                            id: `${threadId}:${turnId}:tr:${tr.tool_use_id}`,
                            turn: turnId,
                        }));
                    }
                }
            }
        }
        const usage = sanitizeUsage((lastAssistant.message as { usage?: unknown } | undefined)?.usage);
        this.host.addOutput(createEnvelope('agent', { t: 'turn-end', status: 'completed' }, {
            id: `turn-end:${turnId}`,
            turn: turnId,
            ...(usage ? { usage } : {}),
        }));
        this.host.finishInput(row, { status: 'completed' });
        return true;
    }

    async applyTaskServers(next: Record<string, unknown>, _initialServers: Record<string, unknown>): Promise<boolean> {
        if (!this.currentQuery) {
            await this.reconnectAndResume(next);
            return false;
        }
        const nextMcp = toClaudeMcpServers(next);
        if (isDeepStrictEqual(nextMcp, this.activeMcpServers)) {
            this.activeServersRecord = next;
            return false;
        }
        const projectsChanged = !isDeepStrictEqual(projectMcpServers(nextMcp), projectMcpServers(this.activeMcpServers));
        if (projectsChanged && (!this.host.canRotate(true) || !this.host.admissionPermits(false))) {
            throw new Error('hosted_project_mcp_resume_pending');
        }
        if (!hostedThreadHasDispatchedInput(this.host.state)) {
            const instructions = this.cachedInstructions
                ?? (await this.host.initialInstructions())
                ?? this.host.currentInstructions({ version: 0, text: '' });
            await this.closeCurrentQuery();
            const nextThreadId = randomUUID();
            await this.openQuery({ mode: 'start', threadId: nextThreadId, servers: next, instructions });
            this.host.state.threadId = nextThreadId;
            this.host.state.threadInstructionsDigest = hash(instructions);
            this.host.state.threadTurns = 0;
            this.host.persist();
            return true;
        }
        // A hot attach can report connected while the next model request still
        // uses an old catalog. Pass project changes through native resume.
        if (projectsChanged) {
            await this.reconnectAndResume(next);
            return false;
        }
        this.activeServers = new Set(Object.keys(nextMcp));
        const result = await this.waitForRecovery(this.currentQuery.setMcpServers(nextMcp));
        this.activeMcpServers = nextMcp;
        this.activeServersRecord = next;
        if (Object.keys(result.errors ?? {}).length) throw new Error('hosted_mcp_refresh_failed');
        return false;
    }

    async ensureProjectGateways(servers: Record<string, unknown>): Promise<void> {
        const names = hostedProjectGatewayNames(servers);
        if (!names.length) return;
        if (this.projectCatalogNeedsResume) {
            if (!this.host.canRotate(true) || !this.host.admissionPermits(false)) {
                throw new Error('hosted_project_mcp_resume_pending');
            }
            await this.reconnectAndResume(servers);
        }
        const query = this.currentQuery;
        if (!query) throw new Error('hosted_mcp_refresh_failed');
        let status = await this.waitForRecovery(query.mcpServerStatus());
        const failed = status.filter(server => names.includes(server.name) && server.status === 'failed');
        if (failed.length) {
            for (const server of failed) await this.waitForRecovery(query.reconnectMcpServer(server.name));
            status = await this.waitForRecovery(query.mcpServerStatus());
        }
        if (this.currentQuery !== query) throw new Error('hosted_mcp_refresh_failed');
        for (const name of names) {
            const server = status.find(server => server.name === name && server.status === 'connected');
            if (!server) throw new Error('hosted_project_mcp_unavailable');
            const config = this.activeMcpServers[name];
            if (!config || !matchesProjectCatalog(server, config)) {
                this.projectCatalogNeedsResume = true;
                throw new Error('hosted_project_mcp_catalog_mismatch');
            }
        }
    }

    async rotateNativeThreadIfNeeded(
        taskServers: Record<string, unknown>,
        instructions?: string,
    ): Promise<{ metadataDirty: boolean }> {
        // Claude SDK uses { type: 'custom', prompt, snapshot: false }, so idle resume applies updated instructions
        // in place without truncating or migrating away from the existing session transcript.
        if (instructions === undefined) return { metadataDirty: false };
        if (!this.host.canRotate(true) || !this.host.state.threadId || !this.host.admissionPermits(false)) {
            return { metadataDirty: false };
        }
        const policy = instructions;
        const digest = hash(policy);
        if (this.host.state.threadInstructionsDigest === digest) {
            return { metadataDirty: false };
        }
        const hasHistory = hostedThreadHasDispatchedInput(this.host.state);
        try {
            await this.closeCurrentQuery();
            if (hasHistory) {
                await this.openQuery({
                    mode: 'resume',
                    threadId: this.host.state.threadId,
                    servers: taskServers,
                    instructions: policy,
                });
            } else {
                const freshThreadId = randomUUID();
                await this.openQuery({
                    mode: 'start',
                    threadId: freshThreadId,
                    servers: taskServers,
                    instructions: policy,
                });
                this.host.state.threadId = freshThreadId;
                this.host.state.threadTurns = 0;
            }
            this.host.state.threadInstructionsDigest = digest;
            this.host.persist();
            return { metadataDirty: !hasHistory };
        } catch {
            throw new Error('hosted_instruction_thread_unavailable');
        }
    }

    async applySettings(next: HostedDotSettings): Promise<void> {
        const instructions = this.cachedInstructions
            ?? (await this.host.initialInstructions())
            ?? this.host.currentInstructions({ version: 0, text: '' });
        if (!this.currentQuery) return;
        const threadId = this.host.state.threadId;
        const hasHistory = Boolean(threadId && hostedThreadHasDispatchedInput(this.host.state));
        // Recreating the idle Query guarantees both model and effort take effect even offline or before turn 1.
        await this.closeCurrentQuery();
        if (hasHistory && threadId) {
            await this.openQuery({
                mode: 'resume',
                threadId,
                servers: this.activeServersRecord,
                instructions,
                settings: next,
            });
            return;
        }
        const freshThreadId = randomUUID();
        this.host.state.threadId = freshThreadId;
        this.host.persist();
        await this.openQuery({
            mode: 'start',
            threadId: freshThreadId,
            servers: this.activeServersRecord,
            instructions,
            settings: next,
        });
    }

    async reconnectAndResume(taskServers: Record<string, unknown>): Promise<boolean> {
        await this.closeCurrentQuery();
        const state = this.host.state;
        const instructions = this.cachedInstructions
            ?? (await this.host.initialInstructions())
            ?? this.host.currentInstructions({ version: 0, text: '' });
        if (state.threadId && hostedThreadHasDispatchedInput(state)) {
            await this.openQuery({ mode: 'resume', threadId: state.threadId, servers: taskServers, instructions });
            return true;
        }
        const freshId = state.threadId ?? randomUUID();
        await this.openQuery({ mode: 'start', threadId: freshId, servers: taskServers, instructions });
        return true;
    }

    async ensureMemoryPolicy(): Promise<void> {
        // Memory policy is embedded into hostedDotInstructions and reloaded dynamically on resume/idle restart.
    }

    async startTurn(params: {
        row: HostedDotInputRow;
        promptText: string;
        inputItems: InputItem[];
        settings: HostedDotSettings;
    }): Promise<void> {
        if (!this.currentQuery || !this.inputQueue || !this.host.state.threadId) {
            throw new Error('hosted_claude_not_connected');
        }
        const images = params.inputItems.length ? this.host.readPreparedImages(params.inputItems) : [];
        const blocks: Array<
            | { type: 'text'; text: string }
            | { type: 'image'; source: { type: 'base64'; media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string } }
        > = [];
        if (params.promptText.length > 0) {
            blocks.push({ type: 'text', text: params.promptText });
        }
        for (const img of images) {
            blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
        }
        if (blocks.length === 0) {
            this.host.rejectInput(params.row, {
                code: 'hosted_invalid_input_text',
                reason: 'Dot 无法发送空白消息。请检查正文或图片后重新发送。',
            });
            this.host.persist();
            return;
        }
        if (!this.activeQuerySettings
            || params.settings.model !== this.activeQuerySettings.model
            || params.settings.effort !== this.activeQuerySettings.effort) {
            await this.applySettings(params.settings);
            if (!this.currentQuery || !this.inputQueue || !this.host.state.threadId) {
                throw new Error('hosted_claude_not_connected');
            }
        }

        if (this.host.isStopping() || this.activeQuerySessionId !== this.host.state.threadId)
            throw Error('hosted_native_thread_unconfirmed');
        const turnUuid = randomUUID();
        params.row.beforeTurns = this.host.state.inputs
            .filter(r => r.epoch === this.host.state.epoch)
            .flatMap(r => r.turnId ? [r.turnId] : []);
        params.row.turnId = turnUuid;
        params.row.status = 'dispatching';
        this.host.state.status = 'running';
        this.host.persist();

        const sdkMessage: SDKUserMessage = {
            type: 'user',
            session_id: this.host.state.threadId,
            parent_tool_use_id: null,
            uuid: turnUuid,
            message: {
                role: 'user',
                content: images.length === 0 ? params.promptText : blocks,
            },
        };

        await new Promise<void>((resolve, reject) => {
            this.activeTurn = {
                turnId: turnUuid,
                row: params.row,
                started: false,
                msgSeq: 0,
                apiMsgKey: `${turnUuid}:m0`,
                openTextBlocks: new Map(),
                openThinkingBlocks: new Map(),
                streamedTextsByMsgId: new Map(),
                streamedAnyText: false,
                emittedToolCalls: new Set(),
                emittedToolResults: new Set(),
                authMessage: null,
                settled: false,
                resolve,
                reject,
            };
            try {
                this.inputQueue!.push(sdkMessage);
            } catch (error) {
                if (this.activeTurn?.turnId === turnUuid) {
                    this.activeTurn.settled = true;
                    this.activeTurn = undefined;
                }
                reject(error);
            }
        });
    }

    async abortTurn(opts: { gracePeriodMs?: number; forceRestartOnTimeout?: boolean } = {}): Promise<void> {
        const turn = this.activeTurn;
        const q = this.currentQuery;
        if (!turn || turn.settled || !q) return;
        const graceMs = opts.gracePeriodMs ?? 3000;
        // The interrupt acknowledgement itself can stall. Start the grace
        // period immediately and let the result stream confirm the stop.
        void q.interrupt().catch(() => {});
        const deadline = Date.now() + graceMs;
        while (this.activeTurn === turn && !turn.settled && Date.now() < deadline) {
            await new Promise<void>(r => setTimeout(r, 25));
        }
        if (this.activeTurn === turn && !turn.settled && opts.forceRestartOnTimeout !== false) {
            await this.closeCurrentQuery();
            this.host.notificationTransaction(() => {
                this.host.onTransportLost();
                if (this.activeTurn === turn && !turn.settled) {
                    turn.settled = true;
                    this.activeTurn = undefined;
                    turn.reject(new Error('hosted_native_transport_lost'));
                }
            });
        }
    }

    sessionMetadataPatch(settings: HostedDotSettings): Partial<Metadata> {
        return {
            flavor: 'claude',
            claudeSessionId: this.host.state.threadId!,
            hostedDotThreadId: this.host.state.threadId!,
            hostedDotSettings: { agent: 'claude', ...settings },
            modelMode: settings.model,
            effortLevel: settings.effort,
            claudeCapabilities: { steering: false },
            lifecycleState: 'running',
        };
    }

    async sleepReady(): Promise<boolean> {
        const { threadId } = this.host.state;
        if (!threadId || this.activeTurn || !this.currentQuery || this.activeQuerySessionId !== threadId) return false;
        // The SDK owns the process. Require the single dedicated CLI, and
        // a readable transcript in this Dot's workspace before resuming it.
        const children = await linuxChildPids(process.pid);
        if (children.length !== 1 || realpathSync('/proc/' + children[0] + '/exe') !== realpathSync(this.executable)) return false;
        if (hostedThreadHasDispatchedInput(this.host.state)
            && (await this.waitForRecovery(getSessionInfo(threadId, { dir: this.workspaceDir })))?.sessionId !== threadId) return false;
        return hostedChildrenIdle(children[0], this.activeServersRecord);
    }

    async disconnect(): Promise<void> {
        await this.closeCurrentQuery();
    }
}

export function createClaudeHostedBackend(host: HostedDotBackendHost, config: ClaudeHostedDotConfig): HostedDotBackend {
    return new ClaudeHostedBackend(host, config);
}

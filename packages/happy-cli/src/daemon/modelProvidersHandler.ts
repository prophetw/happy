import { constants, existsSync } from 'node:fs';
import { chmod, mkdir, open, rename } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { dirname, join } from 'node:path';
import {
    MODEL_PROVIDER_PRESETS,
    MODEL_PROVIDER_PROTOCOLS,
    describeProviderTestError,
    getCompatibleHarnessesForProtocol,
    getModelProviderPreset,
    isProtocolCompatibleWithHarness,
    maskApiKeyHint,
    modelProvidersRpcRequestSchema,
    sanitizeProviderErrorText,
    validateProviderBaseUrl,
    validateProviderModelId,
    type ModelProviderProfile,
    type ModelProviderProtocol,
    type ModelProviderSaveInput,
    type ModelProviderTestInput,
    type ModelProviderTestResult,
    type ModelProvidersState,
    type ProviderManagedHarness,
} from '@slopus/happy-wire/modelProviders';
import { resolveClaudeCodeExecutable } from '../claude/sdk/claudeExecutable';
import { findWindowsExecutable } from '../utils/detectCLI';
import { findAgyBin } from '../agyStream/constants';
import { discoverClaudeModels } from '../claude/utils/discoverModels';
import { discoverCodexModels } from '../codex/discoverModels';
import { discoverAgyModels } from '../agyStream/discoverModels';
import {
    probeClaudeOfficialAuthAsync,
    probeCodexOfficialAuthAsync,
    runCliReadOnlyAsync,
    type CliReadOnlyRunner,
    type OfficialCliAuthProbeResult,
} from '../utils/executorAuthProbe';

/**
 * Select an explicit Opus/Pro tier model from a BYOK profile's explicit model list.
 * Uses exact token boundaries (delimited by start/end or `[-_./: ]`), never arbitrary
 * substrings (so IDs like `proxy-fast`, `prompt-mini`, `prototype-v1`, `approve-chat`
 * are never mis-selected as Opus).
 */
export function selectByokOpusModel(models: readonly string[], defaultModel: string): string {
    const opusToken = /(?:^|[-_./:\s])opus(?:$|[-_./:\s])/i;
    const proToken = /(?:^|[-_./:\s])pro(?:$|[-_./:\s])/i;
    const explicitOpus = models.find((m) => opusToken.test(m));
    if (explicitOpus) return explicitOpus;
    const explicitPro = models.find((m) => proToken.test(m));
    if (explicitPro) return explicitPro;
    return defaultModel;
}

interface StoredSecretEntry {
    apiKey: string;
    updatedAt: string;
}

interface StoredSecretsFile {
    version: 1;
    keys: Record<string, StoredSecretEntry>;
}

export interface DaemonExecutorProbe {
    installed: boolean;
    bundled?: boolean;
    path: string | null;
    version: string | null;
    authenticated: boolean;
    canListModels: boolean;
    modelsCount: number;
    models: string[];
    modelCatalogStatus: 'available' | 'empty' | 'unavailable' | 'skipped_unauthenticated';
    executable: boolean;
    unavailableReason: string | null;
    authMode: 'api_key' | 'official_login' | 'none';
    boundProviderId: string | null;
    boundProviderName: string | null;
    boundModel: string | null;
    authSource: string;
    supportedProtocols: readonly string[];
}

export interface DaemonProviderEffectStatus {
    mode: 'immediate_for_new_sessions';
    workerRunning: boolean;
    pid: number;
    runningSessionCount: number;
    message: string;
    claudeInstalled: boolean;
}

function resolveReasoningCatalog(model: string, context: { preset?: string; baseUrl?: string } = {}) {
    const preset = String(context.preset || '').toLowerCase();
    const baseUrl = String(context.baseUrl || '').toLowerCase();
    const slug = String(model || '').toLowerCase();
    if (preset === 'deepseek-codex' || baseUrl.includes('deepseek.com') || slug.startsWith('deepseek-')) {
        return {
            default_reasoning_level: 'high',
            supported_reasoning_levels: [
                { effort: 'low', description: 'Fast responses with lighter reasoning' },
                { effort: 'high', description: 'Extra high reasoning depth for complex problems' },
                { effort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
            ],
        };
    }
    if (preset === 'openai' || baseUrl.includes('api.openai.com') || /^gpt-|^o\d/.test(slug)) {
        return {
            default_reasoning_level: 'low',
            supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
                .map((effort) => ({ effort, description: effort })),
        };
    }
    return {
        default_reasoning_level: 'none',
        supported_reasoning_levels: [{ effort: 'none', description: 'No reasoning effort' }],
    };
}

function standardResponsesModelEntry(model: string, priority = 1, context: { preset?: string; baseUrl?: string } = {}) {
    const reasoning = resolveReasoningCatalog(model, context);
    return {
        slug: model,
        display_name: model === 'gpt-6.1-sol' ? 'GPT-6.1-Sol' : model,
        description: 'Happy Dot standard Responses model',
        base_instructions: 'Use the tools available to answer the user.',
        ...reasoning,
        shell_type: 'default',
        visibility: 'list',
        supported_in_api: true,
        priority,
        support_verbosity: false,
        truncation_policy: { mode: 'tokens', limit: 16000 },
        experimental_supported_tools: [],
        input_modalities: ['text'],
        use_responses_lite: false,
    };
}

function buildMultiModelResponsesCatalog(models: readonly string[], context: { preset?: string; baseUrl?: string } = {}) {
    const unique = [...new Set(models.filter(Boolean))];
    const list = unique.length ? unique : ['gpt-6.1-sol'];
    return {
        models: list.map((slug, idx) => standardResponsesModelEntry(slug, idx + 1, context)),
    };
}

async function writePrivate(filePath: string, content: string): Promise<void> {
    const dir = dirname(filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
        await chmod(dir, 0o700).catch(() => {});
    }
    const tmp = `${filePath}.${randomUUID()}.tmp`;
    const fd = await open(tmp, 'wx', 0o600);
    try {
        await fd.writeFile(content, 'utf8');
        await fd.sync();
    } finally {
        await fd.close();
    }
    await rename(tmp, filePath);
}

async function readPrivateJson<T = unknown>(filePath: string): Promise<T | null> {
    let fd;
    try {
        fd = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
    }
    try {
        const info = await fd.stat();
        if (!info.isFile()) {
            throw new Error(`UNSAFE_PRIVATE_FILE:${filePath}`);
        }
        if (process.platform !== 'win32') {
            if (info.nlink !== 1 || (typeof process.getuid === 'function' && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0) {
                throw new Error(`UNSAFE_PRIVATE_FILE:${filePath}`);
            }
        }
        return JSON.parse(await fd.readFile('utf8')) as T;
    } finally {
        await fd.close();
    }
}

function providersFilePath(stateDir: string) { return join(stateDir, 'providers.json'); }
function secretsFilePath(stateDir: string) { return join(stateDir, 'provider-secrets.json'); }
function runtimeEnvFilePath(stateDir: string) { return join(stateDir, 'runtime-env.json'); }

function defaultEmptyState(): ModelProvidersState {
    return {
        version: 1,
        generation: 1,
        profiles: [],
        bindings: { codex: null, claude: null },
        updatedAt: new Date().toISOString(),
    };
}

function sanitizeProfileId(rawId: string | undefined, fallbackPrefix = 'provider'): string {
    const cleaned = String(rawId || '').trim().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
    return cleaned || `${fallbackPrefix}-${randomUUID().slice(0, 8)}`;
}

function normalizeModelsInput(defaultModel: string, modelsInput?: readonly string[]): { defaultModel: string; models: string[] } {
    const defCheck = validateProviderModelId(defaultModel);
    if (!defCheck.ok) throw new Error(`INVALID_MODEL:${defCheck.error}`);
    const list = [defCheck.model];
    for (const item of modelsInput ?? []) {
        const c = validateProviderModelId(item);
        if (!c.ok) throw new Error(`INVALID_MODEL:${c.error}`);
        if (!list.includes(c.model)) list.push(c.model);
    }
    return { defaultModel: defCheck.model, models: list.slice(0, 64) };
}

async function readSecrets(stateDir: string): Promise<StoredSecretsFile> {
    const stored = await readPrivateJson<StoredSecretsFile>(secretsFilePath(stateDir));
    if (stored && stored.version === 1 && stored.keys && typeof stored.keys === 'object') {
        return stored;
    }
    return { version: 1, keys: {} };
}

export async function loadDaemonProvidersState(
    stateDir: string,
    defaultCodexModel = 'gpt-6.1-sol',
): Promise<ModelProvidersState> {
    let state = await readPrivateJson<ModelProvidersState>(providersFilePath(stateDir));
    const secrets = await readSecrets(stateDir);

    if (!state) {
        const legacy = await readPrivateJson<{ OPENAI_API_KEY?: string; model?: string; modelApiBase?: string }>(
            join(stateDir, 'model.env.json'),
        );
        state = defaultEmptyState();
        if (legacy && typeof legacy.OPENAI_API_KEY === 'string' && legacy.OPENAI_API_KEY.trim()) {
            const now = new Date().toISOString();
            const apiKey = legacy.OPENAI_API_KEY.trim();
            const model = (typeof legacy.model === 'string' && legacy.model.trim()) ? legacy.model.trim() : defaultCodexModel;
            const rawBase = (typeof legacy.modelApiBase === 'string' && legacy.modelApiBase.trim())
                ? legacy.modelApiBase.trim()
                : 'https://api.openai.com/v1';
            const baseCheck = validateProviderBaseUrl(rawBase, 'openai-responses');
            const baseUrl = baseCheck.ok ? baseCheck.normalizedUrl : 'https://api.openai.com/v1';
            const isDeepSeek = (() => {
                try {
                    const host = new URL(baseUrl).hostname.toLowerCase();
                    return host === 'deepseek.com' || host.endsWith('.deepseek.com');
                } catch {
                    return false;
                }
            })();
            const profileId = isDeepSeek ? 'deepseek-codex' : 'legacy-codex';
            const profile: ModelProviderProfile = {
                id: profileId,
                name: isDeepSeek ? 'DeepSeek (迁移自旧配置)' : (legacy.modelApiBase ? '自定义 Codex (迁移自旧配置)' : 'OpenAI (迁移自旧配置)'),
                preset: isDeepSeek ? 'deepseek-codex' : (legacy.modelApiBase ? 'custom' : 'openai'),
                authMode: 'api_key',
                protocol: 'openai-responses',
                baseUrl,
                headerStyle: 'bearer',
                defaultModel: model,
                models: [model],
                ...(isDeepSeek ? { disableServerWebSearch: true } : {}),
                hasApiKey: true,
                apiKeyHint: maskApiKeyHint(apiKey),
                updatedAt: now,
            };
            state = {
                version: 1,
                generation: 1,
                profiles: [profile],
                bindings: { codex: profileId, claude: null },
                migratedFromLegacy: true,
                updatedAt: now,
            };
            secrets.keys[profileId] = { apiKey, updatedAt: now };
            await writePrivate(secretsFilePath(stateDir), JSON.stringify(secrets, null, 2) + '\n');
            await writePrivate(providersFilePath(stateDir), JSON.stringify(state, null, 2) + '\n');
            await applyDaemonProviderRuntime(stateDir, state, secrets);
        }
    }

    const sanitizedProfiles: ModelProviderProfile[] = (state.profiles || []).map((p) => {
        const sec = secrets.keys[p.id];
        const hasKey = Boolean(sec && typeof sec.apiKey === 'string' && sec.apiKey.trim());
        const hint = hasKey ? maskApiKeyHint(sec.apiKey) : undefined;
        return {
            ...p,
            hasApiKey: hasKey,
            ...(hint ? { apiKeyHint: hint } : { apiKeyHint: undefined }),
        };
    });

    return {
        version: 1,
        generation: Number.isInteger(state.generation) ? state.generation : 1,
        profiles: sanitizedProfiles,
        bindings: {
            codex: state.bindings?.codex ?? null,
            claude: state.bindings?.claude ?? null,
        },
        ...(state.migratedFromLegacy ? { migratedFromLegacy: true } : {}),
        updatedAt: state.updatedAt || new Date().toISOString(),
    };
}

export async function applyDaemonProviderRuntime(
    stateDir: string,
    state: ModelProvidersState,
    secretsOverride?: StoredSecretsFile,
) {
    const secrets = secretsOverride ?? await readSecrets(stateDir);
    const now = new Date().toISOString();

    const findBound = (harness: ProviderManagedHarness) => {
        const id = state.bindings[harness];
        if (!id) return null;
        const profile = state.profiles.find((p) => p.id === id);
        if (!profile || !isProtocolCompatibleWithHarness(profile.protocol, harness)) return null;
        const apiKey = secrets.keys[id]?.apiKey?.trim();
        if (!apiKey) return null;
        return { profile, apiKey };
    };

    const codexBound = findBound('codex');
    const claudeBound = findBound('claude');
    const byAgent: Record<string, unknown> = {};

    if (codexBound) {
        const { profile, apiKey } = codexBound;
        const codexHome = join(stateDir, 'codex');
        await mkdir(codexHome, { recursive: true, mode: 0o700 });
        if (process.platform !== 'win32') await chmod(codexHome, 0o700).catch(() => {});
        await writePrivate(join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: apiKey }) + '\n');
        const modelCatalogFile = join(stateDir, 'codex', 'models.json');
        await writePrivate(modelCatalogFile, JSON.stringify(buildMultiModelResponsesCatalog(profile.models, { preset: profile.preset, baseUrl: profile.baseUrl }), null, 2) + '\n');

        const baseCheck = validateProviderBaseUrl(profile.baseUrl, 'openai-responses');
        if (!baseCheck.ok) throw new Error(baseCheck.code);
        const isOfficialOpenAi = baseCheck.normalizedUrl === 'https://api.openai.com/v1' || baseCheck.normalizedUrl === 'https://api.openai.com';
        const providerKey = profile.id.replace(/[^A-Za-z0-9_-]/g, '_');

        const lines = [
            `model = ${JSON.stringify(profile.defaultModel)}`,
            `forced_login_method = "api"`,
            `model_catalog_json = ${JSON.stringify(modelCatalogFile)}`,
        ];
        if (profile.disableServerWebSearch) {
            lines.push('web_search = "disabled"');
        }
        if (!isOfficialOpenAi) {
            lines.push(
                `model_provider = ${JSON.stringify(providerKey)}`,
                '',
                `[model_providers.${providerKey}]`,
                `name = ${JSON.stringify(profile.name)}`,
                `base_url = ${JSON.stringify(baseCheck.normalizedUrl)}`,
                'wire_api = "responses"',
                'env_key = "OPENAI_API_KEY"',
            );
        }
        await writePrivate(join(codexHome, 'config.toml'), lines.join('\n') + '\n');
        await writePrivate(join(stateDir, 'model.env.json'), JSON.stringify({
            OPENAI_API_KEY: apiKey,
            model: profile.defaultModel,
            modelApiBase: isOfficialOpenAi ? '' : baseCheck.normalizedUrl,
            providerId: profile.id,
        }) + '\n');

        byAgent.codex = {
            authMode: 'api_key',
            baseUrl: baseCheck.normalizedUrl,
            preset: profile.preset,
            providerName: profile.name,
            profileId: profile.id,
            set: {
                CODEX_HOME: codexHome,
                OPENAI_API_KEY: apiKey,
            },
            unset: [],
            defaultModel: profile.defaultModel,
            models: profile.models,
        };
    } else {
        byAgent.codex = {
            authMode: 'official_login',
            profileId: null,
            set: {},
            unset: ['OPENAI_API_KEY', 'CODEX_HOME'],
        };
    }

    if (claudeBound) {
        const { profile, apiKey } = claudeBound;
        const claudeHome = join(stateDir, 'claude-api');
        await mkdir(claudeHome, { recursive: true, mode: 0o700 });
        if (process.platform !== 'win32') await chmod(claudeHome, 0o700).catch(() => {});
        const baseCheck = validateProviderBaseUrl(profile.baseUrl, 'anthropic-messages');
        if (!baseCheck.ok) throw new Error(baseCheck.code);

        const useApiKeyHeader = profile.headerStyle === 'x-api-key';
        const setEnv: Record<string, string> = {
            CLAUDE_CONFIG_DIR: claudeHome,
            ANTHROPIC_BASE_URL: baseCheck.normalizedUrl,
            ...(useApiKeyHeader ? { ANTHROPIC_API_KEY: apiKey } : { ANTHROPIC_AUTH_TOKEN: apiKey }),
        };
        const unsetEnv = useApiKeyHeader ? ['ANTHROPIC_AUTH_TOKEN'] : ['ANTHROPIC_API_KEY'];

        if (profile.defaultModel && profile.defaultModel !== 'default') {
            setEnv.ANTHROPIC_MODEL = profile.defaultModel;
            setEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = profile.defaultModel;
            setEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = profile.defaultModel;
            setEnv.CLAUDE_CODE_SUBAGENT_MODEL = profile.defaultModel;
            // Select an explicit Opus/Pro tier model only by exact token boundaries
            // (never arbitrary substrings like "proxy", "prompt", "prototype", or "approve").
            setEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = selectByokOpusModel(profile.models, profile.defaultModel);
        }

        byAgent.claude = {
            authMode: 'api_key',
            profileId: profile.id,
            set: setEnv,
            unset: unsetEnv,
            defaultModel: profile.defaultModel,
            models: profile.models,
        };
    } else {
        byAgent.claude = {
            authMode: 'official_login',
            profileId: null,
            set: {},
            unset: [
                'CLAUDE_CONFIG_DIR',
                'ANTHROPIC_BASE_URL',
                'ANTHROPIC_API_KEY',
                'ANTHROPIC_AUTH_TOKEN',
                'ANTHROPIC_MODEL',
                'ANTHROPIC_DEFAULT_OPUS_MODEL',
                'ANTHROPIC_DEFAULT_SONNET_MODEL',
                'ANTHROPIC_DEFAULT_HAIKU_MODEL',
                'CLAUDE_CODE_SUBAGENT_MODEL',
            ],
        };
    }

    const runtimeEnv = {
        version: 1,
        generation: state.generation,
        updatedAt: now,
        byAgent,
    };
    await writePrivate(runtimeEnvFilePath(stateDir), JSON.stringify(runtimeEnv, null, 2) + '\n');
    return runtimeEnv;
}

function whichBinary(name: string): string | null {
    if (process.platform === 'win32') {
        return findWindowsExecutable(name)?.file ?? null;
    }
    try {
        const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
        return out.split(/\r?\n/)[0] || null;
    } catch {
        return null;
    }
}

const CLI_PROBE_CACHE_TTL_MS = 30_000;
const versionProbeCache = new Map<string, { value: string | null; expiresAt: number }>();
const officialAuthCache = new Map<string, { value: OfficialCliAuthProbeResult; expiresAt: number }>();
const agyModelsProbeCache = new Map<string, { value: string[]; expiresAt: number }>();

async function probeVersionAsync(binPath: string, runner?: CliReadOnlyRunner): Promise<string | null> {
    if (runner) {
        const res = runner(binPath, ['--version'], { timeoutMs: 3000 });
        return res.ok ? (res.stdout.trim().split(/\r?\n/)[0] || null) : null;
    }
    const cached = versionProbeCache.get(binPath);
    if (cached && Date.now() < cached.expiresAt) return cached.value;
    const res = await runCliReadOnlyAsync(binPath, ['--version'], { timeoutMs: 3000 });
    const value = res.ok ? (res.stdout.trim().split(/\r?\n/)[0] || null) : null;
    versionProbeCache.set(binPath, { value, expiresAt: Date.now() + 60_000 });
    return value;
}

async function cachedOfficialAuth(
    agent: 'claude' | 'codex',
    binPath: string,
    opts: { env: NodeJS.ProcessEnv; runner?: CliReadOnlyRunner },
): Promise<OfficialCliAuthProbeResult> {
    if (opts.runner) {
        return agent === 'claude'
            ? probeClaudeOfficialAuthAsync(binPath, opts)
            : probeCodexOfficialAuthAsync(binPath, opts);
    }
    const key = `${agent}:${binPath}`;
    const hit = officialAuthCache.get(key);
    if (hit && Date.now() < hit.expiresAt) return hit.value;
    const value = agent === 'claude'
        ? await probeClaudeOfficialAuthAsync(binPath, opts)
        : await probeCodexOfficialAuthAsync(binPath, opts);
    officialAuthCache.set(key, { value, expiresAt: Date.now() + CLI_PROBE_CACHE_TTL_MS });
    return value;
}

async function cachedAgyModels(
    agyBin: string,
    discoverFn?: (bin: string) => Promise<Array<{ code: string }>>,
): Promise<string[]> {
    if (discoverFn) {
        return (await discoverFn(agyBin)).map((m) => m.code).slice(0, 20);
    }
    const hit = agyModelsProbeCache.get(agyBin);
    if (hit && Date.now() < hit.expiresAt) return hit.value;
    const discovered = await discoverAgyModels({ bin: agyBin, fallback: 'none', timeoutMs: 2500 }).catch(() => []);
    const value = discovered.map((m) => m.code).slice(0, 20);
    agyModelsProbeCache.set(agyBin, { value, expiresAt: Date.now() + CLI_PROBE_CACHE_TTL_MS });
    return value;
}

export interface ExecutorProbeHooks {
    runner?: CliReadOnlyRunner;
    env?: NodeJS.ProcessEnv;
    discoverCodexModelsFn?: () => Promise<{ options: Array<{ code: string }> } | null>;
    discoverClaudeModelsFn?: () => Promise<{ options: Array<{ code: string }>; currentCode: string | null } | null>;
    discoverAgyModelsFn?: (bin: string) => Promise<Array<{ code: string }>>;
    whichBinaryFn?: (name: string) => string | null;
}

export async function probeLocalExecutors(
    stateDir: string,
    state: ModelProvidersState,
    hooks?: ExecutorProbeHooks,
): Promise<{
    codex: DaemonExecutorProbe;
    claude: DaemonExecutorProbe;
    agy: DaemonExecutorProbe;
    codebuddy: DaemonExecutorProbe;
}> {
    const env = hooks?.env ?? process.env;
    const runner = hooks?.runner;
    const findBin = hooks?.whichBinaryFn ?? whichBinary;
    const codexBin = findBin('codex');
    let claudeBin = findBin('claude');
    let claudeBundled = false;
    if (!claudeBin && !hooks?.whichBinaryFn) {
        try {
            const resolved = resolveClaudeCodeExecutable();
            if (resolved && existsSync(resolved)) {
                claudeBin = resolved;
                claudeBundled = true;
            }
        } catch {}
    }
    const agyBin = hooks?.whichBinaryFn ? findBin('agy') : (findAgyBin() ?? findBin('agy'));
    const codebuddyBin = findBin('codebuddy');

    const boundCodex = state.bindings.codex
        ? state.profiles.find((p) => p.id === state.bindings.codex) ?? null
        : null;
    const boundClaude = state.bindings.claude
        ? state.profiles.find((p) => p.id === state.bindings.claude) ?? null
        : null;

    const probeCodex = async (): Promise<DaemonExecutorProbe> => {
        let codexAuth = false;
        let codexAuthMode: 'api_key' | 'official_login' | 'none' = 'none';
        let codexAuthSource = 'missing';
        let codexCanListModels = false;
        let codexModels: string[] = [];
        let codexCatalogStatus: DaemonExecutorProbe['modelCatalogStatus'] = 'unavailable';

        const versionPromise = codexBin ? probeVersionAsync(codexBin, runner) : Promise.resolve(null);

        if (boundCodex?.hasApiKey) {
            codexAuth = true;
            codexAuthMode = 'api_key';
            codexAuthSource = `provider:${boundCodex.id}`;
            codexModels = (boundCodex.models?.length ? boundCodex.models : [boundCodex.defaultModel]).filter(Boolean).slice(0, 20);
            codexCanListModels = codexModels.length > 0;
            codexCatalogStatus = codexCanListModels ? 'available' : 'empty';
        } else if (env.OPENAI_API_KEY && env.OPENAI_API_KEY.trim()) {
            codexAuth = true;
            codexAuthMode = 'api_key';
            codexAuthSource = 'env';
        } else if (codexBin) {
            const official = await cachedOfficialAuth('codex', codexBin, { env, runner });
            codexAuth = official.loggedIn;
            codexAuthMode = official.authMode;
            codexAuthSource = official.authSource;
        }

        if (codexBin && codexAuth && !boundCodex?.hasApiKey) {
            try {
                const discover = hooks?.discoverCodexModelsFn ?? (() => Promise.race([
                    discoverCodexModels(),
                    new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
                ]));
                const catalog = await discover();
                if (catalog && catalog.options.length > 0) {
                    codexModels = catalog.options.map((m) => m.code).slice(0, 20);
                    codexCanListModels = true;
                    codexCatalogStatus = 'available';
                } else {
                    codexCanListModels = false;
                    codexCatalogStatus = 'unavailable';
                }
            } catch {
                codexCanListModels = false;
                codexCatalogStatus = 'unavailable';
            }
        } else if (codexBin && !codexAuth) {
            codexCatalogStatus = 'skipped_unauthenticated';
        }

        const version = await versionPromise;
        const executable = Boolean(codexBin && codexAuth && codexCanListModels);
        return {
            installed: Boolean(codexBin),
            path: codexBin,
            version,
            authenticated: codexAuth,
            canListModels: codexCanListModels,
            modelsCount: codexModels.length,
            models: codexModels,
            modelCatalogStatus: codexCatalogStatus,
            executable,
            unavailableReason: !codexBin
                ? '未发现 Codex CLI'
                : !codexAuth
                    ? '已发现 Codex CLI，但官方 codex login status 显示未登录（可运行 codex login 或绑定 API Key）'
                    : !codexCanListModels
                        ? '已认证 Codex，但无法读取模型列表'
                        : null,
            authMode: codexAuthMode,
            boundProviderId: boundCodex?.id ?? null,
            boundProviderName: boundCodex?.name ?? null,
            boundModel: boundCodex?.defaultModel ?? null,
            supportedProtocols: ['openai-responses'],
            authSource: codexAuthSource,
        };
    };

    const probeClaude = async (): Promise<DaemonExecutorProbe> => {
        let claudeAuth = false;
        let claudeAuthMode: 'api_key' | 'official_login' | 'none' = 'none';
        let claudeAuthSource = 'missing';
        let claudeCanListModels = false;
        let claudeModels: string[] = [];
        let claudeCatalogStatus: DaemonExecutorProbe['modelCatalogStatus'] = 'unavailable';

        const versionPromise = claudeBin && !claudeBundled
            ? probeVersionAsync(claudeBin, runner)
            : Promise.resolve(claudeBundled ? 'sdk-bundled' : null);

        if (boundClaude?.hasApiKey) {
            claudeAuth = true;
            claudeAuthMode = 'api_key';
            claudeAuthSource = `provider:${boundClaude.id}`;
            claudeModels = (boundClaude.models?.length ? boundClaude.models : [boundClaude.defaultModel]).filter(Boolean).slice(0, 20);
            claudeCanListModels = true;
            claudeCatalogStatus = claudeModels.length > 0 ? 'available' : 'empty';
        } else if ((env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY.trim())
            || (env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_AUTH_TOKEN.trim())) {
            claudeAuth = true;
            claudeAuthMode = 'api_key';
            claudeAuthSource = 'env';
            claudeCanListModels = true;
            claudeModels = [env.ANTHROPIC_MODEL || 'default'];
            claudeCatalogStatus = 'available';
        } else if (claudeBin) {
            const official = await cachedOfficialAuth('claude', claudeBin, { env, runner });
            claudeAuth = official.loggedIn;
            claudeAuthMode = official.authMode;
            claudeAuthSource = official.authSource;
        }

        if (claudeBin && claudeAuth && !boundClaude?.hasApiKey && claudeAuthSource !== 'env') {
            try {
                const catalog = await (hooks?.discoverClaudeModelsFn ?? discoverClaudeModels)();
                if (catalog) {
                    claudeModels = [
                        ...(catalog.currentCode ? [catalog.currentCode] : []),
                        ...catalog.options.map((m) => m.code),
                    ].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i).slice(0, 20);
                }
                claudeCanListModels = true;
                claudeCatalogStatus = 'available';
            } catch {
                claudeCanListModels = true;
                claudeCatalogStatus = 'available';
            }
        } else if (claudeBin && !claudeAuth) {
            claudeCatalogStatus = 'skipped_unauthenticated';
        }

        const version = await versionPromise;
        const executable = Boolean(claudeBin && claudeAuth && claudeCanListModels);
        return {
            installed: Boolean(claudeBin),
            bundled: claudeBundled,
            path: claudeBin,
            version,
            authenticated: claudeAuth,
            canListModels: claudeCanListModels,
            modelsCount: claudeModels.length,
            models: claudeModels,
            modelCatalogStatus: claudeCatalogStatus,
            executable,
            unavailableReason: !claudeBin
                ? '未在当前环境发现 Claude Code CLI'
                : !claudeAuth
                    ? '已发现 Claude Code CLI，但官方 claude auth status 显示未登录（可运行 claude auth login 或绑定 Anthropic API Key）'
                    : !claudeCanListModels
                        ? '已认证 Claude Code，但模型配置不可用'
                        : null,
            authMode: claudeAuthMode,
            boundProviderId: boundClaude?.id ?? null,
            boundProviderName: boundClaude?.name ?? null,
            boundModel: boundClaude?.defaultModel ?? null,
            supportedProtocols: ['anthropic-messages'],
            authSource: claudeAuthSource,
        };
    };

    const probeAgy = async (): Promise<DaemonExecutorProbe> => {
        if (!agyBin) {
            return {
                installed: false,
                path: null,
                version: null,
                authenticated: false,
                canListModels: false,
                modelsCount: 0,
                models: [],
                modelCatalogStatus: 'unavailable',
                executable: false,
                unavailableReason: '未在当前环境发现 AGY (Antigravity) CLI',
                authMode: 'none',
                boundProviderId: null,
                boundProviderName: null,
                boundModel: null,
                supportedProtocols: [],
                authSource: 'missing',
            };
        }
        const [version, models] = await Promise.all([
            probeVersionAsync(agyBin, runner),
            cachedAgyModels(agyBin, hooks?.discoverAgyModelsFn).catch(() => [] as string[]),
        ]);
        const agyAuth = models.length > 0;
        return {
            installed: true,
            path: agyBin,
            version,
            authenticated: agyAuth,
            canListModels: agyAuth,
            modelsCount: models.length,
            models,
            modelCatalogStatus: agyAuth ? 'available' : 'unavailable',
            executable: agyAuth,
            unavailableReason: agyAuth ? null : '已发现 AGY CLI，但官方 agy models 未返回可用模型（请先完成 agy 登录认证）',
            authMode: agyAuth ? 'official_login' : 'none',
            boundProviderId: null,
            boundProviderName: null,
            boundModel: null,
            supportedProtocols: [],
            authSource: agyAuth ? 'official-cli-models' : 'official-cli-models:unavailable',
        };
    };

    const probeCodeBuddy = async (): Promise<DaemonExecutorProbe> => {
        const version = codebuddyBin ? await probeVersionAsync(codebuddyBin, runner) : null;
        return {
            installed: Boolean(codebuddyBin),
            path: codebuddyBin || null,
            version,
            authenticated: false,
            canListModels: false,
            modelsCount: 0,
            models: [],
            modelCatalogStatus: codebuddyBin ? 'skipped_unauthenticated' : 'unavailable',
            executable: false,
            unavailableReason: !codebuddyBin
                ? '未在当前环境发现 CodeBuddy CLI'
                : '已发现 CodeBuddy CLI，但尚未通过官方状态确认登录态',
            authMode: 'none',
            boundProviderId: null,
            boundProviderName: null,
            boundModel: null,
            supportedProtocols: [],
            authSource: codebuddyBin ? 'official-cli-unverified' : 'missing',
        };
    };

    const [codex, claude, agy, codebuddy] = await Promise.all([
        probeCodex(),
        probeClaude(),
        probeAgy(),
        probeCodeBuddy(),
    ]);
    return { codex, claude, agy, codebuddy };
}

function classifyHttpFailure(status: number, bodyText: string): { code: string; detail: string } {
    let detail = '';
    try {
        const parsed = JSON.parse(bodyText);
        detail = parsed?.error?.message || parsed?.message || parsed?.error?.type || '';
    } catch {
        detail = bodyText.slice(0, 160);
    }
    if (status === 401) return { code: 'AUTH_FAILED_401', detail };
    if (status === 402) return { code: 'INSUFFICIENT_BALANCE_402', detail };
    if (status === 403) return { code: 'FORBIDDEN_403', detail };
    if (status === 404) return { code: 'ENDPOINT_MISMATCH_404', detail };
    if (status === 400) return { code: 'INVALID_MODEL_400', detail };
    if (status === 429) return { code: 'RATE_LIMITED_429', detail };
    if (status === 529) return { code: 'UPSTREAM_OVERLOADED_529', detail };
    return { code: `HTTP_${status}`, detail };
}

function verifyResponsesSsePayload(text: string): { ok: boolean; failedDetail?: string } | null {
    if (!/(?:^|\n)\s*(?:event|data):/.test(text)) return null;
    let sawLifecycle = false;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') continue;
        let ev: any;
        try { ev = JSON.parse(dataStr); } catch { continue; }
        if (ev?.type === 'response.failed' || ev?.type === 'error' || ev?.error) {
            return { ok: false, failedDetail: ev?.response?.error?.message || ev?.error?.message || ev?.message || ev?.type || 'SSE error' };
        }
        if (ev?.type === 'response.created' || ev?.type === 'response.completed' || ev?.type === 'response.output_text.delta' || ev?.type === 'response.output_item.done') {
            sawLifecycle = true;
        }
    }
    return sawLifecycle ? { ok: true } : null;
}

function verifyProtocolSuccessPayload(protocol: ModelProviderProtocol, parsed: any, rawText = '', contentType = ''): boolean {
    if (protocol === 'openai-responses' && (!parsed || typeof parsed !== 'object') && (contentType.includes('text/event-stream') || /^(?:event|data):/m.test(rawText))) {
        return Boolean(verifyResponsesSsePayload(rawText)?.ok);
    }
    if (!parsed || typeof parsed !== 'object') return false;
    if (protocol === 'anthropic-messages') {
        return parsed.type === 'message' || Array.isArray(parsed.content) || typeof parsed.id === 'string';
    }
    if (protocol === 'openai-responses') {
        return parsed.object === 'response' || Array.isArray(parsed.output) || typeof parsed.output_text === 'string' || typeof parsed.id === 'string';
    }
    if (protocol === 'openai-chat') {
        return Array.isArray(parsed.choices) || parsed.object === 'chat.completion';
    }
    return false;
}

function buildProbeEndpoint(baseUrl: string, protocol: ModelProviderProtocol): string {
    const clean = baseUrl.replace(/\/+$/, '');
    const hasVersionSegment = /\/v\d+$/i.test(clean);
    if (protocol === 'anthropic-messages') {
        return hasVersionSegment ? `${clean}/messages` : `${clean}/v1/messages`;
    }
    if (protocol === 'openai-responses') {
        return `${clean}/responses`;
    }
    return hasVersionSegment ? `${clean}/chat/completions` : `${clean}/v1/chat/completions`;
}

async function testDaemonProviderConnection(
    stateDir: string,
    input: ModelProviderTestInput,
    defaultCodexModel: string,
    fetchImpl: typeof fetch = fetch,
): Promise<ModelProviderTestResult> {
    const protocol = input.protocol;
    const compatibleHarnesses = getCompatibleHarnessesForProtocol(protocol);
    const baseCheck = validateProviderBaseUrl(input.baseUrl, protocol);
    if (!baseCheck.ok) {
        return {
            ok: false,
            code: baseCheck.code,
            message: baseCheck.error,
            protocol,
            compatibleHarnesses,
        };
    }
    const modelCheck = validateProviderModelId(input.defaultModel);
    if (!modelCheck.ok) {
        return {
            ok: false,
            code: 'INVALID_MODEL',
            message: modelCheck.error,
            protocol,
            compatibleHarnesses,
        };
    }

    let apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!apiKey && input.profileId) {
        const state = await loadDaemonProvidersState(stateDir, defaultCodexModel);
        const secrets = await readSecrets(stateDir);
        const saved = state.profiles.find((p) => p.id === input.profileId);
        const savedKey = secrets.keys[input.profileId]?.apiKey?.trim() || '';
        if (saved && savedKey) {
            const savedBase = validateProviderBaseUrl(saved.baseUrl, saved.protocol);
            if (!savedBase.ok || savedBase.origin !== baseCheck.origin) {
                return {
                    ok: false,
                    code: 'ORIGIN_CHANGED_REQUIRES_API_KEY',
                    message: describeProviderTestError('ORIGIN_CHANGED_REQUIRES_API_KEY'),
                    protocol,
                    compatibleHarnesses,
                };
            }
            apiKey = savedKey;
        }
    }
    if (!apiKey) {
        return {
            ok: false,
            code: 'API_KEY_REQUIRED',
            message: describeProviderTestError('API_KEY_REQUIRED'),
            protocol,
            compatibleHarnesses,
        };
    }

    const endpoint = buildProbeEndpoint(baseCheck.normalizedUrl, protocol);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    let body: string;
    if (protocol === 'anthropic-messages') {
        headers['anthropic-version'] = '2023-06-01';
        if (input.headerStyle === 'x-api-key') headers['x-api-key'] = apiKey;
        else headers.Authorization = `Bearer ${apiKey}`;
        body = JSON.stringify({
            model: modelCheck.model === 'default' ? 'claude-haiku-4-5' : modelCheck.model,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'ping' }],
        });
    } else if (protocol === 'openai-responses') {
        headers.Authorization = `Bearer ${apiKey}`;
        body = JSON.stringify({
            model: modelCheck.model,
            input: 'ping',
            max_output_tokens: 16,
        });
    } else {
        headers.Authorization = `Bearer ${apiKey}`;
        body = JSON.stringify({
            model: modelCheck.model,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'ping' }],
        });
    }

    const startedAt = Date.now();
    try {
        const res = await fetchImpl(endpoint, {
            method: 'POST',
            headers,
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
        });
        const latencyMs = Date.now() - startedAt;
        if (res.status >= 300 && res.status < 400) {
            return {
                ok: false,
                code: 'REDIRECT_FORBIDDEN',
                message: describeProviderTestError('REDIRECT_FORBIDDEN', res.status),
                httpStatus: res.status,
                latencyMs,
                endpointTested: endpoint,
                protocol,
                compatibleHarnesses,
            };
        }
        const text = await res.text();
        if (!res.ok) {
            const { code, detail } = classifyHttpFailure(res.status, text);
            return {
                ok: false,
                code,
                message: describeProviderTestError(code, res.status, detail),
                httpStatus: res.status,
                latencyMs,
                endpointTested: endpoint,
                protocol,
                compatibleHarnesses,
            };
        }
        let parsed: any = null;
        try { parsed = JSON.parse(text); } catch {}
        const contentType = res.headers?.get?.('content-type') || '';
        const sseCheck = protocol === 'openai-responses' && !parsed ? verifyResponsesSsePayload(text) : null;
        if (sseCheck && !sseCheck.ok) {
            return {
                ok: false,
                code: 'PROTOCOL_RESPONSE_MISMATCH',
                message: describeProviderTestError('PROTOCOL_RESPONSE_MISMATCH', res.status, sseCheck.failedDetail),
                httpStatus: res.status,
                latencyMs,
                endpointTested: endpoint,
                protocol,
                compatibleHarnesses,
            };
        }
        if (!verifyProtocolSuccessPayload(protocol, parsed, text, contentType)) {
            return {
                ok: false,
                code: 'PROTOCOL_RESPONSE_MISMATCH',
                message: describeProviderTestError('PROTOCOL_RESPONSE_MISMATCH', res.status),
                httpStatus: res.status,
                latencyMs,
                endpointTested: endpoint,
                protocol,
                compatibleHarnesses,
            };
        }
        const compatNote = compatibleHarnesses.length
            ? `可直接驱动：${compatibleHarnesses.join(' / ')}。`
            : '注意：该端点为 Chat Completions，Codex 与 Claude Code 均无法直连（需外部协议转换网关）。';
        return {
            ok: true,
            code: 'OK',
            message: `连接与协议校验通过（HTTP ${res.status}，${latencyMs}ms）。${compatNote}`,
            httpStatus: res.status,
            latencyMs,
            endpointTested: endpoint,
            protocol,
            compatibleHarnesses,
        };
    } catch (err: any) {
        const latencyMs = Date.now() - startedAt;
        const rawMsg = err?.cause?.message || err?.message || String(err);
        const errCode = err?.cause?.code || err?.code || '';
        let code = 'NETWORK_ERROR';
        if (err?.name === 'TimeoutError' || /timeout|aborted/i.test(rawMsg)) code = 'NETWORK_TIMEOUT';
        else if (/redirect/i.test(rawMsg)) code = 'REDIRECT_FORBIDDEN';
        else if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(`${errCode} ${rawMsg}`)) code = 'TLS_ERROR';
        return {
            ok: false,
            code,
            message: describeProviderTestError(code, null, rawMsg),
            httpStatus: null,
            latencyMs,
            endpointTested: endpoint,
            protocol,
            compatibleHarnesses,
        };
    }
}

async function saveDaemonProviderProfile(
    stateDir: string,
    defaultCodexModel: string,
    input: ModelProviderSaveInput,
) {
    const state = await loadDaemonProvidersState(stateDir, defaultCodexModel);
    const secrets = await readSecrets(stateDir);
    const now = new Date().toISOString();

    if (!MODEL_PROVIDER_PROTOCOLS.includes(input.protocol)) {
        throw new Error('INVALID_PROTOCOL');
    }
    const preset = getModelProviderPreset(input.preset) ?? getModelProviderPreset('custom')!;
    const rawBaseUrl = input.baseUrl.trim() || preset.defaultBaseUrl;
    const baseCheck = validateProviderBaseUrl(rawBaseUrl, input.protocol);
    if (!baseCheck.ok) {
        throw new Error(`${baseCheck.code}:${baseCheck.error}`);
    }

    const defaultModelInput = input.defaultModel.trim() || preset.defaultModel;
    const { defaultModel, models } = normalizeModelsInput(
        defaultModelInput,
        input.models?.length ? input.models : preset.suggestedModels,
    );

    const id = sanitizeProfileId(
        input.id || (input.preset !== 'custom' ? input.preset : undefined),
        input.preset === 'custom' ? 'custom' : input.preset,
    );
    const existing = state.profiles.find((p) => p.id === id);
    const existingSecret = secrets.keys[id]?.apiKey?.trim() || '';
    const providedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const clearApiKey = Boolean(input.clearApiKey);

    if (existing && existingSecret && !providedKey && !clearApiKey) {
        const prevCheck = validateProviderBaseUrl(existing.baseUrl, existing.protocol);
        if (prevCheck.ok && prevCheck.origin !== baseCheck.origin) {
            throw new Error('ORIGIN_CHANGED_REQUIRES_API_KEY');
        }
    }

    let finalKey = existingSecret;
    if (clearApiKey) {
        finalKey = '';
        delete secrets.keys[id];
    } else if (providedKey) {
        finalKey = providedKey;
        secrets.keys[id] = { apiKey: providedKey, updatedAt: now };
    }

    const headerStyle = input.headerStyle ?? preset.headerStyle;
    const disableServerWebSearch = typeof input.disableServerWebSearch === 'boolean'
        ? input.disableServerWebSearch
        : Boolean(preset.disableServerWebSearch);

    const nextProfile: ModelProviderProfile = {
        id,
        name: input.name.trim().slice(0, 80) || preset.label,
        preset: preset.id,
        authMode: 'api_key',
        protocol: input.protocol,
        baseUrl: baseCheck.normalizedUrl,
        headerStyle,
        defaultModel,
        models,
        ...(disableServerWebSearch ? { disableServerWebSearch: true } : {}),
        hasApiKey: Boolean(finalKey),
        ...(finalKey ? { apiKeyHint: maskApiKeyHint(finalKey) } : {}),
        updatedAt: now,
    };

    const nextProfiles = existing
        ? state.profiles.map((p) => (p.id === id ? nextProfile : p))
        : [...state.profiles, nextProfile];

    const nextBindings = { ...state.bindings };
    for (const harness of ['codex', 'claude'] as const) {
        if (nextBindings[harness] === id && (!isProtocolCompatibleWithHarness(input.protocol, harness) || !finalKey)) {
            nextBindings[harness] = null;
        }
    }

    if (input.bindToHarness && input.bindToHarness !== 'none') {
        if (!isProtocolCompatibleWithHarness(input.protocol, input.bindToHarness)) {
            throw new Error('PROTOCOL_HARNESS_INCOMPATIBLE');
        }
        if (!finalKey) {
            throw new Error('API_KEY_REQUIRED');
        }
        nextBindings[input.bindToHarness] = id;
    }

    const nextState: ModelProvidersState = {
        version: 1,
        generation: (state.generation || 1) + 1,
        profiles: nextProfiles,
        bindings: nextBindings,
        ...(state.migratedFromLegacy ? { migratedFromLegacy: true } : {}),
        updatedAt: now,
    };

    await writePrivate(secretsFilePath(stateDir), JSON.stringify(secrets, null, 2) + '\n');
    await writePrivate(providersFilePath(stateDir), JSON.stringify(nextState, null, 2) + '\n');
    await applyDaemonProviderRuntime(stateDir, nextState, secrets);
    return { state: nextState, profile: nextProfile };
}

export function createModelProvidersRpcHandler(deps: {
    stateDir: string;
    codexDefaultModel?: string;
    getRunningSessionCount?: () => number;
    onProvidersUpdated?: () => void;
    fetchImpl?: typeof fetch;
    probeHooks?: ExecutorProbeHooks;
}) {
    const defaultCodexModel = deps.codexDefaultModel || 'gpt-6.1-sol';

    const buildEffectStatus = (executors: { codex: DaemonExecutorProbe; claude: DaemonExecutorProbe; agy?: DaemonExecutorProbe; codebuddy?: DaemonExecutorProbe }): DaemonProviderEffectStatus => {
        const runningSessionCount = deps.getRunningSessionCount?.() ?? 0;
        const privDesc = process.platform === 'win32' ? '受当前用户 ACL 保护的私有目录' : '私有目录（0600）';
        return {
            mode: 'immediate_for_new_sessions',
            workerRunning: true,
            pid: process.pid,
            runningSessionCount,
            message: runningSessionCount > 0
                ? `配置已保存至执行机${privDesc}：新发起的会话和派活立即使用新配置；当前 ${runningSessionCount} 个正在运行的任务不受影响。`
                : `配置已保存至执行机${privDesc}：新发起的会话和派活立即使用新配置。`,
            claudeInstalled: executors.claude.installed,
        };
    };

    return async (rawInput: unknown): Promise<unknown> => {
        const parsed = modelProvidersRpcRequestSchema.safeParse(rawInput);
        if (!parsed.success) {
            return { ok: false, error: 'INVALID_REQUEST', message: '无效的供应商配置请求。' };
        }
        const req = parsed.data;
        try {
            if (req.action === 'list') {
                const state = await loadDaemonProvidersState(deps.stateDir, defaultCodexModel);
                const executors = await probeLocalExecutors(deps.stateDir, state, deps.probeHooks);
                return {
                    ok: true,
                    runtimeMode: process.platform === 'win32' ? 'windows' : 'wsl2',
                    state,
                    presets: MODEL_PROVIDER_PRESETS,
                    executors,
                    effectStatus: buildEffectStatus(executors),
                };
            }

            if (req.action === 'save') {
                const { state, profile } = await saveDaemonProviderProfile(deps.stateDir, defaultCodexModel, req.payload);
                deps.onProvidersUpdated?.();
                const executors = await probeLocalExecutors(deps.stateDir, state, deps.probeHooks);
                return {
                    ok: true,
                    runtimeMode: process.platform === 'win32' ? 'windows' : 'wsl2',
                    state,
                    profile,
                    executors,
                    effectStatus: buildEffectStatus(executors),
                };
            }

            if (req.action === 'bind') {
                const state = await loadDaemonProvidersState(deps.stateDir, defaultCodexModel);
                const secrets = await readSecrets(deps.stateDir);
                const now = new Date().toISOString();

                if (req.profileId !== null) {
                    const profile = state.profiles.find((p) => p.id === req.profileId);
                    if (!profile) {
                        return { ok: false, error: 'PROVIDER_NOT_FOUND', message: '找不到指定的供应商配置。' };
                    }
                    if (!isProtocolCompatibleWithHarness(profile.protocol, req.harness)) {
                        return {
                            ok: false,
                            error: 'PROTOCOL_HARNESS_INCOMPATIBLE',
                            message: describeProviderTestError('PROTOCOL_HARNESS_INCOMPATIBLE'),
                        };
                    }
                    if (!secrets.keys[req.profileId]?.apiKey?.trim()) {
                        return {
                            ok: false,
                            error: 'API_KEY_REQUIRED',
                            message: describeProviderTestError('API_KEY_REQUIRED'),
                        };
                    }
                }

                const nextState: ModelProvidersState = {
                    ...state,
                    generation: (state.generation || 1) + 1,
                    bindings: { ...state.bindings, [req.harness]: req.profileId },
                    updatedAt: now,
                };
                await writePrivate(providersFilePath(deps.stateDir), JSON.stringify(nextState, null, 2) + '\n');
                await applyDaemonProviderRuntime(deps.stateDir, nextState, secrets);
                deps.onProvidersUpdated?.();
                const executors = await probeLocalExecutors(deps.stateDir, nextState, deps.probeHooks);
                return {
                    ok: true,
                    runtimeMode: process.platform === 'win32' ? 'windows' : 'wsl2',
                    state: nextState,
                    executors,
                    effectStatus: buildEffectStatus(executors),
                };
            }

            if (req.action === 'delete') {
                const state = await loadDaemonProvidersState(deps.stateDir, defaultCodexModel);
                const secrets = await readSecrets(deps.stateDir);
                if (!state.profiles.some((p) => p.id === req.id)) {
                    return { ok: false, error: 'PROVIDER_NOT_FOUND', message: '找不到指定的供应商配置。' };
                }
                delete secrets.keys[req.id];
                const nextState: ModelProvidersState = {
                    ...state,
                    generation: (state.generation || 1) + 1,
                    profiles: state.profiles.filter((p) => p.id !== req.id),
                    bindings: {
                        codex: state.bindings.codex === req.id ? null : state.bindings.codex,
                        claude: state.bindings.claude === req.id ? null : state.bindings.claude,
                    },
                    updatedAt: new Date().toISOString(),
                };
                await writePrivate(secretsFilePath(deps.stateDir), JSON.stringify(secrets, null, 2) + '\n');
                await writePrivate(providersFilePath(deps.stateDir), JSON.stringify(nextState, null, 2) + '\n');
                await applyDaemonProviderRuntime(deps.stateDir, nextState, secrets);
                deps.onProvidersUpdated?.();
                const executors = await probeLocalExecutors(deps.stateDir, nextState, deps.probeHooks);
                return {
                    ok: true,
                    runtimeMode: process.platform === 'win32' ? 'windows' : 'wsl2',
                    state: nextState,
                    executors,
                    effectStatus: buildEffectStatus(executors),
                };
            }

            if (req.action === 'test') {
                return await testDaemonProviderConnection(
                    deps.stateDir,
                    req.payload,
                    defaultCodexModel,
                    deps.fetchImpl ?? fetch,
                );
            }

            return { ok: false, error: 'INVALID_REQUEST', message: '不支持的操作类型。' };
        } catch (err) {
            const raw = err instanceof Error ? err.message : String(err);
            const code = raw.split(':')[0] || 'PROVIDER_OPERATION_FAILED';
            const friendly = describeProviderTestError(code, null, raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : '');
            return {
                ok: false,
                error: sanitizeProviderErrorText(code),
                message: raw.startsWith('INVALID_MODEL:') ? raw.slice('INVALID_MODEL:'.length) : friendly,
            };
        }
    };
}

import { constants, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, open, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const CODEX_LEGACY_PERMISSION_MODES = ['default', 'read-only', 'auto', 'safe-yolo'];
export const CODEX_DEFAULT_PERMISSION_MODES = ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'];

function samePermissionModeSet(modes, expected) {
  return Array.isArray(modes)
    && modes.length === expected.length
    && new Set(modes).size === expected.length
    && expected.every(mode => modes.includes(mode));
}

export function isLegacyCodexDefaultPolicy(policy) {
  if (policy?.agentSource !== 'machine' || !Array.isArray(policy.agents)) return false;
  const codex = policy.agents.find(row => row.agent === 'codex');
  return Boolean(codex && samePermissionModeSet(codex.permissionModes, CODEX_LEGACY_PERMISSION_MODES));
}

export function upgradeLegacyCodexPolicy(policy) {
  if (!isLegacyCodexDefaultPolicy(policy)) return null;
  return {
    ...policy,
    agents: policy.agents.map(row => row.agent === 'codex'
      ? { ...row, permissionModes: [...CODEX_DEFAULT_PERMISSION_MODES] }
      : row),
  };
}

// Default Codex enrollment exposes all five native modes (still defaulting to
// 'default', never auto-selecting 'yolo'). Preserve model limits, non-machine
// explicit restrictions, narrowed Codex mode lists, and unrelated executors.
export function codexEnrollmentPolicy(policy, claudeModes = false, claudeBypass = false) {
  if (policy?.agentSource !== 'machine') return policy;
  const prior = policy.agents.find(row => row.agent === 'codex');
  const codex = prior
    ? (samePermissionModeSet(prior.permissionModes, CODEX_LEGACY_PERMISSION_MODES)
      ? { ...prior, permissionModes: [...CODEX_DEFAULT_PERMISSION_MODES] }
      : prior)
    : { agent: 'codex', models: [], modelSource: 'machine', permissionModes: [...CODEX_DEFAULT_PERMISSION_MODES] };
  const agents = policy.agents.filter(row => row.agent !== 'codex' && row.agent !== 'claude');
  agents.push(codex);
  const claude = policy.agents.find(row => row.agent === 'claude');
  if (claude || claudeModes === true || claudeBypass === true) {
    const modes = ['default'];
    if (claudeModes === true) modes.push('auto', 'acceptEdits', 'plan');
    if (claudeBypass === true) modes.push('bypassPermissions');
    agents.push({ ...(claude ?? { agent: 'claude', models: [], modelSource: 'machine' }), permissionModes: modes });
  }
  return { ...policy, agents };
}

function resolveReasoningCatalog(model, context = {}) {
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
    // The local Dot uses 'none' for custom providers. Codex model/list
    // must expose the same value or validation rejects startup.
    supported_reasoning_levels: [{ effort: 'none', description: 'No reasoning effort' }],
  };
}

function standardResponsesModelEntry(model, priority = 1, context = {}) {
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

export const MODEL_PROVIDER_PROTOCOLS = ['openai-responses', 'anthropic-messages', 'openai-chat'];
export const HARNESS_SUPPORTED_PROTOCOLS = {
  codex: ['openai-responses'],
  claude: ['anthropic-messages'],
};

export const MODEL_PROVIDER_PRESETS = [
  {
    id: 'deepseek-codex',
    label: 'DeepSeek (Codex / OpenAI Responses)',
    vendor: 'deepseek',
    protocol: 'openai-responses',
    defaultBaseUrl: 'https://api.deepseek.com',
    headerStyle: 'bearer',
    defaultModel: 'deepseek-flash',
    suggestedModels: ['deepseek-flash', 'deepseek-v4-pro'],
    disableServerWebSearch: true,
  },
  {
    id: 'deepseek-claude',
    label: 'DeepSeek (Claude Code / Anthropic Messages)',
    vendor: 'deepseek',
    protocol: 'anthropic-messages',
    defaultBaseUrl: 'https://api.deepseek.com/anthropic',
    headerStyle: 'bearer',
    defaultModel: 'deepseek-flash',
    suggestedModels: ['deepseek-flash', 'deepseek-v4-pro'],
  },
  {
    id: 'openai',
    label: 'OpenAI (Codex / OpenAI Responses)',
    vendor: 'openai',
    protocol: 'openai-responses',
    defaultBaseUrl: 'https://api.openai.com/v1',
    headerStyle: 'bearer',
    defaultModel: 'gpt-6.1-sol',
    suggestedModels: ['gpt-6.1-sol', 'gpt-6.2-sol'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic (Claude Code / Messages)',
    vendor: 'anthropic',
    protocol: 'anthropic-messages',
    defaultBaseUrl: 'https://api.anthropic.com',
    headerStyle: 'x-api-key',
    defaultModel: 'default',
    suggestedModels: ['default', 'claude-sonnet-4-5', 'claude-opus-4-1'],
  },
  {
    id: 'custom',
    label: '自定义供应商 / 兼容网关',
    vendor: 'custom',
    protocol: 'openai-responses',
    defaultBaseUrl: '',
    headerStyle: 'bearer',
    defaultModel: '',
    suggestedModels: [],
  },
];

const MODEL_ID_REGEX = /^[A-Za-z0-9_.:\[\]() -]{1,256}$/;
const KNOWN_ENDPOINT_SUFFIXES = [
  '/v1/messages',
  '/messages',
  '/v1/responses',
  '/responses',
  '/v1/chat/completions',
  '/chat/completions',
];

export function isLoopbackHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost'
    || h === '127.0.0.1'
    || h === '::1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
    || h.endsWith('.localhost')
  );
}

function isBlockedHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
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

export function validateProviderBaseUrl(rawUrl, protocol) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return { ok: false, code: 'BASE_URL_REQUIRED', error: '请填写 Base URL。' };
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, code: 'INVALID_BASE_URL', error: 'Base URL 不能包含空白或控制字符。' };
  }
  let parsed;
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
  if (isBlockedHost(parsed.hostname)) {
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
  const normalizedUrl = cleanedPath ? `${parsed.origin}${cleanedPath}` : parsed.origin;
  return { ok: true, normalizedUrl, origin: parsed.origin };
}

export function validateModelId(model) {
  const trimmed = String(model ?? '').trim();
  if (!trimmed) return { ok: false, error: '请填写至少一个模型 ID。' };
  if (trimmed.includes('/')) {
    return { ok: false, error: '模型 ID 不能包含 "/"（为兼容现有手机端与派发校验，请填不含斜杠的模型名）。' };
  }
  if (!MODEL_ID_REGEX.test(trimmed)) {
    return { ok: false, error: '模型 ID 包含非法字符（仅支持字母、数字及 _ . : [ ] ( ) - 与空格）。' };
  }
  return { ok: true, model: trimmed };
}

export function maskApiKeyHint(apiKey) {
  const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmed) return undefined;
  if (trimmed.length < 12) return '****';
  const prefix = trimmed.startsWith('sk-ant-') ? 'sk-ant-' : trimmed.startsWith('sk-') ? 'sk-' : trimmed.slice(0, 3);
  return `${prefix}****${trimmed.slice(-4)}`;
}

export function sanitizeErrorText(raw) {
  return String(raw ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/sk-(?:ant-)?[A-Za-z0-9_-]{12,}/g, 'sk-[REDACTED]')
    .replace(/(x-api-key|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1: [REDACTED]')
    .slice(0, 400);
}

export function getCompatibleHarnessesForProtocol(protocol) {
  return Object.entries(HARNESS_SUPPORTED_PROTOCOLS)
    .filter(([, protocols]) => protocols.includes(protocol))
    .map(([harness]) => harness);
}

export function isProtocolCompatibleWithHarness(protocol, harness) {
  return Boolean(HARNESS_SUPPORTED_PROTOCOLS[harness]?.includes(protocol));
}

export function describeTestError(code, httpStatus = null, detail = '') {
  const safeDetail = detail ? sanitizeErrorText(detail) : '';
  const suffix = safeDetail ? `（${safeDetail}）` : '';
  switch (code) {
    case 'AUTH_FAILED_401':
      return 'API Key 无效或已失效（HTTP 401）。请核对密钥是否完整复制、未吊销，且与当前 Base URL 属于同一供应商。';
    case 'INSUFFICIENT_BALANCE_402':
      return '账户 API 余额不足（HTTP 402）。消费网页聊天与 API 余额相互独立，请前往对应开放平台充值后重试。';
    case 'FORBIDDEN_403':
      return `当前凭证无权访问该模型或接口（HTTP 403）。请检查账号权限或地区限制${suffix}。`;
    case 'ENDPOINT_MISMATCH_404':
      return `接口路径不匹配（HTTP 404）。Codex 直连 OpenAI Responses 时会在 Base URL 后直接请求 /responses（不会自动补 /v1）；如供应商接口为 /v1/responses，请把 Base URL 改为 .../v1。DeepSeek 接 Codex 填 https://api.deepseek.com + OpenAI Responses；接 Claude Code 填 https://api.deepseek.com/anthropic + Anthropic Messages${suffix}。`;
    case 'INVALID_MODEL_400':
      return `模型名或请求参数不被供应商接受（HTTP 400）。请确认模型 ID 拼写正确${suffix}。`;
    case 'RATE_LIMITED_429':
      return '触发供应商限流或并发上限（HTTP 429）。请稍后重试或切换可用模型。';
    case 'UPSTREAM_OVERLOADED_529':
      return '供应商服务暂时过载（HTTP 529）。请稍后重试。';
    case 'PROTOCOL_RESPONSE_MISMATCH':
      return `目标地址返回了 HTTP ${httpStatus ?? 200}，但响应内容不符合所选协议格式${suffix}。`;
    case 'REDIRECT_FORBIDDEN':
      return '目标 Base URL 返回了重定向（3xx）。为防止 API Key 重定向泄露，已拒绝跟随重定向，请填写最终 HTTPS 地址。';
    case 'ORIGIN_CHANGED_REQUIRES_API_KEY':
      return '检测到 Base URL 的主机/域名已变更。为防止把旧供应商的 API Key 误发到新主机，请重新输入新主机的 API Key。';
    case 'PROTOCOL_HARNESS_INCOMPATIBLE':
      return '当前所选协议无法被该执行器直连。Codex 仅支持 OpenAI Responses，Claude Code 仅支持 Anthropic Messages；OpenAI Chat Completions 需外部协议转换网关。';
    case 'API_KEY_REQUIRED':
      return '请先输入 API Key（或先保存带密钥的供应商配置）。';
    case 'NETWORK_TIMEOUT':
      return '连接测试超时。请检查本机/WSL2 网络、代理或目标 Base URL 是否可达。';
    case 'TLS_ERROR':
      return `TLS 证书校验失败。如使用私有 HTTPS，请配置自定义 CA 证书${suffix}。`;
    default:
      return `连接测试失败（${code}${httpStatus ? ` / HTTP ${httpStatus}` : ''}）${suffix}。`;
  }
}

async function writePrivate(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(dirname(filePath), 0o700).catch(() => {});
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

async function readPrivateJson(filePath) {
  if (process.platform === 'win32') {
    try {
      if (lstatSync(filePath).isSymbolicLink()) {
        throw new Error(`UNSAFE_PRIVATE_FILE:${filePath}`);
      }
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }
  let fd;
  try {
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0));
    fd = await open(filePath, flags);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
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
    return JSON.parse(await fd.readFile('utf8'));
  } finally {
    await fd.close();
  }
}

function providersFilePath(stateDir) { return join(stateDir, 'providers.json'); }
function secretsFilePath(stateDir) { return join(stateDir, 'provider-secrets.json'); }
export function runtimeEnvFilePath(stateDir) { return join(stateDir, 'runtime-env.json'); }

function safeReadJsonSync(filePath) {
  try {
    if (!existsSync(filePath) || lstatSync(filePath).isSymbolicLink()) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Project the machine's real, non-secret Codex model catalog into hosted-models.json
 * so local Dot creation/editing reflects actual configured providers (incl. DeepSeek)
 * without fabricating models or reasoning efforts.
 */
export function buildLocalDotModelCatalog(stateDir) {
  const runtimeEnv = safeReadJsonSync(runtimeEnvFilePath(stateDir));
  const codexEnv = runtimeEnv?.byAgent?.codex;
  if (codexEnv?.authMode === 'api_key' && codexEnv.profileId) {
    const providers = safeReadJsonSync(providersFilePath(stateDir));
    const profile = providers?.profiles?.find((p) => p.id === codexEnv.profileId);
    if (!profile) return [];
    const rawModels = [
      ...(profile.defaultModel ? [profile.defaultModel] : []),
      ...(Array.isArray(profile.models) ? profile.models : []),
    ];
    const unique = [...new Set(rawModels.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim()))];
    return unique.map((slug) => {
      const reasoning = resolveReasoningCatalog(slug, { preset: profile.preset, baseUrl: profile.baseUrl });
      const levels = reasoning.supported_reasoning_levels?.length
        ? reasoning.supported_reasoning_levels.map((l) => l.effort)
        : ['none'];
      const defaultEffort = levels.includes(reasoning.default_reasoning_level)
        ? reasoning.default_reasoning_level
        : levels[0];
      return {
        code: slug,
        value: slug === 'gpt-6.1-sol' ? 'GPT-6.1 Sol' : slug,
        thinkingLevels: levels,
        defaultThinkingLevel: defaultEffort,
        ...(slug === profile.defaultModel ? { isDefault: true } : {}),
      };
    });
  }
  const cache = safeReadJsonSync(join(homedir(), '.codex', 'models_cache.json'));
  if (Array.isArray(cache?.models) && cache.models.length > 0) {
    return cache.models.flatMap((entry) => {
      const slug = typeof entry?.slug === 'string' ? entry.slug.trim() : '';
      if (!slug || entry?.visibility === 'hide') return [];
      const levels = Array.isArray(entry?.supported_reasoning_levels) && entry.supported_reasoning_levels.length
        ? entry.supported_reasoning_levels.map((l) => (typeof l === 'string' ? l : l?.effort)).filter(Boolean)
        : ['none'];
      const defaultEffort = typeof entry?.default_reasoning_level === 'string' && levels.includes(entry.default_reasoning_level)
        ? entry.default_reasoning_level
        : levels[0];
      return [{
        code: slug,
        value: typeof entry?.display_name === 'string' && entry.display_name.trim() ? entry.display_name.trim() : slug,
        thinkingLevels: levels,
        defaultThinkingLevel: defaultEffort,
      }];
    });
  }
  return [];
}

export function syncLocalDotModelCatalog(stateDir, dotRoot) {
  if (!dotRoot) return [];
  const catalog = buildLocalDotModelCatalog(stateDir);
  const file = join(dotRoot, 'hosted-models.json');
  const next = JSON.stringify(catalog, null, 2) + '\n';
  try {
    if (existsSync(file) && readFileSync(file, 'utf8') === next) return catalog;
    mkdirSync(dotRoot, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, next, { mode: 0o600, flush: true });
    renameSync(tmp, file);
  } catch {
    // Non-fatal: local Dot can still run following runtime-env.json defaults.
  }
  return catalog;
}

function defaultEmptyState() {
  return {
    version: 1,
    generation: 1,
    profiles: [],
    bindings: { codex: null, claude: null },
    updatedAt: new Date().toISOString(),
  };
}

function buildMultiModelResponsesCatalog(models, context = {}) {
  const unique = [...new Set(models.filter(Boolean))];
  const list = unique.length ? unique : ['gpt-6.1-sol'];
  return {
    models: list.map((slug, idx) => standardResponsesModelEntry(slug, idx + 1, context)),
  };
}

function normalizeModelsInput(defaultModel, modelsInput) {
  const defCheck = validateModelId(defaultModel);
  if (!defCheck.ok) throw new Error(`INVALID_MODEL:${defCheck.error}`);
  const rawList = Array.isArray(modelsInput) ? modelsInput : [];
  const list = [defCheck.model];
  for (const item of rawList) {
    const c = validateModelId(item);
    if (!c.ok) throw new Error(`INVALID_MODEL:${c.error}`);
    if (!list.includes(c.model)) list.push(c.model);
  }
  return { defaultModel: defCheck.model, models: list.slice(0, 64) };
}

function sanitizeProfileId(rawId, fallbackPrefix = 'provider') {
  const cleaned = String(rawId || '').trim().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
  return cleaned || `${fallbackPrefix}-${randomUUID().slice(0, 8)}`;
}

async function readSecrets(stateDir) {
  const stored = await readPrivateJson(secretsFilePath(stateDir));
  if (stored && stored.version === 1 && stored.keys && typeof stored.keys === 'object') {
    return stored;
  }
  return { version: 1, keys: {} };
}

/**
 * Loads providers.json; if absent and legacy model.env.json exists, migrates
 * legacy Codex API key/base/model idempotently into providers.json + provider-secrets.json.
 */
export async function loadProvidersState(stateDir, cfg = {}) {
  let state = await readPrivateJson(providersFilePath(stateDir));
  let secrets = await readSecrets(stateDir);

  if (!state) {
    const legacy = await readPrivateJson(join(stateDir, 'model.env.json'));
    state = defaultEmptyState();
    if (legacy && typeof legacy.OPENAI_API_KEY === 'string' && legacy.OPENAI_API_KEY.trim()) {
      const now = new Date().toISOString();
      const apiKey = legacy.OPENAI_API_KEY.trim();
      const model = (typeof legacy.model === 'string' && legacy.model.trim()) ? legacy.model.trim() : (cfg.model || 'gpt-6.1-sol');
      const rawBase = (typeof legacy.modelApiBase === 'string' && legacy.modelApiBase.trim())
        ? legacy.modelApiBase.trim()
        : 'https://api.openai.com/v1';
      const baseCheck = validateProviderBaseUrl(rawBase, 'openai-responses');
      const baseUrl = baseCheck.ok ? baseCheck.normalizedUrl : 'https://api.openai.com/v1';
      const isDeepSeek = baseUrl.includes('deepseek.com');
      const profileId = isDeepSeek ? 'deepseek-codex' : 'legacy-codex';
      const profile = {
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
      await applyProviderRuntimeToState(stateDir, cfg, state, secrets);
    }
  }

  // Always recompute hasApiKey/apiKeyHint from secrets store without exposing raw keys
  const sanitizedProfiles = (state.profiles || []).map((p) => {
    const sec = secrets.keys[p.id];
    const hasKey = Boolean(sec && typeof sec.apiKey === 'string' && sec.apiKey.trim());
    return {
      ...p,
      hasApiKey: hasKey,
      ...(hasKey ? { apiKeyHint: maskApiKeyHint(sec.apiKey) } : { apiKeyHint: undefined }),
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

/**
 * Projects current provider bindings into WSL2 private runtime artifacts:
 * - <stateDir>/codex/{auth.json,models.json,config.toml}
 * - <stateDir>/claude-api/ (isolated CLAUDE_CONFIG_DIR)
 * - <stateDir>/runtime-env.json (0600, consumed dynamically per-spawn by daemon)
 * - <stateDir>/model.env.json (kept in sync for backward compatibility)
 */
export async function applyProviderRuntimeToState(stateDir, cfg = {}, stateOverride = null, secretsOverride = null) {
  const state = stateOverride || await loadProvidersState(stateDir, cfg);
  const secrets = secretsOverride || await readSecrets(stateDir);
  const now = new Date().toISOString();

  const findBound = (harness) => {
    const id = state.bindings?.[harness];
    if (!id) return null;
    const profile = (state.profiles || []).find((p) => p.id === id);
    if (!profile || !isProtocolCompatibleWithHarness(profile.protocol, harness)) return null;
    const apiKey = secrets.keys[id]?.apiKey?.trim();
    if (!apiKey) return null;
    return { profile, apiKey };
  };

  const codexBound = findBound('codex');
  const claudeBound = findBound('claude');
  const byAgent = {};

  if (codexBound) {
    const { profile, apiKey } = codexBound;
    const codexHome = join(stateDir, 'codex');
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(codexHome, 0o700).catch(() => {});
    await writePrivate(join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: apiKey }) + '\n');
    const modelCatalogFile = join(codexHome, 'models.json');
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
    // This private CODEX_HOME doesn't inherit the desktop user's sandbox setup.
    // A never-approve turn otherwise cannot run ordinary PowerShell pipelines.
    if (process.platform === 'win32') lines.push('', '[windows]', 'sandbox = "unelevated"');
    await writePrivate(join(codexHome, 'config.toml'), lines.join('\n') + '\n');
    await writePrivate(join(stateDir, 'model.env.json'), JSON.stringify({
      OPENAI_API_KEY: apiKey,
      model: profile.defaultModel,
      modelApiBase: isOfficialOpenAi ? '' : baseCheck.normalizedUrl,
      providerId: profile.id,
    }) + '\n');

    byAgent.codex = {
      authMode: 'api_key',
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
    const setEnv = {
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
      const opusCandidate = profile.models.find((m) => m.includes('pro') || m.includes('opus')) || profile.defaultModel;
      setEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = opusCandidate;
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

export async function saveProviderProfile(stateDir, cfg, input) {
  const state = await loadProvidersState(stateDir, cfg);
  const secrets = await readSecrets(stateDir);
  const now = new Date().toISOString();

  const protocol = String(input?.protocol || '').trim();
  if (!MODEL_PROVIDER_PROTOCOLS.includes(protocol)) {
    throw new Error('INVALID_PROTOCOL');
  }
  const presetId = String(input?.preset || 'custom').trim();
  const preset = MODEL_PROVIDER_PRESETS.find((p) => p.id === presetId) || MODEL_PROVIDER_PRESETS.find((p) => p.id === 'custom');

  const rawBaseUrl = typeof input?.baseUrl === 'string' && input.baseUrl.trim()
    ? input.baseUrl.trim()
    : (preset?.defaultBaseUrl || '');
  const baseCheck = validateProviderBaseUrl(rawBaseUrl, protocol);
  if (!baseCheck.ok) {
    throw new Error(`${baseCheck.code}:${baseCheck.error}`);
  }

  const defaultModelInput = typeof input?.defaultModel === 'string' && input.defaultModel.trim()
    ? input.defaultModel.trim()
    : (preset?.defaultModel || '');
  const { defaultModel, models } = normalizeModelsInput(
    defaultModelInput,
    Array.isArray(input?.models) && input.models.length ? input.models : (preset?.suggestedModels || []),
  );

  const id = sanitizeProfileId(input?.id || (presetId !== 'custom' ? presetId : ''), presetId === 'custom' ? 'custom' : presetId);
  const existing = state.profiles.find((p) => p.id === id);
  const existingSecret = secrets.keys[id]?.apiKey?.trim() || '';
  const providedKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
  const clearApiKey = Boolean(input?.clearApiKey);

  // Security guard: changing Base URL origin without providing a new API Key is blocked
  // so a credential for Provider A is never silently forwarded to Provider B.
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

  const name = typeof input?.name === 'string' && input.name.trim()
    ? input.name.trim().slice(0, 80)
    : (preset?.label || id);
  const headerStyle = input?.headerStyle === 'x-api-key' || input?.headerStyle === 'bearer'
    ? input.headerStyle
    : (preset?.headerStyle || 'bearer');
  const disableServerWebSearch = typeof input?.disableServerWebSearch === 'boolean'
    ? input.disableServerWebSearch
    : Boolean(preset?.disableServerWebSearch);

  const nextProfile = {
    id,
    name,
    preset: preset?.id || 'custom',
    authMode: 'api_key',
    protocol,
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
  // If an existing binding now has an incompatible protocol or cleared key, unbind it safely
  for (const harness of ['codex', 'claude']) {
    if (nextBindings[harness] === id && (!isProtocolCompatibleWithHarness(protocol, harness) || !finalKey)) {
      nextBindings[harness] = null;
    }
  }

  const bindTarget = input?.bindToHarness;
  if (bindTarget && bindTarget !== 'none') {
    if (!['codex', 'claude'].includes(bindTarget)) {
      throw new Error('INVALID_HARNESS');
    }
    if (!isProtocolCompatibleWithHarness(protocol, bindTarget)) {
      throw new Error('PROTOCOL_HARNESS_INCOMPATIBLE');
    }
    if (!finalKey) {
      throw new Error('API_KEY_REQUIRED');
    }
    nextBindings[bindTarget] = id;
  }

  const nextState = {
    version: 1,
    generation: (state.generation || 1) + 1,
    profiles: nextProfiles,
    bindings: nextBindings,
    ...(state.migratedFromLegacy ? { migratedFromLegacy: true } : {}),
    updatedAt: now,
  };

  await writePrivate(secretsFilePath(stateDir), JSON.stringify(secrets, null, 2) + '\n');
  await writePrivate(providersFilePath(stateDir), JSON.stringify(nextState, null, 2) + '\n');
  const runtimeEnv = await applyProviderRuntimeToState(stateDir, cfg, nextState, secrets);
  return { state: nextState, profile: nextProfile, runtimeEnv };
}

export async function bindHarnessProvider(stateDir, cfg, { harness, profileId }) {
  if (!['codex', 'claude'].includes(harness)) {
    throw new Error('INVALID_HARNESS');
  }
  const state = await loadProvidersState(stateDir, cfg);
  const secrets = await readSecrets(stateDir);
  const now = new Date().toISOString();

  if (profileId === null || profileId === '' || profileId === 'official_login') {
    const nextState = {
      ...state,
      generation: (state.generation || 1) + 1,
      bindings: { ...state.bindings, [harness]: null },
      updatedAt: now,
    };
    await writePrivate(providersFilePath(stateDir), JSON.stringify(nextState, null, 2) + '\n');
    const runtimeEnv = await applyProviderRuntimeToState(stateDir, cfg, nextState, secrets);
    return { state: nextState, runtimeEnv };
  }

  const profile = state.profiles.find((p) => p.id === profileId);
  if (!profile) throw new Error('PROVIDER_NOT_FOUND');
  if (!isProtocolCompatibleWithHarness(profile.protocol, harness)) {
    throw new Error('PROTOCOL_HARNESS_INCOMPATIBLE');
  }
  if (!secrets.keys[profileId]?.apiKey?.trim()) {
    throw new Error('API_KEY_REQUIRED');
  }

  const nextState = {
    ...state,
    generation: (state.generation || 1) + 1,
    bindings: { ...state.bindings, [harness]: profileId },
    updatedAt: now,
  };
  await writePrivate(providersFilePath(stateDir), JSON.stringify(nextState, null, 2) + '\n');
  const runtimeEnv = await applyProviderRuntimeToState(stateDir, cfg, nextState, secrets);
  return { state: nextState, runtimeEnv };
}

export async function deleteProviderProfile(stateDir, cfg, profileId) {
  const state = await loadProvidersState(stateDir, cfg);
  const secrets = await readSecrets(stateDir);
  const now = new Date().toISOString();
  const existed = state.profiles.some((p) => p.id === profileId);
  if (!existed) throw new Error('PROVIDER_NOT_FOUND');

  delete secrets.keys[profileId];
  const nextBindings = {
    codex: state.bindings.codex === profileId ? null : state.bindings.codex,
    claude: state.bindings.claude === profileId ? null : state.bindings.claude,
  };
  const nextState = {
    ...state,
    generation: (state.generation || 1) + 1,
    profiles: state.profiles.filter((p) => p.id !== profileId),
    bindings: nextBindings,
    updatedAt: now,
  };
  await writePrivate(secretsFilePath(stateDir), JSON.stringify(secrets, null, 2) + '\n');
  await writePrivate(providersFilePath(stateDir), JSON.stringify(nextState, null, 2) + '\n');
  const runtimeEnv = await applyProviderRuntimeToState(stateDir, cfg, nextState, secrets);
  return { state: nextState, runtimeEnv };
}

function classifyHttpFailure(status, bodyText) {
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

function verifyResponsesSsePayload(text) {
  if (!/(?:^|\n)\s*(?:event|data):/.test(text)) return null;
  let sawLifecycle = false;
  let failedDetail = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') continue;
    let ev;
    try { ev = JSON.parse(dataStr); } catch { continue; }
    if (ev?.type === 'response.failed' || ev?.type === 'error' || ev?.error) {
      failedDetail = ev?.response?.error?.message || ev?.error?.message || ev?.message || ev?.type || 'SSE error';
      return { ok: false, failedDetail };
    }
    if (ev?.type === 'response.created' || ev?.type === 'response.completed' || ev?.type === 'response.output_text.delta' || ev?.type === 'response.output_item.done') {
      sawLifecycle = true;
    }
  }
  return sawLifecycle ? { ok: true } : null;
}

function verifyProtocolSuccessPayload(protocol, parsed, rawText = '', contentType = '') {
  if (protocol === 'openai-responses' && (!parsed || typeof parsed !== 'object') && (String(contentType).includes('text/event-stream') || /^(?:event|data):/m.test(rawText))) {
    const sse = verifyResponsesSsePayload(rawText);
    return Boolean(sse?.ok);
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

function buildProbeEndpoint(baseUrl, protocol) {
  const clean = baseUrl.replace(/\/+$/, '');
  const hasVersionSegment = /\/v\d+$/i.test(clean);
  if (protocol === 'anthropic-messages') {
    return hasVersionSegment ? `${clean}/messages` : `${clean}/v1/messages`;
  }
  if (protocol === 'openai-responses') {
    // Codex 0.173.0 appends /responses directly to base_url without inserting /v1.
    return `${clean}/responses`;
  }
  return hasVersionSegment ? `${clean}/chat/completions` : `${clean}/v1/chat/completions`;
}

/**
 * Runs a real protocol-matched connection test from the execution environment.
 * Refuses redirects, rejects origin mismatch when reusing stored keys, and
 * verifies the HTTP response actually matches the requested wire protocol.
 */
export async function testProviderConnection(stateDir, cfg, input, fetchImpl = fetch) {
  const protocol = String(input?.protocol || '').trim();
  if (!MODEL_PROVIDER_PROTOCOLS.includes(protocol)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL',
      message: '不支持的协议类型。',
      protocol: 'openai-responses',
      compatibleHarnesses: [],
    };
  }
  const compatibleHarnesses = getCompatibleHarnessesForProtocol(protocol);
  const baseCheck = validateProviderBaseUrl(input?.baseUrl, protocol);
  if (!baseCheck.ok) {
    return {
      ok: false,
      code: baseCheck.code,
      message: baseCheck.error,
      protocol,
      compatibleHarnesses,
    };
  }
  const modelCheck = validateModelId(input?.defaultModel || input?.model);
  if (!modelCheck.ok) {
    return {
      ok: false,
      code: 'INVALID_MODEL',
      message: modelCheck.error,
      protocol,
      compatibleHarnesses,
    };
  }

  let apiKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
  if (!apiKey && input?.profileId) {
    const state = await loadProvidersState(stateDir, cfg);
    const secrets = await readSecrets(stateDir);
    const saved = state.profiles.find((p) => p.id === input.profileId);
    const savedKey = secrets.keys[input.profileId]?.apiKey?.trim() || '';
    if (saved && savedKey) {
      const savedBase = validateProviderBaseUrl(saved.baseUrl, saved.protocol);
      if (!savedBase.ok || savedBase.origin !== baseCheck.origin) {
        return {
          ok: false,
          code: 'ORIGIN_CHANGED_REQUIRES_API_KEY',
          message: describeTestError('ORIGIN_CHANGED_REQUIRES_API_KEY'),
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
      message: describeTestError('API_KEY_REQUIRED'),
      protocol,
      compatibleHarnesses,
    };
  }

  const endpoint = buildProbeEndpoint(baseCheck.normalizedUrl, protocol);
  const headers = { 'Content-Type': 'application/json' };
  let body;
  if (protocol === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
    if (input?.headerStyle === 'x-api-key') headers['x-api-key'] = apiKey;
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
      signal: AbortSignal.timeout(10000),
    });
    const latencyMs = Date.now() - startedAt;
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        code: 'REDIRECT_FORBIDDEN',
        message: describeTestError('REDIRECT_FORBIDDEN', res.status),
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
        message: describeTestError(code, res.status, detail),
        httpStatus: res.status,
        latencyMs,
        endpointTested: endpoint,
        protocol,
        compatibleHarnesses,
      };
    }
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    const contentType = res.headers?.get?.('content-type') || '';
    const sseCheck = protocol === 'openai-responses' && !parsed ? verifyResponsesSsePayload(text) : null;
    if (sseCheck && !sseCheck.ok) {
      return {
        ok: false,
        code: 'PROTOCOL_RESPONSE_MISMATCH',
        message: describeTestError('PROTOCOL_RESPONSE_MISMATCH', res.status, sseCheck.failedDetail),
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
        message: describeTestError('PROTOCOL_RESPONSE_MISMATCH', res.status),
        httpStatus: res.status,
        latencyMs,
        endpointTested: endpoint,
        protocol,
        compatibleHarnesses,
      };
    }

    let codexSchemaSupported;
    const warnings = [];
    if (protocol === 'openai-responses' && input?.checkCodexCompat) {
      const reasoning = resolveReasoningCatalog(modelCheck.model, { preset: input?.preset, baseUrl: baseCheck.normalizedUrl });
      const compatRes = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { ...headers, Accept: 'text/event-stream' },
        body: JSON.stringify({
          model: modelCheck.model,
          input: 'Return {"ok":true}',
          stream: true,
          store: false,
          reasoning: { effort: reasoning.default_reasoning_level, summary: 'auto' },
          text: {
            format: {
              type: 'json_schema',
              strict: true,
              name: 'happy_probe',
              schema: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } },
            },
          },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const compatText = await compatRes.text();
      if (compatRes.ok) {
        let compatParsed = null;
        try { compatParsed = JSON.parse(compatText); } catch {}
        const compatSse = !compatParsed ? verifyResponsesSsePayload(compatText) : null;
        if (compatSse && !compatSse.ok) {
          return {
            ok: false,
            code: 'CODEX_STREAM_FAILED',
            message: describeTestError('PROTOCOL_RESPONSE_MISMATCH', compatRes.status, compatSse.failedDetail),
            httpStatus: compatRes.status,
            latencyMs: Date.now() - startedAt,
            endpointTested: endpoint,
            protocol,
            compatibleHarnesses,
          };
        }
        codexSchemaSupported = true;
      } else {
        const { code: compatCode, detail: compatDetail } = classifyHttpFailure(compatRes.status, compatText);
        if (compatRes.status === 400 && /(json_schema|output[_ ]?schema|response_format|text\.format|structured)/i.test(compatDetail)) {
          codexSchemaSupported = false;
          warnings.push('SCHEMA_FALLBACK_MODE');
        } else {
          return {
            ok: false,
            code: compatCode,
            message: `基础连通通过，但 Codex 流式决策请求失败：${describeTestError(compatCode, compatRes.status, compatDetail)}`,
            httpStatus: compatRes.status,
            latencyMs: Date.now() - startedAt,
            endpointTested: endpoint,
            protocol,
            compatibleHarnesses,
          };
        }
      }
    }

    const compatNote = compatibleHarnesses.length
      ? `可直接驱动：${compatibleHarnesses.join(' / ')}。`
      : '注意：该端点为 Chat Completions，Codex 与 Claude Code 均无法直连（需外部协议转换网关）。';
    const schemaNote = codexSchemaSupported === false
      ? ' 注意：供应商不支持严格 json_schema，本地 Dot 决策将自动使用同模型 JSON 校验回退。'
      : '';
    return {
      ok: true,
      code: 'OK',
      message: `连接与协议校验通过（HTTP ${res.status}，${latencyMs}ms）。${compatNote}${schemaNote}`,
      httpStatus: res.status,
      latencyMs,
      endpointTested: endpoint,
      protocol,
      compatibleHarnesses,
      ...(codexSchemaSupported !== undefined ? { codexSchemaSupported } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (err) {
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
      message: describeTestError(code, null, rawMsg),
      httpStatus: null,
      latencyMs,
      endpointTested: endpoint,
      protocol,
      compatibleHarnesses,
    };
  }
}

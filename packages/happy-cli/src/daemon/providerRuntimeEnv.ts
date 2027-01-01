import { constants, lstatSync, openSync, closeSync, readFileSync, fstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

export const PROVIDER_RUNTIME_ENV_FILE_ENV = 'HAPPY_PROVIDER_RUNTIME_ENV_FILE';
export const PROVIDER_STATE_DIR_ENV = 'HAPPY_PROVIDER_STATE_DIR';

export function resolveProviderStateDir(happyHomeDir?: string): string | undefined {
    const explicitDir = process.env[PROVIDER_STATE_DIR_ENV]?.trim();
    if (explicitDir) return explicitDir;
    const runtimeFile = process.env[PROVIDER_RUNTIME_ENV_FILE_ENV]?.trim();
    if (runtimeFile) return dirname(runtimeFile);
    if (happyHomeDir && happyHomeDir.trim()) {
        return join(happyHomeDir.trim(), 'model-providers');
    }
    return undefined;
}

export function resolveProviderRuntimeEnvPath(happyHomeDir?: string): string | undefined {
    const explicitFile = process.env[PROVIDER_RUNTIME_ENV_FILE_ENV]?.trim();
    if (explicitFile) return explicitFile;
    const stateDir = resolveProviderStateDir(happyHomeDir);
    return stateDir ? join(stateDir, 'runtime-env.json') : undefined;
}

const ALLOWED_PROVIDER_ENV_KEYS = new Set([
    'CODEX_HOME',
    'OPENAI_API_KEY',
    'CLAUDE_CONFIG_DIR',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'CLAUDE_CODE_EFFORT_LEVEL',
    'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
]);

const MAX_RUNTIME_ENV_BYTES = 256 * 1024;
const MODEL_KEY_REGEX = /^[A-Za-z0-9_.:\[\]() -]{1,256}$/;

const agentEnvEntrySchema = z.object({
    authMode: z.enum(['api_key', 'official_login']),
    baseUrl: z.string().optional(),
    preset: z.string().optional(),
    providerName: z.string().optional(),
    profileId: z.string().max(64).nullable().optional(),
    set: z.record(z.string(), z.string()).default({}),
    unset: z.array(z.string()).default([]),
    defaultModel: z.string().regex(MODEL_KEY_REGEX).optional(),
    models: z.array(z.string().regex(MODEL_KEY_REGEX)).max(64).optional(),
}).strict();

const runtimeEnvSchema = z.object({
    version: z.literal(1),
    generation: z.number().int().nonnegative(),
    updatedAt: z.string().min(1),
    byAgent: z.object({
        codex: agentEnvEntrySchema.optional(),
        claude: agentEnvEntrySchema.optional(),
    }).strict().default({}),
}).strict();

export type ProviderRuntimeEnvSnapshot = z.infer<typeof runtimeEnvSchema>;
export type ProviderCatalogOverrides = {
    codex?: { defaultModel?: string; models?: string[] };
    claude?: { defaultModel?: string; models?: string[] };
};

/**
 * Reads the private 0600 provider runtime projection file (if configured via
 * HAPPY_PROVIDER_RUNTIME_ENV_FILE). Rejects symlinks, group/world-readable
 * files, or files owned by another UID on POSIX.
 */
export function readProviderRuntimeEnvFile(
    filePath: string | undefined = process.env[PROVIDER_RUNTIME_ENV_FILE_ENV],
): ProviderRuntimeEnvSnapshot | null {
    const target = typeof filePath === 'string' ? filePath.trim() : '';
    if (!target) return null;

    let fd: number | undefined;
    try {
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
        fd = openSync(target, flags);
        const st = fstatSync(fd);
        if (!st.isFile() || st.size > MAX_RUNTIME_ENV_BYTES) {
            return null;
        }
        if (process.platform !== 'win32') {
            if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
                return null;
            }
            if ((st.mode & 0o077) !== 0 || st.nlink !== 1) {
                return null;
            }
        }
        // Double-check path itself is not a symlink on platforms lacking O_NOFOLLOW
        if (lstatSync(target).isSymbolicLink()) {
            return null;
        }
        const raw = readFileSync(fd, 'utf8');
        const parsed = runtimeEnvSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    } finally {
        if (fd !== undefined) {
            try { closeSync(fd); } catch {}
        }
    }
}

/**
 * Applies per-agent provider env overrides to a daemon ambient environment copy.
 * Only whitelisted provider env keys can be set or unset.
 */
export function applyDynamicProviderRuntimeEnv(
    agent: string,
    ambientEnv: NodeJS.ProcessEnv,
    snapshot: ProviderRuntimeEnvSnapshot | null = readProviderRuntimeEnvFile(),
): { env: NodeJS.ProcessEnv; unsetKeys: string[] } {
    if (!snapshot || (agent !== 'codex' && agent !== 'claude')) {
        return { env: { ...ambientEnv }, unsetKeys: [] };
    }
    const entry = snapshot.byAgent[agent];
    if (!entry) {
        return { env: { ...ambientEnv }, unsetKeys: [] };
    }
    const next: NodeJS.ProcessEnv = { ...ambientEnv };
    const unsetKeys: string[] = [];
    for (const key of entry.unset) {
        if (!ALLOWED_PROVIDER_ENV_KEYS.has(key)) continue;
        delete next[key];
        unsetKeys.push(key);
    }
    for (const [key, value] of Object.entries(entry.set)) {
        if (!ALLOWED_PROVIDER_ENV_KEYS.has(key)) continue;
        next[key] = value;
    }
    return { env: next, unsetKeys };
}

export function readDynamicProviderCatalogOverrides(
    filePath: string | undefined = process.env[PROVIDER_RUNTIME_ENV_FILE_ENV],
): ProviderCatalogOverrides | undefined {
    const snapshot = readProviderRuntimeEnvFile(filePath);
    if (!snapshot) return undefined;
    const overrides: ProviderCatalogOverrides = {};
    if (snapshot.byAgent.codex?.authMode === 'api_key') {
        overrides.codex = {
            ...(snapshot.byAgent.codex.defaultModel ? { defaultModel: snapshot.byAgent.codex.defaultModel } : {}),
            ...(snapshot.byAgent.codex.models?.length ? { models: snapshot.byAgent.codex.models } : {}),
        };
    }
    if (snapshot.byAgent.claude?.authMode === 'api_key') {
        overrides.claude = {
            ...(snapshot.byAgent.claude.defaultModel ? { defaultModel: snapshot.byAgent.claude.defaultModel } : {}),
            ...(snapshot.byAgent.claude.models?.length ? { models: snapshot.byAgent.claude.models } : {}),
        };
    }
    return overrides.codex || overrides.claude ? overrides : undefined;
}

import { dirname, join } from 'node:path';
import { readProviderRuntimeEnvFile } from '../daemon/providerRuntimeEnv';
import { hash, type HostedDotConfig } from './hostedDotState';

// Only the Windows Worker's own per-Dot homes follow machine-wide provider edits.
// The immutable launch config still identifies the journal, even after a rebind.
export function localProviderFile(config: HostedDotConfig) {
    const root = dirname(config.happyHome);
    const file = join(root, 'runtime-env.json');
    if ('codexHome' in config && config.codexHome === join(root, 'codex-dots', config.dotId)
        && process.env.HAPPY_PROVIDER_RUNTIME_ENV_FILE === file) return file;
    return undefined;
}

export function readLocalProvider(file: string, provider: string) {
    const entry = readProviderRuntimeEnvFile(file)?.byAgent.codex;
    if (!entry) throw Error('hosted_provider_unavailable');
    // Codex resumes a rollout by its original provider key, even when given
    // another modelProvider. Keep the key as a local alias, never its old URL.
    const providerConfig: Record<string, string | boolean> = {};
    const prefix = 'model_providers.' + provider + '.';
    // Hash only the Codex projection in memory. A Claude edit or a timestamp
    // change must not recycle the native thread. Never persist this fingerprint.
    const digest = hash(entry);
    if (entry.authMode === 'official_login') {
        if (provider !== 'openai') {
            providerConfig[prefix + 'name'] = 'OpenAI';
            providerConfig[prefix + 'requires_openai_auth'] = true;
        }
        return { digest, provider, providerConfig };
    }
    const { baseUrl, profileId, defaultModel, models, set } = entry;
    if (!profileId || !baseUrl || !set.OPENAI_API_KEY || !defaultModel || !models?.includes(defaultModel)
        || set.CODEX_HOME !== join(dirname(file), 'codex')) throw Error('hosted_provider_unavailable');
    const official = baseUrl === 'https://api.openai.com/v1' || baseUrl === 'https://api.openai.com';
    providerConfig.model_catalog_json = join(set.CODEX_HOME, 'models.json');
    if (provider === 'openai') {
        if (!official) providerConfig.openai_base_url = baseUrl;
    } else {
        providerConfig[prefix + 'name'] = entry.providerName || profileId;
        providerConfig[prefix + 'base_url'] = baseUrl;
        providerConfig[prefix + 'wire_api'] = 'responses';
        providerConfig[prefix + 'env_key'] = 'OPENAI_API_KEY';
    }
    return { digest, provider, providerConfig, defaultModel, models, apiKey: set.OPENAI_API_KEY };
}

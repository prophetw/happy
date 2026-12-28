import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readPrivate } from './hostedDotState';
import { workerKey, workerRouteFile } from './enterpriseWorkerRoute';
import { disabledTaskFeatures } from './restrictedTaskFeatures';
import { CodexAppServerClient } from './codexAppServerClient';

export function enterpriseWorker(home: string, grant: string, machine: string, session: string, model: string) {
    const workspace = process.env.HAPPY_TASK_ID;
    const file = workerRouteFile(home, grant);
    const stat = lstatSync(file);
    if (!workspace || !/^[a-f0-9]{64}$/.test(workspace) || !/^[A-Za-z0-9_-]{1,128}$/.test(machine)
        || !/^[A-Za-z0-9_-]{1,128}$/.test(session) || stat.uid !== process.getuid?.() || (stat.mode & 0o077))
        throw Error('enterprise_worker_denied');
    const { port, secret } = z.object({ port: z.number().int().min(1).max(65535), secret: z.string().uuid(),
        model: z.literal(model) }).strict().parse(readPrivate(file));
    const directory = mkdtempSync(join(home, 'enterprise-codex-'));
    // Relay retains the encrypted session. Do not keep transient native transcripts after exit.
    process.once('exit', () => {
        try { rmSync(directory, { recursive: true, force: true }); }
        catch { console.error('[Codex] enterprise_worker_profile_cleanup_failed'); }
    });
    const config = {
        model_provider: 'enterprise', 'model_providers.enterprise.name': 'Enterprise',
        'model_providers.enterprise.base_url': 'http://127.0.0.1:1/denied',
        'model_providers.enterprise.wire_api': 'responses', 'model_providers.enterprise.requires_openai_auth': false,
        'model_providers.enterprise.env_key': 'HAPPY_WORKER_LOCAL_KEY',
        features: { ...Object.fromEntries(disabledTaskFeatures.map(key => [key, false])), skip_host_skill_discovery: true },
        web_search: 'disabled', project_doc_max_bytes: 0, mcp_servers: {},
    };
    // The proxy key is bound to the actual Control workspace and Relay session.
    const path = '/worker/' + machine + '/' + workspace + '/' + session;
    const client = new CodexAppServerClient(undefined, {
        config, cwd: directory, disableApplyPatch: true, isolatedEnv: true,
        env: { HOME: directory, CODEX_HOME: directory, HAPPY_WORKER_LOCAL_KEY: workerKey(secret, path) },
    });
    return { client, directory, bind(seq: number) {
        if (!Number.isSafeInteger(seq) || seq <= 0) throw Error('enterprise_input_denied');
        config['model_providers.enterprise.base_url'] = 'http://127.0.0.1:' + port + path + '/' + seq + '/v1';
    } };
}

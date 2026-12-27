import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createParser } from 'eventsource-parser';
import type { CodexHostedDotConfig } from './hostedDotState';

type Route = { runner: 'codex'; provider: string; code: string; baseUrl: string };
type Authorize = (root: string, request: Route & { sessionId: string; inputId: string; requestId: string }) =>
    Promise<{ credentialEnv: string; record(result: Route & { kind: 'request'; at: number; usage: ReturnType<typeof responseCounts> }): unknown }>;

function count(value: unknown) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1e9 ? value : null;
}

// Responses includes cache tokens in the input total. Never infer a missing write count.
export function responseCounts(usage?: {
    input_tokens?: unknown; output_tokens?: unknown;
    input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
}) {
    const total = count(usage?.input_tokens);
    const cacheRead = count(usage?.input_tokens_details?.cached_tokens);
    const cacheWrite = count(usage?.input_tokens_details?.cache_write_tokens);
    const input = total !== null && cacheRead !== null && cacheWrite !== null ? count(total - cacheRead - cacheWrite) : null;
    return { input, output: count(usage?.output_tokens), cacheRead, cacheWrite };
}

/** App Server makes multiple HTTP requests inside one turn. Its cumulative notifications
 * cannot authorize those requests or supply a billable event for each one. */
export async function hostedEnterprise(config: CodexHostedDotConfig, activeInput: () => string | undefined) {
    const prefix = 'model_providers.' + config.provider + '.';
    const key = config.providerConfig[prefix + 'env_key'];
    const reserved = 'TESTLOOP_ENTERPRISE_MODEL_';
    if (typeof key !== 'string' || !key.startsWith(reserved)) {
        if (config.environment.some(name => name.startsWith(reserved))) throw Error('enterprise_model_denied');
        return;
    }
    const moduleFile = process.env.HAPPY_ENTERPRISE_USAGE_MODULE;
    const root = dirname(dirname(config.directory));
    const baseUrl = config.providerConfig[prefix + 'base_url'];
    const credential = process.env[key];
    if (!moduleFile || !isAbsolute(moduleFile) || !credential || config.args.length
        || config.environment.length !== 1 || config.environment[0] !== key || typeof baseUrl !== 'string'
        || config.directory !== join(root, 'hosted-dots', config.dotId)
        || config.providerConfig[prefix + 'wire_api'] !== 'responses'
        || config.providerConfig[prefix + 'requires_openai_auth'] !== false) throw Error('enterprise_model_denied');
    // Only a host-installed module can grant a request. No module path or identity comes from chat.
    const { authorizeEnterpriseRequest }: { authorizeEnterpriseRequest: Authorize } = await import(pathToFileURL(moduleFile).href);
    if (typeof authorizeEnterpriseRequest !== 'function') throw Error('enterprise_model_denied');
    const route: Route = { runner: 'codex', provider: config.provider, code: config.model, baseUrl };
    const localKey = randomUUID();
    const server = createServer(async (req, res) => {
        let authorized = false;
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        try {
            if (req.method !== 'POST' || req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer ' + localKey) {
                res.writeHead(403).end();
                return;
            }
            const chunks: Buffer[] = [];
            let bytes = 0;
            for await (const chunk of req) {
                if ((bytes += chunk.length) > 32 * 1024 * 1024) { res.writeHead(413).end(); return; }
                chunks.push(chunk);
            }
            const body = Buffer.concat(chunks);
            const payload = JSON.parse(body.toString());
            const inputId = activeInput();
            if (!inputId || payload.model !== route.code || payload.stream !== true) throw Error('enterprise_model_denied');
            const approval = await authorizeEnterpriseRequest(root, {
                ...route, sessionId: config.sessionId, inputId, requestId: randomUUID(),
            });
            if (approval.credentialEnv !== key || inputId !== activeInput() || controller.signal.aborted) throw Error('enterprise_input_denied');
            authorized = true;
            const at = Date.now();
            const upstream = await fetch(baseUrl.replace(/\/$/, '') + '/responses', {
                method: 'POST', redirect: 'error', body: JSON.stringify(payload),
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]),
                headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json', accept: 'text/event-stream' },
            });
            if (!upstream.ok || !upstream.body || !upstream.headers.get('content-type')?.startsWith('text/event-stream')) {
                await upstream.body?.cancel();
                res.writeHead(upstream.ok ? 502 : upstream.status).end();
                return;
            }
            let recorded = false;
            const parser = createParser({ onEvent({ data }) {
                if (data === '[DONE]') return;
                const event = JSON.parse(data);
                if (event.response?.model !== undefined && event.response.model !== route.code) throw Error('enterprise_response_invalid');
                if (event.type !== 'response.completed' && event.type !== 'response.incomplete') return;
                if (recorded || event.response?.model !== route.code) throw Error('enterprise_response_invalid');
                approval.record({ ...route, kind: 'request', at, usage: responseCounts(event.response.usage) });
                recorded = true;
            } });
            const decoder = new TextDecoder();
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            for await (const chunk of upstream.body) {
                parser.feed(decoder.decode(chunk, { stream: true }));
                if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
            }
            if (!recorded) throw Error('enterprise_receipt_missing');
            res.end();
        } catch {
            if (authorized) console.error('[HostedDot] enterprise_response_or_receipt_unconfirmed');
            if (res.headersSent) res.destroy();
            else if (authorized) res.writeHead(502).end('enterprise_response_unconfirmed');
            else res.writeHead(403).end('enterprise_request_denied');
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('enterprise_listener_invalid');
    return {
        native: {
            ...config, environment: [],
            providerConfig: { ...config.providerConfig, [prefix + 'base_url']: 'http://127.0.0.1:' + address.port + '/v1',
                [prefix + 'env_key']: 'HAPPY_DOT_LOCAL_KEY' },
        },
        localKey,
        close() { server.close(); server.closeAllConnections(); },
    };
}

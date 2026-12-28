import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { workerKey, workerRouteFile } from './enterpriseWorkerRoute';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createParser } from 'eventsource-parser';
import { savePrivate, type CodexHostedDotConfig } from './hostedDotState';

const workerInput = z.array(z.object({
    type: z.literal('message'), role: z.enum(['developer','system','user']),
    content: z.array(z.object({ type: z.literal('input_text'), text: z.string() }).strict()),
})).min(1);

type Route = { runner: 'codex'; provider: string; code: string; baseUrl: string };
type Result = Route & { kind: 'request'; at: number; usage: ReturnType<typeof responseCounts> };
type Receipt = Pick<Result, 'at' | 'usage'> & { eventId: string; memberId: string; modelId: string };
type Approval = { credentialEnv: string; record(result: Result): Receipt | Promise<Receipt> };
type Authorize = (root: string, request: Route & { sessionId: string; inputId: string; requestId: string;
    taskResult?: true; worker?: { machineId: string; workspaceKey: string; sessionId: string; seq: number } }) => Promise<Approval>;

function temporary(error: unknown) {
    return error instanceof Error && (error.message.startsWith('lock_held:')
        || ['EBUSY', 'EAGAIN', 'ETIMEDOUT', 'EINTR', 'EIO', 'ECONNRESET'].includes((error as NodeJS.ErrnoException).code ?? ''));
}

// Reuse the host's original authorization and immutable result. Reauthorizing would
// either reject an already written event or assign a second billable request ID.
async function confirmReceipt(approval: Approval, eventId: string, result: Result) {
    for (let attempt = 0; ; attempt++) {
        try {
            const receipt = await approval.record(result);
            if (!receipt) throw Error('enterprise_usage_no_ack');
            if (receipt.eventId !== eventId || !receipt.memberId || !receipt.modelId
                || receipt.at !== result.at || !isDeepStrictEqual(receipt.usage, result.usage)) throw Error('enterprise_usage_conflict');
            return;
        } catch (error) {
            if (attempt === 2 || !(temporary(error) || (error instanceof Error && error.message === 'enterprise_usage_no_ack'))) throw error;
            await delay(50 * (attempt + 1));
        }
    }
}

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
export async function hostedEnterprise(config: CodexHostedDotConfig, activeInput: () => string | undefined, isResult?: (id: string) => boolean) {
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
    const { authorizeEnterpriseRequest, enterpriseWorkerGrant }: { authorizeEnterpriseRequest: Authorize;
        enterpriseWorkerGrant?: (root: string, dotId: string, sessionId: string) => string | undefined } = await import(pathToFileURL(moduleFile).href);
    if (typeof authorizeEnterpriseRequest !== 'function') throw Error('enterprise_model_denied');
    const route: Route = { runner: 'codex', provider: config.provider, code: config.model, baseUrl };
    const localKey = randomUUID();
    const grant = enterpriseWorkerGrant?.(root, config.dotId, config.sessionId);
    const workerFile = grant && workerRouteFile(config.happyHome, grant);
    const workerSecret = randomUUID();
    // Native Codex can POST the same input again even after a 403. A new input
    // must go through normal authorization, including after a grant is restored.
    const stopped = new Map<string, string>();
    const pending = new Set<string>();
    const server = createServer(async (req, res) => {
        let authorized = false;
        let checking: string | undefined, claimed: string | undefined;
        const fail = (code: string) => {
            const error = { code, message: code, type: 'invalid_request_error' };
            if (res.headersSent) {
                res.end('\n\nevent: response.failed\ndata: ' + JSON.stringify({ type: 'response.failed', response: { status: 'failed', error } }) + '\n\n');
            } else {
                res.writeHead(code === 'enterprise_request_denied' ? 403 : 409, { 'content-type': 'application/json' })
                    .end(JSON.stringify({ error }));
            }
        };
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        try {
            const match = workerFile && /^\/worker\/([\w-]{1,128})\/([a-f0-9]{64})\/([\w-]{1,128})\/([1-9]\d{0,15})\/v1\/responses$/.exec(req.url ?? '');
            const worker = match ? { machineId: match[1], workspaceKey: match[2], sessionId: match[3], seq: Number(match[4]) } : undefined;
            const token = worker ? workerKey(workerSecret, '/worker/' + worker.machineId + '/' + worker.workspaceKey + '/' + worker.sessionId) : localKey;
            if (req.method !== 'POST' || (!worker && req.url !== '/v1/responses') || req.headers.authorization !== 'Bearer ' + token) {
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
            const inputId = worker ? 'worker:' + worker.sessionId + ':' + worker.seq : activeInput();
            if (!inputId || payload.model !== route.code || payload.stream !== true) throw Error('enterprise_model_denied');
            if (stopped.has(inputId)) return fail(stopped.get(inputId)!);
            if (pending.has(inputId)) { res.writeHead(503).end('enterprise_usage_pending'); return; }
            checking = claimed = inputId;
            pending.add(inputId);
            if (worker) {
                // This executor has no server-side or local tools, stored conversations or file inputs.
                if (payload.previous_response_id || payload.conversation || payload.background || payload.service_tier === 'priority'
                    || !workerInput.safeParse(payload.input).success)
                    throw Error('enterprise_model_denied');
                delete payload.client_metadata;
                payload.tools = [];
                payload.tool_choice = 'none';
                payload.store = false;
            }
            const requestId = randomUUID();
            const approval = await authorizeEnterpriseRequest(root, {
                ...route, sessionId: config.sessionId, inputId, requestId,
                ...(worker ? { worker } : isResult?.(inputId) ? { taskResult: true } : {}),
            });
            if (controller.signal.aborted) return;
            if (approval.credentialEnv !== key || (!worker && inputId !== activeInput())) throw Error('enterprise_input_denied');
            authorized = true;
            const at = Date.now();
            const upstream = await fetch(baseUrl.replace(/\/$/, '') + '/responses', {
                method: 'POST', redirect: 'error', body: JSON.stringify(payload),
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]),
                headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json', accept: 'text/event-stream' },
            });
            if (upstream.status === 401 || upstream.status === 403) {
                stopped.set(inputId, 'enterprise_request_denied');
                fail('enterprise_request_denied');
                await upstream.body?.cancel();
                return;
            }
            if (!upstream.ok || !upstream.body || !upstream.headers.get('content-type')?.startsWith('text/event-stream')) {
                await upstream.body?.cancel();
                res.writeHead(upstream.ok ? 502 : upstream.status).end();
                return;
            }
            // A chunk boundary can fall just before the final SSE newline. Never
            // forward any part of a completion before its receipt is confirmed.
            let result: Result | undefined, frames = '';
            const parser = createParser({ onEvent({ data, event: name, id }) {
                if (data === '[DONE]') return;
                const event = JSON.parse(data);
                if (event.type === 'response.failed' || event.type === 'error') {
                    const code = event.response?.error?.code ?? event.error?.code ?? event.code;
                    if (['permission_denied', 'invalid_api_key', 'unauthorized', 'forbidden'].includes(code))
                        throw Error('enterprise_request_denied');
                }
                if (event.response?.model !== undefined && event.response.model !== route.code) throw Error('enterprise_response_invalid');
                frames += (id ? 'id: ' + id + '\n' : '') + (name ? 'event: ' + name + '\n' : '')
                    + 'data: ' + data.replaceAll('\n', '\ndata: ') + '\n\n';
                if (event.type !== 'response.completed' && event.type !== 'response.incomplete') return;
                if (result || event.response?.model !== route.code) throw Error('enterprise_response_invalid');
                result = { ...route, kind: 'request', at, usage: responseCounts(event.response.usage) };
            } });
            const decoder = new TextDecoder();
            res.setHeader('content-type', 'text/event-stream');
            for await (const chunk of upstream.body) {
                parser.feed(decoder.decode(chunk, { stream: true }));
                if (result) {
                    try {
                        await confirmReceipt(approval, (worker ? 'worker_' : 'dot_') + requestId, result);
                    } catch (error) {
                        const code = error instanceof Error && error.message === 'enterprise_usage_conflict'
                            ? 'enterprise_usage_conflict' : 'enterprise_usage_unconfirmed';
                        stopped.set(inputId, code);
                        console.error('[HostedDot]', code, requestId);
                        try {
                            savePrivate(join(config.directory, 'usage-unconfirmed-' + requestId + '.json'),
                                { code, requestId, inputId, sessionId: config.sessionId, result });
                        } catch { console.error('[HostedDot] enterprise_usage_evidence_write_failed', requestId); }
                        return fail(code);
                    }
                    res.end(frames);
                    return;
                }
                if (frames && !res.write(frames)) await once(res, 'drain', { signal: controller.signal });
                frames = '';
            }
            throw Error('enterprise_receipt_missing');
        } catch (error) {
            if (checking && error instanceof Error && ['enterprise_request_denied', 'enterprise_model_denied',
                'enterprise_input_denied', 'mcp_enterprise_binding_denied', 'enterprise_binding_missing'].includes(error.message)) {
                stopped.set(checking, 'enterprise_request_denied');
                return fail('enterprise_request_denied');
            }
            if (authorized) console.error('[HostedDot] enterprise_response_or_receipt_unconfirmed');
            if (res.headersSent) res.destroy();
            else if (authorized) res.writeHead(502).end('enterprise_response_unconfirmed');
            else if (temporary(error)) res.writeHead(503).end('enterprise_authorization_unavailable');
            else fail('enterprise_request_denied');
        } finally {
            if (claimed) pending.delete(claimed);
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('enterprise_listener_invalid');
    if (workerFile) {
        try { savePrivate(workerFile, { port: address.port, secret: workerSecret, model: route.code }); }
        catch { server.close(); throw Error('enterprise_worker_unavailable'); }
    }
    return {
        native: {
            ...config, environment: [],
            providerConfig: { ...config.providerConfig, [prefix + 'base_url']: 'http://127.0.0.1:' + address.port + '/v1',
                [prefix + 'env_key']: 'HAPPY_DOT_LOCAL_KEY' },
        },
        localKey,
        close() {
            server.close(); server.closeAllConnections();
            if (workerFile) {
                try { unlinkSync(workerFile); }
                catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            }
        },
    };
}

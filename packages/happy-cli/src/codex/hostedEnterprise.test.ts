import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { hostedEnterprise, responseCounts } from './hostedEnterprise';
import type { CodexHostedDotConfig } from './hostedDotState';

describe('enterprise hosted Responses', () => {
    it('counts only disjoint input and preserves unknown counts including missing cache writes', () => {
        const usage = { input_tokens: 100, output_tokens: 0, input_tokens_details: { cached_tokens: 20 } };
        expect(responseCounts(usage)).toEqual({ input: null, output: 0, cacheRead: 20, cacheWrite: null });
        expect(responseCounts({ ...usage, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 4 } }))
            .toEqual({ input: 76, output: 0, cacheRead: 20, cacheWrite: 4 });
        expect(responseCounts({ ...usage, input_tokens_details: { cached_tokens: 101, cache_write_tokens: 0 } }).input).toBeNull();
        expect(responseCounts({ output_tokens: -1 })).toEqual({ input: null, output: null, cacheRead: null, cacheWrite: null });
    });

    async function fixture() {
        const root = mkdtempSync(join(tmpdir(), 'enterprise-host-'));
        const key = 'TESTLOOP_ENTERPRISE_MODEL_FIXTURE';
        const file = join(root, 'authority.mjs');
        writeFileSync(file, `
            export const writes = [], ledger = new Map(), requests = [];
            export async function authorizeEnterpriseRequest(root, request) {
                const { inputId, requestId } = request;
                requests.push(requestId);
                if (inputId === 'revoked') throw Error('enterprise_model_denied');
                if (inputId === 'busy') throw Error('lock_held: private');
                return { credentialEnv: '${key}', async record({ at, usage }) {
                    const eventId = 'dot_' + requestId;
                    const receipt = { eventId, memberId: 'A', modelId: 'M', at, usage };
                    writes.push(JSON.stringify(receipt));
                    if (inputId === 'temporary' && writes.length === 1) throw Error('lock_held: private');
                    if (inputId === 'failure') throw Error('lock_held: private');
                    if (inputId === 'conflict') throw Error('enterprise_usage_conflict');
                    if (inputId === 'mismatch') return { ...receipt, at: at + 1 };
                    if (!ledger.has(eventId)) {
                        ledger.set(eventId, receipt);
                        if (inputId === 'lost') throw Object.assign(Error('lost'), { code: 'ETIMEDOUT' });
                        if (inputId === 'missing') return;
                    }
                    return ledger.get(eventId);
                } };
            }
        `);
        const authority = await import(pathToFileURL(file).href);
        const prefix = 'model_providers.fixture.';
        const cfg = { directory: join(root, 'hosted-dots', 'dot'), dotId: 'dot', sessionId: 'session',
            environment: [key], args: [], provider: 'fixture', model: 'approved', providerConfig: {
                [prefix + 'env_key']: key, [prefix + 'base_url']: 'https://fixture.invalid/v1',
                [prefix + 'requires_openai_auth']: false, [prefix + 'wire_api']: 'responses',
            },
        } as unknown as CodexHostedDotConfig;
        mkdirSync(cfg.directory, { recursive: true });
        let input = 'permitted';
        const localFetch = fetch;
        const upstream = vi.fn(async () => new Response('data: {"type":"response.completed","response":{"model":"approved"}}\n\n',
            { headers: { 'content-type': 'text/event-stream' } }));
        vi.stubGlobal('fetch', upstream);
        vi.stubEnv(key, 'fixture-only');
        vi.stubEnv('HAPPY_ENTERPRISE_USAGE_MODULE', file);
        const bridge = await hostedEnterprise(cfg, () => input);
        const { native, localKey } = bridge!;
        expect(JSON.stringify(native)).not.toContain('fixture-only');
        const post = async (model = 'approved', token: string = localKey) => {
            const res = await localFetch(native.providerConfig[prefix + 'base_url'] + '/responses', {
                method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ model, stream: true }),
            });
            return { status: res.status, body: await res.text() };
        };
        return { post, upstream, authority, directory: cfg.directory, select(id: string) { input = id; }, close() {
            bridge?.close();
            vi.unstubAllEnvs();
            vi.unstubAllGlobals();
            rmSync(root, { recursive: true, force: true });
        } };
    }

    it('rechecks each request, blocks other models and keeps denied traffic away from the provider', async () => {
        const f = await fixture();
        try {
            const { upstream } = f;
            const post = async (model: string, token?: string) => (await f.post(model, token)).status;
            expect(await post('approved', 'wrong')).toBe(403);
            expect(await post('different')).toBe(403);
            expect(upstream).not.toHaveBeenCalled();
            expect(await post('approved')).toBe(200);
            f.select('revoked');
            expect(await post('approved')).toBe(403);
            expect(await post('approved')).toBe(403);
            expect(f.authority.requests).toHaveLength(2);
            f.select('busy');
            expect(await post('approved')).toBe(503);
            expect(await post('approved')).toBe(503);
            expect(f.authority.requests).toHaveLength(4);
            expect(upstream).toHaveBeenCalledTimes(1);
        } finally { f.close(); }
    });

    it.each(['conflict', 'revocation'])('holds back a split SSE terminal event on %s', async scenario => {
        const f = await fixture();
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            f.select(scenario);
            const terminal = scenario === 'conflict' ? { type: 'response.completed', response: { model: 'approved' } }
                : { type: 'response.failed', response: { error: { code: 'permission_denied', message: 'private body' } } };
            const stream = new ReadableStream({ start(controller) {
                controller.enqueue(Buffer.from('data: {"type":"response.created"}\n\ndata: ' + JSON.stringify(terminal) + '\n'));
                controller.enqueue(Buffer.from('\n'));
                controller.close();
            } });
            f.upstream.mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
            const { body } = await f.post();
            expect(body).toContain('response.created');
            expect(body).toContain('response.failed');
            expect(body).toContain(scenario === 'conflict' ? 'enterprise_usage_conflict' : 'enterprise_request_denied');
            expect(body).not.toMatch(/private body|response.completed/);
            expect((await f.post()).status).toBe(scenario === 'conflict' ? 409 : 403);
            expect(f.upstream).toHaveBeenCalledTimes(1);
        } finally { log.mockRestore(); f.close(); }
    });

    it.each([401, 403, 429, 503])('handles provider HTTP %i without leaking its response', async status => {
        const f = await fixture();
        try {
            f.upstream.mockResolvedValueOnce(new Response('private body', { status }));
            const denied = status === 401 || status === 403;
            const first = await f.post();
            expect(first.body).not.toContain('private body');
            expect(first.status).toBe(denied ? 403 : status);
            for (let i = 0; i < (denied ? 5 : 1); i++) expect((await f.post()).status).toBe(denied ? 403 : 200);
            expect(f.upstream).toHaveBeenCalledTimes(denied ? 1 : 2);
            expect(f.authority.ledger.size).toBe(denied ? 0 : 1);
            f.select('next');
            expect((await f.post()).status).toBe(200);
        } finally { f.close(); }
    });

    it.each(['temporary', 'lost', 'missing'])('replays only the identical receipt after %s acknowledgement', async scenario => {
        const f = await fixture();
        try {
            f.select(scenario);
            expect((await f.post()).status).toBe(200);
            expect(f.upstream).toHaveBeenCalledTimes(1);
            expect(f.authority.requests).toHaveLength(1);
            expect(f.authority.writes).toHaveLength(2);
            expect(f.authority.writes[1]).toEqual(f.authority.writes[0]);
            expect(f.authority.ledger.size).toBe(1);
        } finally { f.close(); }
    });

    it.each(['failure', 'conflict', 'mismatch'])('reports %s and fences native retries without another inference', async scenario => {
        const f = await fixture();
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            f.select(scenario);
            const code = scenario === 'failure' ? 'enterprise_usage_unconfirmed' : 'enterprise_usage_conflict';
            const first = await f.post();
            expect(first.status).toBe(409);
            expect(first.body).toContain(code);
            expect(await f.post()).toEqual(first);
            expect(f.upstream).toHaveBeenCalledTimes(1);
            expect(f.authority.writes).toHaveLength(scenario === 'failure' ? 3 : 1);
            expect(log).toHaveBeenCalledWith('[HostedDot]', code, f.authority.requests[0]);
            const files = readdirSync(f.directory);
            expect(files).toHaveLength(1);
            const pending = readFileSync(join(f.directory, files[0]), 'utf8');
            expect(pending).not.toContain('fixture-only');
            expect(JSON.parse(pending)).toMatchObject({ code, requestId: f.authority.requests[0], inputId: scenario });
        } finally { log.mockRestore(); f.close(); }
    });

    it('keeps ordinary providers unchanged and never falls back on an incomplete enterprise route', async () => {
        vi.stubEnv('HAPPY_ENTERPRISE_USAGE_MODULE', undefined);
        try {
            const cfg = { provider: 'example', providerConfig: {}, environment: [], directory: '/tmp' } as unknown as CodexHostedDotConfig;
            const input = () => 'input';
            await expect(hostedEnterprise(cfg, input)).resolves.toBeUndefined();
            const key = 'TESTLOOP_ENTERPRISE_MODEL_SAMPLE';
            cfg.environment = [key];
            await expect(hostedEnterprise(cfg, input)).rejects.toThrow('enterprise_model_denied');
            cfg.providerConfig['model_providers.example.env_key'] = key;
            await expect(hostedEnterprise(cfg, input)).rejects.toThrow('enterprise_model_denied');
        } finally { vi.unstubAllEnvs(); }
    });
});

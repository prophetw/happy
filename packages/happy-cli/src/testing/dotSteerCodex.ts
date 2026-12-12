import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import type { createDotSteerHandler } from '../api/dotSteer';

/** Loopback Responses fixture. Caller supplies an empty, isolated test home. */
export async function startDotSteerCodex({ home, original, originalSeq = 11, session }: {
    home: string;
    original: string;
    originalSeq?: number;
    session: Parameters<typeof createDotSteerHandler>[0];
}) {
    const { CodexAppServerClient } = await import('../codex/codexAppServerClient');
    const { createCodexDotSteerHandler } = await import('../codex/dotSteer');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>(resolve => server.once('listening', resolve));
    const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
    const args = Object.entries({ model_provider: 'fixture', 'model_providers.fixture.name': 'Fixture',
        'model_providers.fixture.base_url': url, 'model_providers.fixture.wire_api': 'responses',
        'model_providers.fixture.requires_openai_auth': false, 'model_providers.fixture.supports_websockets': true,
    }).flatMap(([key, value]) => ['-c', key + '=' + JSON.stringify(value)]);
    const client = new CodexAppServerClient(undefined, { cwd: home, args,
        env: { HOME: home, CODEX_HOME: home, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' },
    });
    const events: Array<Record<string, unknown>> = [];
    client.setEventHandler(event => events.push(event));
    const requests: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const received = new Promise<void>(resolve => { started = resolve; });
    server.on('connection', ws => ws.on('message', data => {
        const req = JSON.parse(data.toString());
        if (req.type !== 'response.create') return;
        const user = JSON.stringify(req.input ?? []);
        const reply = () => {
            const messages = (req.input ?? []).filter((item: { role?: string }) => item.role === 'user');
            const latest = messages.at(-1)?.content?.map((block: { text?: string }) => block.text ?? '').join('');
            const text = requests.length > 1 ? 'applied ' + latest : 'first response';
            const item = { type: 'message', role: 'assistant', id: randomUUID(), status: 'completed',
                content: [{ type: 'output_text', text, annotations: [] }] };
            const response = { id: randomUUID(), status: 'completed', output: req.generate === false ? [] : [item],
                usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
            const send = (type: string, fields: object) => ws.send(JSON.stringify({ type, ...fields }));
            if (req.generate !== false) {
                send('response.created', { response: { ...response, status: 'in_progress', output: [] } });
                send('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
                send('response.output_item.done', { output_index: 0, item });
            }
            send('response.completed', { response });
        };
        if (req.generate !== false && requests.push(user) === 1) { release = reply; started(); }
        else reply();
    }));
    const close = async () => {
        await client.disconnect();
        for (const ws of server.clients) ws.terminate();
        server.close();
    };
    let timer: NodeJS.Timeout | undefined;
    try {
        await client.connect();
        await client.startThread({ cwd: home, model: 'gpt-6.2-sol', approvalPolicy: 'never', sandbox: 'read-only' });
        const finished = client.sendTurnAndWait(original);
        await Promise.race([
            received,
            finished.then(() => { throw new Error('Codex stopped before sending the fixture request'); }),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out awaiting Responses')), 10_000); }),
        ]);
        const turnID = client.turnId;
        if (!turnID) throw new Error('No native turn');
        const rpc = createCodexDotSteerHandler(() => session, client,
            () => client.turnId === turnID ? { originalSeq, turnID } : undefined);
        return { turnID, rpc, events, requests, release, finished, close };
    } catch (error) {
        await close();
        throw error;
    } finally { clearTimeout(timer); }
}

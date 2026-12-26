// Live ACP observation. The caller supplies a reviewed disposable sandbox launcher.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';

const [launcher, cutAfter, ...extra] = process.argv.slice(2);
if (!launcher || !isAbsolute(launcher) || !['0', '350'].includes(cutAfter) || extra.length) {
    console.error('Usage: node probe-agy-hosted-resume.mjs /absolute/isolated-acp-launcher 0|350');
    process.exit(2);
}

const temporaryHome = await mkdtemp(join(tmpdir(), 'happy-agy-probe-'));
const inputId = randomUUID(), text = 'Reply OK without using tools. Test input ' + randomUUID();
const observed = { version: undefined, cutAfterMs: Number(cutAfter), promptResponseBeforeDisconnect: false,
    sameNativeSession: false, replayedUserChunks: 0, matchingText: false, replayedMessageId: false,
    replayedInputId: false, permissionRequestsDenied: 0, toolCalls: 0 };
let phase = 'launch', peer, sessionId;

function startPeer() {
    // The launcher owns the sandbox and its mounts. Never inherit the operator's provider environment.
    const child = spawn(launcher, ['acp', '--disable-telemetry'], { cwd: temporaryHome,
        env: { HOME: temporaryHome, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'ignore'] });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const closed = new Promise(resolve => child.once('close', () => { clearTimeout(timeout); resolve(); }));
    child.on('error', () => {});
    const wire = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    const writer = wire.writable.getWriter();
    const sent = Promise.withResolvers();
    let promptRpcId, replayText = '';
    const connection = new ClientSideConnection(() => ({ sessionUpdate: async () => {},
        requestPermission: async () => {
            observed.permissionRequestsDenied++;
            return { outcome: { outcome: 'cancelled' } };
        },
    }), {
        writable: new WritableStream({ async write(message) {
            if (message.method === 'session/prompt') promptRpcId = message.id;
            await writer.write(message);
            if (message.method === 'session/prompt') sent.resolve();
        } }),
        readable: wire.readable.pipeThrough(new TransformStream({ async transform(message, controller) {
            // Read raw fields before the SDK normalizes agent-specific notifications.
            if (message.method && message.id !== undefined && message.method !== 'session/request_permission') {
                await writer.write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Disabled in probe' } });
                return;
            }
            if (promptRpcId !== undefined && !message.method && message.id === promptRpcId)
                observed.promptResponseBeforeDisconnect = true;
            const update = message.params?.update;
            if (message.method === 'session/update' && message.params.sessionId === sessionId) {
                if (update?.sessionUpdate === 'tool_call') observed.toolCalls++;
                if (phase === 'load' && update?.sessionUpdate === 'user_message_chunk') {
                    observed.replayedUserChunks++;
                    replayText += update.content?.text ?? '';
                    observed.matchingText = replayText.includes(text);
                    observed.replayedMessageId ||= typeof update.messageId === 'string' && !!update.messageId;
                    observed.replayedInputId ||= JSON.stringify(message.params).includes(inputId);
                }
            }
            controller.enqueue(message);
        } })),
    });
    const whileAlive = operation => Promise.race([operation, closed.then(() => { throw Error('peer closed'); })]);
    return { connection, sent: sent.promise, whileAlive, close: async () => { child.kill('SIGKILL'); await closed; } };
}

async function initialize() {
    peer = startPeer();
    const initialized = await peer.whileAlive(peer.connection.initialize({ protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }));
    observed.version = initialized.agentInfo?.version;
    if (initialized.protocolVersion !== 1 || !['1.5.27', '1.6.4'].includes(observed.version) || !initialized.agentCapabilities?.loadSession) throw Error();
}

try {
    const options = { cwd: '/project', mcpServers: [] };
    await initialize();
    phase = 'new';
    sessionId = (await peer.whileAlive(peer.connection.newSession(options))).sessionId;
    if (!sessionId) throw Error();
    phase = 'prompt';
    const prompt = peer.connection.prompt({ sessionId, prompt: [{ type: 'text', text }],
        _meta: { hostedDotInputId: inputId } });
    // Wait for the native pipe write, then cut the transport without sending an ACP cancel.
    await peer.whileAlive(Promise.race([peer.sent, prompt]));
    void prompt.catch(() => {});
    if (observed.cutAfterMs) await delay(observed.cutAfterMs);
    await peer.close();
    if (observed.promptResponseBeforeDisconnect || observed.toolCalls) throw Error();
    phase = 'restart';
    await initialize();
    phase = 'load';
    const loaded = await peer.whileAlive(peer.connection.loadSession({ ...options, sessionId }));
    observed.sameNativeSession = loaded.sessionId === sessionId;
    if (!observed.sameNativeSession || observed.toolCalls) throw Error();
    console.log(JSON.stringify(observed));
} catch {
    console.error(JSON.stringify({ failedAt: phase, ...observed }));
    process.exitCode = 1;
} finally {
    await peer?.close();
    await rm(temporaryHome, { recursive: true, force: true });
}

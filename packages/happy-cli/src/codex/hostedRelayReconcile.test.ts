import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { encodeBase64, encrypt } from '../api/encryption';
import { HostedDotConfig, HostedDotJournal, hash, type HostedState } from './hostedDotState';
import { prepareHostedStorage, readHostedStorage, saveHostedStorage } from './hostedDotStorage';
import {
    HostedRelayReadError,
    reconcileHostedRelaySequence,
    type HostedRelayMessage,
    type HostedRelayReader,
} from './hostedRelayReconcile';
import {
    reconcileHostedDotRelaySequence,
    recoverHostedDot,
    requestHostedDotStop,
    restartHostedDot,
    statusHostedDot,
} from './hostedDotLifecycle';

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
    for (const s of servers.splice(0)) {
        await new Promise<void>(resolve => s.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function mkDir(prefix = 'hosted-relay-reconcile-') {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

const userBody = (text: string) => ({ role: 'user', content: { type: 'text', text }, meta: { deliveryMode: 'queue' } });
const agentEnvelope = (id: string, turn: string, text = 'reply') => ({
    role: 'session',
    content: { id, time: 1700000000000, role: 'agent', turn, ev: { t: 'text', text } },
    meta: { sentFrom: 'cli' },
});
const serviceEnvelope = (id: string) => ({
    id, time: 1700000000000, role: 'agent', ev: { t: 'service', text: '' },
});

function makeState(overrides: Partial<HostedState> = {}): HostedState {
    return HostedDotJournal.parse({
        version: 1,
        binding: 'fixture-binding',
        epoch: 0,
        threadId: 'thread-1',
        creating: false,
        afterSeq: 174069,
        status: 'blocked',
        error: 'hosted_relay_sequence_regressed',
        inputs: [{
            epoch: 0,
            delivery: 'queue',
            seq: 173830,
            id: 'usr-173830',
            text: 'check diagnostic run',
            status: 'completed',
            turnId: 'turn-prev',
            beforeTurns: [],
        }],
        outputs: [
            { localId: 'hosted:0:svc-empty-1', envelope: serviceEnvelope('svc-empty-1'), sent: false },
            { localId: 'hosted:0:svc-empty-2', envelope: serviceEnvelope('svc-empty-2'), sent: false },
        ],
        outputReceipts: Array.from({ length: 51 }, (_, i) => `hosted:0:turn-prev:out-${i}`),
        controls: [],
        ...overrides,
    });
}

function makeMemoryRelay(messages: HostedRelayMessage[], sessionSeqOverride?: number): HostedRelayReader {
    const sorted = [...messages].sort((a, b) => a.seq - b.seq);
    return {
        async readMessages({ afterSeq, beforeSeq, limit }) {
            const sessionSeq = sessionSeqOverride ?? (sorted.at(-1)?.seq ?? 0);
            if (beforeSeq !== undefined) {
                const matched = sorted.filter(m => m.seq < beforeSeq).reverse();
                return { messages: matched.slice(0, limit), hasMore: matched.length > limit, sessionSeq };
            }
            const floor = afterSeq ?? 0;
            const matched = sorted.filter(m => m.seq > floor);
            return { messages: matched.slice(0, limit), hasMore: matched.length > limit, sessionSeq };
        },
    };
}

function incidentRelayMessages(includeNewUserAt173882 = true): HostedRelayMessage[] {
    const rows: HostedRelayMessage[] = [
        { seq: 173830, id: 'usr-173830', localId: 'client-173830', body: userBody('check diagnostic run') },
        ...Array.from({ length: 51 }, (_, i) => ({
            seq: 173831 + i,
            id: `srv-out-${i}`,
            localId: `hosted:0:turn-prev:out-${i}`,
            body: agentEnvelope(`turn-prev:out-${i}`, 'turn-prev'),
        })),
    ];
    if (includeNewUserAt173882) {
        rows.push({
            seq: 173882,
            id: 'usr-173882',
            localId: 'client-173882',
            body: userBody('system rebooted, please recheck'),
        });
    }
    return rows;
}

describe('reconcileHostedRelaySequence', () => {
    it('reconciles the sanitized incident case (seq 173882 vs afterSeq 174069) safely with reused seq and unsent service events', async () => {
        const dir = mkDir();
        const state = makeState();
        const relay = makeMemoryRelay(incidentRelayMessages(true), 173882);

        const result = await reconcileHostedRelaySequence({
            state,
            dir,
            config: {},
            attachedSeq: 173882,
            relay,
            lagProbeAttempts: 1,
            lagProbeDelayMs: 0,
        });

        expect(result).toMatchObject({
            outcome: 'reconciled',
            afterSeq: 173881,
            previousAfterSeq: 174069,
            relaySeq: 173882,
            requeuedOutputs: 0,
            dedupedOutputs: 0,
        });
        expect(state.afterSeq).toBe(173881);
        expect(state.relayAnchor).toEqual({
            seq: 173881,
            id: 'srv-out-50',
            localId: 'hosted:0:turn-prev:out-50',
        });
        expect(state.outputs).toHaveLength(2);
        expect(state.outputs.every(o => !o.sent)).toBe(true);
        expect(state.inputs).toHaveLength(1);
        expect(state.inputs[0]).toMatchObject({ seq: 173830, id: 'usr-173830', status: 'completed' });
    });

    it('blocks and preserves state on real unresolved inputs (dispatching/accepted/unknown or lost queued input or lost dispatch anchor)', async () => {
        const dir = mkDir();
        const relay = makeMemoryRelay(incidentRelayMessages(true), 173882);

        for (const status of ['dispatching', 'accepted', 'unknown'] as const) {
            const state = makeState({
                inputs: [{
                    epoch: 0, delivery: 'queue', seq: 173830, id: 'usr-173830',
                    text: 'check diagnostic run', status, turnId: 'turn-prev', beforeTurns: [],
                }],
            });
            const res = await reconcileHostedRelaySequence({
                state, dir, config: {}, attachedSeq: 173882, relay, lagProbeAttempts: 0, lagProbeDelayMs: 0,
            });
            expect(res).toMatchObject({ outcome: 'blocked', reason: 'unresolved_local_inputs', localAfterSeq: 174069 });
            expect(state.afterSeq).toBe(174069);
        }

        // Queued user input whose seq was lost in rollback
        const lostQueuedState = makeState({
            inputs: [
                { epoch: 0, delivery: 'queue', seq: 173830, id: 'usr-173830', text: 'check diagnostic run', status: 'completed', turnId: 'turn-prev', beforeTurns: [] },
                { epoch: 0, delivery: 'queue', seq: 173950, id: 'usr-173950', text: 'deploy now', status: 'queued' },
            ],
        });
        const lostQueuedRes = await reconcileHostedRelaySequence({
            state: lostQueuedState, dir, config: {}, attachedSeq: 173882, relay, lagProbeAttempts: 0, lagProbeDelayMs: 0,
        });
        expect(lostQueuedRes).toMatchObject({ outcome: 'blocked', reason: 'unresolved_local_inputs' });
        expect(lostQueuedState.afterSeq).toBe(174069);

        // External dispatch ledger anchor missing on Relay
        const dispatchState = makeState();
        const dispatchRes = await reconcileHostedRelaySequence({
            state: dispatchState, dir, config: {}, attachedSeq: 173882, relay,
            externalAnchors: [{ seq: 173900, id: 'usr-dispatched-173900' }],
            lagProbeAttempts: 0, lagProbeDelayMs: 0,
        });
        expect(dispatchRes).toMatchObject({ outcome: 'blocked', reason: 'dispatch_anchor_mismatch' });
        expect(dispatchState.afterSeq).toBe(174069);

        // Local pending-dispatch.json anchor missing on Relay
        const pdDir = mkDir();
        writeFileSync(join(pdDir, 'pending-dispatch.json'), JSON.stringify({
            version: 1, epoch: 0, inputSeq: 173910, inputId: 'usr-pd-173910',
        }));
        const pdState = makeState();
        const pdRes = await reconcileHostedRelaySequence({
            state: pdState, dir: pdDir, config: {}, attachedSeq: 173882, relay, lagProbeAttempts: 0, lagProbeDelayMs: 0,
        });
        expect(pdRes).toMatchObject({ outcome: 'blocked', reason: 'dispatch_anchor_mismatch' });
        expect(pdState.afterSeq).toBe(174069);
    });

    it('detects ACKed-but-missing outputs on Relay and re-queues them with original localId while deduplicating already-landed unsent outputs', async () => {
        const dir = mkDir();
        const state = makeState({
            outputReceipts: Array.from({ length: 49 }, (_, i) => `hosted:0:turn-prev:out-${i}`),
            outputs: [
                // Present on Relay at 173880 & 173881
                { localId: 'hosted:0:turn-prev:out-49', envelope: agentEnvelope('turn-prev:out-49', 'turn-prev').content, sent: true },
                { localId: 'hosted:0:turn-prev:out-50', envelope: agentEnvelope('turn-prev:out-50', 'turn-prev').content, sent: false },
                // Locally ACKed before crash, but lost from Relay rollback (173882..173883)!
                { localId: 'hosted:0:turn-prev:snapshot', envelope: agentEnvelope('turn-prev:snapshot', 'turn-prev', 'final answer').content, sent: true },
                { localId: 'hosted:0:turn-prev:end', envelope: { id: 'turn-prev:end', time: 1, role: 'agent', turn: 'turn-prev', ev: { t: 'turn-end', status: 'completed' } }, sent: true },
                // Still unsent
                { localId: 'hosted:0:svc-empty-1', envelope: serviceEnvelope('svc-empty-1'), sent: false },
            ],
        });
        const relay = makeMemoryRelay(incidentRelayMessages(true), 173882);

        const res = await reconcileHostedRelaySequence({
            state, dir, config: {}, attachedSeq: 173882, relay, lagProbeAttempts: 0, lagProbeDelayMs: 0,
        });
        expect(res).toMatchObject({
            outcome: 'reconciled',
            afterSeq: 173881,
            requeuedOutputs: 2,
            dedupedOutputs: 1,
        });
        expect(state.outputs.map(o => [o.localId, o.sent])).toEqual([
            ['hosted:0:turn-prev:out-49', true],
            ['hosted:0:turn-prev:out-50', true],
            ['hosted:0:turn-prev:snapshot', false],
            ['hosted:0:turn-prev:end', false],
            ['hosted:0:svc-empty-1', false],
        ]);
    });

    it('blocks on history divergence: anchor mismatch, unknown hosted output, interleaved known output, duplicate input id, and missing anchor', async () => {
        const dir = mkDir();

        // (a) Anchor ID mismatch
        const mismatchedAnchor = incidentRelayMessages(true);
        mismatchedAnchor[0] = { seq: 173830, id: 'different-user-id', localId: 'x', body: userBody('check diagnostic run') };
        const s1 = makeState();
        expect(await reconcileHostedRelaySequence({
            state: s1, dir, config: {}, attachedSeq: 173882, relay: makeMemoryRelay(mismatchedAnchor, 173882), lagProbeAttempts: 0, lagProbeDelayMs: 0,
        })).toMatchObject({ outcome: 'blocked', reason: 'history_diverged' });
        expect(s1.afterSeq).toBe(174069);

        // (b) Unknown hosted output from same epoch (split-brain producer)
        const splitBrain = [
            ...incidentRelayMessages(false),
            { seq: 173882, id: 'rogue-out', localId: 'hosted:0:rogue-turn:end', body: agentEnvelope('rogue-turn:end', 'rogue-turn') },
        ];
        const s2 = makeState();
        expect(await reconcileHostedRelaySequence({
            state: s2, dir, config: {}, attachedSeq: 173882, relay: makeMemoryRelay(splitBrain, 173882), lagProbeAttempts: 0, lagProbeDelayMs: 0,
        })).toMatchObject({ outcome: 'blocked', reason: 'unknown_hosted_output' });
        expect(s2.afterSeq).toBe(174069);

        // (c) Interleaved known output after unknown message
        const interleaved = [
            ...incidentRelayMessages(false).slice(0, 10),
            { seq: 173840, id: 'mystery-usr', localId: 'c1', body: userBody('interleaved') },
            { seq: 173841, id: 'srv-out-10', localId: 'hosted:0:turn-prev:out-10', body: agentEnvelope('turn-prev:out-10', 'turn-prev') },
        ];
        const s3 = makeState();
        expect(await reconcileHostedRelaySequence({
            state: s3, dir, config: {}, attachedSeq: 173841, relay: makeMemoryRelay(interleaved, 173841), lagProbeAttempts: 0, lagProbeDelayMs: 0,
        })).toMatchObject({ outcome: 'blocked', reason: 'history_diverged' });
        expect(s3.afterSeq).toBe(174069);

        // (d) Known input id reappearing at different seq
        const dupId = [
            ...incidentRelayMessages(false),
            { seq: 173882, id: 'usr-173830', localId: 'dup', body: userBody('check diagnostic run') },
        ];
        const s4 = makeState();
        expect(await reconcileHostedRelaySequence({
            state: s4, dir, config: {}, attachedSeq: 173882, relay: makeMemoryRelay(dupId, 173882), lagProbeAttempts: 0, lagProbeDelayMs: 0,
        })).toMatchObject({ outcome: 'blocked', reason: 'history_diverged' });

        // (e) No verifiable anchor at all
        const s5 = makeState({ inputs: [] });
        expect(await reconcileHostedRelaySequence({
            state: s5, dir, config: {}, attachedSeq: 173882, relay: makeMemoryRelay(incidentRelayMessages(true), 173882), lagProbeAttempts: 0, lagProbeDelayMs: 0,
        })).toMatchObject({ outcome: 'blocked', reason: 'no_verifiable_anchor' });
    });

    it('detects caught-up sequence reuse (attachedSeq >= afterSeq) both with relayAnchor and on legacy unanchored journals, plus concurrent new messages', async () => {
        const dir = mkDir();
        // Relay rolled back to 173881, then 200 new user messages climbed to 174081 (>= 174069)!
        const messages: HostedRelayMessage[] = [
            ...incidentRelayMessages(false),
            ...Array.from({ length: 200 }, (_, i) => ({
                seq: 173882 + i,
                id: `new-usr-${173882 + i}`,
                localId: `new-client-${173882 + i}`,
                body: userBody(`concurrent message ${i}`),
            })),
        ];
        const relay = makeMemoryRelay(messages, 174081);

        // With relayAnchor
        const anchored = makeState({
            relayAnchor: { seq: 174069, id: 'pre-crash-174069', localId: 'hosted:0:turn-prev:end' },
        });
        const res1 = await reconcileHostedRelaySequence({
            state: anchored, dir, config: {}, attachedSeq: 174081, relay, lagProbeAttempts: 0, lagProbeDelayMs: 0,
        });
        expect(res1).toMatchObject({ outcome: 'reconciled', afterSeq: 173881, relaySeq: 174081 });
        expect(anchored.afterSeq).toBe(173881);

        // Legacy journal without relayAnchor
        const legacy = makeState({ relayAnchor: undefined });
        const res2 = await reconcileHostedRelaySequence({
            state: legacy, dir, config: {}, attachedSeq: 174081, relay, lagProbeAttempts: 0, lagProbeDelayMs: 0,
        });
        expect(res2).toMatchObject({ outcome: 'reconciled', afterSeq: 173881, relaySeq: 174081 });
        expect(legacy.afterSeq).toBe(173881);
    });

    it('distinguishes transient read lag from real regression without rewinding afterSeq', async () => {
        const dir = mkDir();
        const anchorMsg: HostedRelayMessage = {
            seq: 174069,
            id: 'pre-crash-174069',
            localId: 'hosted:0:turn-prev:end',
            body: agentEnvelope('turn-prev:end', 'turn-prev'),
        };

        // Case 1: First probe misses 174069 (read lag), second probe sees 174069 and caught-up sessionSeq
        let calls = 0;
        const lagThenOk: HostedRelayReader = {
            async readMessages() {
                calls++;
                if (calls === 1) return { messages: [], hasMore: false, sessionSeq: 173881 };
                return { messages: [anchorMsg], hasMore: false, sessionSeq: 174069 };
            },
        };
        const s1 = makeState({
            relayAnchor: { seq: 174069, id: 'pre-crash-174069', localId: 'hosted:0:turn-prev:end' },
        });
        const r1 = await reconcileHostedRelaySequence({
            state: s1, dir, config: {}, attachedSeq: 173881, relay: lagThenOk, lagProbeAttempts: 2, lagProbeDelayMs: 0,
        });
        expect(r1).toMatchObject({ outcome: 'ok', afterSeq: 174069 });
        expect(s1.afterSeq).toBe(174069);

        // Case 2: Persistent transient HTTP error returns transient_lag and does not block permanently
        const transientRelay: HostedRelayReader = {
            async readMessages() { throw new HostedRelayReadError('transient', 'relay_http_503'); },
        };
        const s2 = makeState();
        const r2 = await reconcileHostedRelaySequence({
            state: s2, dir, config: {}, attachedSeq: 173882, relay: transientRelay, lagProbeAttempts: 1, lagProbeDelayMs: 0,
        });
        expect(r2).toMatchObject({ outcome: 'transient_lag' });
        expect(s2.afterSeq).toBe(174069);
        expect(s2.relayReconciliation).toBeUndefined();
    });
});

describe('hostedDotLifecycle shared reconciliation, user-stop respect, idempotency, and second crash', () => {
    async function startFixtureRelay(opts: {
        dotId: string;
        workspaceId: string;
        sessionId: string;
        key: Uint8Array;
        token: string;
        messages: HostedRelayMessage[];
        sessionSeq: number;
    }) {
        const encMeta = encodeBase64(encrypt(opts.key, 'dataKey', {
            path: '/tmp/fixture',
            testloopDots: { dotId: opts.dotId, workspaceId: opts.workspaceId, kind: 'dot' },
        }));
        const dataEncryptionKey = encodeBase64(Buffer.alloc(33, 7));
        const server = createServer((req, res) => {
            if (req.headers.authorization !== `Bearer ${opts.token}`) {
                res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
                return;
            }
            const url = new URL(req.url!, 'http://127.0.0.1');
            if (req.method === 'GET' && url.pathname === '/v1/sessions') {
                res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                    sessions: [{ id: opts.sessionId, seq: opts.sessionSeq, metadata: encMeta, metadataVersion: 1, agentState: null, agentStateVersion: 0, dataEncryptionKey }],
                }));
                return;
            }
            if (req.method === 'POST' && url.pathname === '/v1/sessions') {
                res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                    session: { id: opts.sessionId, seq: opts.sessionSeq, metadata: encMeta, metadataVersion: 1, agentState: null, agentStateVersion: 0, dataEncryptionKey },
                }));
                return;
            }
            if (req.method === 'GET' && url.pathname === `/v3/sessions/${opts.sessionId}/messages`) {
                const afterSeq = url.searchParams.get('after_seq');
                const beforeSeq = url.searchParams.get('before_seq');
                const limit = Number(url.searchParams.get('limit') ?? 100);
                const sorted = [...opts.messages].sort((a, b) => a.seq - b.seq);
                const rows = beforeSeq !== null
                    ? sorted.filter(m => m.seq < Number(beforeSeq)).reverse()
                    : sorted.filter(m => m.seq > Number(afterSeq ?? 0));
                const page = rows.slice(0, limit).map(m => ({
                    id: m.id,
                    seq: m.seq,
                    localId: m.localId,
                    content: { t: 'encrypted', c: encodeBase64(encrypt(opts.key, 'dataKey', m.body)) },
                    createdAt: 1700000000000 + m.seq,
                    updatedAt: 1700000000000 + m.seq,
                }));
                res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                    messages: page,
                    hasMore: rows.length > limit,
                    sleepState: { seq: opts.sessionSeq },
                }));
                return;
            }
            res.writeHead(404).end(JSON.stringify({ error: 'not_found' }));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        servers.push(server);
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('listen_failed');
        return `http://127.0.0.1:${addr.port}`;
    }

    function seedDotDir(opts: { serverUrl: string; dotId: string; sessionId: string; key: Uint8Array; token: string; seedState?: Partial<HostedState> }) {
        const root = mkDir('hosted-lifecycle-reconcile-');
        const home = join(root, 'happy');
        const dir = join(root, 'dot');
        mkdirSync(home, { mode: 0o700 });
        mkdirSync(dir, { mode: 0o700 });
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: opts.token, serverUrl: opts.serverUrl }), { mode: 0o600 });
        writeFileSync(join(home, 'sessions.json'), JSON.stringify({
            sessions: { [opts.sessionId]: { encryptionVariant: 'dataKey', encryptionKey: encodeBase64(opts.key) } },
        }), { mode: 0o600 });
        const config = HostedDotConfig.parse({
            version: 1,
            dotId: opts.dotId,
            sessionId: opts.sessionId,
            happyHome: home,
            serverUrl: opts.serverUrl,
            directory: dir,
            executable: process.execPath,
            args: [],
            model: 'test',
            effort: 'high',
            provider: 'openai',
            providerConfig: {},
            instruction: 'chat only',
            codexHome: join(root, 'codex'),
            environment: [],
        });
        prepareHostedStorage(dir);
        writeFileSync(join(dir, 'config.json'), JSON.stringify(config), { mode: 0o600 });
        const state = makeState({ binding: hash(config), ...opts.seedState });
        saveHostedStorage(join(dir, 'state.json'), state);
        return { dir, config, binding: { directory: dir, dotId: opts.dotId, sessionId: opts.sessionId } };
    }

    it('handles manual stop -> reconcile -> repeated manual restart idempotently, respects userStop on auto-recovery, and survives a second crash', async () => {
        const dotId = randomUUID();
        const workspaceId = randomUUID();
        const sessionId = 'session-minineo-fixture';
        const key = Buffer.alloc(32, 3);
        const token = 'fixture-token';
        const serverUrl = await startFixtureRelay({
            dotId, workspaceId, sessionId, key, token,
            messages: incidentRelayMessages(true),
            sessionSeq: 173882,
        });
        const dot = seedDotDir({ serverUrl, dotId, sessionId, key, token });

        // Manual stop first (reproduces user clicking "停止此 Dot" while blocked)
        const stopReqId = randomUUID();
        expect(requestHostedDotStop({ ...dot.binding, requestId: stopReqId })).toBe('stopped');
        expect(statusHostedDot(dot.binding)).toMatchObject({ userStop: 'stopped', status: 'blocked', error: 'hosted_relay_sequence_regressed' });

        // Auto-recovery MUST respect userStop
        expect(recoverHostedDot(dot.binding)).toEqual({ recovered: false, reason: 'user_stopped' });

        // Manual restart runs shared reconciliation first
        const rec1 = await reconcileHostedDotRelaySequence(dot.binding);
        expect(rec1).toMatchObject({ outcome: 'reconciled', afterSeq: 173881, previousAfterSeq: 174069 });
        // Reconciliation must preserve userStop until explicit restartHostedDot
        expect(statusHostedDot(dot.binding)).toMatchObject({ userStop: 'stopped', status: 'stopped', error: null });

        // Second crash / repeated reconciliation call is idempotent
        const rec2 = await reconcileHostedDotRelaySequence(dot.binding);
        expect(rec2).toMatchObject({ outcome: 'not_needed', afterSeq: 173881, status: 'stopped' });

        // Now manual restart succeeds and is idempotent on repeated calls with same requestId
        const restartReqId = randomUUID();
        expect(restartHostedDot({ ...dot.binding, requestId: restartReqId })).toBe('restarting');
        expect(restartHostedDot({ ...dot.binding, requestId: restartReqId })).toBe('restarting');
        expect(statusHostedDot(dot.binding).userStop).toBeUndefined();
        expect(readHostedStorage(join(dot.dir, 'state.json'))).toMatchObject({
            afterSeq: 173881,
            status: 'stopped',
            error: null,
        });
    });

    it('preserves scene and stops auto-retry loops when reconciliation refuses diverged history', async () => {
        const dotId = randomUUID();
        const workspaceId = randomUUID();
        const sessionId = 'session-diverged-fixture';
        const key = Buffer.alloc(32, 5);
        const token = 'fixture-token';
        const diverged = incidentRelayMessages(true);
        diverged[0] = { seq: 173830, id: 'wrong-anchor-id', localId: 'c0', body: userBody('different history') };
        const serverUrl = await startFixtureRelay({
            dotId, workspaceId, sessionId, key, token,
            messages: diverged,
            sessionSeq: 173882,
        });
        const dot = seedDotDir({ serverUrl, dotId, sessionId, key, token });

        // Before evaluation, pre-upgrade blocked state gets 1 bounded auto-recovery attempt
        // (tested separately below); here run reconciliation directly:
        const rec = await reconcileHostedDotRelaySequence(dot.binding);
        expect(rec).toMatchObject({ outcome: 'blocked', reason: 'history_diverged', localAfterSeq: 174069, relaySeq: 173882 });

        // State preserved untouched, and auto-recovery MUST NOT loop
        const stored = readHostedStorage(join(dot.dir, 'state.json'))!;
        expect(stored.afterSeq).toBe(174069);
        expect(stored.status).toBe('blocked');
        expect(stored.error).toBe('hosted_relay_sequence_regressed');
        expect(stored.relayReconciliation).toMatchObject({ status: 'blocked', reason: 'history_diverged', localAfterSeq: 174069 });
        expect(recoverHostedDot(dot.binding)).toEqual({ recovered: false, reason: 'not_safe' });
        expect(() => restartHostedDot({ ...dot.binding, requestId: randomUUID() })).toThrow('hosted_restart_runtime_blocked');
    });

    it('allows one bounded auto-recovery attempt for a legacy pre-upgrade blocked state without a prior refusal verdict', () => {
        const dotId = randomUUID();
        const sessionId = 'session-legacy-blocked';
        const key = Buffer.alloc(32, 9);
        const dot = seedDotDir({ serverUrl: 'http://127.0.0.1:9999', dotId, sessionId, key, token: 't' });
        expect(recoverHostedDot(dot.binding)).toEqual({ recovered: true });
        expect(readHostedStorage(join(dot.dir, 'state.json'))).toMatchObject({ status: 'starting', error: null, afterSeq: 174069 });
    });
});

import { afterEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hash, Journal } from '../journal';
import { Server } from 'socket.io';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { encrypt, decrypt, decodeBase64, encodeBase64 } from '../../encryption';
import { recordMessageTransport, type Transport } from '../relay';
import { createControlMcp, callControlTool } from './mcp';
import { TaskScheduler } from './taskScheduler';

const fixturePath = new URL('../../../examples/rest-fixture.ts', import.meta.url).pathname;
const handlerPath = new URL('../../../../happy-cli/src/api/dotSteer.ts', import.meta.url).pathname;
const close: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const stop of close.splice(0).reverse()) await stop(); });

async function active(created = false) {
    const { fixtureRig } = await import(fixturePath);
    const rig = await fixtureRig({ workerIntervalMs: 10 });
    close.push(() => rig.close());
    const grant = await rig.connect({ sessionIDs: ['existing'] });
    await rig.startWorker();
    const sessionID = created ? (await callControlTool(rig.client,grant,'happy_create_task',{
        requestID:'create', machineID:'machineA', projectID:'projectA' })).data.sessionID : 'existing';
    const turnID = 'turn1', sendRequestID = 'first';
    const send = (requestID: string, args = {}, connection = grant) => callControlTool(rig.client, connection, 'happy_send',
        { sessionID, requestID, sendRequestID, turnID, text: requestID, ...args });
    const status = (requestID: string) => callControlTool(rig.client, grant, 'happy_request_status', { requestID });
    const event = (ev: any) => rig.append(sessionID, { role: 'session', content: { role: 'agent', turn: turnID, ev } });
    const session = (await rig.transport.sessions()).sessions.find((s: any) => s.id === sessionID);
    session.metadata.dotSteerVersion = 1;
    await callControlTool(rig.client, grant, 'happy_send', { requestID: sendRequestID, sessionID, text: 'wait for next requirement' });
    const submitted = (await rig.waitForSubmitted(grant, sendRequestID)).data;
    event({ t: 'turn-start' });
    if (!created) await vi.waitFor(async () => { await rig.pump(); expect(rig.queueTasks()[0].turnID).toBe(turnID); });
    return { rig, grant, send, status, event, session, submitted, sessionID, turnID, sendRequestID };
}

it('MCP → signed HTTP → Worker → encrypted session RPC → CLI handler carries a new requirement into the original result', async () => {
    const { rig, grant, submitted, session, sessionID, turnID, sendRequestID, status, event } = await active();
    const mcp = createControlMcp(rig.client, () => grant);
    const client = new Client({ name: 'fixture', version: '1' });
    const [a,b] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(a), client.connect(b)]);
    close.push(() => client.close(), () => mcp.close());

    // Only the socket routing and native model are synthetic. Real session-key
    // ciphertext crosses loopback. Hold the in-progress executor behind a gate.
    const http = createServer();
    const io = new Server(http, { path: '/v1/updates' });
    close.push(() => io.close());
    const received: string[] = [];
    const { createDotSteerHandler } = await import(handlerPath);
    const handler = createDotSteerHandler({ sessionId: sessionID,
        hasInput: (seq: number, id: string) => submitted.seq === seq && submitted.messageID === id },
        async (input: any) => {
            if (input.turnID !== turnID) return 'steer_target_changed';
            await new Promise(r => setTimeout(r, 35));
            received.push(input.text);
            return 'delivered';
        });
    const { key, variant } = session.encryption;
    const methods: string[] = [];
    io.on('connection', socket => socket.on('rpc-call', async ({ method, params }, ack) => {
        methods.push(method);
        const reply = await handler(decrypt(key, variant, decodeBase64(params)));
        ack({ ok: true, result: encodeBase64(encrypt(key, variant, reply)) });
    }));
    http.listen(0,'127.0.0.1');
    await once(http,'listening');
    rig.transport.steer = recordMessageTransport('http://127.0.0.1:' + (http.address() as {port:number}).port,'fixture').steer;
    const requirement = '兼容旧客户端 ' + randomUUID();
    const send = (requestID: string, text: string) => client.callTool({ name:'happy_send',
        arguments:{ requestID, sessionID, text, sendRequestID, turnID } });
    const replies = await Promise.all([send('add1',requirement), send('add2','保留输入')]);
    for (const reply of replies) expect(reply.structuredContent).toMatchObject({ ok:true, data:{
        sendRequestID, sessionID, turnID, deliveryState:'delivered', state:'confirmed' } });
    expect(received).toEqual([requirement, '保留输入']);
    expect(methods).toEqual(['existing:dot-steer','existing:dot-steer']);
    expect((await send('add1',requirement)).structuredContent).toMatchObject({ data:{ deliveryState:'delivered' } });
    expect((await send('add1','different')).structuredContent).toMatchObject({ error:{ code:'REQUEST_ID_CONFLICT' } });
    event({ t:'text', text:received.join(' + ') }); event({ t:'turn-end', status:'completed' });
    await vi.waitFor(async () => {
        await rig.pump();
        expect(rig.queueTasks()[0].state).toBe('completed');
    }, { timeout: 3000 });
    expect((await status(sendRequestID)).data).toMatchObject({ turnID, queueID:submitted.queueID, executionState:'completed' });
    const result = await callControlTool(rig.client,grant,'happy_result',{sessionID,turnID});
    expect(result.data).toMatchObject({ ready:true, turnID, outcome:'completed' });
    expect(result.data.messages).toContainEqual(expect.objectContaining({ kind:'text', turnID, text:requirement + ' + 保留输入' }));
    expect(rig.queueTasks()).toHaveLength(1);
    expect(rig.sendCount).toBe(1);
    expect(received).toHaveLength(2);
}, 12000);

it('delivers bound AGY prompts without waiting on another scheduler observation, including a race with turn end', async () => {
    const { rig, session, send, submitted } = await active();
    Object.assign(session.metadata, { flavor: 'agy', agyEngine: 'acp' });
    const refresh = vi.spyOn(TaskScheduler.prototype, 'refreshForSupplement');
    const received: string[] = [];
    const steer: Transport['steer'] = async (_,input,beforeSend) => {
        await beforeSend();
        expect(input).toMatchObject({ turnID:'turn1', seq:submitted.seq, messageID:submitted.messageID });
        if (input.text === 'late') return { ...input, state:'failed', reason:'steer_target_changed' };
        received.push(String(input.text));
        return { ...input, state:'delivered' };
    };
    rig.transport.steer = steer;
    try {
        expect((await send('a',{ delivery:'immediate' })).data.deliveryState).toBe('delivered');
        expect((await send('b')).data.deliveryState).toBe('delivered');
        expect((await send('late',{ delivery:'immediate' })).data).toMatchObject({ deliveryState:'failed', deliveryReason:'steer_target_changed' });
        expect(refresh).not.toHaveBeenCalled();
        expect(received).toEqual(['a','b']);
        expect(rig.sendCount).toBe(1);
        expect(rig.queueTasks()).toHaveLength(1);
        delete session.metadata.dotSteerVersion;
        expect((await send('old',{ delivery:'immediate' })).data.deliveryState).toBe('queued');
        expect(refresh).toHaveBeenCalledOnce();
    } finally { refresh.mockRestore(); }
});

it('does not enqueue a mandate supplement at capacity when same-turn steering is unavailable', async () => {
    const { rig, session, send } = await active();
    const steer: Transport['steer'] = async (_, input) => ({ ...input, state: 'unsupported', reason: 'steer_unsupported' });
    rig.transport.steer = steer;
    expect((await send('no-queue', { delivery: 'turn-only' })).data.deliveryState).toBe('failed');
    delete session.metadata.dotSteerVersion;
    expect((await send('legacy-no-queue', { delivery: 'turn-only' })).data.deliveryState).toBe('failed');
    expect((await send('moved', { delivery: 'turn-only', turnID: 'another' })).data.deliveryState).toBe('failed');
    expect(rig.queueTasks()).toHaveLength(1);
    expect(rig.sendCount).toBe(1);
});

it('honors explicit queue and old executors; queue receipts survive restart without taking over the active turn', async () => {
    const { rig, session, send, status, event, grant } = await active();
    rig.transport.steer = vi.fn();
    expect((await send('later',{delivery:'queue'})).data).toMatchObject({ deliveryState:'queued',deliveryReason:'requested_queue' });
    delete session.metadata.dotSteerVersion;
    const old = (await send('legacy')).data;
    expect(old).toMatchObject({ deliveryState:'queued',deliveryReason:'steer_unsupported',targetTurnID:'turn1' });
    expect(old.turnID).toBeUndefined();
    await rig.pump();
    expect(rig.sendCount).toBe(1);
    expect(rig.transport.steer).not.toHaveBeenCalled();
    await rig.restartGateway(); await rig.startWorker();
    expect((await status('legacy')).data).toMatchObject({ queueID:old.queueID,deliveryState:'queued',deliveryReason:'steer_unsupported' });
    event({ t:'turn-end',status:'completed' });
    await rig.waitForSubmitted(grant,'later');
    expect(rig.sendCount).toBe(2);
    expect(rig.queueTasks()[0].state).toBe('completed');
    expect(rig.queueTasks()[1].requestID).toBe('later');
});

it('only reconciles a lost RPC receipt, including across restart and mismatched replies', async () => {
    const { rig, send, status, event } = await active();
    const ops: string[] = [];
    const steer: Transport['steer'] = async (_session, input, beforeSend) => {
        await beforeSend(); ops.push(String(input.operation));
        if (input.operation === 'steer') throw Error('ack lost');
        return { ...input, state:'delivered', turnID:ops.length === 2 ? 'other' : input.turnID };
    };
    rig.transport.steer = steer;
    expect((await send('add')).data).toMatchObject({ deliveryState:'pending', state:'unknown' });
    event({ t:'turn-end',status:'completed' }); await rig.pump();
    await rig.restartGateway(); await rig.startWorker();
    expect((await status('add')).data.deliveryState).toBe('pending');
    expect((await send('add')).data.deliveryState).toBe('delivered');
    expect((await status('add')).data.deliveryState).toBe('delivered');
    expect(ops).toEqual(['steer','receipt','receipt']);
    expect(rig.queueTasks()).toHaveLength(1);
});

it.each(['sending','pending'])('reconciles late unsupported after restart from %s without requeueing', async state => {
    const { rig, grant, send, status } = await active();
    const steer = vi.fn<NonNullable<Transport['steer']>>(async (_,input,beforeSend) => {
        await beforeSend();
        return input.operation === 'steer' ? { ...input, state:'pending', reason:'steer_unconfirmed' }
            : { ...input, state:'unsupported', reason:'steer_unsupported' };
    });
    rig.transport.steer = steer;
    expect((await send('late-unsupported')).data.deliveryState).toBe('pending');
    await rig.restartGateway();
    if (state === 'sending') {
        // Reproduce the durable claim left by a crash before saving the RPC outcome.
        const journal = new Journal(join(rig.dir,'queue','turn-steer',hash(rig.clientIdentity.id + '\n' + grant)));
        journal.save({ ...journal.get('late-unsupported')!, state });
    }
    await rig.startWorker();
    const expected = state === 'sending' ? { deliveryState:'pending', state:'unknown' }
        : { deliveryState:'failed', state:'failed', deliveryReason:'steer_unsupported' };
    expect((await status('late-unsupported')).data).toMatchObject(expected);
    expect((await send('late-unsupported')).data).toMatchObject(expected);
    expect(steer.mock.calls.map(([,input]) => input.operation)).toEqual(
        state === 'sending' ? ['steer','receipt','receipt'] : ['steer','receipt']);
    expect(rig.queueTasks()).toHaveLength(1);
    expect(rig.sendCount).toBe(1);
});

it('does not steer a different grant, send or turn, a completed turn, or deliver on an uncertain target', async () => {
    const { rig, send, event } = await active();
    const steer = vi.fn<NonNullable<Transport['steer']>>(async (_,input,beforeSend) => {
        await beforeSend(); return {...input,state:'failed',reason:'steer_target_changed'};
    });
    rig.transport.steer = steer;
    const other = await rig.connect({sessionIDs:['existing']});
    expect((await send('other',{},other)).data.deliveryState).toBe('failed');
    expect((await send('wrong-send',{sendRequestID:'another'})).data.deliveryState).toBe('failed');
    expect((await send('stale',{turnID:'other'})).data.deliveryState).toBe('failed');
    expect(steer).not.toHaveBeenCalled();
    expect((await send('race')).data.deliveryState).toBe('failed');
    event({t:'turn-end',status:'completed'}); await rig.pump();
    expect((await send('ended')).data.deliveryState).toBe('failed');
    expect(steer).toHaveBeenCalledTimes(1);
    expect(rig.queueTasks()).toHaveLength(1);
});

it('binds the just-started turn of a newly created workspace before its next scheduled observation', async () => {
    const { rig, send, sessionID, submitted } = await active(true);
    const steer = vi.fn<NonNullable<Transport['steer']>>(async (_,input,beforeSend) => {
        await beforeSend(); return {...input,state:'delivered'};
    });
    rig.transport.steer = steer;
    const first = (await send('immediate',{ turnID:undefined })).data;
    expect(first).toMatchObject({ sessionID, turnID:'turn1', deliveryState:'delivered' });
    expect(steer.mock.calls[0][1]).toMatchObject({ sessionID, messageID:submitted.messageID, seq:submitted.seq, turnID:'turn1' });
    expect(rig.spawnCount).toBe(1);
    expect(rig.queueTasks()).toHaveLength(1);
});

it('refuses a cancelled target at the last dispatch check and does not create another turn', async () => {
    const { rig, send, grant, sessionID, sendRequestID } = await active();
    const handedOff: string[] = [];
    const steer: Transport['steer'] = async (_,input,beforeSend) => {
        await callControlTool(rig.client,grant,'happy_cancel',{ sessionID, requestID:'cancel', sendRequestID });
        await beforeSend(); handedOff.push(String(input.text));
        return {...input,state:'delivered'};
    };
    rig.transport.steer = steer;
    expect((await send('late')).data).toMatchObject({ deliveryState:'failed',deliveryReason:'steer_target_changed' });
    expect(handedOff).toEqual([]);
    expect(rig.queueTasks()).toHaveLength(1);
});

it('does not expose targeted sends to workers using the previous poll protocol', async () => {
    const { rig, send } = await active();
    await rig.stopWorker();
    const request = send('legacy-worker');
    await vi.waitFor(async () => {
        const polled = await rig.workerClient.request('POST','/worker/poll',{ protocol:1 });
        expect(polled.data).toBeNull();
        expect(rig.audit.some((a:any) => a.status === 426)).toBe(true);
    });
    expect((await request).error.code).toBe('WORKER_STEER_UPGRADE_REQUIRED');
    await rig.startWorker();
    expect((await send('legacy-worker')).data).toMatchObject({ deliveryState:'queued',deliveryReason:'steer_unsupported' });
    expect(rig.queueTasks()).toHaveLength(2);
});

it('queues exactly once on an explicit unsupported response, never on a mismatched one', async () => {
    const { rig, send, status } = await active();
    const steer = vi.fn<NonNullable<Transport['steer']>>(async (_,input,beforeSend) => {
        await beforeSend();
        return { ...input, state:'unsupported', reason:'steer_unsupported',
            ...(input.text === 'mismatch' ? { seq:1234 } : {}) };
    });
    rig.transport.steer = steer;
    expect((await send('mismatch')).data.deliveryState).toBe('pending');
    expect(rig.queueTasks()).toHaveLength(1);
    const fallback = (await send('unsupported')).data;
    expect(fallback).toMatchObject({ deliveryState:'queued', deliveryReason:'steer_unsupported' });
    expect((await status('unsupported')).data.queueID).toBe(fallback.queueID);
    expect((await send('unsupported')).data.queueID).toBe(fallback.queueID);
    expect(rig.queueTasks()).toHaveLength(2);
    expect(rig.sendCount).toBe(1);
    expect(steer).toHaveBeenCalledTimes(2);
});

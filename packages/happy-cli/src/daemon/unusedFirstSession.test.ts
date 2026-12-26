import { createHash, createHmac } from 'node:crypto';
import axios from 'axios';
import { afterEach, expect, it, vi } from 'vitest';
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import { releaseUnusedFirstSession } from './unusedFirstSession';

const mocks = vi.hoisted(() => ({ read:vi.fn(), owner:vi.fn(), exited:vi.fn() }));
vi.mock('@/persistence', () => ({readPersistedSession:mocks.read}));
vi.mock('./automationControl', () => ({observePersistedProcess:mocks.exited}));
vi.mock('./codexSleep', async original => ({
    ...await original<typeof import('./codexSleep')>(), readPreviousCodexTaskProcess:mocks.owner,
}));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function fixture(flavor = 'agy', handoff = false) {
    vi.stubEnv('HAPPY_IDLE_SLEEP_MS','1800000');
    const pid = 123, id = 'target', grantID = 'grant', workerID = 'worker', machineID = 'local', token = 'test';
    const createRequestID = 'ht_first_'+'a'.repeat(64), sendRequestID = 'ht_'+'b'.repeat(64);
    const workspaceID = createHash('sha256').update(grantID+'\n'+createRequestID).digest('hex');
    const key = new Uint8Array(32), seal = (v:unknown)=>encodeBase64(encrypt(key,'dataKey',v));
    const relay = {
        metadata:{ startedBy:'daemon', startedFromDaemon:true, automationTask:true, path:'/project', machineId:machineID,
            hostPid:pid, flavor, happyTask:{taskId:workspaceID}, lifecycleState:'running',
            sleep:{applicable:true,reason:'managed-task',block:'awaiting-completed-turn',idleMs:1800000} } as Metadata,
        version:1, agentVersion:1, rows:[{role:'agent',content:{type:'event',data:{type:'ready'}}}] as unknown[],
        more:false, exit:false, valid:true, busy:false, afterClaim:()=>{},
    };
    const receipt = {operation:'create', state:'confirmed', workspaceID, sessionID:id, launchPid:pid};
    const identity = {pid,startTicks:'101'};
    mocks.read.mockReturnValue({metadata:relay.metadata, encryptionVariant:'dataKey', encryptionKey:encodeBase64(key), savedAt:5,
        taskOwner:{identity,workspaceID,workerID}, automationRegistration:{workerID,receipt}});
    mocks.owner.mockReturnValue({workspaceID,identity});
    mocks.exited.mockImplementation(()=>relay.exit?'stopped':'unknown');
    vi.spyOn(axios,'get').mockImplementation(async ()=>({status:200,data:{
        sleepState:{metadata:seal(relay.metadata),metadataVersion:relay.version,agentStateVersion:relay.agentVersion,
            archiveVersion:0,seq:relay.rows.length},hasMore:relay.more,
        messages:relay.rows.map((row,i)=>({seq:i+1,content:{t:'encrypted',c:seal(row)}})),
    }}));
    const deactivate = vi.fn(async () => true);
    const state = {workspaces:[{id:workspaceID,grantID,sessionID:id,cwd:'/project',stage:'ready'}],tasks:[] as unknown[],cancellations:[]};
    const cold = {listTasks:vi.fn(()=>[] as unknown[]),taskByRequest:vi.fn()};
    const tracked = {happySessionId:id,pid,startedBy:'daemon',taskWorkspaceID:workspaceID,
        ...handoff ? {handoff:{valid:()=>relay.valid}} : {childProcess:{pid}}};
    const probe = vi.fn(async ()=>handoff ? {success:false,block:'awaiting-completed-turn'} : {success:false,unused:true,pid});
    const release = vi.fn(async ()=>{relay.exit=true;return {success:true,pid,releaseState:'released'};});
    const update = vi.fn(async (_url:string,_id:string,value:string,version:number)=>{
        if (version !== relay.version) return false;
        relay.metadata=decrypt(key,'dataKey',decodeBase64(value));
        if (++relay.version===2) relay.afterClaim();
        return true;
    });
    const deps = {token,workerID,machineId:machineID,serverUrl:'http://localhost',bootTimeMs:1,deactivate,
        queue:{transaction:(fn:Function)=>fn(state,cold)},owner:()=>tracked,busy:()=>relay.busy,release,
        api:{probeUnusedSession:probe,updateSessionMetadata:update}};
    const run = (apply=true, wrongProof=false) => {
        const at=Date.now();
        const proof=createHmac('sha256',wrongProof?'wrong':token).update(JSON.stringify(['session-release-unused',
            machineID,grantID,id,createRequestID,sendRequestID,apply,at])).digest('base64');
        return releaseUnusedFirstSession({machineID,grantID,sessionId:id,createRequestID,sendRequestID,apply,at,proof},
            deps as unknown as Parameters<typeof releaseUnusedFirstSession>[1]);
    };
    return {run,relay,release,update,state,cold,probe,tracked,deactivate};
}

it.each(['agy','codex','claude','codebuddy'])('releases a confirmed %s launch once, including an adopted runner',async flavor=>{
    for (const adopted of [false,true]) {
        const {run,relay,release,update,deactivate}=fixture(flavor,adopted);
        if (flavor==='codex') relay.rows=[];
        expect((await run(false)).releaseState).toBe('eligible');
        expect(update).not.toHaveBeenCalled();
        expect((await run()).releaseState).toBe('released');
        expect(relay.metadata.sleep).toMatchObject({manual:true,releaseState:'released'});
        expect(relay.metadata.sleep?.idleSince).toBeUndefined();
        expect((await run()).releaseState).toBe('released');
        expect(release).toHaveBeenCalledOnce();
        expect(deactivate).toHaveBeenCalledExactlyOnceWith('target');
        vi.restoreAllMocks();
    }
});

it.each(['input','tool','permission','queued','replaced','resuming','disabled','new-metadata'])('rechecks %s after claiming the session',async risk=>{
    const {run,relay,release,state,deactivate}=fixture('agy',true);
    relay.afterClaim=()=>{
        if (risk==='input') relay.rows.push({role:'user',content:{type:'text',text:'new'}});
        if (risk==='tool') relay.rows.push({role:'agent',content:{type:'tool'}});
        if (risk==='permission') relay.agentVersion++;
        if (risk==='queued') state.tasks.push({sessionID:'target',dispatched:false,notBefore:Date.now()+30000});
        if (risk==='replaced') relay.valid=false;
        if (risk==='resuming') relay.busy=true;
        if (risk==='disabled') vi.stubEnv('HAPPY_IDLE_SLEEP_MS','0');
        if (risk==='new-metadata') { relay.version++; relay.metadata={...relay.metadata,hostPid:999}; }
    };
    if (risk==='new-metadata') {
        await expect(run()).rejects.toThrow('restore_unconfirmed');
        expect(relay.metadata.hostPid).toBe(999);
    } else {
        expect((await run()).releaseState).toBe('skipped');
        expect(relay.metadata.lifecycleState).toBe('running');
    }
    expect(release).not.toHaveBeenCalled();
    expect(deactivate).not.toHaveBeenCalled();
});

it('rejects unsigned, incomplete, previously used, foreign, busy and unknown sessions before publishing', async ()=>{
    const {run,relay,release,cold,probe,tracked,update}=fixture();
    expect((await run(true,true)).reason).toBe('authorization');
    relay.more=true;
    expect((await run()).releaseState).toBe('skipped');
    relay.more=false;
    cold.listTasks.mockReturnValueOnce([{sessionID:'target'}]);
    expect((await run()).releaseState).toBe('skipped');
    tracked.pid++;
    expect((await run()).releaseState).toBe('skipped');
    tracked.pid--;
    probe.mockResolvedValueOnce({success:false,unused:false,pid:tracked.pid});
    expect((await run()).releaseState).toBe('skipped');
    probe.mockRejectedValueOnce(Error('timeout'));
    await expect(run()).rejects.toThrow('timeout');
    expect(release).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
});

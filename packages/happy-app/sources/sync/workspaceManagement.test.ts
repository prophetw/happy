import { afterEach, expect, it, vi } from 'vitest';
import { workspaceManagerClient, workspaceManagerRpcClient, WorkspaceManagerError } from './workspaceManagement';
afterEach(()=>vi.unstubAllGlobals());
it('checks schemas, target scope and operation identity rather than treating HTTP acceptance as success',async()=>{
    const fetch=vi.fn().mockResolvedValue({ok:true,status:200,json:async()=>({version:1,ok:true,data:{operationID:'wrong-id',status:'settled',error:'WORKSPACE_PLAN_CHANGED'}})});vi.stubGlobal('fetch',fetch);
    const client=workspaceManagerClient('fixture-only',()=>true);
    await expect(client.mutate({action:'apply',machineID:'machine',projectID:'project',workspaceID:'a'.repeat(64),operationID:'correct-id',ticket:'ticket',confirmedPlanID:'b'.repeat(64)})).rejects.toThrow('WORKSPACE_RESULT_UNKNOWN');
    expect(JSON.parse(fetch.mock.calls[0][1].body).operationID).toBe('correct-id');
});
it('distinguishes confirmed precondition rejection from unavailable/unknown responses',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:false,status:409,json:async()=>({version:1,ok:false,error:{code:'WORKSPACE_PLAN_EXPIRED_OR_BLOCKED'},dispatch:'not_started'})}));
    const client=workspaceManagerClient('fixture-only',()=>true);
    const failure=await client.plan({action:'plan',machineID:'machine',projectID:'project',workspaceID:'a'.repeat(64)}).catch(e=>e);
    expect(failure).toBeInstanceOf(WorkspaceManagerError);expect(failure.rejected).toBe(true);
});
it('keeps post-dispatch authorization failures unknown instead of declaring no side effects',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:false,status:403,json:async()=>({version:1,ok:false,error:{code:'WORKSPACE_SCOPE_DENIED'},dispatch:'unknown'})}));
    const failure=await workspaceManagerClient('fixture-only',()=>true).plan({action:'plan',machineID:'machine',projectID:'project',workspaceID:'a'.repeat(64)}).catch(e=>e);
    expect(failure.rejected).toBe(false);
});
it('does not display another account response after the active account changes',async()=>{
    let current=true;vi.stubGlobal('fetch',vi.fn().mockImplementation(async()=>{current=false;return {ok:true,status:200,json:async()=>({})};}));
    await expect(workspaceManagerClient('fixture-only',()=>current).catalog()).rejects.toThrow('WORKSPACE_SCOPE_CHANGED');
});

it('uses the paired machine for the first catalog and the original-request inventory', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const call = vi.fn().mockResolvedValueOnce({ status: 200, body: { version: 1, ok: true,
        data: { ownerID: 'owner', machineID: 'paired', machineName: 'Host', automaticGC: false, projects: [] } } })
        .mockResolvedValueOnce({ status: 200, body: { version: 1, ok: true,
            data: { total: 0, returned: 0, items: [], next: null } } });
    const client = workspaceManagerRpcClient('paired', () => true, call);
    await expect(client.catalog()).resolves.toMatchObject({ machineID: 'paired' });
    await client.inventory({ action: 'delivery-inventory', machineID: 'paired', projectID: 'project', requestID: 'original' });
    expect(call.mock.calls).toEqual([
        ['paired', 'workspace-owner-v1', { route: 'catalog', body: {ownerDiscard:true} }],
        ['paired', 'workspace-owner-v1', { route: 'read', body: {
            action: 'delivery-inventory', machineID: 'paired', projectID: 'project', requestID: 'original', view: 'pending', limit: 5,
        } }],
    ]);
    expect(fetch).not.toHaveBeenCalled();
    await expect(client.inventory({ action: 'inventory', machineID: 'other', projectID: 'project' })).rejects.toThrow('WORKSPACE_SCOPE_DENIED');
    expect(call).toHaveBeenCalledTimes(2);
});

it('distinguishes an unavailable paired machine from a rejected owner request', async () => {
    const call = vi.fn().mockRejectedValueOnce(new Error('RPC method not available'))
        .mockResolvedValueOnce({ status: 403, body: { version: 1, ok: false,
            error: { code: 'WORKSPACE_SCOPE_DENIED' }, dispatch: 'not_started' } });
    const client = workspaceManagerRpcClient('paired', () => true, call);
    await expect(client.catalog()).rejects.toThrow('WORKSPACE_MACHINE_UNAVAILABLE');
    await expect(client.catalog()).rejects.toMatchObject({ message: 'WORKSPACE_SCOPE_DENIED', rejected: true });
});

it('retries opt-in guidance over an older paired Worker using only the same scoped read', async () => {
    const call=vi.fn().mockResolvedValueOnce({status:400,body:{version:1,ok:false,error:{code:'INVALID_REQUEST'},dispatch:'not_started'}})
        .mockResolvedValueOnce({status:200,body:{version:1,ok:true,data:{total:0,returned:0,items:[],next:null}}});
    const client=workspaceManagerRpcClient('paired',()=>true,call);
    await expect(client.inventory({action:'delivery-inventory',machineID:'paired',projectID:'project',requestID:'original',guidance:true})).resolves.toMatchObject({total:0});
    const first=call.mock.calls[0][2],second=call.mock.calls[1][2];
    expect(first.body.guidance).toBe(true);
    expect(second.route).toBe('read');
    expect(second.body).toEqual({action:'delivery-inventory',machineID:'paired',projectID:'project',requestID:'original',view:'pending',limit:5});
});


it('leaves legacy paired machines on the original contract after an explicit catalog schema rejection',async()=>{
    const call=vi.fn().mockResolvedValueOnce({status:400,body:{version:1,ok:false,error:{code:'INVALID_REQUEST'},dispatch:'not_started'}})
        .mockResolvedValueOnce({status:200,body:{version:1,ok:true,data:{
            ownerID:'owner',machineID:'paired',machineName:'Host',automaticGC:false,projects:[],
        }}});
    const client=workspaceManagerRpcClient('paired',()=>true,call);
    const catalog=await client.catalog();
    expect(catalog.ownerDiscard).toBeUndefined();
    expect(call.mock.calls.map(([, , input])=>input.body)).toEqual([{ownerDiscard:true},{}]);
});

it('distinguishes a missing Relay connection, preflight timeout and an ambiguous deletion',async()=>{
    const target={machineID:'paired',projectID:'project'};
    const task={requestID:'send-original',sessionID:'execution',queueID:'a'.repeat(64)};
    const original={...target,action:'discard',workspaceID:'b'.repeat(64),operationID:'same-operation',
        confirmedPlanID:'c'.repeat(64),ticket:'same-ticket'} as const;
    const call=vi.fn().mockRejectedValueOnce(Error('Not connected to the server'))
        .mockRejectedValueOnce(Error('The computer did not respond'))
        .mockRejectedValueOnce(Error('The computer did not respond'))
        .mockResolvedValueOnce({status:200,body:{version:1,ok:true,data:{operationID:original.operationID,status:'pending'}}});
    const client=workspaceManagerRpcClient(target.machineID,()=>true,call);
    await expect(client.catalog()).rejects.toThrow('WORKSPACE_RPC_OFFLINE');
    await expect(client.plan({action:'task-discard-plan',...target,task})).rejects.toThrow('WORKSPACE_RPC_UNCONFIRMED');
    await expect(client.mutate(original)).rejects.toThrow('WORKSPACE_RESULT_UNKNOWN');
    await expect(client.result({action:'result',...target,workspaceID:original.workspaceID,operationID:original.operationID,task}))
        .resolves.toMatchObject({operationID:original.operationID,status:'pending'});
    expect(call.mock.calls.map(call=>call[2].route)).toEqual(['catalog','write','write','read']);
});

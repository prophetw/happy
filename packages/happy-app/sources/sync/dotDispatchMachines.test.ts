import { describe, expect, it, vi } from 'vitest';
import { collectMachineCatalog, dispatchMachineChoices, machineGrantFailure, dispatchMachineReader } from './dotDispatchMachines';
import { emptyDispatchPolicy, readDispatchCatalog, withDispatchEffortVisible, withDispatchPermissionModeVisible } from './dotDispatchModelCatalog';
import type { Machine } from './storageTypes';

const target = (connectionID: string, machineID = 'desktop-machine') => ({
    connectionID, machineID, online: true, name: 'Dot · 12345678', workerName: '工作站',
});
const row = {
    agent: 'codex', models: ['ambient', 'shared', 'extra'], defaultModel: 'ambient',
    permissionModes: ['default', 'read-only', 'yolo'], defaultPermissionMode: 'default',
    efforts: ['low', 'high'], defaultEffort: 'low',
};
const scope = { machinePolicy: 1, defaultAgent: 'codex' };
const full = readDispatchCatalog(target('full'), {
    ...target('full'), ...scope, agents: [row, { ...row, agent: 'claude' }],
});
const limited = readDispatchCatalog(target('limited'), {
    ...target('limited'), ...scope,
    agents: [{ ...row, models: ['ambient', 'shared'], permissionModes: ['default', 'read-only'] }],
    modelOptions: [
        { agent: 'codex', model: 'ambient', selectable: false, defaultEffort: 'low' },
        { agent: 'codex', model: 'shared', efforts: ['high'], defaultEffort: 'high' },
    ],
});
const collect = (grants: typeof full[], account = false, policy = emptyDispatchPolicy()) =>
    collectMachineCatalog(grants, account, undefined, policy, () => '');

describe('dispatch settings by machine', () => {
    it('keeps same-name hosts distinct and labels stable when grants reorder', () => {
        const rows = [target('full'), target('limited'), { ...target('second', 'laptop-machine'), workerName: '工作站 · Dot · 12345678' },
            { ...target('third', 'unnamed-machine'), workerName: 'Dot · 12345678', online: false }];
        const machines = [{ id: 'desktop-machine', metadata: { displayName: ' 工作站 · desktop- ', host: 'host' } }] as Machine[];
        const choices = dispatchMachineChoices(rows, machines);
        expect(choices).toEqual(dispatchMachineChoices(rows.reverse(), machines));
        expect(choices.map(item => item.label)).toEqual(['工作站（1）', '工作站（2）', '未命名机器（离线）']);
        expect(choices.map(item => item.key)).toEqual(['desktop-machine', 'laptop-machine', 'unnamed-machine']);
    });

    const machineID = full.machineID;
    const revision = 'a'.repeat(64);
    const targets = Array.from({ length: 62 }, (_, i) => target('grant-' + i));
    const listing = { targets: [...targets, target('other', 'laptop')], revisions: { [machineID]: revision, laptop: revision } };
    const response = { machineID, revision, catalogs: [
        { connectionIDs: targets.slice(1).map(row => row.connectionID), catalog: full },
        { connectionIDs: [targets[0].connectionID], catalog: limited },
    ] };

    it('shares one selected-machine read across concurrent mounts and reentry, but revalidates on save', async () => {
        const dispatchTargets = vi.fn(async () => listing);
        const dispatchCatalog = vi.fn(async (_id: string) => response);
        const reader = dispatchMachineReader({ dispatchTargets, dispatchCatalog });
        const [first, second] = await Promise.all([reader.targets(), reader.targets()]);
        expect(dispatchTargets).toHaveBeenCalledTimes(1);
        const [a, b] = await Promise.all([reader.catalog(first, machineID), reader.catalog(second, machineID)]);
        expect(a).toBe(b);
        expect(a).toHaveLength(2);
        expect(collect(a).agents[0].availableModels.map(m => m.model)).toEqual(['shared']);
        expect(await reader.catalog(await reader.targets(), machineID)).toBe(a);
        expect(dispatchCatalog.mock.calls).toEqual([[machineID]]);
        dispatchCatalog.mockRejectedValueOnce(Error('GRANT_REVOKED'));
        await expect(reader.catalog(first, machineID, true)).rejects.toThrow('GRANT_REVOKED');
        await reader.catalog(first, machineID);
        expect(dispatchCatalog).toHaveBeenCalledTimes(3);
    });

    it('drops partial, cross-machine, duplicate, stale and offline results and retries after timeout', async () => {
        const dispatchTargets = vi.fn(async () => listing);
        const dispatchCatalog = vi.fn(async (_id: string) => response);
        const reader = dispatchMachineReader({ dispatchTargets, dispatchCatalog });
        for (const invalid of [
            { ...response, catalogs: response.catalogs.slice(1) },
            { ...response, catalogs: [...response.catalogs, ...response.catalogs] },
            { ...response, machineID: 'laptop' }, { ...response, revision: 'b'.repeat(64) },
        ]) {
            dispatchCatalog.mockResolvedValueOnce(invalid);
            await expect(reader.catalog(listing, machineID)).rejects.toThrow('SCOPE_DENIED');
        }
        await reader.catalog(listing, machineID);
        dispatchTargets.mockResolvedValueOnce({ ...listing, targets: targets.map(t => ({ ...t, online: false })) });
        await expect(reader.catalog(await reader.targets(), machineID)).rejects.toThrow('WORKER_UNAVAILABLE');
        dispatchCatalog.mockRejectedValueOnce(Error('CATALOG_TIMEOUT'));
        await expect(reader.catalog(await reader.targets(), machineID)).rejects.toThrow('CATALOG_TIMEOUT');
        await expect(reader.catalog(listing, machineID)).resolves.toHaveLength(2);
        expect(machineGrantFailure(Error('CATALOG_TIMEOUT'))).toContain('超时');
        expect(machineGrantFailure(Error('DOT_EXECUTOR_NOT_ISOLATED'))).toContain('授权');
    });

    it('invalidates a pending read on in-place changes and expires a successful discovery', async () => {
        let resolve!: (value: typeof response) => void;
        const next = 'b'.repeat(64);
        const dispatchCatalog = vi.fn(async () => ({ ...response, revision: next }))
            .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        const reader = dispatchMachineReader({ dispatchTargets: async () => ({ ...listing, revisions: { [machineID]: next } }), dispatchCatalog });
        const abandoned = reader.catalog(listing, machineID);
        const current = await reader.targets();
        const fresh = await reader.catalog(current, machineID);
        resolve(response);
        await expect(abandoned).rejects.toThrow('SCOPE_DENIED');
        expect(await reader.catalog(current, machineID)).toBe(fresh);
        const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
        try { expect(await reader.catalog(current, machineID)).not.toBe(fresh); }
        finally { now.mockRestore(); }
    });

    it('intersects selectable models and per-model efforts separately from the implicit system default', () => {
        const view = collect([full, limited]);
        expect(view).toEqual(collect([limited, full]));
        expect(view.agents.map(a => a.agent)).toEqual(['codex']);
        const agent = view.agents[0];
        expect(agent.availableModels.map(m => m.model)).toEqual(['shared']);
        expect(agent.availableModels[0].efforts.map(level => level.key)).toEqual(['high']);
        expect(agent.systemModel?.model).toBe('ambient');
        expect(agent.systemModel?.efforts).toEqual([]);
        expect(agent.allowedModes).toEqual(['default', 'read-only']);
        expect(collect([full, { ...limited, fixedAgent: true }])).toMatchObject({ fixed: true, agents: [] });
        expect(collect([{ ...limited, agents: [] }, full]).agents).toEqual([]);
    });

    it('keeps hidden efforts out of the inherited system model across multiple grants', () => {
        const policy = withDispatchEffortVisible(emptyDispatchPolicy(), 'codex', 'ambient', 'high', false);
        const view = collect([full, { ...full, connectionID: 'another' }], true, policy);
        expect(view.agents[0].systemModel?.efforts.map(e => e.key)).toEqual(['low']);
    });

    it('keeps automatic approval machine-only and respects narrower grants and legacy workers', () => {
        const automatic = { ...limited, agents: [{ ...limited.agents[0], permissionModes: ['default'] }],
            management: { defaultAgent: 'codex', agents: full.agents, automatic: ['codex'], supported: [] } };
        const narrow = { ...automatic, connectionID: 'narrow', management: { ...automatic.management, agents: limited.agents } };
        const grants = [automatic, narrow];
        const machine = collect(grants);
        expect(machine.agents[0].allowedModes).toEqual(['default']);
        expect(machine.agents[0].permissionModes.map(m => m.key)).toEqual(['read-only', 'default']);
        const approved = withDispatchPermissionModeVisible(emptyDispatchPolicy(), 'codex', 'read-only', true, true);
        expect(collect(grants, false, approved).agents[0].allowedModes).toEqual(['default', 'read-only']);
        for (const restricted of [collect(grants, true), collect([automatic, full])]) {
            expect(restricted.management).toBe(false);
            expect(restricted.agents[0].permissionModes.map(m => m.key)).toEqual(['default']);
        }
    });
});

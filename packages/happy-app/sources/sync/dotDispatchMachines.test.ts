import { describe, expect, it, vi } from 'vitest';
import { collectMachineCatalog, dispatchMachineChoices, machineGrantFailure, readMachineGrants } from './dotDispatchMachines';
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

    it('checks all online grants of just this machine and fails closed on partial or mismatched replies', async () => {
        const targets = [target('limited'), target('other', 'laptop-machine'), target('full')];
        const dispatchCatalog = vi.fn(async (id: string) => id === 'full' ? full : limited);
        expect(await readMachineGrants({ dispatchCatalog }, targets, full.machineID)).toEqual([full, limited]);
        expect(dispatchCatalog.mock.calls).toEqual([['full', full.machineID], ['limited', full.machineID]]);
        dispatchCatalog.mockResolvedValueOnce(limited);
        await expect(readMachineGrants({ dispatchCatalog }, targets, full.machineID)).rejects.toThrow('SCOPE_DENIED');
        dispatchCatalog.mockRejectedValueOnce(Error('GRANT_REVOKED'));
        await expect(readMachineGrants({ dispatchCatalog }, targets, full.machineID)).rejects.toThrow('GRANT_REVOKED');
        await expect(readMachineGrants({ dispatchCatalog }, [{ ...target('full'), online: false }], full.machineID))
            .rejects.toThrow('WORKER_UNAVAILABLE');
    });

    it('limits machine catalog fan-out, stops stale batches and distinguishes timeout from refusal', async () => {
        const targets = Array.from({ length: 10 }, (_, i) => target('grant-' + i));
        let active = 0, peak = 0;
        const dispatchCatalog = vi.fn(async (id: string) => {
            peak = Math.max(peak, ++active);
            await Promise.resolve();
            active--;
            return { ...full, connectionID: id };
        });
        const rows = await readMachineGrants({ dispatchCatalog }, targets, full.machineID);
        expect(rows.map(r => r.connectionID)).toEqual(targets.map(t => t.connectionID));
        expect(peak).toBe(3);
        dispatchCatalog.mockClear();
        await expect(readMachineGrants({ dispatchCatalog }, targets, full.machineID, () => !dispatchCatalog.mock.calls.length))
            .rejects.toThrow('CATALOG_CANCELLED');
        expect(dispatchCatalog).toHaveBeenCalledTimes(3);
        expect(machineGrantFailure(Error('CATALOG_TIMEOUT'))).toContain('超时');
        expect(machineGrantFailure(Error('DOT_EXECUTOR_NOT_ISOLATED'))).toContain('授权');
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

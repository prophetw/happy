import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import type { automationApprovalApi } from '@/auth/automationApproval';
import { machineShortID } from './machineLabel';
import type { Machine } from './storageTypes';
import {
    collectDotDispatchCatalog, dispatchTargetsSchema, machineCatalogSchema, type DispatchTargets,
    type AuthorizedDispatchCatalog, type DispatchTarget, type DotDispatchAgentCatalog, type DotDispatchModel,
} from './dotDispatchModelCatalog';

// Only the full machine ID is a grouping key. Neither a host name nor a Dot's
// connection label identifies a machine.
export function dispatchMachineChoices(targets: DispatchTarget[], machines: readonly Machine[]) {
    const groups = new Map<string, DispatchTarget[]>();
    for (const row of targets) {
        const group = groups.get(row.machineID) ?? [];
        group.push(row);
        groups.set(row.machineID, group);
    }
    const choices = [...groups.keys()].sort().map(key => {
        const rows = groups.get(key)!;
        const metadata = machines.find(item => item.id === key)?.metadata;
        const ids = [key, ...rows.map(row => row.connectionID)].flatMap(id => [id, machineShortID(id)]);
        const name = [metadata?.displayName, metadata?.host, ...rows.map(row => row.workerName).sort()]
            .map(value => value?.trim().replace(/\s*·\s*Dot\s*·.*$/i, '')
                .split(/\s*·\s*/).filter(part => !ids.includes(part)).join(' · '))
            .find(value => value && !/^Dot(?:\s*·|$)/i.test(value)) ?? '未命名机器';
        return { key, name, online: rows.some(row => row.online) };
    });
    return choices.map(choice => {
        const same = choices.filter(item => item.name === choice.name);
        const name = same.length > 1 ? `${choice.name}（${same.indexOf(choice) + 1}）` : choice.name;
        return { key: choice.key, online: choice.online, label: choice.online ? name : `${name}（离线）` };
    }).sort((a, b) => Number(b.online) - Number(a.online) || a.label.localeCompare(b.label));
}

// One reader per authenticated server session. Recheck membership and presence
// on focus. Never reuse a completed discovery as proof for a save.
export function dispatchMachineReader(api: Pick<ReturnType<typeof automationApprovalApi>, 'dispatchTargets' | 'dispatchCatalog'>) {
    let listing: Promise<DispatchTargets> | undefined;
    const reads = new Map<string, { revision: string; until: number; result: Promise<AuthorizedDispatchCatalog[]> }>();
    function targets() {
        return listing ??= api.dispatchTargets().then(value => {
            const snapshot = dispatchTargetsSchema.parse(value);
            for (const [id, read] of reads) {
                if (snapshot.revisions[id] !== read.revision || !snapshot.targets.some(t => t.machineID === id && t.online))
                    reads.delete(id);
            }
            return snapshot;
        }).catch(error => { reads.clear(); throw error; }).finally(() => { listing = undefined; });
    }

    async function catalog(snapshot: DispatchTargets, machineID: string, fresh = false) {
        const revision = snapshot.revisions[machineID];
        const expected = new Set(snapshot.targets.filter(t => t.machineID === machineID && t.online).map(t => t.connectionID));
        if (!expected.size || !revision) throw Error('WORKER_UNAVAILABLE');
        const previous = reads.get(machineID);
        if (previous?.revision === revision && (!previous.until || !fresh && previous.until > Date.now())) return previous.result;

        const result = api.dispatchCatalog(machineID).then(value => {
            const reply = machineCatalogSchema.parse(value);
            if (reply.machineID !== machineID || reply.revision !== revision) throw Error('SCOPE_DENIED');
            const groups = reply.catalogs.map(({ connectionIDs, catalog }) => {
                if (catalog.machineID !== machineID || !connectionIDs.every(id => expected.delete(id))) throw Error('SCOPE_DENIED');
                return { ...catalog, connectionID: connectionIDs[0], connectionIDs, revision };
            });
            if (expected.size || reads.get(machineID) !== read) throw Error('SCOPE_DENIED');
            read.until = Date.now() + 30_000;
            return groups;
        }).catch(error => {
            if (reads.get(machineID) === read) reads.delete(machineID);
            throw error;
        });
        const read = { revision, until: 0, result };
        reads.set(machineID, read);
        return result;
    }
    return { targets, catalog };
}

export function machineGrantFailure(error: unknown): string {
    const code = error instanceof Error ? error.message : '';
    if (['DOT_EXECUTOR_NOT_ISOLATED', 'SCOPE_DENIED', 'GRANT_REVOKED', 'GRANT_EXPIRED', 'GRANT_NOT_APPROVED', 'FORBIDDEN'].includes(code))
        return '部分授权已失效或不允许派发。请核对这台机器的授权后重试。';
    if (code === 'UNSUPPORTED_VERSION') return '请升级这台机器的 Worker 后重试。';
    if (code === 'CATALOG_TIMEOUT') return '读取派发目录超时，请稍后重试。';
    if (code === 'WORKER_UNAVAILABLE') return '暂时无法连接这台机器的 Worker，请稍后重试。';
    return '未能核实全部授权，请稍后重试。';
}

function sharedModels(lists: DotDispatchModel[][]): DotDispatchModel[] {
    return lists[0].flatMap(model => {
        const matches = lists.map(list => list.find(item => item.model === model.model));
        if (matches.some(item => !item)) return [];
        return [{
            ...model,
            hidden: matches.some(item => item?.hidden),
            hiddenByAlias: matches.some(item => item?.hiddenByAlias),
            hiddenEfforts: [...new Set(matches.flatMap(item => item?.hiddenEfforts ?? []))],
            efforts: model.efforts.filter(e => matches.every(item => item?.efforts.some(other => other.key === e.key))),
        }];
    });
}

/** Intersect the existing per-grant projections, including implicit-only
 * models, per-model efforts and the machine-only permission approval ceiling. */
export function collectMachineCatalog(
    grants: AuthorizedDispatchCatalog[], account: boolean, machine: Machine | undefined,
    policy: DotDispatchModelsPolicy, translate: (key: any) => string,
) {
    const management = !account && grants.length > 0 && grants.every(grant => !!grant.management);
    const fixed = grants.some(grant => grant.fixedAgent || grant.management?.fixedAgent);
    const defaultAgent = grants.every(grant => grant.defaultAgent === grants[0]?.defaultAgent)
        ? grants[0]?.defaultAgent : undefined;
    const views = grants.map(grant => collectDotDispatchCatalog(
        management ? grant : { ...grant, management: undefined }, machine, policy, translate));
    const agents = fixed ? [] : (views[0] ?? []).flatMap(entry => {
        const peers = views.map(view => view.find(item => item.agent === entry.agent))
            .filter((item): item is DotDispatchAgentCatalog => !!item);
        if (peers.length !== grants.length) return [];
        if (peers.length === 1) return [entry];
        const models = sharedModels(peers.map(item => item.models));
        const availableModels = sharedModels(peers.map(item => item.availableModels));
        const systemModel = sharedModels(peers.map(item => item.systemModel ? [item.systemModel] : []))[0];
        const permissionModes = entry.permissionModes.filter(mode =>
            peers.every(item => item.permissionModes.some(other => other.key === mode.key)));
        const allowedModes = entry.allowedModes.filter(mode => peers.every(item => item.allowedModes.includes(mode)));
        // A smaller list can make an ambiguous legacy alias look unique.
        // Only migrate aliases against an identical lookup across grants.
        const identities = JSON.stringify(entry.modelIdentities);
        return [{
            ...entry, models, availableModels, systemModel, permissionModes, allowedModes,
            automatic: peers.some(item => item.automatic),
            effectivePermission: peers.every(item => item.effectivePermission === entry.effectivePermission)
                ? entry.effectivePermission : undefined,
            savedDefaultModel: peers.every(item => item.savedDefaultModel === entry.savedDefaultModel)
                ? entry.savedDefaultModel : undefined,
            modelIdentities: peers.every(item => JSON.stringify(item.modelIdentities) === identities) ? entry.modelIdentities : [],
        }];
    });
    return { agents, management, fixed, defaultAgent };
}

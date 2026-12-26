import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import type { automationApprovalApi } from '@/auth/automationApproval';
import { machineShortID } from './machineLabel';
import type { Machine } from './storageTypes';
import {
    collectDotDispatchCatalog, readDispatchCatalog,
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

export async function readMachineGrants(
    api: Pick<ReturnType<typeof automationApprovalApi>, 'dispatchCatalog'>,
    targets: DispatchTarget[],
    machineID: string,
    active: () => boolean = () => true,
) {
    const online = targets.filter(row => row.machineID === machineID && row.online)
        .sort((a, b) => a.connectionID.localeCompare(b.connectionID));
    if (!online.length) throw Error('WORKER_UNAVAILABLE');
    // Never silently drop a failed/revoked grant. Stable order also makes the
    // pre-save comparison independent of the order returned by Control.
    const grants: AuthorizedDispatchCatalog[] = [];
    // Leave capacity for ordinary work. Stop issuing batches after a failure or a machine change.
    for (let i = 0; i < online.length; i += 3) {
        if (!active()) throw Error('CATALOG_CANCELLED');
        grants.push(...await Promise.all(online.slice(i, i + 3).map(async target =>
            readDispatchCatalog(target, await api.dispatchCatalog(target.connectionID, machineID)))));
    }
    return grants;
}

export function machineGrantFailure(error: unknown): string {
    const code = error instanceof Error ? error.message : '';
    if (['DOT_EXECUTOR_NOT_ISOLATED', 'SCOPE_DENIED', 'GRANT_REVOKED', 'GRANT_EXPIRED', 'GRANT_NOT_APPROVED', 'FORBIDDEN'].includes(code))
        return '部分授权已失效或不允许派发。请核对这台机器的授权后重试。';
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

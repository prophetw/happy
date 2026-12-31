import * as React from 'react';
import type { DotDispatchCatalog, DotDispatchConnection, ReadDotDispatchOptions } from '@/sync/dotsWorkspaceRead';
import { dispatchSupportsFast, dispatchModelEfforts, type DotDispatchChange, type DotDispatchTarget, type DotDispatchValue, type DotMachineProject, type TestloopDot } from '@/sync/testloopDots';

export type DotMachineDispatchDefault = { machineID: string; defaults: DotDispatchValue };

export function savedDotDispatchDefaults(
    dot: Pick<TestloopDot, 'dispatchDefaults'> | null | undefined,
    machineDefaults: readonly DotMachineDispatchDefault[] | undefined,
    machineID: string | undefined,
): { savedEntry: DotMachineDispatchDefault | undefined; savedDispatch: DotDispatchValue } {
    const savedEntry = machineID ? machineDefaults?.find(row => row.machineID === machineID) : undefined;
    const saved = savedEntry ? savedEntry.defaults : dot?.dispatchDefaults;
    if (!saved) return { savedEntry, savedDispatch: null };
    const { model, effort, ...routing } = saved;
    return { savedEntry, savedDispatch: routing };
}

export function updateDotDispatchChanges(
    rows: readonly DotDispatchChange[],
    target: DotDispatchTarget,
    savedDispatch: DotDispatchValue,
    defaults: DotDispatchValue,
): DotDispatchChange[] {
    const unchanged = defaults?.agent === savedDispatch?.agent
        && defaults?.model === savedDispatch?.model
        && defaults?.speed === savedDispatch?.speed
        && defaults?.effort === savedDispatch?.effort
        && defaults?.permissionMode === savedDispatch?.permissionMode;
    const rest = rows.filter(row => row.machineID !== target.machineID);
    return unchanged ? rest : [...rest, { ...target, defaults }];
}

export function isLegacyMultiDispatchHost(
    scoped: boolean,
    targets: readonly DotDispatchConnection[] | null | undefined,
    projects: readonly DotMachineProject[] | undefined,
): boolean {
    return !scoped && ((targets?.length ?? 0) > 1
        || new Set(projects?.map(project => project.machineID)).size > 1);
}

export function invalidDotDispatchChanges(
    changes: readonly DotDispatchChange[],
    catalogFor: (target: DotDispatchTarget) => DotDispatchCatalog | null | undefined,
    blocked: boolean,
): DotDispatchChange[] {
    return changes.filter(change => {
        const catalog = catalogFor(change);
        if (blocked || !catalog) return true;
        const value = change.defaults;
        if (!value) return !catalog.agents.some(row => row.agent === catalog.defaultAgent);
        const agent = catalog.agents.find(row => row.agent === value.agent);
        const permissionAllowed = !value.permissionMode || (() => {
            const allowed = new Set([agent?.defaultPermissionMode, ...(agent?.permissionModes ?? [])].filter(Boolean) as string[]);
            const candidates = value.permissionMode === 'yolo' ? ['yolo', 'bypassPermissions']
                : value.permissionMode === 'bypassPermissions' ? ['bypassPermissions', 'yolo'] : [value.permissionMode];
            return candidates.some(mode => allowed.has(mode));
        })();
        return catalog.fixedAgent || !agent || (value.model !== undefined && !agent.models.includes(value.model))
            || (value.speed === 'fast' && !dispatchSupportsFast(agent, value.model))
            || (value.effort !== undefined && !dispatchModelEfforts(catalog, agent, value.model).values.includes(value.effort))
            || !permissionAllowed;
    });
}

export function buildDotDispatchUpdatePayload(
    scoped: boolean,
    changes: readonly DotDispatchChange[],
    fallbackTarget?: DotDispatchTarget,
): { dispatchChanges: DotDispatchChange[] } | { dispatchDefaults: DotDispatchValue; dispatchTarget?: DotDispatchTarget } {
    if (scoped) return { dispatchChanges: [...changes] };
    const first = changes[0];
    const target = fallbackTarget ?? { connectionID: first.connectionID, machineID: first.machineID };
    return {
        dispatchDefaults: first.defaults,
        ...(first.defaults ? { dispatchTarget: target } : {}),
    };
}

type ReadResult<T> = { request: object; value: T | null };
type CatalogResult = ReadResult<DotDispatchCatalog> & {
    directoryRequest: object; machineID: string; unavailable?: 'denied' | 'offline' | 'unknown';
};

/** A catalog only belongs to one open editor, request and target machine. */
export function useDotDispatchOptions(dotId: string | undefined, read: ReadDotDispatchOptions) {
    const [attempt, retry] = React.useReducer(value => value + 1, 0);
    const scope = React.useMemo(() => ({}), [dotId, read]);
    const directoryRequest = React.useMemo(() => ({}), [scope, attempt]);
    const [directory, setDirectory] = React.useState<ReadResult<DotDispatchConnection[]>>();
    const [selected, setSelected] = React.useState<{ scope: object; target: DotDispatchTarget }>();
    const targets = directory?.request === directoryRequest ? directory.value : undefined;
    const preferred = selected?.scope === scope ? selected.target : undefined;
    const connection = targets?.find(item => item.connectionID === preferred?.connectionID && item.machineID === preferred.machineID)
        ?? targets?.[0];

    React.useEffect(() => {
        if (!dotId) return;
        let current = true;
        const settle = (value: DotDispatchConnection[] | null) => {
            if (current) setDirectory({ request: directoryRequest, value });
        };
        void read(dotId).then(result => settle('targets' in result ? result.targets : null), () => settle(null));
        return () => { current = false; };
    }, [read, dotId, directoryRequest]);

    const connectionID = connection?.connectionID, machineID = connection?.machineID;
    const target = React.useMemo(() => connectionID && machineID ? { connectionID, machineID } : undefined, [connectionID, machineID]);
    const catalogRequest = React.useMemo(() => ({}), [directoryRequest, target]);
    const [options, setOptions] = React.useState(new Map<string, CatalogResult>());
    const active = connectionID ? options.get(connectionID) : undefined;
    const catalog = active?.request === catalogRequest ? active.value : undefined;
    const catalogFor = (change: DotDispatchTarget) => {
        if (!targets?.some(t => t.connectionID === change.connectionID && t.machineID === change.machineID)) return;
        // Defaults are per machine, but different grants on it need not allow the same options.
        if (change.machineID === machineID) return change.connectionID === connectionID ? catalog : undefined;
        const previous = options.get(change.connectionID);
        return previous?.directoryRequest === directoryRequest && previous.machineID === change.machineID ? previous.value : undefined;
    };
    React.useEffect(() => {
        if (!dotId || !target) return;
        let current = true;
        // A re-read supersedes the previous validation even if we leave before it settles.
        setOptions(previous => {
            if (!previous.has(target.connectionID)) return previous;
            const next = new Map(previous);
            next.delete(target.connectionID);
            return next;
        });
        const settle = (value: DotDispatchCatalog | null, unavailable?: CatalogResult['unavailable']) => {
            if (current) setOptions(previous => new Map(previous).set(target.connectionID,
                { directoryRequest, machineID: target.machineID, request: catalogRequest, value, unavailable }));
        };
        void read(dotId, target).then(result => settle('catalog' in result ? result.catalog : null,
            'unavailable' in result ? result.unavailable : undefined), () => settle(null));
        return () => { current = false; };
    }, [read, dotId, target, catalogRequest, directoryRequest]);

    return {
        targets, connection, target, catalog, catalogFor, retry,
        unavailable: catalog === null ? active?.unavailable : undefined,
        loading: targets === undefined || (target !== undefined && catalog === undefined),
        failed: targets === null || catalog === null,
        selectTarget: (id: string) => {
            const choice = targets?.find(item => item.connectionID === id);
            if (choice) setSelected({ scope, target: choice });
        },
    };
}

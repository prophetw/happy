import * as React from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { DirectoryPicker } from '@/components/DirectoryPicker';
import { dotProjectError, dotProjectKey, formatDotProjectSummary, type DotMachineProject, type DotProjectSelection } from '@/sync/testloopDots';
import type { DotProjectOptions, DotProjectOption, ReadDotProjectOptions, ResolveDotProject } from '@/sync/dotsWorkspaceRead';

type Draft = {
    scope: object;
    catalog: DotProjectOptions;
    selected: Set<string>;
    additional: DotProjectOption[];
};
const message = (cause: unknown, fallback: string) => cause instanceof Error ? dotProjectError(cause.message) ?? fallback : fallback;

export function useDotProjectEditor(open: boolean, dotId: string | undefined, read: ReadDotProjectOptions, resolve: ResolveDotProject) {
    const [attempt, reload] = React.useReducer(value => value + 1, 0);
    const scope = React.useMemo(() => ({}), [open, dotId, read, resolve, attempt]);
    const [state, setDraft] = React.useState<Draft>();
    const [failure, setFailure] = React.useState<{ scope: object; text: string }>();
    const [directory, setDirectory] = React.useState<{ scope: object; machineID: string; path: string }>();
    const [checking, setChecking] = React.useState<object>();
    const inFlight = React.useRef<object | null>(null);
    React.useEffect(() => {
        if (!open) return;
        let current = true;
        void read(dotId).then(catalog => {
            if (!current) return;
            setDraft({ scope, catalog, selected: new Set(catalog.projects.filter(item => item.selected).map(dotProjectKey)), additional: [] });
        }, cause => {
            if (current) setFailure({ scope, text: message(cause, '暂时无法读取项目绑定。请检查工作台连接并刷新项目。') });
        });
        return () => { current = false; inFlight.current = null; };
    }, [scope, read, open, dotId]);

    const draft = state?.scope === scope ? state : undefined;
    const input = directory?.scope === scope ? directory : undefined;
    const error = failure?.scope === scope ? failure.text : undefined;
    const projects = draft ? [...draft.catalog.projects, ...draft.additional] : [];
    const selected = projects.filter(project => draft?.selected.has(dotProjectKey(project)));
    const ownerSelected = selected.filter(project => !project.legacyBinding).length;
    const changed = Boolean(draft && projects.some(project => draft.selected.has(dotProjectKey(project)) !== project.selected));
    const selection: DotProjectSelection | undefined = draft && changed ? {
        revision: draft.catalog.revision,
        projects: selected.map(project => ({
            machineID: project.machineID, projectID: project.projectID,
            ...(project.legacyBinding ? { legacyBinding: project.legacyBinding } : {}),
            ...(draft.additional.includes(project) ? { directory: project.directory } : {}),
        })),
    } : undefined;

    const canSelect = (project: DotProjectOption) => (project.selected || project.available && !project.legacyBinding)
        && (Boolean(project.legacyBinding) || ownerSelected < 16) && selected.length < 64;
    const toggle = (project: DotProjectOption) => setDraft(previous => {
        if (!previous || previous.scope !== scope) return previous;
        const key = dotProjectKey(project), next = new Set(previous.selected);
        if (next.has(key)) next.delete(key);
        else if (canSelect(project)) next.add(key);
        return { ...previous, selected: next };
    });
    const editPath = (machineID: string, path: string) => {
        setDirectory({ scope, machineID, path });
        setFailure(undefined);
    };
    const verify = async (machineID: string, path: string) => {
        const target = path.trim();
        if (!draft || !target || inFlight.current) return;
        editPath(machineID, path);
        const machine = draft.catalog.machines.find(item => item.machineID === machineID);
        if (!machine?.directoryRoots.some(root => target !== root && target.startsWith(root.endsWith('/') ? root : root + '/'))) {
            setFailure({ scope, text: '请选择允许根目录下的具体项目目录。' }); return;
        }
        const request = {};
        inFlight.current = request; setChecking(scope);
        try {
            const project = await resolve(dotId, machineID, target);
            if (inFlight.current !== request) return;
            const key = dotProjectKey(project);
            const known = projects.find(item => dotProjectKey(item) === key);
            if (known && (!known.available || known.directory !== project.directory)) {
                setFailure({ scope, text: '机器上的项目已变化，请刷新项目后重新核实。' }); return;
            }
            if (!draft.selected.has(key) && (ownerSelected >= 16 || selected.length >= 64)) {
                setFailure({ scope, text: '项目选择已达上限。请先移除一个项目再添加目录。' }); return;
            }
            setDraft(previous => previous?.scope === scope ? { ...previous,
                additional: known ? previous.additional : [...previous.additional, project],
                selected: new Set(previous.selected).add(key),
            } : previous);
            setDirectory(undefined);
        } catch (cause) {
            if (inFlight.current === request) setFailure({ scope, text: message(cause, '目录核实失败。请检查目录及机器连接后重试。') });
        } finally {
            if (inFlight.current === request) { inFlight.current = null; setChecking(undefined); }
        }
    };
    return { draft, projects, selected, ownerSelected, selection, changed, error, canSelect, toggle, reload, input, editPath, verify,
        checking: checking === scope, unfinished: checking === scope || Boolean(input?.path.trim()),
        discardPath: () => { setDirectory(undefined); setFailure(undefined); },
    };
}

export function DotProjectFields({ editor, editing, saved, disabled, machineLabel, onRenew, renewalBlocked }: {
    onRenew?: (project: DotProjectOption) => void;
    renewalBlocked?: boolean;
    machineLabel: (id: string, workerName?: string) => string;
    editor: ReturnType<typeof useDotProjectEditor>; editing: boolean; saved?: DotMachineProject[]; disabled: boolean;
}) {
    const { theme } = useUnistyles();
    const window = useWindowDimensions();
    const { draft, projects, selected, error, input, checking } = editor;
    const pathInput = React.useRef<TextInput>(null);
    // Keep a long machine/project list from stretching the whole create/edit form.
    const listMaxHeight = Math.max(220, Math.min(420, Math.round(window.height * 0.4)));
    const text = { color: theme.colors.text, lineHeight: 21 };
    const muted = { color: theme.colors.textSecondary, fontSize: 13, lineHeight: 20 };
    const locked = disabled || checking;
    const button = (label: string, onPress: () => void, inactive = false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={inactive}
            accessibilityState={{ disabled: inactive }} onPress={onPress}
            style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start', opacity: inactive ? 0.5 : 1 }}>
            <Text style={{ color: theme.colors.textLink }}>{label}</Text>
        </Pressable>;
    const machines = new Map(draft?.catalog.machines.map(machine => [machine.machineID, machine]));
    for (const project of projects) if (!machines.has(project.machineID)) {
        machines.set(project.machineID, { machineID: project.machineID, name: project.machineID, directoryRoots: [] });
    }
    return <View style={{ gap: 8 }}>
        <Text accessibilityRole="header" style={{ ...text, fontSize: 18, fontWeight: '600' }}>执行项目</Text>
        {draft ? <Text style={muted}>{selected.length ? `已选 ${selected.length} 项，其中 ${selected.filter(project => project.available).length} 项可派发任务。`
            : '仅聊天。选择项目后，此 Dot 可向对应机器派发任务。'}</Text>
            : error ? <Text style={muted}>{editing ? '项目绑定尚未读取，仍可保存其他设置。' : '可以先创建仅聊天的 Dot。'}</Text>
                : <ActivityIndicator accessibilityLabel="正在读取项目绑定" />}
        {!draft && saved && <Text style={muted}>工作台最近记录 · {saved.length
            ? saved.map(p => formatDotProjectSummary(p, machineLabel(p.machineID))).join('、') : '仅聊天'}</Text>}
        {projects.some(project => project.selected && !project.available) && <Text style={muted}>当前不可用的项目可以取消后保存。托管项目过期时请优先按原范围续期，移除后重绑将无法沿用原任务授权。旧 REST 授权可在宿主用 mcp-import-legacy 迁移后刷新。</Text>}
        {draft && !machines.size && <Text style={muted}>此账号当前没有可管理的机器项目。</Text>}
        {machines.size > 0 && <ScrollView testID="dots-project-list"
            style={{ flexGrow: 0, flexShrink: 1, maxHeight: listMaxHeight }}
            contentContainerStyle={{ gap: 8 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {Array.from(machines.values()).map(machine => {
                const title = machineLabel(machine.machineID, machine.name);
                const machineProjects = projects.filter(p => p.machineID === machine.machineID);
                const path = input?.machineID === machine.machineID ? input.path : '';
                const editingDirectory = input?.machineID === machine.machineID;
                return <View key={machine.machineID} style={{ gap: 4, borderTopWidth: 1, borderColor: theme.colors.divider, paddingTop: 10 }}>
                    <Text style={{ ...text, fontWeight: '600' }}>{title}</Text>
                    {machine.machineID.length > 12 && <Text selectable style={muted}>{machine.machineID}</Text>}
                    {machineProjects.map(project => {
                        const key = dotProjectKey(project), checked = Boolean(draft?.selected.has(key));
                        const inactive = locked || (!checked && !editor.canSelect(project));
                        const label = [project.projectID, project.directory, project.sourceLabel].filter(Boolean).join(' · ');
                        const expired = !!project.expiresAt && project.expiresAt <= Date.now();
                        const soon = !!project.expiresAt && project.expiresAt - Date.now() <= 7 * 86400000;
                        return <View key={key}><Pressable accessibilityRole="checkbox" aria-checked={checked}
                            accessibilityLabel={`${title} · ${label}`} disabled={inactive} accessibilityState={{ checked, disabled: inactive }}
                            onPress={() => editor.toggle(project)} style={{ minHeight: 44, flexDirection: 'row', gap: 10, alignItems: 'center', opacity: inactive ? 0.6 : 1 }}>
                            <Text style={{ color: checked ? theme.colors.textLink : theme.colors.textSecondary }}>{checked ? '☑' : '☐'}</Text>
                            <View style={{ flex: 1 }}><Text style={text}>{project.directory.split('/').filter(Boolean).at(-1) ?? project.projectID}</Text>
                                <Text numberOfLines={2} style={muted}>{project.directory}</Text>
                                {(project.sourceLabel || !project.available) && <Text style={muted}>{[project.sourceLabel, !project.available && '当前不可用'].filter(Boolean).join(' · ')}</Text>}</View>
                        </Pressable>
                            {project.expiresAt && <Text style={muted}>{expired ? '授权已过期' : soon ? '授权即将到期' : '授权有效期至'} · {new Date(project.expiresAt).toLocaleString()}
                                {' · '}{project.verification === 'verified' ? '原授权范围已核对' : project.verification === 'changed' ? '原授权或机器已变化，请核对' : '授权待核实，请刷新项目'}</Text>}
                            {onRenew && checked && project.selected && project.lease && project.verification === 'verified' && <>
                                {renewalBlocked && <Text style={muted}>请先保存或放弃编辑，再单独续期。</Text>}
                                {button('按原范围续期', () => onRenew(project), locked || renewalBlocked)}
                            </>}
                        </View>;
                    })}
                    {machine.directoryRoots.length > 0 && (!editingDirectory
                        ? button('选择其他目录', () => editor.editPath(machine.machineID, ''), locked || Boolean(input?.path.trim()))
                        : <View style={{ gap: 6 }}>
                            <Text style={muted}>可选根目录 · {machine.directoryRoots.join('、')}</Text>
                            {!locked && <DirectoryPicker machineId={machine.machineID} machineKey={machine.machineID}
                                machineName={title} homeDir={machine.directoryRoots[0]} initialPath={machine.directoryRoots[0]}
                                recentPaths={[]} onSelectDirectory={path => void editor.verify(machine.machineID, path)}
                                onSelectRecent={path => void editor.verify(machine.machineID, path)} onRequestCustomPath={() => pathInput.current?.focus()} />}
                            <TextInput ref={pathInput} accessibilityLabel="项目绝对目录" placeholder="输入项目的绝对目录" placeholderTextColor={theme.colors.textSecondary}
                                value={path} onChangeText={value => editor.editPath(machine.machineID, value)} editable={!locked}
                                autoCapitalize="none" autoCorrect={false} maxLength={4096}
                                style={{ ...text, minHeight: 44, borderWidth: 1, borderColor: theme.colors.divider, borderRadius: 8, paddingHorizontal: 10 }} />
                            {button(checking ? '正在核实项目目录…' : '核实并选择目录', () => void editor.verify(machine.machineID, path), locked || !path.trim())}
                            {button('取消添加目录', editor.discardPath, locked)}
                        </View>)}
                </View>;
            })}
        </ScrollView>}
        {!!error && <Text accessibilityRole="alert" style={{ color: theme.colors.box.error.text }}>{error}</Text>}
        {(draft || error) && button(editor.changed || input?.path.trim() ? '放弃项目草稿并刷新' : '刷新项目', editor.reload, locked)}
    </View>;
}

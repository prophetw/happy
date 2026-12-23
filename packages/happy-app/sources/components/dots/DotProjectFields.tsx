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
    aliases: Record<string, string>;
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
            setDraft({ scope, catalog, aliases: {}, selected: new Set(catalog.projects.filter(item => item.selected).map(dotProjectKey)), additional: [] });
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
    const changed = Boolean(draft && projects.some(project => {
        const key = dotProjectKey(project);
        return draft.selected.has(key) !== project.selected || project.selected && draft.aliases[key] !== undefined
            && draft.aliases[key].trim() !== (project.sourceLabel ?? '');
    }));
    const editAlias = (key: string, alias: string) => setDraft(prev => prev?.scope === scope
        ? { ...prev, aliases: { ...prev.aliases, [key]: alias } } : prev);
    const selection: DotProjectSelection | undefined = draft && changed ? {
        revision: draft.catalog.revision,
        projects: selected.map(project => ({
            machineID: project.machineID, projectID: project.projectID,
            ...(project.legacyBinding ? { legacyBinding: project.legacyBinding } : {}),
            ...(draft.catalog.shortcuts && draft.aliases[dotProjectKey(project)] !== undefined
                ? { alias: draft.aliases[dotProjectKey(project)].trim() } : {}),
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
        const beneath = (candidate: string, root: string) => {
            if (candidate === root) return false;
            if (root.startsWith('/')) return candidate.startsWith(root.endsWith('/') ? root : root + '/');
            const normRoot = root.endsWith('\\') ? root : root + '\\';
            return candidate.toLowerCase().startsWith(normRoot.toLowerCase());
        };
        if (!draft.catalog.shortcuts && !machine?.directoryRoots.some(root => beneath(target, root))) {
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
    return { draft, projects, selected, ownerSelected, selection, changed, error, canSelect, toggle, reload, input, editPath, editAlias, verify,
        checking: checking === scope, unfinished: checking === scope || Boolean(input?.path.trim()),
        discardPath: () => { setDirectory(undefined); setFailure(undefined); },
    };
}

export function DotProjectFields({ editor, editing, saved, disabled, machineLabel, localDotHost }: {
    localDotHost?: boolean;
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
        <Text accessibilityRole="header" style={{ ...text, fontSize: 18, fontWeight: '600' }}>{draft?.catalog.shortcuts ? '快捷项目' : '执行项目'}</Text>
        {draft?.catalog.shortcuts ? <Text style={muted}>已选 {selected.length} 项。可直接在对话中指定其他目录。添加或移除快捷项目不会改变访问范围。</Text> : <>
        {draft ? <Text style={muted}>{selected.length ? `已选 ${selected.length} 项，其中 ${selected.filter(project => project.available).length} 项可派发任务。`
            : localDotHost ? '无需选择项目即可向本机派活。工作目录只决定任务从哪里开始，目录限制在「本 Dot」中管理。'
            : '仅聊天。选择项目后，此 Dot 可向对应机器派发任务。'}</Text>
            : error ? <Text style={muted}>{editing ? '项目绑定尚未读取，仍可保存其他设置。' : '可先创建 Dot，稍后再添加项目。'}</Text>
                : <ActivityIndicator accessibilityLabel="正在读取项目绑定" />}
        {!draft && saved && <Text style={muted}>工作台最近记录 · {saved.length
            ? saved.map(p => formatDotProjectSummary(p, machineLabel(p.machineID))).join('、') : '未选择快捷项目'}</Text>}
        {draft?.catalog.projectAccess === 'persistent' && <Text style={muted}>勾选并保存后，此 Dot 可长期使用所选机器上的对应目录。取消勾选并保存、移除绑定或撤销授权后，该目录将停止接收新任务。</Text>}
        {projects.some(project => project.selected && !project.available) && <Text style={muted}>当前不可用的项目无法派发新任务。可刷新项目或取消勾选后保存。</Text>}
        </>}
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
                        return <View key={key}><Pressable accessibilityRole="checkbox" aria-checked={checked}
                            accessibilityLabel={`${title} · ${label}`} disabled={inactive} accessibilityState={{ checked, disabled: inactive }}
                            onPress={() => editor.toggle(project)} style={{ minHeight: 44, flexDirection: 'row', gap: 10, alignItems: 'center', opacity: inactive ? 0.6 : 1 }}>
                            <Text style={{ color: checked ? theme.colors.textLink : theme.colors.textSecondary }}>{checked ? '☑' : '☐'}</Text>
                            <View style={{ flex: 1 }}><Text style={text}>{project.directory.split(/[\\/]/).filter(Boolean).at(-1) ?? project.projectID}</Text>
                                <Text numberOfLines={2} style={muted}>{project.directory}</Text>
                                {(!draft?.catalog.shortcuts && project.sourceLabel || !project.available) && <Text style={muted}>{[project.sourceLabel, !project.available && '当前不可用'].filter(Boolean).join(' · ')}</Text>}</View>
                        </Pressable>
                        {draft?.catalog.shortcuts && checked && <TextInput accessibilityLabel={'项目别名 ' + project.directory}
                            placeholder="项目别名（可选）" placeholderTextColor={theme.colors.textSecondary}
                            value={draft.aliases[key] ?? project.sourceLabel ?? ''} maxLength={48} editable={!locked}
                            onChangeText={value => editor.editAlias(key, value)} autoCorrect={false}
                            style={{ ...text, minHeight: 42, marginLeft: 24, paddingHorizontal: 10, borderRadius: 8,
                                borderWidth: 1, borderColor: theme.colors.divider }} />}
                        </View>;
                    })}
                    {(draft?.catalog.shortcuts || machine.directoryRoots.length > 0) && (!editingDirectory
                        ? button('选择其他目录', () => editor.editPath(machine.machineID, ''), locked || Boolean(input?.path.trim()))
                        : <View style={{ gap: 6 }}>
                            {!draft?.catalog.shortcuts && <Text style={muted}>可选根目录 · {machine.directoryRoots.join('、')}</Text>}
                            {!locked && machine.directoryRoots.length > 0 && <DirectoryPicker machineId={machine.machineID} machineKey={machine.machineID}
                                machineName={title} homeDir={machine.directoryRoots[0]} initialPath={machine.directoryRoots[0]}
                                recentPaths={[]} onSelectDirectory={path => void editor.verify(machine.machineID, path)}
                                onSelectRecent={path => void editor.verify(machine.machineID, path)} onRequestCustomPath={() => pathInput.current?.focus()} />}
                            <TextInput ref={pathInput} accessibilityLabel="项目绝对目录" placeholder="输入项目的绝对目录" placeholderTextColor={theme.colors.textSecondary}
                                value={path} onChangeText={value => editor.editPath(machine.machineID, value)} editable={!locked}
                                autoCapitalize="none" autoCorrect={false} maxLength={4096}
                                style={{ ...text, minHeight: 44, borderWidth: 1, borderColor: theme.colors.divider, borderRadius: 8, paddingHorizontal: 10 }} />
                            {button(draft?.catalog.shortcuts ? '添加快捷项目' : checking ? '正在核实项目目录…' : '核实并选择目录', () => void editor.verify(machine.machineID, path), locked || !path.trim())}
                            {button('取消添加目录', editor.discardPath, locked)}
                        </View>)}
                </View>;
            })}
        </ScrollView>}
        {!!error && <Text accessibilityRole="alert" style={{ color: theme.colors.box.error.text }}>{error}</Text>}
        {(draft || error) && button(editor.changed || input?.path.trim() ? '放弃项目草稿并刷新' : '刷新项目', editor.reload, locked)}
    </View>;
}

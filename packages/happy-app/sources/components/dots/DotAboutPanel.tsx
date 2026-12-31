import type { DotTodoScope } from '@/sync/dotTodos';
import type { ReferenceDraft } from './noteReference';
import { AccountInstructionDocument } from './AccountInstructionDocument';
import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { DOT_WORKER_INSTRUCTIONS_MAX_LENGTH } from '@slopus/happy-wire';
import { dotWorkspaceInstruction, type DotDispatchChange, type DotDispatchValue, type DotMachineProject, type TestloopDot } from '@/sync/testloopDots';
import type { DotsWorkspaceCommandResult } from '@/sync/dotsWorkspaceCommand';
import { stripMarkdown } from '@/utils/messageUtils';
import { Ionicons } from '@expo/vector-icons';
import { DotInstructionDocument } from './DotInstructionDocument';
import { unavailableMachineReason } from './DotComposerDispatchBar';
import type { DotDispatchConfig, ReadDotDispatchOptions } from '@/sync/dotsWorkspaceRead';
import { useAllMachines } from '@/sync/storage';
import { machineLabels } from '@/sync/machineLabel';
import { DotAvatar } from './DotAvatar';
import { DotDispatchDefaultsFields } from './DotDispatchDefaultsFields';
import { dotPermissionModeLabel } from './dotPermissionLabels';
import { DotModelPolicy } from './DotModelPolicy';
import { DotMachinesAndDispatchPanel, type DotMachinesDispatchEditor } from './DotMachinesAndDispatchPanel';
import {
    buildDotDispatchUpdatePayload,
    invalidDotDispatchChanges,
    isLegacyMultiDispatchHost,
    savedDotDispatchDefaults,
    updateDotDispatchChanges,
    useDotDispatchOptions,
    type DotMachineDispatchDefault,
} from './useDotDispatchOptions';
import { dotPanelColors } from './dotPanelColors';
import { useDotGlobalInstructions, useDotWorkerInstructions } from '@/sync/dotGlobalInstructions';

const executorNames: Record<string, string> = {
    codex: 'Codex',
    claude: 'Claude Code',
    codebuddy: 'CodeBuddy',
    agy: 'Antigravity',
};
const executorLabel = (agent: string) => (Object.hasOwn(executorNames, agent) ? executorNames[agent] : agent);
const noopLoadDispatchOptions: ReadDotDispatchOptions = () => Promise.resolve({
    schemaVersion: 1, ok: true, workspaceId: '00000000-0000-4000-8000-000000000000',
    requestId: '00000000-0000-4000-8000-000000000000', dotId: '00000000-0000-4000-8000-000000000000', targets: [],
});

function dispatchSaveError(code: string | null | undefined) {
    switch (code) {
        case 'dot_edit_version_conflict':
            return '此 Dot 配置已在其他位置更新。草稿已保留，请核对当前设置后再试。';
        case 'assistant_dot_binding_changed':
            return '此 Dot 的会话已变化。草稿已保留。';
        case 'hosted_task_launch_options_unavailable':
            return '暂时无法核验目标机器的派活选项。草稿已保留，请刷新派活选项后重试。';
        case 'hosted_task_agent_unavailable':
            return '所选执行器在目标机器上不可用或已被锁定。请在「执行机器与权限」核对。';
        case 'hosted_task_dispatch_model_unavailable':
            return '所选模型在目标机器上不可用。请在「设置 → Agents」核对。';
        case 'dot_model_speed_unsupported':
        case 'SPEED_UNSUPPORTED':
        case 'hosted_task_dispatch_speed_unavailable': return '当前模型或执行端不支持所选速度，请核对目录或选择标准。';
        case 'hosted_task_dispatch_effort_unavailable':
            return '所选推理强度在目标机器上不可用。请在「设置 → Agents」核对。';
        case 'hosted_task_dispatch_permission_unavailable':
            return '所选默认权限当前不在该机器与执行器的生效授权范围内（可能不支持或已撤销）。请重新选择或恢复跟随 Worker。';
        case 'assistant_dots_dispatch_target_required':
            return '请先选择目标机器后再保存默认派活设置。';
        default:
            return '默认派活设置未保存。草稿已保留，可以重试。';
    }
}

type InstructionEditor = {
    scope: object;
    blocked: boolean;
    save: (requestId: string, original: string, instruction: string) => Promise<boolean>;
    resultFor: (requestId: string) => DotsWorkspaceCommandResult | undefined;
    checkReceipt: (requestId: string) => Promise<void>;
};
type WorkerInstructionEditor = {
    scope: object;
    blocked: boolean;
    save: (requestId: string, expectedWorkerInstruction: string, workerInstruction: string) => Promise<boolean>;
    resultFor: (requestId: string) => DotsWorkspaceCommandResult | undefined;
    checkReceipt: (requestId: string) => Promise<void>;
};
type DispatchDefaultsEditor = {
    scope: object;
    blocked: boolean;
    scoped: boolean;
    editVersion: string;
    loadOptions: ReadDotDispatchOptions;
    save: (
        requestId: string,
        expectedEditVersion: string,
        payload: ReturnType<typeof buildDotDispatchUpdatePayload>,
    ) => Promise<boolean>;
    resultFor: (requestId: string) => DotsWorkspaceCommandResult | undefined;
    checkReceipt: (requestId: string) => Promise<void>;
};
type Draft = { scope: object; original: string; text: string; requestId?: string; error?: string };
type DispatchDraft = {
    scope: object;
    expectedEditVersion: string;
    changes: DotDispatchChange[];
    requestId?: string;
    error?: string;
};

export function DotAboutPanel({ simple = false, machinesOpen, setMachinesOpen, config, configLoading, defaultMachineID, onMachinesSaved, dot, editor, global, noteScope, referenceDraft, onDraftOpened, workerEditor, dispatchEditor, machinesDispatchEditor, machineDefaults, projects }: {
    simple?: boolean;
    machinesOpen: boolean;
    setMachinesOpen: (open: boolean) => void;
    config: DotDispatchConfig | null;
    configLoading: boolean;
    defaultMachineID?: string;
    onMachinesSaved: () => void;
    dot: TestloopDot;
    editor?: InstructionEditor;
    global?: { server: string; token: string };
    noteScope?: DotTodoScope;
    referenceDraft?: ReferenceDraft;
    onDraftOpened: () => void;
    workerEditor?: WorkerInstructionEditor;
    dispatchEditor?: DispatchDefaultsEditor;
    machinesDispatchEditor?: DotMachinesDispatchEditor;
    machineDefaults?: readonly DotMachineDispatchDefault[];
    projects?: readonly DotMachineProject[];
}) {
    const { theme } = useUnistyles();
    const { colors } = theme;
    const machineLabel = machineLabels(useAllMachines({ includeOffline: true }));
    const [reading, setReading] = React.useState<'duty' | 'global' | 'account' | 'worker' | null>(null);
    const [unifiedUnsupported, setUnifiedUnsupported] = React.useState(false);
    const [edit, setEdit] = React.useState<Draft | null>(null);
    const [workerEdit, setWorkerEdit] = React.useState<Draft | null>(null);
    const [dispatchEdit, setDispatchEdit] = React.useState<DispatchDraft | null>(null);
    const globalInstructions = useDotGlobalInstructions(global?.server ?? '', global?.token);
    const workerAccountInstructions = useDotWorkerInstructions(global?.server ?? '', global?.token);
    const saving = React.useRef<string | null>(null);
    const workerSaving = React.useRef<string | null>(null);
    const [insert, setInsert] = React.useState<string>();
    React.useEffect(() => {
        if (!referenceDraft) return;
        const { target, token } = referenceDraft;
        if (target === 'duty' && editor) setEdit({ scope: editor.scope, original: dot.instruction, text: [dot.instruction, token].filter(Boolean).join('\n\n') });
        if (target === 'worker' && workerEditor) setWorkerEdit({ scope: workerEditor.scope, original: dot.workerInstruction ?? '', text: [dot.workerInstruction, token].filter(Boolean).join('\n\n') });
        if (target === 'global' || target === 'account') setInsert(token);
        setReading(target);
        onDraftOpened();
    }, [referenceDraft]);
    const dispatchSaving = React.useRef<string | null>(null);
    const instruction = dot.instruction ?? '';
    const summaryText = React.useMemo(() => stripMarkdown(instruction) || instruction.trim(), [instruction]);
    const dotWorkerInstruction = dot.workerInstruction ?? '';
    const draft = editor && edit?.scope === editor.scope ? edit : null;
    const workerDraft = workerEditor && workerEdit?.scope === workerEditor.scope ? workerEdit : null;
    const dispatchDraft = dispatchEditor && dispatchEdit?.scope === dispatchEditor.scope ? dispatchEdit : null;
    const result = draft?.requestId ? editor?.resultFor(draft.requestId) : undefined;
    const workerResult = workerDraft?.requestId ? workerEditor?.resultFor(workerDraft.requestId) : undefined;
    const dispatchResult = dispatchDraft?.requestId ? dispatchEditor?.resultFor(dispatchDraft.requestId) : undefined;
    const dispatchOptions = useDotDispatchOptions(
        dispatchDraft ? dot.id : undefined,
        dispatchEditor?.loadOptions ?? noopLoadDispatchOptions,
    );
    const dispatchTarget = dispatchOptions.target;
    // Native menus may deliver a selection after their target has been replaced.
    const activeDispatchTarget = React.useRef(dispatchTarget);
    React.useLayoutEffect(() => { activeDispatchTarget.current = dispatchTarget; }, [dispatchTarget]);

    React.useEffect(() => {
        if (!draft?.requestId || !result) return;
        saving.current = null;
        if (result.status === 'applied') {
            setReading('duty'); setEdit(null);
        } else if (result.status === 'rejected') {
            const error = result.error === 'dot_instruction_intervening_edit'
                ? '职责已在其他位置更新。草稿已保留，请核对当前正文。'
                : result.error === 'assistant_dot_binding_changed' ? '此 Dot 的会话已变化。草稿已保留。'
                    : '职责未保存。草稿已保留，可以重试。';
            setEdit({ ...draft, requestId: undefined, error });
        }
    }, [draft, result]);
    React.useEffect(() => {
        if (!workerDraft?.requestId || !workerResult) return;
        workerSaving.current = null;
        if (workerResult.status === 'applied') {
            setReading('worker'); setWorkerEdit(null);
        } else if (workerResult.status === 'rejected') {
            const error = workerResult.error === 'dot_worker_instruction_intervening_edit'
                ? '执行要求已在其他位置更新。草稿已保留，请核对当前正文。'
                : workerResult.error === 'assistant_dot_binding_changed' ? '此 Dot 的会话已变化。草稿已保留。'
                    : '执行要求未保存。草稿已保留，可以重试。';
            setWorkerEdit({ ...workerDraft, requestId: undefined, error });
        }
    }, [workerDraft, workerResult]);
    React.useEffect(() => {
        if (!dispatchDraft?.requestId || !dispatchResult) return;
        dispatchSaving.current = null;
        if (dispatchResult.status === 'applied') {
            setDispatchEdit(null);
            setMachinesOpen(false);
        } else if (dispatchResult.status === 'rejected') {
            setDispatchEdit({ ...dispatchDraft, requestId: undefined, error: dispatchSaveError(dispatchResult.error) });
        }
    }, [dispatchDraft, dispatchResult, setMachinesOpen]);

    const parsed = draft ? dotWorkspaceInstruction.safeParse(draft.text) : undefined;
    const changed = draft?.original !== instruction;
    const normalizedWorkerDraft = workerDraft ? (workerDraft.text.trim() ? workerDraft.text : '') : '';
    const workerTooLong = workerDraft ? workerDraft.text.length > DOT_WORKER_INSTRUCTIONS_MAX_LENGTH : false;
    const workerOriginalChanged = workerDraft?.original !== dotWorkerInstruction;

    const { savedEntry: savedMachineDispatch, savedDispatch } = savedDotDispatchDefaults(
        dot,
        machineDefaults,
        dispatchTarget?.machineID,
    );
    const currentMachineDraft = dispatchDraft?.changes.find(row => row.machineID === dispatchTarget?.machineID);
    const editingDispatchValue = currentMachineDraft ? currentMachineDraft.defaults : savedDispatch;
    const setEditingDispatchValue = (defaults: DotDispatchValue) => {
        if (!dispatchTarget || activeDispatchTarget.current !== dispatchTarget) return;
        setDispatchEdit(current => current ? {
            ...current,
            error: undefined,
            changes: updateDotDispatchChanges(current.changes, dispatchTarget, savedDispatch, defaults),
        } : current);
    };
    const legacyMulti = isLegacyMultiDispatchHost(Boolean(dispatchEditor?.scoped), dispatchOptions.targets, projects);
    const invalidDispatchChanges = invalidDotDispatchChanges(
        dispatchDraft?.changes ?? [],
        dispatchOptions.catalogFor,
        legacyMulti,
    );
    const dispatchVersionChanged = Boolean(
        dispatchDraft && dispatchEditor && dispatchDraft.expectedEditVersion !== dispatchEditor.editVersion,
    );
    const canSaveDispatch = Boolean(
        dispatchEditor && !dispatchEditor.blocked && dispatchDraft && !dispatchDraft.requestId
        && !dispatchVersionChanged && dispatchDraft.changes.length > 0
        && !invalidDispatchChanges.length && !dispatchOptions.loading,
    );

    const save = async () => {
        if (!editor || editor.blocked || !draft || saving.current || changed || !parsed?.success || parsed.data === draft.original) return;
        const requestId = randomUUID();
        saving.current = requestId;
        setEdit({ ...draft, requestId, error: undefined });
        try {
            if (await editor.save(requestId, draft.original, parsed.data)) return;
        } catch { /* Keep the draft when the command could not be started. */ }
        if (saving.current !== requestId) return;
        saving.current = null;
        setEdit(current => current?.requestId === requestId && current.scope === draft.scope
            ? { ...current, requestId: undefined, error: '职责未能提交。草稿已保留，可以重试。' } : current);
    };
    const saveWorker = async () => {
        if (!workerEditor || workerEditor.blocked || !workerDraft || workerSaving.current || workerOriginalChanged || workerTooLong || normalizedWorkerDraft === workerDraft.original) return;
        const requestId = randomUUID();
        workerSaving.current = requestId;
        setWorkerEdit({ ...workerDraft, requestId, error: undefined });
        try {
            if (await workerEditor.save(requestId, workerDraft.original, normalizedWorkerDraft)) return;
        } catch { /* Keep the draft when the command could not be started. */ }
        if (workerSaving.current !== requestId) return;
        workerSaving.current = null;
        setWorkerEdit(current => current?.requestId === requestId && current.scope === workerDraft.scope
            ? { ...current, requestId: undefined, error: '执行要求未能提交。草稿已保留，可以重试。' } : current);
    };
    const saveDispatch = async () => {
        if (!canSaveDispatch || !dispatchEditor || !dispatchDraft || dispatchSaving.current) return;
        const requestId = randomUUID();
        dispatchSaving.current = requestId;
        const payload = buildDotDispatchUpdatePayload(dispatchEditor.scoped, dispatchDraft.changes, dispatchTarget);
        setDispatchEdit({ ...dispatchDraft, requestId, error: undefined });
        try {
            if (await dispatchEditor.save(requestId, dispatchDraft.expectedEditVersion, payload)) return;
        } catch { /* Keep the draft when the command could not be started. */ }
        if (dispatchSaving.current !== requestId) return;
        dispatchSaving.current = null;
        setDispatchEdit(current => current?.requestId === requestId && current.scope === dispatchDraft.scope
            ? { ...current, requestId: undefined, error: '默认派活设置未能提交。草稿已保留，可以重试。' } : current);
    };
    const rebaseDispatchDraft = () => {
        if (!dispatchDraft || !dispatchEditor) return;
        const nextChanges = dispatchDraft.changes.filter(change => {
            const latest = savedDotDispatchDefaults(dot, machineDefaults, change.machineID).savedDispatch;
            return !(change.defaults?.agent === latest?.agent
                && change.defaults?.model === latest?.model
                && change.defaults?.speed === latest?.speed
                && change.defaults?.effort === latest?.effort
                && change.defaults?.permissionMode === latest?.permissionMode);
        });
        setDispatchEdit({
            ...dispatchDraft,
            expectedEditVersion: dispatchEditor.editVersion,
            changes: nextChanges,
            error: undefined,
        });
    };

    const dispatch = dot.dispatchDefaults;
    const heading = { color: colors.text, fontSize: 17, fontWeight: '600' as const };
    const subheading = { color: colors.text, fontSize: 15, fontWeight: '600' as const };
    const muted = { color: dotPanelColors(theme).secondary, fontSize: 13, lineHeight: 21 };
    const valueText = { color: colors.text, fontSize: 14, lineHeight: 22 };
    const errorText = { color: colors.textDestructive, fontSize: 13, lineHeight: 21 };
    const control = { minHeight: 44, alignSelf: 'flex-start' as const, justifyContent: 'center' as const };

    const editButton = (label: string, onPress: () => void, disabled = false, primary = false, accessibilityLabel = label) =>
        <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
            style={[control, { backgroundColor: primary ? colors.surfaceSelected : colors.surfaceHigh, borderRadius: 8,
                opacity: disabled ? 0.5 : 1, paddingHorizontal: 12 }]}>
            <Text style={{ color: colors.text, fontSize: 13, fontWeight: primary ? '600' : '400' }}>{label}</Text>
        </Pressable>;

    const renderDispatchSummaryCard = (value: DotDispatchValue, title?: string, key?: string) => (
        <View key={key} style={title ? { gap: 6, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.divider, backgroundColor: colors.surfaceHigh } : { gap: 6 }}>
            {title && <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600', lineHeight: 20 }}>{title}</Text>}
            {!value && <Text style={muted}>未单独配置，派活时使用执行端默认值。</Text>}
            <View style={{ gap: 4 }}>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12, rowGap: 2 }}>
                    <Text style={muted}>执行器</Text>
                    <Text style={value ? valueText : muted}>{value ? executorLabel(value.agent) : '沿用执行端默认'}</Text>
                </View>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12, rowGap: 2 }}>
                    <Text style={muted}>请在「本 Dot」首页核对当前选模方式</Text>
                    {value?.speed && <Text style={valueText}>{value.speed === 'fast' ? '⚡ Fast' : '标准'}</Text>}
                </View>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12, rowGap: 2 }}>
                    <Text style={muted}>默认权限</Text>
                    <Text style={value?.permissionMode ? valueText : muted}>{value
                        ? (value.permissionMode ? dotPermissionModeLabel(value.agent, value.permissionMode) : '跟随 Worker')
                        : '沿用执行端默认'}</Text>
                </View>
            </View>
        </View>
    );

    const close = React.useCallback(() => { setReading(null); setInsert(undefined); setEdit(null); setWorkerEdit(null); }, []);
    const unified = machinesDispatchEditor && !unifiedUnsupported;
    if (machinesOpen && !simple) return <View style={{ gap: 8 }}>
        {editButton('‹  本 Dot', () => setMachinesOpen(false), !!dispatchDraft?.requestId, false, '返回本 Dot 总览')}
        {unified ? <DotMachinesAndDispatchPanel dotId={dot.id} editor={machinesDispatchEditor}
            onApplied={onMachinesSaved} onUnsupported={() => setUnifiedUnsupported(true)} /> :
        <View testID="dot-about-dispatch-section" style={{ gap: 12, paddingTop: 16, borderTopWidth: 1, borderTopColor: colors.divider }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Text accessibilityRole="header" style={heading}>默认派活设置</Text>
                {dispatchEditor && !dispatchDraft && editButton('编辑', () => {
                    dispatchSaving.current = null;
                    setDispatchEdit({
                        scope: dispatchEditor.scope,
                        expectedEditVersion: dispatchEditor.editVersion,
                        changes: [],
                    });
                }, dispatchEditor.blocked, false, '编辑默认派活设置')}
            </View>
            <Text style={muted}>仅在派活未明确指定执行器、速度或权限时使用（首行 /dispatch 可单次覆盖），不影响本 Dot 自身对话模型。</Text>
            {dispatchDraft ? <View testID="dot-about-dispatch-editor" style={{ gap: 12 }}>
                <DotDispatchDefaultsFields
                    key={JSON.stringify([dot.id, dispatchTarget?.machineID, dispatchTarget?.connectionID])}
                    hideHeader
                    showWorkspaceHint={false}
                    restoreLabel="恢复沿用默认"
                    value={editingDispatchValue}
                    onChange={setEditingDispatchValue}
                    legacy={Boolean(dot.dispatchDefaults && !savedMachineDispatch && !currentMachineDraft)}
                    legacyMulti={legacyMulti}
                    changes={dispatchDraft.changes}
                    projects={projects ? [...projects] : undefined}
                    projectsChanged={false}
                    invalidChanges={invalidDispatchChanges}
                    discardChange={machineID => setDispatchEdit(current => current ? {
                        ...current,
                        error: undefined,
                        changes: current.changes.filter(row => row.machineID !== machineID),
                    } : current)}
                    options={dispatchOptions}
                    disabled={Boolean(dispatchEditor?.blocked || dispatchDraft.requestId)}
                />
                {dispatchDraft.error && <Text accessibilityRole="alert" style={errorText}>{dispatchDraft.error}</Text>}
                {dispatchVersionChanged && !dispatchDraft.requestId && <View style={{ gap: 8 }}>
                    <Text accessibilityRole="alert" style={muted}>此 Dot 配置已在其他位置更新。草稿已保留，请核对最新设置后更新基准或取消。</Text>
                    {editButton('以最新配置为基准继续编辑', rebaseDispatchDraft)}
                </View>}
                {dispatchDraft.requestId && <Text accessibilityLiveRegion="polite" style={muted}>正在等待宿主确认保存。</Text>}
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    {dispatchDraft.requestId && dispatchEditor
                        ? editButton('核对保存结果', () => void dispatchEditor.checkReceipt(dispatchDraft.requestId!), false, false, '核对默认派活保存结果')
                        : editButton('保存', () => void saveDispatch(), !canSaveDispatch, true, '保存默认派活设置')}
                    {editButton('取消', () => setDispatchEdit(null), Boolean(dispatchDraft.requestId), false, '取消默认派活编辑')}
                </View>
            </View> : <View testID="dot-about-dispatch-summary" style={{ gap: 10 }}>
                {machineDefaults && machineDefaults.length > 0 ? <>
                    {machineDefaults.map(entry => renderDispatchSummaryCard(
                        entry.defaults,
                        `目标机器 · ${machineLabel(entry.machineID)}`,
                        entry.machineID,
                    ))}
                    {dispatch && renderDispatchSummaryCard(dispatch, '其他机器 · 沿用旧共用默认值', '__legacy__')}
                </> : renderDispatchSummaryCard(dispatch ?? null)}
            </View>}
        </View>
        }
    </View>;

    const startDuty = editor ? () => {
        saving.current = null;
        setReading(null);
        setEdit({ scope: editor.scope, original: instruction, text: instruction });
    } : undefined;
    const startWorker = workerEditor ? () => {
        workerSaving.current = null;
        setReading(null);
        setWorkerEdit({ scope: workerEditor.scope, original: dotWorkerInstruction, text: dotWorkerInstruction });
    } : undefined;
    const dutyScope = '仅用于本 Dot 的对话与派单判断，不会自动附给派出的任务。';
    const workerVersion = dot.workerInstructionVersion ?? (dotWorkerInstruction ? 1 : -1);
    const workerScope = '仅补充本 Dot 新任务的通用执行要求，不改变权限。';
    const entries = {
        global: { title: '全局偏好', scope: '所有 Dot 都遵循的要求', source: globalInstructions },
        account: { title: '通用执行要求', scope: '所有 Dot 派出的任务都遵循', source: workerAccountInstructions },
        worker: { title: '执行要求', scope: '为当前 Dot 派出的任务补充要求',
            source: { value: { text: dotWorkerInstruction, version: workerVersion }, reload: undefined },
            edit: startWorker },
    };
    const card = { backgroundColor: colors.surfaceHigh, paddingHorizontal: 14, borderRadius: 14 };
    const row = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8 };
    const chevron = <Ionicons name="chevron-forward" size={16} color={muted.color} />;
    const entry = (key: keyof typeof entries, icon: React.ComponentProps<typeof Ionicons>['name'], divider = false) => {
        const { title, scope, source } = entries[key];
        const { value } = source;
        const status = value === undefined ? '读取中…' : value === null ? '读取失败，重试'
            : value.text.trim() ? '已设置' : '未设置';
        return <Pressable accessibilityRole="button" accessibilityLabel={'查看' + title}
            disabled={value === undefined} onPress={value === null ? source.reload : () => setReading(key)}
            style={[row, { paddingVertical: 12, borderTopWidth: divider ? 1 : 0, borderColor: colors.divider }]}>
            <Ionicons name={icon} size={19} color={colors.textLink} />
            <View style={{ flex: 1, gap: 3 }}>
                <View style={{ ...row, flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 2 }}>
                    <Text style={subheading}>{title}</Text>
                    <Text style={[muted, { fontSize: 12, flexShrink: 0 }]}>{status}</Text>
                </View>
                <Text style={muted}>{scope}</Text>
            </View>
            {chevron}
        </Pressable>;
    };
    const machine = config?.machines.find(m => m.machineID === config.defaultMachineID);
    const issues = config?.machines.filter(m => m.enabled && (unavailableMachineReason(m) || m.taskBlocker || m.catalogUnavailable)) ?? [];
    const defaultIssue = machine && (unavailableMachineReason(machine) || (machine.taskBlocker ? '派活受阻' : null));
    const fallback = defaultMachineID ? '默认 · ' + machineLabel(defaultMachineID, undefined, true) : '未指定默认机器';
    const machineSummary = !unified ? fallback : !config ? (defaultMachineID ? fallback : configLoading ? '读取中…' : '未能读取，点击重试')
        : machine ? '默认 · ' + machineLabel(machine.machineID, machine.name, true)
        : config.defaultMachineID ? '默认机器不可用' : config.machines.length ? '未指定默认机器' : '暂无可用机器';
    const defaults = machine?.defaultDispatch;
    const catalog = machine?.catalog;
    const agent = catalog?.agents.find(item => item.agent === (defaults?.agent ?? catalog.defaultAgent));
    const summary = machine ? [machineSummary, !config?.automaticDispatch && agent?.agent].filter(Boolean).join(' · ') : machineSummary;
    const current = workerDraft || reading === 'worker' ? entries.worker : null;

    return <View testID="dot-about-panel" style={{ gap: 12, paddingBottom: 16 }}>
        {[{ machineID: '本 Dot', defaults: dot.dispatchDefaults }, ...machineDefaults ?? []].map(({ machineID, defaults }) =>
            defaults && (defaults.model || defaults.effort) ? <View key={machineID}>
                <Text style={muted}>旧模型与强度（未启用）· {machineLabel(machineID)} · {[defaults.agent, defaults.model, defaults.effort].filter(Boolean).join(' / ')}</Text>
                {machinesDispatchEditor?.onOpenDispatchModelsSettings
                    ? editButton('在 Agents 核对', () => machinesDispatchEditor.onOpenDispatchModelsSettings?.({
                        ...defaults, machineID: machineID === '本 Dot' ? undefined : machineID,
                    }))
                    : <Text style={muted}>如需沿用，请在「设置 → Agents」选择。</Text>}
            </View> : null)}
        <View style={[row, { paddingVertical: 4, gap: 12 }]}>
            <DotAvatar name={dot.name} />
            <Text accessibilityRole="header" style={{ flex: 1, color: colors.text, fontSize: 21, lineHeight: 28, fontWeight: '600' }}>{dot.name}</Text>
        </View>
        <View style={[card, { paddingVertical: 12, gap: 8 }]}>
            <View style={row}>
                <Text accessibilityRole="header" style={heading}>职责</Text>
                <Text style={muted}>{instruction.length} 字</Text>
            </View>
            <Text testID="dot-about-instruction" numberOfLines={3} style={summaryText ? valueText : muted}>
                {summaryText || '尚未设置职责。'}
            </Text>
            <View style={[row, { justifyContent: 'space-between' }]}>
                {!!summaryText && <Pressable accessibilityRole="button" accessibilityLabel="查看完整职责"
                    style={control} onPress={() => setReading('duty')}>
                    <Text style={{ color: colors.textLink, fontSize: 14 }}>查看全文</Text>
                </Pressable>}
                {!draft && !reading && startDuty && editButton('编辑职责', startDuty, editor?.blocked, true)}
            </View>
        </View>
        {unified && config?.automaticDispatch !== undefined && <DotModelPolicy
            config={config} editor={machinesDispatchEditor} onRefresh={onMachinesSaved} errorText={dispatchSaveError}
            onDuty={startDuty} onGlobal={global && globalInstructions.value ? () => setReading('global') : undefined} />}
        {!simple && global && <>
            <Text accessibilityRole="header" style={subheading}>通用设置 · 所有 Dot 生效</Text>
            <View testID="dot-about-worker-section" style={card}>
                {global && entry('global', 'globe-outline')}
                {global && entry('account', 'people-outline', !!global)}
            </View>
        </>}
        {!simple && <>
            <Text accessibilityRole="header" style={subheading}>当前 Dot 设置</Text>
            <View style={card}>
                {(workerEditor || !!dotWorkerInstruction) && entry('worker', 'document-text-outline')}
                <Pressable accessibilityRole="button" accessibilityLabel="执行机器与权限" onPress={() => setMachinesOpen(true)}
                    style={[row, { paddingVertical: 14, borderTopWidth: workerEditor || dotWorkerInstruction ? 1 : 0, borderColor: colors.divider }]}>
                    <Ionicons name="desktop-outline" size={19} color={colors.textLink} />
                    <View style={{ flex: 1, gap: 3 }}>
                        <Text style={subheading}>执行机器与权限</Text>
                        <Text style={muted}>{summary}</Text>
                        {unified && !config && defaultMachineID && !configLoading && <Text style={errorText}>机器状态读取失败，点击重试</Text>}
                        {unified && (defaultIssue || issues.length > 0) && <Text style={{ ...muted, color: dotPanelColors(theme).attention }}>
                            {[defaultIssue && '默认机器' + defaultIssue, issues.length > 0 && issues.length + ' 台异常'].filter(Boolean).join(' · ')}
                        </Text>}
                    </View>
                    {chevron}
                </Pressable>
            </View>
        </>}
        {global && (reading === 'global' || reading === 'account') && <AccountInstructionDocument key={reading}
            kind={reading} account={global} source={reading === 'global' ? globalInstructions : workerAccountInstructions}
            noteScope={noteScope} insert={insert} close={close} />}
        {(reading === 'duty' || draft) && <DotInstructionDocument noteScope={noteScope} privateAllowed title="Dot 职责" scope={dutyScope} saved={instruction}
            onClose={close} onEdit={startDuty} editLabel="编辑职责" blocked={editor?.blocked}
            edit={draft ? {
                testID: 'dot-about-instruction-editor', label: '职责', text: draft.text, original: draft.original, limit: 2000,
                error: draft.error || (!parsed?.success ? '职责不能为空，最多 2000 字。' : changed && !draft.requestId ? '职责已在其他位置更新。' : undefined),
                blocked: !!editor?.blocked || changed || !parsed?.success || parsed.data === draft.original,
                onChange: text => setEdit({ ...draft, text, error: undefined }),
                onSave: () => void save(),
                checkReceipt: draft.requestId ? () => void editor?.checkReceipt(draft.requestId!) : undefined,
                rebase: changed && !draft.requestId ? () => setEdit({ ...draft, original: instruction, error: undefined }) : undefined,
            } : undefined} />}
        {current && <DotInstructionDocument noteScope={noteScope} title={current.title}
            scope={workerScope} version={workerVersion}
            saved={current.source.value?.text ?? ''} onClose={close}
            onEdit={current.edit && (() => { setReading(null); current.edit?.(); })}
            editLabel={'编辑' + current.title}
            blocked={reading === 'worker' && workerEditor?.blocked}
            edit={workerDraft ? {
                testID: 'dot-about-worker-instruction-editor', label: '执行要求', text: workerDraft.text,
                original: workerDraft.original, limit: DOT_WORKER_INSTRUCTIONS_MAX_LENGTH,
                error: workerDraft.error || (workerTooLong ? '执行要求超过字数限制。' : workerOriginalChanged && !workerDraft.requestId ? '执行要求已在其他位置更新。' : undefined),
                blocked: !!workerEditor?.blocked || workerOriginalChanged || workerTooLong || normalizedWorkerDraft === workerDraft.original,
                onChange: text => setWorkerEdit({ ...workerDraft, text, error: undefined }),
                onSave: () => void saveWorker(),
                checkReceipt: workerDraft.requestId ? () => void workerEditor?.checkReceipt(workerDraft.requestId!) : undefined,
                rebase: workerOriginalChanged && !workerDraft.requestId ? () => setWorkerEdit({ ...workerDraft, original: dotWorkerInstruction, error: undefined }) : undefined,
            } : undefined} />}
    </View>;
}

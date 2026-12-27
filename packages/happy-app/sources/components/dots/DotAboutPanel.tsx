import * as React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { DOT_WORKER_INSTRUCTIONS_MAX_LENGTH } from '@slopus/happy-wire';
import { dotWorkspaceInstruction, type DotDispatchChange, type DotDispatchValue, type DotMachineProject, type TestloopDot } from '@/sync/testloopDots';
import type { DotsWorkspaceCommandResult } from '@/sync/dotsWorkspaceCommand';
import type { ReadDotDispatchOptions } from '@/sync/dotsWorkspaceRead';
import { useAllMachines } from '@/sync/storage';
import { machineLabels } from '@/sync/machineLabel';
import { DotAvatar } from './DotAvatar';
import { DotDispatchDefaultsFields } from './DotDispatchDefaultsFields';
import { dotPermissionModeLabel } from './dotPermissionLabels';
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
            return '所选执行器在目标机器上不可用或已被锁定。请刷新派活选项后重新选择。';
        case 'hosted_task_dispatch_model_unavailable':
            return '所选模型在目标机器上不可用。请刷新派活选项后重新选择。';
        case 'dot_model_speed_unsupported':
        case 'SPEED_UNSUPPORTED':
        case 'hosted_task_dispatch_speed_unavailable': return '当前模型或执行端不支持所选速度，请核对目录或选择标准。';
        case 'hosted_task_dispatch_effort_unavailable':
            return '所选推理强度在目标机器上不可用。请刷新派活选项后重新选择。';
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

export function DotAboutPanel({ simple = false, dot, editor, global, workerGlobal, workerEditor, dispatchEditor, machinesDispatchEditor, machineDefaults, projects }: {
    simple?: boolean;
    dot: TestloopDot;
    editor?: InstructionEditor;
    global?: { server: string; token: string; openEditor: () => void };
    workerGlobal?: { server: string; token: string; openEditor: () => void };
    workerEditor?: WorkerInstructionEditor;
    dispatchEditor?: DispatchDefaultsEditor;
    machinesDispatchEditor?: DotMachinesDispatchEditor;
    machineDefaults?: readonly DotMachineDispatchDefault[];
    projects?: readonly DotMachineProject[];
}) {
    const { theme } = useUnistyles();
    const { colors } = theme;
    const machineLabel = machineLabels(useAllMachines({ includeOffline: true }));
    const [expanded, setExpanded] = React.useState(false);
    const [workerExpanded, setWorkerExpanded] = React.useState(false);
    const [unifiedUnsupported, setUnifiedUnsupported] = React.useState(false);
    const [edit, setEdit] = React.useState<Draft | null>(null);
    const [workerEdit, setWorkerEdit] = React.useState<Draft | null>(null);
    const [dispatchEdit, setDispatchEdit] = React.useState<DispatchDraft | null>(null);
    const globalInstructions = useDotGlobalInstructions(global?.server ?? '', global?.token);
    const workerAccountInstructions = useDotWorkerInstructions(workerGlobal?.server ?? '', workerGlobal?.token);
    const saving = React.useRef<string | null>(null);
    const workerSaving = React.useRef<string | null>(null);
    const dispatchSaving = React.useRef<string | null>(null);
    const instruction = dot.instruction ?? '';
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
            setExpanded(true);
            setEdit(null);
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
            setWorkerExpanded(true);
            setWorkerEdit(null);
        } else if (workerResult.status === 'rejected') {
            const error = workerResult.error === 'dot_worker_instruction_intervening_edit'
                ? '接单补充已在其他位置更新。草稿已保留，请核对当前正文。'
                : workerResult.error === 'assistant_dot_binding_changed' ? '此 Dot 的会话已变化。草稿已保留。'
                    : '接单补充未保存。草稿已保留，可以重试。';
            setWorkerEdit({ ...workerDraft, requestId: undefined, error });
        }
    }, [workerDraft, workerResult]);
    React.useEffect(() => {
        if (!dispatchDraft?.requestId || !dispatchResult) return;
        dispatchSaving.current = null;
        if (dispatchResult.status === 'applied') {
            setDispatchEdit(null);
        } else if (dispatchResult.status === 'rejected') {
            setDispatchEdit({ ...dispatchDraft, requestId: undefined, error: dispatchSaveError(dispatchResult.error) });
        }
    }, [dispatchDraft, dispatchResult]);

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
            ? { ...current, requestId: undefined, error: '接单补充未能提交。草稿已保留，可以重试。' } : current);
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

    const preview = Array.from(instruction.split('\n').slice(0, 6).join('\n')).slice(0, 136).join('');
    const canExpand = preview !== instruction;
    const workerPreview = Array.from(dotWorkerInstruction.split('\n').slice(0, 6).join('\n')).slice(0, 136).join('');
    const canExpandWorker = workerPreview !== dotWorkerInstruction;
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
                    <Text style={muted}>模型</Text>
                    <Text style={value?.model ? valueText : muted}>{value ? (value.model ?? '沿用执行器默认模型') : '沿用执行端默认'}</Text>
                </View>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12, rowGap: 2 }}>
                    <Text style={muted}>推理强度</Text>
                    <Text style={value?.effort ? valueText : muted}>{value ? (value.effort ?? '沿用执行器默认推理强度') : '沿用执行端默认'}</Text>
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

    const accountWorkerText = workerAccountInstructions.value?.text.trim() ? workerAccountInstructions.value.text : '';
    const accountWorkerVersion = workerAccountInstructions.value?.version;

    return <View testID="dot-about-panel" style={{ gap: 18, paddingHorizontal: 8, paddingTop: 9, paddingBottom: 22 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingBottom: 17, borderBottomWidth: 1, borderBottomColor: colors.divider }}>
            <DotAvatar name={dot.name} />
            <Text accessibilityRole="header" style={{ flex: 1, minWidth: 0, color: colors.text, fontSize: 23,
                lineHeight: 30, fontWeight: '600' }}>{dot.name}</Text>
        </View>
        <View style={{ gap: 12 }}>
            <Text accessibilityRole="header" style={heading}>给本 Dot 自己</Text>
            <Text style={muted}>仅用于此 Dot 自身对话与派单判断，不会自动传给接单 Agent。</Text>
            <View style={{ gap: 6 }}>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <Text accessibilityRole="header" style={subheading}>职责</Text>
                    {editor && !draft && editButton('编辑职责', () => {
                        saving.current = null;
                        setEdit({ scope: editor.scope, original: instruction, text: instruction });
                    }, editor.blocked)}
                </View>
                {draft ? <>
                    <TextInput testID="dot-about-instruction-editor" accessibilityLabel="Dot 职责" autoFocus multiline value={draft.text}
                        editable={!draft.requestId} onChangeText={text => setEdit(current => current ? { ...current, text, error: undefined } : current)}
                        style={{ minHeight: 128, maxHeight: 160, paddingHorizontal: 10, paddingVertical: 8, textAlignVertical: 'top',
                            borderColor: colors.divider, borderWidth: 1, borderRadius: 8, backgroundColor: colors.surfaceHigh, color: colors.text, fontSize: 15, lineHeight: 22 }} />
                    {draft.error && <Text accessibilityRole="alert" style={muted}>{draft.error}</Text>}
                    {!parsed?.success && <Text style={muted}>职责不能为空，最多 2000 字。</Text>}
                    {changed && !draft.requestId && <>
                        <Text style={muted}>当前已保存的职责</Text>
                        <Text selectable style={muted}>{instruction}</Text>
                        {editButton('保留草稿并以当前正文为基准', () => setEdit({ ...draft, original: instruction, error: undefined }))}
                    </>}
                    {draft.requestId && <Text accessibilityLiveRegion="polite" style={muted}>正在等待宿主确认保存。</Text>}
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                        {draft.requestId && editor ? editButton('核对保存结果', () => void editor.checkReceipt(draft.requestId!))
                            : editButton('保存职责', () => void save(), editor?.blocked || changed || !parsed?.success || parsed.data === draft.original, true)}
                        {editButton('取消', () => setEdit(null), !!draft.requestId)}
                    </View>
                </> : instruction.trim() ? <>
                    <Text testID="dot-about-instruction" selectable style={{ color: colors.text, fontSize: 15, lineHeight: 25 }}>
                        {expanded || !canExpand ? instruction : `${preview.trimEnd()}…`}
                    </Text>
                    {canExpand && <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
                        accessibilityLabel={expanded ? '收起职责' : '展开完整职责'} onPress={() => setExpanded(value => !value)} style={control}>
                        <Text style={{ color: colors.text, fontSize: 13, textDecorationLine: 'underline' }}>{expanded ? '收起职责' : '展开完整职责'}</Text>
                    </Pressable>}
                </> : <Text style={muted}>尚未设置职责。</Text>}
            </View>
            {!simple && global && <View style={{ gap: 8, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.divider }}>
                <Text accessibilityRole="header" style={subheading}>全局指令</Text>
                {globalInstructions.value === null ? editButton('读取全局指令失败，重试', globalInstructions.reload)
                    : <Text testID="dot-about-global-instructions" selectable style={{ color: colors.text, fontSize: 15, lineHeight: 25 }}>
                        {globalInstructions.value === undefined ? '正在读取…' : globalInstructions.value.text || '尚未设置全局指令。'}
                    </Text>}
                {editButton('编辑全局指令', global.openEditor)}
            </View>}
        </View>
        {!simple && (machinesDispatchEditor && !unifiedUnsupported ? (
            <DotMachinesAndDispatchPanel
                dotId={dot.id}
                editor={machinesDispatchEditor}
                onUnsupported={() => setUnifiedUnsupported(true)}
            />
        ) : (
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
            <Text style={muted}>仅在派活未明确指定执行器、模型或推理强度时使用（首行 /dispatch 可单次覆盖），不影响本 Dot 自身对话模型。</Text>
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
        ))}
        {!simple && (workerGlobal || workerEditor || !!dotWorkerInstruction) && <View testID="dot-about-worker-section" style={{ gap: 12, paddingTop: 16, borderTopWidth: 1, borderTopColor: colors.divider }}>
            <Text accessibilityRole="header" style={heading}>接单指令（发给接单 Agent）</Text>
            <Text style={muted}>仅作执行指导在首次派发时附入接单正文；留空即不附，不改变执行器原生配置、权限、项目或机器边界。</Text>
            {workerGlobal && <View style={{ gap: 8 }}>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <Text accessibilityRole="header" style={subheading}>
                        账号级接单指令{accountWorkerVersion !== undefined && accountWorkerVersion >= 0 && accountWorkerText ? ` · v${accountWorkerVersion}` : ''}
                    </Text>
                    {editButton('编辑账号级接单指令', workerGlobal.openEditor)}
                </View>
                {workerAccountInstructions.value === null ? editButton('读取接单指令失败，重试', workerAccountInstructions.reload)
                    : <Text testID="dot-about-account-worker-instructions" selectable style={accountWorkerText ? { color: colors.text, fontSize: 15, lineHeight: 25 } : muted}>
                        {workerAccountInstructions.value === undefined ? '正在读取…' : accountWorkerText || '尚未设置（留空即不附）。'}
                    </Text>}
            </View>}
            {(workerEditor || !!dotWorkerInstruction) && <View style={{ gap: 6, paddingTop: workerGlobal ? 10 : 0, borderTopWidth: workerGlobal ? 1 : 0, borderTopColor: colors.divider }}>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <Text accessibilityRole="header" style={subheading}>
                        本 Dot 接单补充{dotWorkerInstruction ? ` · v${dot.workerInstructionVersion ?? 1}` : ''}
                    </Text>
                    {workerEditor && !workerDraft && editButton('编辑接单补充', () => {
                        workerSaving.current = null;
                        setWorkerEdit({ scope: workerEditor.scope, original: dotWorkerInstruction, text: dotWorkerInstruction });
                    }, workerEditor.blocked)}
                </View>
                {workerDraft ? <>
                    <TextInput testID="dot-about-worker-instruction-editor" accessibilityLabel="本 Dot 接单补充" autoFocus multiline value={workerDraft.text}
                        editable={!workerDraft.requestId} onChangeText={text => setWorkerEdit(current => current ? { ...current, text, error: undefined } : current)}
                        style={{ minHeight: 128, maxHeight: 160, paddingHorizontal: 10, paddingVertical: 8, textAlignVertical: 'top',
                            borderColor: colors.divider, borderWidth: 1, borderRadius: 8, backgroundColor: colors.surfaceHigh, color: colors.text, fontSize: 15, lineHeight: 22 }} />
                    {workerDraft.error && <Text accessibilityRole="alert" style={muted}>{workerDraft.error}</Text>}
                    {workerTooLong && <Text style={muted}>接单补充最多 {DOT_WORKER_INSTRUCTIONS_MAX_LENGTH} 字，留空保存即可清空。</Text>}
                    {workerOriginalChanged && !workerDraft.requestId && <>
                        <Text style={muted}>当前已保存的接单补充</Text>
                        <Text selectable style={muted}>{dotWorkerInstruction || '（空）'}</Text>
                        {editButton('保留草稿并以当前补充为基准', () => setWorkerEdit({ ...workerDraft, original: dotWorkerInstruction, error: undefined }))}
                    </>}
                    {workerDraft.requestId && <Text accessibilityLiveRegion="polite" style={muted}>正在等待宿主确认保存。</Text>}
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                        {workerDraft.requestId && workerEditor ? editButton('核对补充保存结果', () => void workerEditor.checkReceipt(workerDraft.requestId!))
                            : editButton('保存接单补充', () => void saveWorker(), workerEditor?.blocked || workerOriginalChanged || workerTooLong || normalizedWorkerDraft === workerDraft.original, true)}
                        {editButton('取消接单补充编辑', () => setWorkerEdit(null), !!workerDraft.requestId)}
                    </View>
                </> : dotWorkerInstruction ? <>
                    <Text testID="dot-about-dot-worker-instructions" selectable style={{ color: colors.text, fontSize: 15, lineHeight: 25 }}>
                        {workerExpanded || !canExpandWorker ? dotWorkerInstruction : `${workerPreview.trimEnd()}…`}
                    </Text>
                    {canExpandWorker && <Pressable accessibilityRole="button" accessibilityState={{ expanded: workerExpanded }}
                        accessibilityLabel={workerExpanded ? '收起接单补充' : '展开完整接单补充'} onPress={() => setWorkerExpanded(value => !value)} style={control}>
                        <Text style={{ color: colors.text, fontSize: 13, textDecorationLine: 'underline' }}>{workerExpanded ? '收起接单补充' : '展开完整接单补充'}</Text>
                    </Pressable>}
                </> : <Text testID="dot-about-dot-worker-instructions" style={muted}>尚未设置（留空即不附）。</Text>}
            </View>}
        </View>}
    </View>;
}

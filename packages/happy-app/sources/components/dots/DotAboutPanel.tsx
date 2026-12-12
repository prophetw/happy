import * as React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { DOT_WORKER_INSTRUCTIONS_MAX_LENGTH } from '@slopus/happy-wire';
import { dotWorkspaceInstruction, type TestloopDot } from '@/sync/testloopDots';
import type { DotsWorkspaceCommandResult } from '@/sync/dotsWorkspaceCommand';
import { DotAvatar } from './DotAvatar';
import { dotPanelColors } from './dotPanelColors';
import { useDotGlobalInstructions, useDotWorkerInstructions } from '@/sync/dotGlobalInstructions';

const executorNames: Record<string, string> = {
    codex: 'Codex',
    claude: 'Claude Code',
    codebuddy: 'CodeBuddy',
    agy: 'Antigravity',
};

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
type Draft = { scope: object; original: string; text: string; requestId?: string; error?: string };

export function DotAboutPanel({ dot, editor, global, workerGlobal, workerEditor, hasMachineDefaults }: {
    hasMachineDefaults?: boolean;
    dot: TestloopDot;
    editor?: InstructionEditor;
    global?: { server: string; token: string; openEditor: () => void };
    workerGlobal?: { server: string; token: string; openEditor: () => void };
    workerEditor?: WorkerInstructionEditor;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme;
    const [expanded, setExpanded] = React.useState(false);
    const [workerExpanded, setWorkerExpanded] = React.useState(false);
    const [edit, setEdit] = React.useState<Draft | null>(null);
    const [workerEdit, setWorkerEdit] = React.useState<Draft | null>(null);
    const globalInstructions = useDotGlobalInstructions(global?.server ?? '', global?.token);
    const workerAccountInstructions = useDotWorkerInstructions(workerGlobal?.server ?? '', workerGlobal?.token);
    const saving = React.useRef<string | null>(null);
    const workerSaving = React.useRef<string | null>(null);
    const instruction = dot.instruction ?? '';
    const dotWorkerInstruction = dot.workerInstruction ?? '';
    const draft = editor && edit?.scope === editor.scope ? edit : null;
    const workerDraft = workerEditor && workerEdit?.scope === workerEditor.scope ? workerEdit : null;
    const result = draft?.requestId ? editor?.resultFor(draft.requestId) : undefined;
    const workerResult = workerDraft?.requestId ? workerEditor?.resultFor(workerDraft.requestId) : undefined;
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
    const parsed = draft ? dotWorkspaceInstruction.safeParse(draft.text) : undefined;
    const changed = draft?.original !== instruction;
    const normalizedWorkerDraft = workerDraft ? (workerDraft.text.trim() ? workerDraft.text : '') : '';
    const workerTooLong = workerDraft ? workerDraft.text.length > DOT_WORKER_INSTRUCTIONS_MAX_LENGTH : false;
    const workerOriginalChanged = workerDraft?.original !== dotWorkerInstruction;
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
    const preview = Array.from(instruction.split('\n').slice(0, 6).join('\n')).slice(0, 136).join('');
    const canExpand = preview !== instruction;
    const workerPreview = Array.from(dotWorkerInstruction.split('\n').slice(0, 6).join('\n')).slice(0, 136).join('');
    const canExpandWorker = workerPreview !== dotWorkerInstruction;
    const dispatch = dot.dispatchDefaults;
    const heading = { color: colors.text, fontSize: 17, fontWeight: '600' as const };
    const subheading = { color: colors.text, fontSize: 15, fontWeight: '600' as const };
    const muted = { color: dotPanelColors(theme).secondary, fontSize: 13, lineHeight: 21 };
    const control = { minHeight: 44, alignSelf: 'flex-start' as const, justifyContent: 'center' as const };

    const editButton = (label: string, onPress: () => void, disabled = false, primary = false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
            style={[control, { backgroundColor: primary ? colors.surfaceSelected : colors.surfaceHigh, borderRadius: 8,
                opacity: disabled ? 0.5 : 1, paddingHorizontal: 12 }]}>
            <Text style={{ color: colors.text, fontSize: 13, fontWeight: primary ? '600' : '400' }}>{label}</Text>
        </Pressable>;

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
            {global && <View style={{ gap: 8, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.divider }}>
                <Text accessibilityRole="header" style={subheading}>全局指令</Text>
                {globalInstructions.value === null ? editButton('读取全局指令失败，重试', globalInstructions.reload)
                    : <Text testID="dot-about-global-instructions" selectable style={{ color: colors.text, fontSize: 15, lineHeight: 25 }}>
                        {globalInstructions.value === undefined ? '正在读取…' : globalInstructions.value.text || '尚未设置全局指令。'}
                    </Text>}
                {editButton('编辑全局指令', global.openEditor)}
            </View>}
        </View>
        {(workerGlobal || workerEditor || dotWorkerInstruction) && <View testID="dot-about-worker-section" style={{ gap: 12, paddingTop: 16, borderTopWidth: 1, borderTopColor: colors.divider }}>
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
            {(workerEditor || dotWorkerInstruction) && <View style={{ gap: 6, paddingTop: workerGlobal ? 10 : 0, borderTopWidth: workerGlobal ? 1 : 0, borderTopColor: colors.divider }}>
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
        <View style={{ gap: 9, paddingTop: 16, borderTopWidth: 1, borderTopColor: colors.divider }}>
            <Text accessibilityRole="header" style={heading}>派活默认值</Text>
            {hasMachineDefaults ? <Text style={muted}>已按目标机器设置。在「管理 Dot」中查看各机器的派活默认值。</Text> : dispatch ? <>
                <View style={{ gap: 2 }}>
                    <Text style={muted}>已配置的执行器</Text>
                    <Text style={{ color: colors.text, fontSize: 14, lineHeight: 22 }}>
                        {Object.hasOwn(executorNames, dispatch.agent) ? executorNames[dispatch.agent] : dispatch.agent}
                    </Text>
                </View>
                <View style={{ gap: 2 }}>
                    <Text style={muted}>模型</Text>
                    <Text style={{ color: colors.text, fontSize: 14, lineHeight: 22 }}>{dispatch.model ?? '使用执行器默认模型'}</Text>
                </View>
            </> : <Text style={muted}>未单独配置，派活时使用执行端默认值。</Text>}
        </View>
    </View>;
}

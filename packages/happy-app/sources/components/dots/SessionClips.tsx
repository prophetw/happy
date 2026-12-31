import * as React from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import * as Clipboard from 'expo-clipboard';
import { randomUUID } from 'expo-crypto';
import { Modal as Feedback } from '@/modal';
import { sync } from '@/sync/sync';
import { getServerUrl } from '@/sync/serverConfig';
import type { ClipMenu } from '@/sync/dotClip';
import { observationError, ObservationOverviewSchema, requestDotObservation } from '@/sync/dotObservation';
import { noteDisplayTitle } from '@/sync/dotPlans';
import { sendNoteSave } from '@/sync/dotPlanSave';
import { DOT_MEMORY_VALUE_MAX_BYTES, dotMemoryEditError, dotMemoryEditRejected, dotMemoryValueBytes, requestDotMemoryEdit } from '@/sync/dotMemoryEdit';
import { NoteTags } from './NoteTags';
import { DotClipContext } from './DotClipBody';
import { DotClipMenu } from './DotClipMenu';
import { dotKey, type FileDirectory, type FileDot } from './dotFileBrowser';
import { readDotDirectory } from './useDotFilePages';

type Clip = { label: '存随记' | '存记忆'; text: string };
type Target = { dot: FileDot; global: boolean };

export function SessionClips({ sessionId, active, children }: {
    sessionId: string | null; active: boolean; children: React.ReactNode;
}) {
    const [clip, setClip] = React.useState<Clip>();
    React.useEffect(() => { setClip(undefined); }, [sessionId, active]);
    const menu = React.useMemo<ClipMenu>(() => ({
        ordinary: true,
        act(label, source, text) {
            if (source.sessionId !== sessionId) return;
            if (label === '复制') {
                const failed = () => Feedback.alert('复制失败', '请使用系统复制。');
                void Clipboard.setStringAsync(text).then(ok => { if (!ok) failed(); }, failed);
            } else if (label === '存随记' || label === '存记忆') {
                setClip({ label, text });
            }
        },
    }), [sessionId]);
    if (Platform.OS !== 'web' && Platform.OS !== 'ios') return <>{children}</>;
    return <DotClipContext.Provider value={active && sessionId ? menu : null}>
        {children}
        {active && sessionId && <DotClipMenu sessionId={sessionId} {...menu} />}
        {active && clip && <SaveClip clip={clip} close={() => setClip(undefined)} />}
    </DotClipContext.Provider>;
}

function SaveClip({ clip, close }: { clip: Clip; close: () => void }) {
    const { theme: { colors } } = useUnistyles();
    const [directory, setDirectory] = React.useState<FileDirectory>();
    const [reload, setReload] = React.useState(0);
    const [tags, setTags] = React.useState<string[]>();
    const [query, setQuery] = React.useState('');
    const [target, setTarget] = React.useState<Target>();
    const [name, setName] = React.useState(() => noteDisplayTitle('', clip.text));
    const [text, setText] = React.useState(clip.text);
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [saved, setSaved] = React.useState(false);
    const request = React.useRef<string | null>(null);
    const running = React.useRef(false);
    const memory = clip.label === '存记忆';
    const tooLong = memory ? dotMemoryValueBytes(text) > DOT_MEMORY_VALUE_MAX_BYTES : text.length > 40000;
    React.useEffect(() => {
        let mounted = true;
        setDirectory(undefined);
        setError('');
        readDotDirectory(undefined, () => mounted, progress => {
            if (mounted) setDirectory(progress);
        }).then(result => {
            if (mounted) setDirectory(result);
        }, () => { if (mounted) setError('读取 Dot 列表失败，请检查连接后重试。'); });
        return () => { mounted = false; };
    }, [reload]);

    const save = async (destination: Target) => {
        if (running.current || saved || tooLong) return;
        const { dot, global } = destination;
        if (!dot.encryption || dot.encryption !== sync.encryption || dot.serverUrl !== getServerUrl()) {
            setError('账号或服务器已变化，请重新选择。');
            return;
        }
        if (!name.trim() || !text.trim()) { setError('请填写记忆名称和内容。'); return; }
        running.current = true;
        setBusy(true);
        setError('');
        const id = request.current ??= randomUUID();
        try {
            if (memory) {
                await requestDotMemoryEdit(dot.sessionId, {
                    schemaVersion: 1, workspaceId: dot.workspaceId, dotId: dot.dotId, dotSessionId: dot.dotSessionId,
                    scope: global ? 'user' : 'dot', requestID: id,
                    operation: { action: 'remember', key: name.trim().normalize('NFC'), value: text, revision: 0, kind: 'fact', expiresAt: null },
                });
            } else {
                await sendNoteSave(dot, { requestId: id, title: name, body: text, tags, target: global ? 'global' : 'dot' });
            }
            setSaved(true);
        } catch (failure) {
            if (memory) {
                if (dotMemoryEditRejected(failure)) request.current = null;
                setError(failure instanceof Error && failure.message === 'memory_edit_revision_conflict'
                    ? '同名记忆已存在或曾被删除，请修改名称后再保存。' : dotMemoryEditError(failure));
            } else {
                const code = failure instanceof Error ? failure.message : '';
                if (['dot_plan_invalid_request', 'assistant_dot_binding_changed', 'assistant_dots_workspace_not_authorized'].includes(code)) {
                    request.current = null;
                }
                setError(code === 'dot_plan_other_save_pending'
                    ? '还有随记待确认，请先到随记面板核对。'
                    : code === 'assistant_dot_binding_changed' || code === 'assistant_dots_workspace_not_authorized'
                        ? '目标工作台或 Dot 绑定已变化，未保存，请重新选择。'
                        : code === 'dot_plan_invalid_request'
                            ? '随记内容或目标无效，请检查后重试。'
                            : '未能确认随记保存结果，请核对目标或重试。');
            }
        } finally {
            running.current = false;
            setBusy(false);
        }
    };
    const dots = directory?.dots ?? [];
    const choose = async (destination: Target) => {
        if (running.current) return;
        setError('');
        if (!memory || !destination.global) {
            setTarget(destination);
            return;
        }
        // A user-level write still needs a workspace binding with memory permission.
        // Check grants before editing. Never retry a write through a different Dot.
        running.current = true;
        setBusy(true);
        try {
            for (const dot of dots) {
                if (dot.sessionId !== destination.dot.sessionId) continue;
                if (dot.encryption !== sync.encryption || dot.serverUrl !== getServerUrl()) break;
                try {
                    const overview = await requestDotObservation(dot.sessionId,
                        { dotId: dot.dotId, action: 'overview', scope: 'user' }, ObservationOverviewSchema);
                    if (overview.memory?.access.includes('write')) {
                        setTarget({ dot, global: true });
                        return;
                    }
                } catch (failure) {
                    if (!(failure instanceof Error && ['observation_user_memory_unavailable', 'observation_memory_permission_denied', 'observation_dot_not_available'].includes(failure.message))) throw failure;
                }
            }
            setError('全局记忆暂不可用，请检查账号连接和记忆写入权限。');
        } catch (failure) {
            setError(observationError(failure));
        } finally {
            running.current = false;
            setBusy(false);
        }
    };
    const input = { color: colors.text, borderWidth: 1, borderColor: colors.divider, borderRadius: 10, padding: 12 };
    const button = (label: string, press: () => void, disabled = false, key = label) =>
        <Pressable key={key} accessibilityRole="button" disabled={busy || disabled} onPress={press}
            style={({ pressed }) => ({ minHeight: 44, justifyContent: 'center', paddingHorizontal: 8,
                borderRadius: 8, backgroundColor: pressed ? colors.surfaceHigh : 'transparent', opacity: busy || disabled ? 0.5 : 1 })}>
            <Text style={{ color: colors.textLink, fontSize: 16 }}>{label}</Text>
        </Pressable>;
    // Both global APIs require a live Dot binding for transport. The explicit scope controls storage.
    const hosts = dots.filter((dot, i) => dots.findIndex(d => d.sessionId === dot.sessionId) === i);
    const matches = dots.filter(dot => dot.name.toLowerCase().includes(query.trim().toLowerCase()));
    const dotLabel = (dot: FileDot) => dots.some(d => d !== dot && d.name === dot.name)
        ? dot.name + ' · ' + dot.dotId.slice(0, 8) : dot.name;
    const globalLabel = (dot: FileDot) => hosts.length > 1 ? '全局 · ' + dot.workspaceId.slice(0, 8) : '全局';
    const destinationName = target && (target.global ? globalLabel(target.dot) : dotLabel(target.dot));
    return <Modal transparent visible onRequestClose={() => { if (!running.current) close(); }}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0006', padding: 16 }}>
            <View testID="session-clip-save" style={{ width: '100%', maxWidth: 440, maxHeight: '85%', padding: 16, gap: 10, backgroundColor: colors.surface, borderRadius: 18 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text accessibilityRole="header" style={{ color: colors.text, fontSize: 18, fontWeight: '600', flex: 1 }}>
                        {saved ? (memory ? '记忆已保存' : '选文已存入随记') : target ? clip.label : '选择保存位置'}
                    </Text>
                    {button(saved ? '完成' : '取消', close)}
                </View>
                {error ? <Text accessibilityRole="alert" style={{ color: colors.text }}>{error}</Text> : null}
                {busy && <ActivityIndicator />}
                {!target ? <>
                    {!memory && tooLong && <Text style={{ color: colors.text }}>选文超过 40000 字符，请缩短后再保存。</Text>}
                    {hosts.length ? hosts.map(dot => button(globalLabel(dot), () => choose({ dot, global: true }), !memory && tooLong, dot.sessionId))
                        : button('全局', () => {}, true)}
                    <TextInput accessibilityLabel="搜索 Dot" placeholder="搜索 Dot" placeholderTextColor={colors.textSecondary}
                        style={input} value={query} onChangeText={setQuery} />
                    {!directory && !error && <ActivityIndicator />}
                    {directory?.pending && <Text style={{ color: colors.textSecondary }}>正在检查其余工作台连接…</Text>}
                    {directory && !directory.pending && directory.partial && <Text style={{ color: colors.textSecondary }}>部分 Dot 未能加载，请检查工作台连接。</Text>}
                    {directory && !directory.pending && !matches.length && <Text style={{ color: colors.textSecondary }}>{dots.length ? '未找到匹配的 Dot' : '没有可用的 Dot，暂时无法保存。'}</Text>}
                    {(error || (directory && !directory.pending && (directory.partial || !dots.length))) && button('重试加载', () => setReload(v => v + 1))}
                    <ScrollView keyboardShouldPersistTaps="handled">
                        {matches.map(dot => button(dotLabel(dot), () => choose({ dot, global: false }), !memory && tooLong, dotKey(dot)))}
                    </ScrollView>
                </> : <>
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                        <Text style={{ color: colors.textSecondary, flex: 1 }}>保存位置 · {destinationName}</Text>
                        {!saved && !request.current && button('重选位置', () => { setTarget(undefined); setError(''); })}
                    </View>
                    {!memory && !saved && !request.current && <NoteTags scope={target.dot} tags={tags} onChange={setTags} />}
                    {!saved && memory && <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 10 }}>
                        <TextInput accessibilityLabel="记忆名称" placeholder="记忆名称" style={input} value={name} onChangeText={setName}
                            editable={!request.current} maxLength={200} />
                        <TextInput accessibilityLabel="记忆内容" multiline value={text} onChangeText={setText}
                            editable={!request.current} style={{ ...input, minHeight: 130, textAlignVertical: 'top' }} />
                        {tooLong && <Text style={{ color: colors.textSecondary }}>选文超过记忆容量，请精简至 4096 字节内再保存。</Text>}
                    </ScrollView>}
                    {!saved && !busy && button(request.current ? '重试保存' : memory ? '保存记忆' : '保存随记', () => void save(target), tooLong)}
                </>}
            </View>
        </KeyboardAvoidingView>
    </Modal>;
}

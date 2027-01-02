import * as React from 'react';
import { AccessibilityInfo, ActivityIndicator, AppState, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { sync } from '@/sync/sync';
import { dotsMcpError, isControlEndpoint, requestDotsMcp, type DotsMcpMutation, type DotsMcpView } from '@/sync/dotsMcpConnections';

const httpExample = JSON.stringify({ url: 'https://example.com/mcp' }, null, 2);
const stdioExample = JSON.stringify({ command: 'node', args: ['/absolute/path/server.mjs'], env_vars: ['MY_MCP_TOKEN'] }, null, 2);
type SelectionMutation = Extract<DotsMcpMutation, { action: 'bind' }>;
type SelectionDraft = Record<string, Record<string, { selected: boolean }>>;
type Feedback = { connectionID: string | null; phase: 'saving' | 'saved' | 'failed' | 'unconfirmed' | 'conflict'; text: string };
const sameIDs = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length && a.every(id => b.includes(id));

/** Only explicit clicks create drafts. Plan against the last acknowledged revision. */
function nextSelectionMutation(view: DotsMcpView, drafts: SelectionDraft): SelectionMutation | undefined {
    for (const [dotId, connections] of Object.entries(drafts)) {
        const dot = view.dots.find(item => item.id === dotId);
        if (!dot) throw new Error('mcp_scope_denied');
        for (const [connectionID, draft] of Object.entries(connections)) {
            const connection = view.connections.find(item => item.id === connectionID);
            if (!connection) throw new Error('mcp_scope_denied');
            if (dot.connectionIDs.includes(connectionID) !== draft.selected) return { action: 'bind', dotId,
                connectionIDs: draft.selected ? [...dot.connectionIDs, connectionID] : dot.connectionIDs.filter(id => id !== connectionID) };
        }
    }
}

export function DotsMcpPanel({ sessionId, dotId, current }: { sessionId: string; dotId?: string; current: () => boolean }) {
    const { theme } = useUnistyles();
    const [view, setView] = React.useState<DotsMcpView | null>(null), [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null), [notice, setNotice] = React.useState<string | null>(null);
    const [editing, setEditing] = React.useState<string | null>(null), [name, setName] = React.useState('');
    const [raw, setRaw] = React.useState(httpExample), [form, setForm] = React.useState(false);
    const [token, setToken] = React.useState(''), [clearToken, setClearToken] = React.useState(false), [storedToken, setStoredToken] = React.useState(false);
    const [drafts, setDrafts] = React.useState<SelectionDraft>({}), [needsRefresh, setNeedsRefresh] = React.useState(false);
    const [expanded, setExpanded] = React.useState<string | null>(null);
    const [showSharedDetails, setShowSharedDetails] = React.useState(false);
    const [feedback, setFeedback] = React.useState<Feedback | null>(null);
    const [needsToken, setNeedsToken] = React.useState(false);
    const retrySelection = React.useRef<{ drafts: SelectionDraft; revision: number } | null>(null);
    const desired = React.useRef<SelectionDraft>({}), confirmed = React.useRef<DotsMcpView | null>(null);
    const requiresReconciliation = React.useRef(false);
    const epoch = React.useRef(0), inFlight = React.useRef(false), savingSelection = React.useRef(false);
    const run = React.useCallback(async (mutation?: DotsMcpMutation, revision?: number, selection = false) => {
        if (inFlight.current || !current() || (requiresReconciliation.current && (mutation || selection))) return;
        const version = epoch.current; inFlight.current = true; savingSelection.current = selection;
        setBusy(true); setError(null); setNotice(null);
        const saving = mutation?.action === 'save' ? mutation : undefined;
        if (saving) setFeedback({ connectionID: saving.connectionID ?? null, phase: 'saving', text: '正在保存' });
        else if (!selection && mutation) setFeedback(null);
        const settled = (phase: Feedback['phase'], text: string) => setFeedback(previous => previous ? { ...previous, phase, text } : previous);
        const accept = (result: DotsMcpView) => { confirmed.current = result; setView(result); };
        try {
            await sync.ensureSessionReady(sessionId);
            if (version !== epoch.current || !current()) return;
            if (selection) {
                let publicationPending = false;
                // One in-flight write. Re-plan after each ACK so later clicks supersede unsent work.
                while (confirmed.current) {
                    const next = nextSelectionMutation(confirmed.current, desired.current);
                    if (!next) break;
                    const result = await requestDotsMcp(sessionId, { ...next, revision: confirmed.current.revision, requestId: randomUUID() });
                    if (version !== epoch.current || !current()) return;
                    const dot = result.dots.find(item => item.id === next.dotId);
                    if (result.revision <= confirmed.current.revision || !dot || !sameIDs(dot.connectionIDs, next.connectionIDs)) {
                        throw new Error('mcp_response_unconfirmed');
                    }
                    publicationPending = Boolean(result.gatewayRefreshPending);
                    accept(result);
                }
                desired.current = {}; setDrafts({}); retrySelection.current = null;
                settled('saved', publicationPending ? '已保存，等待宿主同步。' : '已保存。');
            } else {
                const result = await requestDotsMcp(sessionId, mutation ? { ...mutation, revision: revision!, requestId: randomUUID() } : { action: 'list' });
                if (version !== epoch.current || !current()) return;
                if (saving && result.revision <= revision!) throw new Error('mcp_response_unconfirmed');
                accept(result); requiresReconciliation.current = false; setNeedsRefresh(false);
                if (!mutation) setFeedback(previous => previous?.phase === 'unconfirmed'
                    ? { ...previous, text: '回执待确认。已刷新当前记录，请核对后继续。' } : previous);
                if (saving) {
                    settled('saved', result.gatewayRefreshPending ? '已保存，等待宿主同步。' : '已保存。');
                    setForm(false); setRaw(httpExample); setName(''); setEditing(null); setToken(''); setClearToken(false); setStoredToken(false); setNeedsToken(false);
                } else if (mutation) setNotice(mutation.action === 'check' ? '已更新检查结果。' : result.gatewayRefreshPending ? '已保存，等待宿主同步。' : '已保存。');
            }
        } catch (failure) {
            if (version === epoch.current && current()) {
                // An unconfirmed write may already have committed. Never retry it or
                // submit further edits with a guessed revision; a read must reconcile it.
                const code = failure instanceof Error ? failure.message : '';
                const conflict = code === 'mcp_revision_changed';
                const uncertain = ['mcp_transport_unconfirmed', 'mcp_response_unconfirmed', 'mcp_operation_failed', 'mcp_request_conflict'].includes(code);
                if (uncertain || conflict) { requiresReconciliation.current = true; setNeedsRefresh(true); }
                if (saving || selection) {
                    const reenterToken = typeof saving?.token === 'string';
                    if (reenterToken) setNeedsToken(true);
                    const prefix = uncertain ? '回执待确认。' : '保存失败。';
                    settled(uncertain ? 'unconfirmed' : conflict ? 'conflict' : 'failed', `${prefix}${dotsMcpError(failure)}${reenterToken ? '请重新填写本次 Token。' : ''}`);
                    if (selection && !uncertain && !conflict && confirmed.current) {
                        retrySelection.current = { drafts: desired.current, revision: confirmed.current.revision };
                    }
                } else setError(dotsMcpError(failure));
                desired.current = {}; setDrafts({}); setToken('');
            }
        } finally { if (version === epoch.current) { inFlight.current = false; savingSelection.current = false; setBusy(false); } }
    }, [current, sessionId]);
    React.useEffect(() => {
        desired.current = {}; setDrafts({}); confirmed.current = null; setView(null);
        retrySelection.current = null; setFeedback(null); setExpanded(null);
        setForm(false); setEditing(null); setName(''); setRaw(httpExample); setToken(''); setNeedsToken(false); setClearToken(false); setStoredToken(false);
        inFlight.current = false; savingSelection.current = false; setBusy(false); requiresReconciliation.current = false; setNeedsRefresh(false);
        void run();
        return () => { epoch.current++; };
    }, [run, dotId]);
    const select = (targetDot: string, connectionID: string, selected: boolean) => {
        if (!current() || requiresReconciliation.current || (inFlight.current && !savingSelection.current)) return;
        desired.current = { ...desired.current, [targetDot]: { ...desired.current[targetDot], [connectionID]: { selected } } };
        retrySelection.current = null;
        setDrafts(desired.current); setNotice(null); setError(null);
        setFeedback({ connectionID, phase: 'saving', text: '正在保存选择' });
        if (!inFlight.current) void run(undefined, undefined, true);
    };
    React.useEffect(() => {
        if (Platform.OS === 'ios' && feedback) AccessibilityInfo.announceForAccessibility(feedback.text);
    }, [feedback]);
    const selectionPending = Object.keys(drafts).length > 0;
    const selectionDisabled = needsRefresh || (busy && !selectionPending);
    React.useEffect(() => {
        const clear = () => setToken('');
        const subscription = AppState.addEventListener('change', state => { if (state !== 'active') clear(); });
        const visibility = () => { if (document.visibilityState !== 'visible') clear(); };
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibility);
        return () => { subscription.remove(); if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibility); };
    }, []);
    const mutate = (mutation: DotsMcpMutation) => { if (view) void run(mutation, view.revision); };
    const text = { color: theme.colors.text, lineHeight: 22 };
    const muted = { color: theme.colors.textSecondary, fontSize: 13, lineHeight: 20 };
    const input = { color: theme.colors.text, borderColor: theme.colors.divider, borderWidth: 1, padding: 12, borderRadius: 8 };
    const button = (label: string, action: () => void, blocked = false, saving = false) => {
        const disabled = blocked || busy || (needsRefresh && label !== '刷新 MCP 连接' && label !== '取消 MCP 编辑');
        return <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, busy: saving }} aria-busy={saving}
            onPress={action} disabled={disabled} style={{ paddingHorizontal: 12, paddingVertical: 10, borderRadius: 8, minHeight: 44,
                flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: theme.colors.surfaceHigh, opacity: disabled && !saving ? 0.5 : 1 }}>
            {saving && <ActivityIndicator size="small" />}<Text style={[text, { flexShrink: 1 }]}>{label === '刷新 MCP 连接' ? '刷新' : label === '添加 MCP 服务' ? '添加' : label.split(' MCP：')[0]}</Text>
        </Pressable>;
    };
    const saveNotice = (connectionID: string | null) => <Text role="status" aria-live="polite" accessibilityLiveRegion="polite" aria-atomic
        style={[muted, (!feedback || feedback.connectionID !== connectionID || (feedback.phase === 'saving' && form)) &&
            { position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 }]}>
        {feedback?.connectionID === connectionID ? feedback?.text : ''}
    </Text>;
    const dots = (view?.dots.filter(dot => !dotId || dot.id === dotId) ?? []).map(dot => {
        const choices = drafts[dot.id];
        if (!choices) return dot;
        let connectionIDs = dot.connectionIDs;
        for (const [id, choice] of Object.entries(choices)) {
            connectionIDs = choice.selected ? [...connectionIDs.filter(item => item !== id), id] : connectionIDs.filter(item => item !== id);
        }
        return { ...dot, connectionIDs };
    });
    const connections = view?.connections ?? [];
    const missingEdit = Boolean(editing && !view?.connections.some(connection => connection.id === editing));
    const saveBlocked = needsToken || missingEdit || feedback?.phase === 'unconfirmed' || feedback?.phase === 'conflict';
    const editor = <View style={{ gap: 10 }}>
            <TextInput accessibilityLabel="MCP 名称" placeholder="服务名称" value={name} onChangeText={setName} editable={!busy} maxLength={80} style={input} />
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{button('HTTP 配置示例', () => setRaw(httpExample))}{button('stdio 配置示例', () => setRaw(stdioExample))}</View>
            <Text style={muted}>填写单个 HTTP 或 stdio 服务的 JSON。stdio 命令会在宿主上运行。</Text>
            <Text style={muted}>enabled_tools 限定可用工具。tool_policy 支持 read（读取）、confirm（确认）、allow（直接执行）和 deny（禁用）。</Text>
            <TextInput accessibilityLabel="MCP JSON 配置" multiline value={raw} onChangeText={setRaw} editable={!busy} maxLength={20000}
                autoCapitalize="none" autoCorrect={false} style={{ ...input, minHeight: 170, textAlignVertical: 'top' }} />
            {view?.capabilities?.storedToken === 1 ? <>
                <Text style={muted}>{storedToken ? 'Token 已加密保存。留空保留，填写新 Token 可替换。' : '无需认证时留空。'}请填写 Token 本身，不含 Bearer 前缀。</Text>
                <TextInput accessibilityLabel="MCP Token" placeholder={storedToken ? '已保存（留空保留）' : '粘贴服务 Token（可选）'} value={token} onChangeText={value => { setToken(value); if (value.trim()) { setClearToken(false); setNeedsToken(false); } }}
                    secureTextEntry editable={!busy} maxLength={8192} autoCapitalize="none" autoCorrect={false} style={input} />
                {storedToken && <Pressable accessibilityRole="checkbox" accessibilityLabel="清除已保存 Token" accessibilityState={{ checked: clearToken, disabled: busy }} aria-checked={clearToken}
                    disabled={busy} onPress={() => { setClearToken(!clearToken); setToken(''); if (!clearToken) setNeedsToken(false); }} style={{ padding: 12, minHeight: 44 }}><Text style={text}>{clearToken ? '☑' : '☐'} 清除已保存 Token（保存后生效）</Text></Pressable>}
            </> : <Text style={muted}>宿主版本尚不支持直接保存 Token，请更新宿主后刷新。</Text>}
            {button(feedback?.phase === 'saving' ? '正在保存' : '检查并保存 MCP', () => {
                if (saveBlocked) return;
                try {
                    const config: unknown = JSON.parse(raw);
                    if (!name.trim() || !config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
                    if ('url' in config && isControlEndpoint(config.url)) {
                        setError('机主可直接在对话中指定电脑和目录。'); return;
                    }
                    mutate({ action: 'save', ...(editing ? { connectionID: editing } : {}), name: name.trim(), config: config as Record<string, unknown>,
                        ...(token.trim() ? { token: token.trim() } : clearToken ? { token: null } : {}) });
                } catch { setError('请填写名称和有效的 JSON 配置对象。'); }
            }, saveBlocked, feedback?.phase === 'saving')}{button('取消 MCP 编辑', () => { setForm(false); setRaw(httpExample); setName(''); setToken(''); setClearToken(false); setStoredToken(false); setNeedsToken(false); setFeedback(null); })}
        </View>;
    const currentDotView = Boolean(dotId);
    const confirmedDot = currentDotView ? view?.dots.find(dot => dot.id === dotId) : undefined;
    return <View style={{ gap: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <Text accessibilityRole="header" style={{ ...text, fontSize: 17, fontWeight: '600' }}>MCP 服务</Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
                {button('刷新 MCP 连接', () => void run())}
                {view && button('添加 MCP 服务', () => { setForm(true); setEditing(null); setName(''); setRaw(httpExample); setError(null); setToken(''); setClearToken(false); setStoredToken(false); setNeedsToken(false); setFeedback(null); })}
            </View>
        </View>
        <Text style={muted}>{currentDotView ? '工具授权属于当前 Dot。连接配置由工作台共享。'
            : '选择服务，为需要使用它的 Dot 开启工具。'}</Text>
        {busy && !feedback && <ActivityIndicator />}{error && <Text accessibilityRole="alert" style={{ ...text, color: '#b04b36' }}>{error}</Text>}
        {needsRefresh && <Text style={muted}>保存结果待核对，请刷新 MCP 连接后继续修改。</Text>}
        {notice && <Text accessibilityLiveRegion="polite" style={text}>{notice}</Text>}
        {form && (!editing || missingEdit) && editor}
        {form && missingEdit && <Text style={muted}>这条连接已从宿主移除，当前草稿可复制。</Text>}
        {saveNotice(missingEdit ? editing : null)}
        {connections.map(connection => {
            const open = expanded === connection.id;
            const endpoint = typeof connection.config.url === 'string' ? connection.config.url : 'stdio · ' + String(connection.config.command);
            const bound = dots.filter(dot => dot.connectionIDs.includes(connection.id)).length;
            const dotAccess = !confirmedDot ? '当前 Dot 的授权不可用' : confirmedDot.connectionIDs.includes(connection.id)
                ? '当前 Dot 已绑定' : '当前 Dot 未绑定';
            return <View key={connection.id} style={{ borderWidth: 1, borderColor: theme.colors.divider, borderRadius: 10 }}>
                <Pressable accessibilityRole="button" accessibilityLabel={`查看 MCP：${connection.name}`} accessibilityState={{ expanded: open }} aria-expanded={open}
                    disabled={form || busy} onPress={() => { setExpanded(open ? null : connection.id); setShowSharedDetails(false); }}
                    style={{ paddingHorizontal: 12, paddingVertical: 6, minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                        <Text numberOfLines={1} style={{ ...text, fontWeight: '600' }}>{connection.name}</Text>
                        <Text numberOfLines={2} style={muted}>{typeof connection.config.url === 'string' ? 'HTTP' : 'stdio'} · {currentDotView ? dotAccess : `${bound} 个 Dot`} · {connection.tools.length} 个工具</Text>
                    </View>
                    <Text numberOfLines={1} style={muted}>{!connection.enabled ? '已停用' : connection.error ? '检查失败' : connection.checkedAt ? '上次检查通过' : '尚未检查'}</Text>
                    <Text accessible={false} style={muted}>{open ? '⌃' : '⌄'}</Text>
                </Pressable>
                {open && <View style={{ padding: 12, gap: 10, borderTopWidth: 1, borderColor: theme.colors.divider }}>
                    {form && editing === connection.id && editor}
                    {saveNotice(connection.id)}
                    {(!form || editing !== connection.id) && <>
                        {connection.error && <Text style={{ ...text, color: '#b04b36' }}>{dotsMcpError(new Error(connection.error))}</Text>}
                        {(!currentDotView || showSharedDetails) && <>
                            <Text selectable style={muted}>{endpoint}</Text>
                            <Text style={muted}>最近检查：{connection.checkedAt ? new Date(connection.checkedAt).toLocaleString() : '尚未检查'}{'\n'}工具（{connection.tools.length}）：{connection.tools.map(tool => tool.name).join('、') || '无'}</Text>
                            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                {button(`检查 MCP：${connection.name}`, () => mutate({ action: 'check', connectionID: connection.id }))}
                                {button(`编辑 MCP：${connection.name}`, () => { setForm(true); setEditing(connection.id); setName(connection.name); setRaw(JSON.stringify(connection.config, null, 2)); setToken(''); setClearToken(false); setStoredToken(Boolean(connection.tokenConfigured)); setNeedsToken(false); setFeedback(null); })}
                                {button(`${connection.enabled ? '停用' : '启用'} MCP：${connection.name}`, () => mutate({ action: 'enable', connectionID: connection.id, enabled: !connection.enabled }))}
                                {button(`删除 MCP：${connection.name}`, () => mutate({ action: 'delete', connectionID: connection.id }))}
                            </View>
                        </>}
                        {dots.map(dot => {
                            const selected = dot.connectionIDs.includes(connection.id);
                            return <View key={dot.id} style={{ gap: 4 }}>
                                <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
                                    <Pressable accessibilityRole="checkbox"
                                            accessibilityLabel={`为 ${dot.name} 启用 MCP ${connection.name}`} accessibilityState={{ checked: selected, disabled: selectionDisabled }}
                                            aria-checked={selected} disabled={selectionDisabled} onPress={() => select(dot.id, connection.id, !selected)}
                                            style={{ padding: 12, minHeight: 44 }}>
                                            <Text style={text}>{selected ? '☑' : '☐'} {dot.name}</Text>
                                    </Pressable>
                                </View>
                            </View>;
                        })}
                        {currentDotView && button(showSharedDetails ? '收起共享连接设置' : '管理共享连接', () => setShowSharedDetails(value => !value))}
                    </>}
                    {feedback?.connectionID === connection.id && feedback.phase === 'failed' && retrySelection.current?.revision === view?.revision &&
                        button('重试保存选择', () => {
                            const retry = retrySelection.current;
                            if (inFlight.current || requiresReconciliation.current || !retry || retry.revision !== confirmed.current?.revision || !current()) return;
                            desired.current = retry.drafts; retrySelection.current = null;
                            setDrafts(desired.current);
                            setFeedback({ connectionID: connection.id, phase: 'saving', text: '正在保存选择' });
                            void run(undefined, undefined, true);
                        })}
                </View>}
            </View>;
        })}
        {!!view && !view.connections.length && <Text style={muted}>尚未配置 MCP 服务。</Text>}
        <Text style={muted}>工具变更在下一轮对话生效。</Text>
    </View>;
}

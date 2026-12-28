import * as React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import type { DotTodoScope } from '@/sync/dotTodos';
import {
    listCredentials, viewCredential, saveCredential, deleteCredential, purposes, scopes,
    type Credential, type CredentialForm, type CredentialList,
} from '@/sync/dotCredentials';

const empty: CredentialForm = { name: '', value: '', address: '', note: '', account: '', scope: 'dot', purpose: 'login' };

export function DotCredentials({ scope, mode, reference }: {
    scope: DotTodoScope; mode: 'manage' | 'pick' | 'history'; reference: (item: Credential) => void;
}) {
    const pick = mode === 'pick';
    const { theme: { colors } } = useUnistyles();
    const [list, setList] = React.useState<CredentialList>();
    const [query, setQuery] = React.useState('');
    const [row, setRow] = React.useState<Credential>();
    const [form, setForm] = React.useState<CredentialForm>();
    const [visible, setVisible] = React.useState(false);
    const [removing, setRemoving] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [notice, setNotice] = React.useState('');
    const run = async (fn: () => Promise<void>) => {
        setBusy(true);
        setNotice('');
        try { await fn(); }
        catch (err) { setNotice(err instanceof Error ? err.message : '操作未确认'); }
        finally { setBusy(false); }
    };
    const refresh = async () => setList(await listCredentials(scope));
    React.useEffect(() => { void run(refresh); }, [scope]);
    const reset = (item?: CredentialForm, entry?: Credential) => {
        setForm(item); setRow(entry); setNotice(''); setRemoving(false); setVisible(false);
    };
    const muted = { color: colors.textSecondary, fontSize: 13, lineHeight: 19 };
    const body = { color: colors.text, fontSize: 15 };
    const inline = { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 } as const;
    const button = (label: string, press: () => void, selected = false, disabled = false) => (
        <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} disabled={busy || disabled}
            accessibilityState={{ selected, disabled: busy || disabled }} onPress={press}
            style={{ paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, opacity: busy || disabled ? 0.45 : 1,
                backgroundColor: selected ? colors.button.primary.background : colors.surfaceHigh }}>
            <Text style={{ ...body, color: selected ? colors.button.primary.tint : colors.text }}>{label}</Text>
        </Pressable>
    );
    const field = (label: string, key: 'name' | 'value' | 'address' | 'account' | 'note', limit: number) => (
        <TextInput accessibilityLabel={label} placeholder={label} placeholderTextColor={colors.textSecondary}
            autoCapitalize="none" autoComplete="off" autoCorrect={false} spellCheck={false} importantForAutofill="no"
            maxLength={limit} secureTextEntry={key === 'value' && !visible} value={form?.[key]} editable={!busy}
            onChangeText={value => setForm(f => f && ({ ...f, [key]: value }))}
            style={{ ...body, borderRadius: 10, padding: 12, borderWidth: 1, borderColor: colors.divider }} />
    );
    const matches = list?.items.filter(r => r.name.toLowerCase().includes(query.trim().toLowerCase()));
    return <View testID="dot-credentials" style={{ gap: 12 }}>
        {mode !== 'history' && (form ? <>
            <Text style={muted}>名称会出现在对话与工作记录中，请勿填写密码或 Token。</Text>
            {field('名称（必填）', 'name', 64)}
            {field('敏感值（必填）', 'value', 4096)}
            <View style={inline}>
                {button(visible ? '隐藏' : '显示', () => setVisible(!visible))}
                {button('复制值', () => void run(async () => {
                    const clipboard = await import('expo-clipboard');
                    try { setNotice(await clipboard.setStringAsync(form.value) ? '已复制到系统剪贴板' : '复制失败'); }
                    catch { setNotice('复制失败'); }
                }), false, !form.value)}
            </View>
            <View style={inline}>{button('测试登录', () => setForm({ ...form, purpose: 'login' }), form.purpose === 'login')}
                {button('API Token', () => setForm({ ...form, purpose: 'bearer' }), form.purpose === 'bearer')}</View>
            {field('目标地址（可选）', 'address', 512)}
            {field('账号（可选）', 'account', 200)}
            {field('备注（可选）', 'note', 1000)}
            <View style={inline}>{(Object.keys(scopes) as Credential['scope'][]).map(s =>
                button(scopes[s], () => setForm({ ...form, scope: s }), form.scope === s))}</View>
            <Text style={muted}>{form.scope === 'once' ? '首次派活即失效，未使用时一小时后过期。' :
                form.scope === 'shared' ? '本人在这个工作区的所有 Dot 都能查看和使用。' : '仅这个 Dot 可见。'}
                {form.purpose === 'login' ? ' 登录需账号与 HTTPS 表单接口，使用 username 和 password，成功需返回 authenticated 为 true。' :
                    ' 向指定 HTTPS 接口发送 Bearer GET，仅核对成功状态码。'} 不跟随跳转。</Text>
            <View style={inline}>
                {button('保存凭据', () => void run(async () => {
                    await saveCredential(scope, form, list!.version, row);
                    reset(); setQuery(''); setList(undefined); await refresh();
                }), true, !form.name.trim() || !form.value.trim())}
                {button('返回列表', () => reset())}
                {row && button(removing ? '确认删除' : '删除', () => {
                    if (!removing) { setRemoving(true); return; }
                    void run(async () => { await deleteCredential(scope, row); reset(); setQuery(''); setList(undefined); await refresh(); });
                })}
            </View>
        </> : <>
            <View style={inline}>
                <TextInput accessibilityLabel="搜索凭据" placeholder="搜索名称" placeholderTextColor={colors.textSecondary}
                    value={query} onChangeText={setQuery} style={{ ...body, flex: 1, padding: 10, borderRadius: 10, backgroundColor: colors.surfaceHigh }} />
                {button('新建凭据', () => reset(empty), true, !list)}
            </View>
            <Text style={muted}>{pick ? '选择后只把名称和用途放入输入框，发送时由宿主执行。' :
                '加密保存在宿主。用「引用」发起单次任务，输入框中只显示名称与用途。'}</Text>
            {!matches?.length && !busy && <Text style={body}>{query ? '没有匹配的凭据' : '暂无凭据'}</Text>}
            {matches?.map(r => <View key={r.id} style={{ gap: 6, paddingVertical: 10, borderBottomWidth: 1, borderColor: colors.divider }}>
                <Text style={{ ...body, fontWeight: '600' }}>{r.name}</Text>
                <Text style={muted}>{scopes[r.scope]} · {purposes[r.purpose]} · ••••••••</Text>
                {!!r.address && <Text style={muted}>{r.address}</Text>}
                <View style={inline}>
                    {button('引用', () => reference(r), pick)}
                    {button('查看与编辑', () => void run(async () => reset((await viewCredential(scope, r)).item, r)))}
                </View>
            </View>)}
        </>)}
        {!form && <>
            {mode === 'history' && list && !list.work.length && <Text style={muted}>本次会话暂无凭据任务</Text>}
            {!!list?.work.length && <Text style={body}>本次会话的凭据任务</Text>}
            {list?.work.slice().reverse().map((w, i) => <Text key={i} style={muted}>{w.name} · {purposes[w.purpose]} · {
                w.status === 'passed' ? '成功' : w.status === 'failed' ? '未通过' : '结果待确认'
            }</Text>)}
            {button('刷新', () => void run(refresh))}
        </>}
        {!!notice && <Text accessibilityLiveRegion="polite" style={body}>{notice}</Text>}
        {busy && <Text style={muted}>处理中…</Text>}
    </View>;
}

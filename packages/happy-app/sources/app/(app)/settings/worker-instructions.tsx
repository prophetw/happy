import * as React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { DOT_WORKER_INSTRUCTIONS_MAX_LENGTH, type DotWorkerInstructions } from '@slopus/happy-wire';
import { useAuth } from '@/auth/AuthContext';
import { ItemList } from '@/components/ItemList';
import { getServerUrl } from '@/sync/serverConfig';
import { saveDotWorkerInstructions, useDotWorkerInstructions } from '@/sync/dotGlobalInstructions';

function normalize(text: string): string {
    return text.trim() ? text : '';
}

function Editor({ server, token }: { server: string; token: string }) {
    const { theme: { colors } } = useUnistyles();
    const { value, reload, acceptSaved } = useDotWorkerInstructions(server, token);
    const [draft, setDraft] = React.useState<{ base: DotWorkerInstructions; text: string }>();
    const [conflict, setConflict] = React.useState<DotWorkerInstructions>();
    const [status, setStatus] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const pending = React.useRef(false);
    const base = draft?.base ?? value;
    const text = draft?.text ?? base?.text ?? '';
    const normalizedText = normalize(text);
    const normalizedBase = base ? normalize(base.text) : '';
    const tooLong = text.length > DOT_WORKER_INSTRUCTIONS_MAX_LENGTH;
    const unchanged = normalizedText === normalizedBase;
    const latest = draft && value && value.version > (conflict?.version ?? draft.base.version) ? value : conflict;
    const save = async () => {
        if (!base || pending.current || latest || tooLong || unchanged) return;
        pending.current = true;
        setSaving(true);
        setStatus('');
        try {
            const result = await saveDotWorkerInstructions(server, token, base.version, normalizedText);
            if (result.saved) {
                acceptSaved(result.current);
                setDraft(undefined);
                setConflict(undefined);
                setStatus('已保存，对账号下各 Dot 后续新派发的工作项生效（已有请求仍沿用原冻结版本）。');
            } else {
                setConflict(result.current);
                setStatus('接单指令已在别处修改，你的草稿已保留。');
            }
        } catch {
            setStatus('暂时无法确认保存结果，草稿已保留。可以重试。');
        } finally { pending.current = false; setSaving(false); }
    };
    const button = (label: string, action: () => void, disabled = false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={action}
            style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start', paddingHorizontal: 14, borderRadius: 8,
                backgroundColor: colors.surfaceHigh, opacity: disabled ? 0.5 : 1 }}>
            <Text style={{ color: colors.text, fontWeight: '600' }}>{label}</Text>
        </Pressable>;
    return <ItemList>
        <View style={{ padding: 18, gap: 12 }}>
            <Text style={{ color: colors.textSecondary, fontSize: 15, lineHeight: 23 }}>
                仅发给派发出去的接单 Agent，作为当前 Happy 账号默认附带的执行指导。留空保存即可清空，派发时不附带此区块；仅作执行参考，不改变 Dot 职责，也不授予或改变执行器原生配置、权限、项目或机器边界。新任务首次派发时冻结当前版本。
            </Text>
            {base && <Text testID="worker-instructions-version" style={{ color: colors.textSecondary, fontSize: 13 }}>
                {base.version >= 0 && normalize(base.text)
                    ? `当前已保存 · v${base.version}`
                    : base.version >= 0
                        ? `当前已清空（v${base.version}）`
                        : '尚未设置（留空即不附）'}
            </Text>}
            {base ? <>
                <TextInput testID="worker-instructions-input" accessibilityLabel="账号级接单指令原文" value={text} multiline
                    editable={!saving} textAlignVertical="top" onChangeText={next => { setDraft({ base, text: next }); setStatus(''); }}
                    style={{ minHeight: 200, maxHeight: 360, padding: 12, borderWidth: 1, borderColor: colors.divider,
                        borderRadius: 8, color: colors.text, backgroundColor: colors.surfaceHigh, fontSize: 16, lineHeight: 24 }} />
                {latest && <>
                    <Text style={{ color: colors.textSecondary }}>当前已保存的接单指令（{latest.version >= 0 ? `v${latest.version}` : '未设置'}）</Text>
                    <Text selectable style={{ color: colors.text }}>{latest.text || '（空）'}</Text>
                    {button('以最新版本为基准保留草稿', () => {
                        setDraft({ base: latest, text }); setConflict(undefined); setStatus('');
                    })}
                </>}
                {tooLong && <Text accessibilityRole="alert" style={{ color: colors.textSecondary }}>
                    原文过长，请缩短至 {DOT_WORKER_INSTRUCTIONS_MAX_LENGTH} 字以内再保存。
                </Text>}
                {button(saving ? '保存中…' : '保存接单指令', () => void save(), saving || Boolean(latest) || tooLong || unchanged)}
            </> : value === null ? button('读取失败，重试', reload)
                : <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>正在读取接单指令…</Text>}
            {status !== '' && <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{status}</Text>}
        </View>
    </ItemList>;
}

export default function WorkerInstructionsScreen() {
    const { credentials, isAuthenticated } = useAuth();
    const server = getServerUrl();
    if (!isAuthenticated || !credentials?.token) return null;
    return <Editor key={JSON.stringify([server, credentials.token])} server={server} token={credentials.token} />;
}

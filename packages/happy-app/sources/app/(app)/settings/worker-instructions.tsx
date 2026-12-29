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
                setStatus('已保存，对所有 Dot 后续派出的新任务生效。');
            } else {
                setConflict(result.current);
                setStatus('通用执行要求已在别处修改，你的草稿已保留。');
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
                所有 Dot 派出的新任务都遵循这些要求。首次派发时确定版本，不影响已有任务或权限。留空保存即可清空。
            </Text>
            {base && <Text testID="worker-instructions-version" style={{ color: colors.textSecondary, fontSize: 13 }}>
                {base.version >= 0 && normalize(base.text)
                    ? `当前已保存 · v${base.version}`
                    : base.version >= 0
                        ? `当前已清空（v${base.version}）`
                        : '尚未设置（留空即不附）'}
            </Text>}
            {base ? <>
                <TextInput placeholder="例如，修改代码后运行测试，涉及界面调整时提供截图" placeholderTextColor={colors.textSecondary}
                    testID="worker-instructions-input" accessibilityLabel="通用执行要求原文" value={text} multiline
                    editable={!saving} textAlignVertical="top" onChangeText={next => { setDraft({ base, text: next }); setStatus(''); }}
                    style={{ minHeight: 200, maxHeight: 360, padding: 12, borderWidth: 1, borderColor: colors.divider,
                        borderRadius: 8, color: colors.text, backgroundColor: colors.surfaceHigh, fontSize: 16, lineHeight: 24 }} />
                {latest && <>
                    <Text style={{ color: colors.textSecondary }}>当前已保存的通用执行要求（{latest.version >= 0 ? `v${latest.version}` : '未设置'}）</Text>
                    <Text selectable style={{ color: colors.text }}>{latest.text || '（空）'}</Text>
                    {button('以最新版本为基准保留草稿', () => {
                        setDraft({ base: latest, text }); setConflict(undefined); setStatus('');
                    })}
                </>}
                {tooLong && <Text accessibilityRole="alert" style={{ color: colors.textSecondary }}>
                    原文过长，请缩短至 {DOT_WORKER_INSTRUCTIONS_MAX_LENGTH} 字以内再保存。
                </Text>}
                {button(saving ? '保存中…' : '保存通用执行要求', () => void save(), saving || Boolean(latest) || tooLong || unchanged)}
            </> : value === null ? button('读取失败，重试', reload)
                : <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>正在读取通用执行要求…</Text>}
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

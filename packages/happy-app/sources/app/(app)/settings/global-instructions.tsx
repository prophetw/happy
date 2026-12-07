import * as React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH, type DotGlobalInstructions } from '@slopus/happy-wire';
import { useAuth } from '@/auth/AuthContext';
import { ItemList } from '@/components/ItemList';
import { getServerUrl } from '@/sync/serverConfig';
import { saveDotGlobalInstructions, useDotGlobalInstructions } from '@/sync/dotGlobalInstructions';

function Editor({ server, token }: { server: string; token: string }) {
    const { theme: { colors } } = useUnistyles();
    const { value, reload, acceptSaved } = useDotGlobalInstructions(server, token);
    const [draft, setDraft] = React.useState<{ base: DotGlobalInstructions; text: string }>();
    const [conflict, setConflict] = React.useState<DotGlobalInstructions>();
    const [status, setStatus] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const pending = React.useRef(false);
    const base = draft?.base ?? value;
    const text = draft?.text ?? base?.text ?? '';
    const tooLong = text.length > DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH;
    const latest = draft && value && value.version > (conflict?.version ?? draft.base.version) ? value : conflict;
    const save = async () => {
        if (!base || pending.current || latest || tooLong || text === base.text) return;
        pending.current = true;
        setSaving(true);
        setStatus('');
        try {
            const result = await saveDotGlobalInstructions(server, token, base.version, text);
            if (result.saved) {
                acceptSaved(result.current);
                setDraft(undefined);
                setConflict(undefined);
                setStatus('已保存，从各 Dot 的下一轮开始生效。');
            } else {
                setConflict(result.current);
                setStatus('全局指令已在别处修改，你的草稿已保留。');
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
                作用于当前 Happy 账号的所有 Dot（仅给 Dot 自身对话与派单判断，不会自动传给接单 Agent）。各 Dot 在开始新一轮对话时读取最新版本。留空后保存即可清空。
            </Text>
            {base ? <>
                <TextInput accessibilityLabel="全局指令原文" value={text} multiline
                    editable={!saving} textAlignVertical="top" onChangeText={next => { setDraft({ base, text: next }); setStatus(''); }}
                    style={{ minHeight: 200, maxHeight: 360, padding: 12, borderWidth: 1, borderColor: colors.divider,
                        borderRadius: 8, color: colors.text, backgroundColor: colors.surfaceHigh, fontSize: 16, lineHeight: 24 }} />
                {latest && <>
                    <Text style={{ color: colors.textSecondary }}>当前已保存的全局指令</Text>
                    <Text selectable style={{ color: colors.text }}>{latest.text || '（空）'}</Text>
                    {button('以最新版本为基准保留草稿', () => {
                        setDraft({ base: latest, text }); setConflict(undefined); setStatus('');
                    })}
                </>}
                {tooLong && <Text accessibilityRole="alert" style={{ color: colors.textSecondary }}>
                    原文过长，请缩短至 {DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH} 字以内再保存。
                </Text>}
                {button(saving ? '保存中…' : '保存全局指令', () => void save(), saving || Boolean(latest) || tooLong || text === base.text)}
            </> : value === null ? button('读取失败，重试', reload)
                : <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>正在读取全局指令…</Text>}
            {status !== '' && <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{status}</Text>}
        </View>
    </ItemList>;
}

export default function GlobalInstructionsScreen() {
    const { credentials, isAuthenticated } = useAuth();
    const server = getServerUrl();
    if (!isAuthenticated || !credentials?.token) return null;
    return <Editor key={JSON.stringify([server, credentials.token])} server={server} token={credentials.token} />;
}

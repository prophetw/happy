import * as React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { storage, useSession } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { sessionAllow, sessionDeny } from '@/sync/ops';
import { local } from '@/sync/windowsDot';

async function executionFor(dot: string, workspace: string): Promise<string> {
    const { binding } = await local('dot/execution?dot=' + encodeURIComponent(dot));
    return binding && binding.account === storage.getState().profile.id && binding.workspace === workspace
        && typeof binding.execution === 'string' ? binding.execution : '';
}

export function LocalExecutionPermission({ dot, workspace }: { dot: string; workspace: string }) {
    const { theme: { colors } } = useUnistyles();
    const [target, setTarget] = React.useState('');
    const [sending, setSending] = React.useState('');
    const [error, setError] = React.useState('');
    const session = useSession(target);
    React.useEffect(() => {
        let closed = false;
        let timer: ReturnType<typeof setTimeout>;
        async function poll() {
            try {
                if (document.visibilityState !== 'visible') return;
                const next = await executionFor(dot, workspace);
                if (next && !closed) await sync.ensureSessionReady(next);
                if (!closed) setTarget(next);
            } catch { if (!closed) setTarget(''); }
            finally { if (!closed) timer = setTimeout(poll, 2500); }
        }
        void poll();
        return () => { closed = true; clearTimeout(timer); };
    }, [dot, workspace]);

    const pending = Object.entries(session?.agentState?.requests ?? {}).find(([id]) => !session?.agentState?.completedRequests?.[id]);
    if (!pending || !target) return null;
    const [id, request] = pending;
    const raw = JSON.stringify(request.arguments, null, 2);
    const args = request.arguments;
    // Display the full single command verbatim, including the program and all flags.
    // Keep the exact argument structure for patches, multiple argv entries and other tools.
    const command = request.tool === 'CodexBash' && typeof args?.cwd === 'string'
        && Object.keys(args).every(k => k === 'command' || k === 'cwd')
        && Array.isArray(args.command) && args.command.length === 1 && typeof args.command[0] === 'string'
        ? args.command[0] as string : undefined;
    async function respond(approve: boolean) {
        if (sending) return;
        setError('');
        setSending(id);
        try {
            // Re-check the local journal and the exact encrypted request on click.
            if (await executionFor(dot, workspace) !== target) throw Error();
            const state = storage.getState().sessions[target]?.agentState;
            const fresh = state?.requests?.[id];
            if (!fresh || state?.completedRequests?.[id] || fresh.tool !== request.tool
                || JSON.stringify(fresh.arguments, null, 2) !== raw) throw Error();
            if (approve) await sessionAllow(target, id, undefined, undefined, 'approved');
            else await sessionDeny(target, id, undefined, undefined, 'abort');
        } catch { setError('授权状态已变化或连接中断，请核对执行会话。'); }
        finally { setSending(''); }
    }
    return <View style={{ borderWidth: 1, borderColor: colors.divider, borderRadius: 12, padding: 14, gap: 8, backgroundColor: colors.surface }}>
        <Text style={{ color: colors.text, fontSize: 16, fontWeight: '600' }}>本机 Worker 请求授权 · {command ? '运行命令' : request.tool}</Text>
        <ScrollView style={{ maxHeight: 185 }}>
            {!!command && <Text selectable style={{ color: colors.textSecondary, marginBottom: 8 }}>工作目录　{args.cwd}</Text>}
            <Text selectable style={{ fontFamily: 'monospace', fontSize: 14, color: colors.text }}>{command || raw}</Text>
        </ScrollView>
        <Text style={{ color: colors.textSecondary }}>仅在你确认操作和路径符合要求时允许，本次授权不会自动批准后续操作。</Text>
        {!!error && <Text accessibilityRole="alert" style={{ color: '#c44e3a' }}>{error}</Text>}
        <View style={{ flexDirection: 'row', gap: 16 }}>
            <Pressable accessibilityRole="button" disabled={!!sending || !raw} onPress={() => respond(true)}
                style={{ padding: 11, borderRadius: 9, backgroundColor: '#2358bd' }}>
                <Text style={{ color: 'white' }}>{sending ? '正在确认…' : '仅允许这一次'}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" disabled={!!sending} onPress={() => respond(false)} style={{ padding: 11 }}>
                <Text style={{ color: colors.text }}>拒绝并停止</Text>
            </Pressable>
        </View>
    </View>;
}

import * as React from 'react';
import { ActivityIndicator, Pressable, Switch, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { DirectoryPicker } from '@/components/DirectoryPicker';
import { useMachine } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { directoryAccess, dotHostReadError, type DirectoryAccess } from '@/sync/dotHostRead';

type Props = { sessionId: string; dotId?: string; current: () => boolean };

export function DotDirectoryAccess({ sessionId, dotId, current }: Props) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const [data, setData] = React.useState<DirectoryAccess>();
    const [busy, setBusy] = React.useState(true);
    const [error, setError] = React.useState('');
    const [saved, setSaved] = React.useState('');
    const epoch = React.useRef(0);
    const load = React.useCallback(async (id?: string, change?: { machineID: string; revision: number; roots: string[] | null; restoreDirectory?: string }) => {
        if (!current()) return;
        const version = ++epoch.current;
        setBusy(true); setError(''); setSaved('');
        try {
            await sync.ensureSessionReady(sessionId);
            if (!current() || epoch.current !== version) return;
            const next = await directoryAccess(sessionId, change && id
                ? { action: 'set-access', dotId: id, ...change } : { action: 'access', dotId: id });
            if (current() && version === epoch.current) {
                setData(next);
                if (change) setSaved(change.machineID);
            }
        } catch (cause) {
            if (current() && version === epoch.current) setError(dotHostReadError(cause));
        } finally {
            if (current() && version === epoch.current) setBusy(false);
        }
    }, [sessionId, current]);
    React.useEffect(() => {
        void load(dotId);
        return () => { epoch.current++; };
    }, [load, dotId]);
    const muted = { color: c.textSecondary, fontSize: 13, lineHeight: 20 };
    return <View style={{ gap: 10 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text accessibilityRole="header" style={{ color: c.text, fontSize: 17, fontWeight: '600' }}>电脑访问范围</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="刷新目录范围" disabled={busy} onPress={() => void load(data?.dotId ?? dotId)}
                style={{ padding: 10 }}><Text style={{ color: c.textLink }}>刷新</Text></Pressable>
        </View>
        <Text style={muted}>默认使用这台电脑上已有的权限。项目只用于快速定位，添加或移除项目不会改变访问范围。</Text>
        {busy && !data && <ActivityIndicator />}
        {!!data?.dots.length && <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {data.dots.filter(d => !dotId || d.id === dotId).map(d =>
                <Pressable key={d.id} accessibilityRole="button" accessibilityState={{ selected: data.dotId === d.id }}
                    disabled={busy || d.id === data.dotId} onPress={() => void load(d.id)}
                    style={{ borderRadius: 18, paddingHorizontal: 14, paddingVertical: 9,
                        backgroundColor: d.id === data.dotId ? c.surfaceHigh : c.surface }}>
                    <Text style={{ color: d.id === data.dotId ? c.textLink : c.textSecondary, fontWeight: '600' }}>{d.name}</Text>
                </Pressable>)}
        </View>}
        {data && !data.workers.length && <Text style={muted}>{data.dots.length ? '此账号还没有连接电脑。' : '创建 Dot 后可设置访问范围。'}</Text>}
        {data?.workers.map(machine => <MachineAccess key={[data.dotId, machine.machineID, machine.revision].join('/')}
            machine={machine} busy={busy} saved={saved === machine.machineID}
            save={(roots, restoreDirectory) => void load(data.dotId, { machineID: machine.machineID, revision: machine.revision, roots, restoreDirectory })} />)}
        {!!error && <Text accessibilityRole="alert" style={{ color: c.warningCritical }}>{error}</Text>}
    </View>;
}

function MachineAccess({ machine, busy, saved, save }: {
    machine: DirectoryAccess['workers'][number]; busy: boolean; saved: boolean; save: (roots: string[] | null, restoreDirectory?: string) => void;
}) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const [limited, setLimited] = React.useState(machine.roots !== null);
    const [roots, setRoots] = React.useState(machine.roots ?? []);
    const [draft, setDraft] = React.useState('');
    const [restore, setRestore] = React.useState<string>();
    const home = useMachine(machine.machineID)?.metadata?.homeDir;
    const input = React.useRef<TextInput>(null);
    const path = draft.trim();
    const pending = limited ? [...new Set([...roots, ...(path ? [path] : [])])] : null;
    const dirty = JSON.stringify(pending) !== JSON.stringify(machine.roots);
    const text = { color: c.text, fontSize: 14, lineHeight: 21 };
    const muted = { color: c.textSecondary, fontSize: 13, lineHeight: 20 };
    const add = (value: string) => {
        if (value.trim()) setRoots(prev => [...new Set([...prev, value.trim()])]);
        setDraft('');
    };
    const link = (label: string, action: () => void, disabled = false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={busy || disabled}
            onPress={action} style={{ minHeight: 42, justifyContent: 'center', opacity: disabled ? 0.5 : 1 }}>
            <Text style={{ color: c.textLink }}>{label}</Text>
        </Pressable>;
    return <View style={{ borderRadius: 14, borderColor: c.divider, borderWidth: 1, padding: 14, gap: 10 }}>
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <Text style={{ ...text, flex: 1, fontSize: 16, fontWeight: '600' }}>{machine.name}</Text>
            <Text style={muted}>{machine.online ? '在线' : '离线'}</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={{ ...text, flex: 1 }}>仅允许指定目录</Text>
            <Switch accessibilityLabel="仅允许指定目录" value={limited} disabled={busy} onValueChange={setLimited} />
        </View>
        {limited && <>
            <Text style={muted}>范围包含子目录。Windows 原生 Worker 不能隔离目录，保存限制后会阻止新派活。仍在授权范围内的原任务可继续读取回执。</Text>
            {roots.map((root, index) => <View key={root} style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
                <Text selectable style={{ ...text, flex: 1 }}>{root}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel={'移除目录 ' + root} disabled={busy}
                    onPress={() => setRoots(roots.filter((_, i) => index !== i))} style={{ paddingVertical: 10 }}>
                    <Text style={{ color: c.textLink }}>移除</Text>
                </Pressable>
            </View>)}
            {roots.length < 16 && <>
                <TextInput ref={input} accessibilityLabel="允许的目录路径" placeholder="输入绝对路径" value={draft} onChangeText={setDraft}
                    placeholderTextColor={c.textSecondary} autoCapitalize="none" autoCorrect={false} editable={!busy} maxLength={4096}
                    style={{ ...text, paddingHorizontal: 12, borderWidth: 1, borderColor: c.divider, minHeight: 44, borderRadius: 8 }} />
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 10 }}>
                    {link('添加目录', () => add(path), !path || roots.includes(path))}
                    {!busy && machine.online && home && <DirectoryPicker machineId={machine.machineID} machineKey={machine.machineID} machineName={machine.name}
                        homeDir={home} initialPath={roots[0] ?? home} recentPaths={[]} onSelectDirectory={add}
                        onSelectRecent={add} onRequestCustomPath={() => input.current?.focus()} />}
                </View>
            </>}
            {!pending?.length && <Text style={muted}>未选择目录。保存后将禁止此 Dot 访问这台电脑的所有目录。</Text>}
        </>}
        {machine.denied.map(dir => <View key={dir}>
            <Text style={muted}>已撤销访问 · {dir}</Text>
            {restore === dir ? <>
                <Text style={muted}>恢复后仍遵守当前目录范围。旧凭据保持失效。</Text>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    {link('确认恢复访问', () => save(machine.roots, dir), dirty)}
                    {link('取消', () => setRestore(undefined))}
                </View>
            </> : link('恢复此目录访问', () => setRestore(dir), dirty)}
        </View>)}
        {dirty ? <Pressable accessibilityRole="button" accessibilityLabel="保存访问范围" disabled={busy}
            onPress={() => save(pending)} style={{ backgroundColor: c.surfaceHigh, borderRadius: 10, padding: 14, alignItems: 'center' }}>
            <Text style={{ color: c.textLink, fontWeight: '600' }}>{busy ? '保存中…' : '保存访问范围'}</Text>
        </Pressable> : <Text accessibilityLiveRegion="polite" style={muted}>{saved ? '已保存 · ' : ''}{limited ? '已限制到 ' + roots.length + ' 个目录' : machine.denied.length ? '沿用本机权限，保留上述撤销' : '沿用本机权限'}</Text>}
    </View>;
}

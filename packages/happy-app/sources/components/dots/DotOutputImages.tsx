import * as React from 'react';
import { ActivityIndicator, FlatList, Modal, Platform, Pressable, ScrollView, Text, View, useWindowDimensions, type ViewToken } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { AttachmentImagePreview } from '@/components/AttachmentImagePreview';
import { useAttachmentImage } from '@/hooks/useAttachmentImage';
import { sync } from '@/sync/sync';
import { storage } from '@/sync/storage';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { readTestloopDotsMetadata, type OutputImage } from '@/sync/testloopDots';
import { accountOutputPage, type OutputWorkspace, type RecentOutput } from '@/sync/dotsWorkspaceRead';

function OutputTile({ sessionId, image, grid }: { sessionId: string; image: OutputImage; grid?: boolean }) {
    const { theme: { colors } } = useUnistyles();
    const [preview, setPreview] = React.useState(false);
    const [retry, setRetry] = React.useState(0);
    const [visible, setVisible] = React.useState(Platform.OS !== 'web' || typeof IntersectionObserver === 'undefined');
    const target = React.useRef<View>(null);
    React.useEffect(() => {
        if (Platform.OS !== 'web' || !target.current || typeof IntersectionObserver === 'undefined') return;
        const observer = new IntersectionObserver(entries => setVisible(entries[0].isIntersecting));
        observer.observe(target.current as unknown as Element);
        return () => observer.disconnect();
    }, []);
    const ref = (visible || preview) && image.ref.startsWith(`sessions/${sessionId}/attachments/`) ? image.ref : undefined;
    const { uri, error } = useAttachmentImage(sessionId, retry ? undefined : ref);
    React.useEffect(() => { if (retry) setRetry(0); }, [retry]);
    return <View ref={target} style={{ borderRadius: 10, overflow: 'hidden', aspectRatio: grid ? 1.35 : 1.5,
        width: '100%', backgroundColor: colors.surfaceHigh }}>
        <Pressable disabled={error === 'missing'} accessibilityRole="button" accessibilityLabel={error ? '重试加载图片' : '放大图片 ' + image.name}
            style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}
            onPress={() => uri ? setPreview(true) : setRetry(1)}>
            {uri ? <Image testID="dot-output-image" source={{ uri }} style={{ width: '100%', height: '100%' }}
                contentFit={grid ? 'cover' : 'contain'} /> : error
                ? <Text style={{ padding: 8, textAlign: 'center', fontSize: 13, color: colors.textSecondary }}>
                    {error === 'missing' ? '原执行会话已删除' : '图片不可用，原会话可能已删除 · 重试'}
                </Text> : visible && <ActivityIndicator />}
        </Pressable>
        {preview && uri && <AttachmentImagePreview uri={uri} name={image.name} onClose={() => setPreview(false)} />}
    </View>;
}

export function DotOutputImages({ sessionId, images, turn }: { sessionId?: string | null; images?: OutputImage[]; turn?: string | null }) {
    const { theme: { colors } } = useUnistyles();
    if (!sessionId || !images?.length) return null;
    return <View style={{ gap: 10, flexDirection: 'row', flexWrap: 'wrap' }}>
        {images.map(image => <View key={image.ref} style={{ width: images.length > 1 ? '47%' : '100%', maxWidth: 360, gap: 4 }}>
            <OutputTile sessionId={sessionId} image={image} />
            <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 12 }}>
                {turn && image.turnID !== turn ? '此前轮次 · ' : ''}{image.name}
            </Text>
        </View>)}
    </View>;
}

type Props = {
    workspaceSessionId?: string; workspaceId?: string; dotId?: string;
    workspaces?: OutputWorkspace[];
    dots?: { id: string; name: string }[];
    onOpen?: (item: RecentOutput) => void;
    onClose: () => void;
};

export function RecentOutputs({ workspaceSessionId, workspaceId, workspaces, dotId, dots, onClose, onOpen }: Props) {
    const { theme: { colors } } = useUnistyles();
    const navigate = useNavigateToSession();
    const [partial, setPartial] = React.useState(false);
    const [openError, setOpenError] = React.useState(false);
    const open = async (row: RecentOutput) => {
        const current = generation.current;
        const account = sync.encryption;
        try {
            await sync.ensureSessionReady(row.dotSessionId);
            if (generation.current !== current || account !== sync.encryption) return;
            const binding = readTestloopDotsMetadata(storage.getState().sessions[row.dotSessionId]?.metadata);
            if (binding?.kind !== 'dot' || binding.dotId !== row.dotId || binding.workspaceId !== row.workspace.workspaceId
                || binding.workspaceSessionId !== row.workspace.sessionId) throw Error('dot_binding_changed');
            if (onOpen && row.workspace.sessionId === workspaceSessionId) onOpen(row);
            else {
                onClose();
                navigate(row.dotSessionId, { dotEntry: true, dotTaskId: row.taskId });
            }
        } catch { setOpenError(true); }
    };
    const [filter, setFilter] = React.useState(dotId);
    const [items, setItems] = React.useState<RecentOutput[]>([]);
    const [next, setNext] = React.useState<string>();
    const [busy, setBusy] = React.useState(true);
    const [failed, setFailed] = React.useState(false);
    const generation = React.useRef(0);
    const { width } = useWindowDimensions();
    const columns = width < 620 ? 2 : width < 960 ? 3 : 4;
    const [visible, setVisible] = React.useState<Set<string>>(new Set());
    const onVisible = React.useCallback(({ viewableItems }: { viewableItems: ViewToken<RecentOutput>[] }) =>
        setVisible(new Set(viewableItems.map(row => row.item.image.ref))), []);
    const load = React.useCallback(async (cursor?: string) => {
        const current = ++generation.current;
        setBusy(true);
        setFailed(false);
        if (!cursor) { setItems([]); setNext(undefined); }
        try {
            const sources = workspaces ?? [{ sessionId: workspaceSessionId!, workspaceId: workspaceId! }];
            const page = await accountOutputPage(sources, randomUUID(), filter, cursor);
            if (current !== generation.current) return;
            setItems(previous => cursor ? [...previous, ...page.items] : page.items);
            setNext(page.next);
            setPartial(page.partial);
        } catch {
            if (current === generation.current) setFailed(true);
        } finally {
            if (current === generation.current) setBusy(false);
        }
    }, [workspaceSessionId, workspaceId, workspaces, filter]);
    React.useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
    const choices = [{ id: undefined, name: '全部 Dot' }, ...(dotId ? [{ id: dotId, name: '本 Dot' }] : dots ?? [])];
    return <Modal visible animationType="none" onRequestClose={onClose}>
        <SafeAreaProvider><SafeAreaView style={{ flex: 1, backgroundColor: colors.surface }}>
            <View style={{ flex: 1, width: '100%', maxWidth: 1160, alignSelf: 'center', paddingHorizontal: 12 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', padding: 8, gap: 18, minHeight: 60 }}>
                    <Text accessibilityRole="header" style={{ fontSize: 23, fontWeight: '600', color: colors.text, flex: 1 }}>最近产出</Text>
                    <Pressable accessibilityRole="button" onPress={() => void load()} hitSlop={8}><Text style={{ color: colors.textLink }}>刷新</Text></Pressable>
                    <Pressable accessibilityRole="button" onPress={onClose} hitSlop={8}><Text style={{ color: colors.text }}>关闭</Text></Pressable>
                </View>
                <View style={{ height: 50 }}>
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 6, alignItems: 'flex-start' }}>
                        {choices.map(choice => <Pressable key={choice.id ?? 'all'} accessibilityRole="tab" accessibilityState={{ selected: choice.id === filter }}
                            style={{ paddingHorizontal: 14, paddingVertical: 9, borderRadius: 18, backgroundColor: choice.id === filter ? '#6650b7' : colors.surfaceHigh }}
                            onPress={() => setFilter(choice.id)}>
                            <Text style={{ color: choice.id === filter ? '#fff' : colors.text }}>{choice.name}</Text>
                        </Pressable>)}
                    </ScrollView>
                </View>
                {partial && <Text style={{ color: colors.textSecondary }}>部分工作台暂不可用，可稍后刷新。</Text>}
                {openError && <Text style={{ color: colors.textSecondary }}>当前无法核对原工作项，请刷新后重试。</Text>}
                <FlatList key={columns + ':' + filter} data={items} numColumns={columns} keyExtractor={item => item.image.ref}
                    windowSize={3} initialNumToRender={12} onViewableItemsChanged={onVisible} extraData={visible}
                    renderItem={({ item }) => <View style={{ width: `${100 / columns}%`, padding: 6, paddingBottom: 14 }}>
                        {Platform.OS === 'web' || visible.has(item.image.ref)
                            ? <OutputTile sessionId={item.sessionId} image={item.image} grid />
                            : <View style={{ aspectRatio: 1.35, width: '100%', borderRadius: 10, backgroundColor: colors.surfaceHigh }} />}
                        <Pressable accessibilityRole="button" accessibilityLabel={'查看工作项：' + item.title}
                            onPress={() => void open(item)} style={{ gap: 5, paddingTop: 8, minHeight: 54 }}>
                            <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 12 }}>{item.dotName} · {new Date(item.image.time).toLocaleDateString()}</Text>
                            <Text numberOfLines={2} style={{ color: colors.text, fontSize: 15, lineHeight: 21, fontWeight: '600' }}>{item.title} ↗</Text>
                        </Pressable>
                    </View>}
                    ListFooterComponent={busy ? <ActivityIndicator /> : failed || next
                        ? <Pressable accessibilityRole="button" style={{ padding: 18, alignItems: 'center' }} onPress={() => void load(next)}>
                            <Text style={{ color: colors.textLink }}>{failed ? '读取失败，点此重试' : '加载更早产出'}</Text>
                        </Pressable> : !items.length ? <Text style={{ textAlign: 'center', color: colors.textSecondary, padding: 32 }}>还没有交付的图片</Text> : null} />
            </View>
        </SafeAreaView></SafeAreaProvider>
    </Modal>;
}

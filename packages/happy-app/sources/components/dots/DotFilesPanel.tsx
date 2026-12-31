import { OutputTile } from './DotOutputImages';
import { limitAttachmentImageLoad } from '@/hooks/useAttachmentImage';
import { AttachmentImagePreview } from '@/components/AttachmentImagePreview';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';
import type { OutputWorkspace } from '@/sync/dotsWorkspaceRead';
import { dotKey, fileRows, fileType, fileTypes, type FileDot, type FileTask, type FileType } from './dotFileBrowser';
import { useDotFilePages } from './useDotFilePages';
import * as React from 'react';
import { ActivityIndicator, FlatList, Image, type ViewToken, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import * as DocumentPicker from 'expo-document-picker';
import { getInfoAsync } from 'expo-file-system/legacy';
import { triggerFileDownload } from '@/utils/downloadAttachment';
import type { Href } from 'expo-router';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { Modal as GlobalModal } from '@/modal';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { encodeBase64 } from '@/encryption/base64';
import {
    deleteDotFile,
    extractChatDotFiles,
    registerDotFile,
    type DotDeliveryFile,
    type DotFileEntry,
} from '@/sync/dotFiles';
import { readDotFilePreview } from '@/sync/dotsWorkspaceRead';
import { storeSessionFilePreview } from '@/sync/sessionFilePreview';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { DotTodoScope } from '@/sync/dotTodos';
import { DOT_FILE_LIMIT, formatAttachmentSize, safeFileName } from '@/utils/dotFile';
import { dotPanelColors } from './dotPanelColors';

type PreviewModalState =
    | { kind: 'text'; name: string; text: string; isMarkdown: boolean; onDownload: () => void }
    | { kind: 'image'; name: string; uri: string }
    | { kind: 'binary'; name: string; size: number; mimeType: string; onDownload: () => void };

const stamp = (date: number) => new Date(date).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

function inferMimeType(name: string, fallback = 'application/octet-stream'): string {
    if (fallback && fallback !== 'application/octet-stream') return fallback;
    const ext = name.split('.').pop()?.toLowerCase() ?? '';
    const map: Record<string, string> = {
        txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv',
        log: 'text/plain', yaml: 'text/yaml', yml: 'text/yaml', xml: 'application/xml',
        html: 'text/html', css: 'text/css', js: 'text/javascript', ts: 'text/typescript',
        tsx: 'text/typescript', py: 'text/x-python', sh: 'text/x-shellscript',
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
        pdf: 'application/pdf',
    };
    return map[ext] || fallback;
}

function isTextFile(name: string, mimeType: string): boolean {
    return mimeType.startsWith('text/')
        || mimeType === 'application/json'
        || /\.(txt|md|markdown|json|jsonl|csv|tsv|log|yaml|yml|toml|ini|env|xml|html?|css|js|jsx|ts|tsx|mjs|cjs|py|go|rs|java|c|cpp|h|sh|sql|diff|patch)$/i.test(name);
}

type Props = {
    scope?: DotTodoScope;
    dotName?: string;
    workspaces?: OutputWorkspace[];
    onClose?: () => void;
    visible: boolean;
    refreshKey?: number;
    onAttachExisting?: (file: { ref: string; name: string; size: number; mimeType: string }) => void;
    onQuoteDelivery?: (delivery: DotDeliveryFile) => void;
    onOpenFilePreview?: (href: Href) => void;
    onFilesChanged?: () => void;
    onOpenOutput?: (item: FileTask) => void;
};

export function DotFilesModal({ workspaces, onClose }: Pick<Props, 'workspaces' | 'onClose'>) {
    const { theme: { colors } } = useUnistyles();
    return <Modal visible animationType="none" onRequestClose={onClose}>
        <SafeAreaProvider><SafeAreaView style={{ flex: 1, backgroundColor: colors.surface }}>
            <View style={{ flex: 1, width: '100%', maxWidth: 1160, alignSelf: 'center' }}>
                <DotFilesPanel visible workspaces={workspaces} onClose={onClose} />
            </View>
        </SafeAreaView></SafeAreaProvider>
    </Modal>;
}

export function DotFilesPanel(props: Props) {
    const { scope, dotName } = props;
    const local = React.useMemo(() => scope && { ...scope, name: dotName ?? '本 Dot' }, [scope, dotName]);
    const [choices, setChoices] = React.useState<FileDot[]>([]);
    const [selection, select] = React.useState<FileDot | undefined>(local);
    const [type, setType] = React.useState<FileType>('全部');
    // A different scope gets its own list, preview, pending operations and paging cursors.
    return <Browser key={selection ? dotKey(selection) : 'all'} {...props} selected={selection}
        choices={local ? [local] : choices} setChoices={setChoices} select={select} type={type} setType={setType} />;
}

type BrowserProps = Props & {
    selected?: FileDot;
    choices: FileDot[];
    setChoices: (items: FileDot[]) => void;
    select: (dot?: FileDot) => void;
    type: FileType;
    setType: (value: FileType) => void;
};

function Browser({ scope, workspaces, onClose, visible, refreshKey = 0, onAttachExisting, onQuoteDelivery,
    onOpenFilePreview, onFilesChanged, onOpenOutput, selected, choices, setChoices, select, type, setType }: BrowserProps) {
    const { theme } = useUnistyles();
    const { colors } = theme, ink = dotPanelColors(theme);
    const navigate = useNavigateToSession();
    const local = !!scope && !!selected && dotKey(scope) === dotKey(selected);
    const [width, setWidth] = React.useState(360);
    const columns = width < 600 ? 1 : width < 930 ? 2 : 3;
    const [inView, setInView] = React.useState<Set<string>>(new Set());
    const onVisible = React.useCallback(({ viewableItems }: { viewableItems: ViewToken[] }) =>
        setInView(new Set(viewableItems.map(row => row.item.key))), []);
    const [query, setQuery] = React.useState('');
    const [activeQuery, setActiveQuery] = React.useState('');
    const [uploading, setUploading] = React.useState(false);
    const [busyId, setBusyId] = React.useState<string | null>(null);
    const [error, setError] = React.useState('');
    const [statusMessage, setStatusMessage] = React.useState('');
    const [preview, setPreview] = React.useState<PreviewModalState | null>(null);
    const mounted = React.useRef(false);
    React.useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    React.useEffect(() => {
        const timer = setTimeout(() => setActiveQuery(query.trim()), 250);
        return () => clearTimeout(timer);
    }, [query]);

    const { data, loading, more, refresh } = useDotFilePages(selected, workspaces, visible, activeQuery, refreshKey, setChoices);
    const hasMore = data?.pages.some(page => page.list.nextOffset != null) || ((type === '全部' || type === '图片') && data?.next);
    const sessionMessages = storage(state => selected && state.sessionMessages[selected.dotSessionId]?.messages);
    const rows = React.useMemo(() => fileRows(data?.pages ?? [], data?.images ?? [], dot =>
        extractChatDotFiles(sessionMessages ?? storage.getState().sessionMessages[dot.dotSessionId]?.messages, dot.dotSessionId),
        type, activeQuery), [data, sessionMessages, type, activeQuery]);

    const openTask = async (row: FileTask) => {
        const account = sync.encryption;
        try {
            await sync.ensureSessionReady(row.dotSessionId);
            if (!mounted.current || account !== sync.encryption) return;
            const binding = readTestloopDotsMetadata(storage.getState().sessions[row.dotSessionId]?.metadata);
            if (binding?.kind !== 'dot' || binding.dotId !== row.dotId || binding.workspaceId !== row.workspace.workspaceId
                || binding.workspaceSessionId !== row.workspace.sessionId) throw Error('dot_binding_changed');
            if (onOpenOutput && scope?.sessionId === row.workspace.sessionId && scope.dotSessionId === row.dotSessionId) onOpenOutput(row);
            else {
                onClose?.();
                navigate(row.dotSessionId, { dotEntry: true, dotTaskId: row.taskId });
            }
        } catch { setError('当前无法核对原工作项，请刷新后重试。'); }
    };

    const uploadOne = React.useCallback(async (
        source: File | { uri: string; size: number },
        rawName: string,
        mimeType: string,
    ) => {
        if (!scope || !local) return;
        const sessionId = scope.dotSessionId;
        const name = safeFileName(rawName);
        if (source.size > DOT_FILE_LIMIT) {
            throw new Error(`「${name}」超过 ${formatAttachmentSize(DOT_FILE_LIMIT)} 上限`);
        }
        const ref = await sync.uploadDotFile(sessionId, source, name);
        await registerDotFile(scope, {
            ref,
            name,
            size: source.size,
            mimeType: inferMimeType(name, mimeType),
            source: 'upload',
            sourceSessionId: sessionId,
        });
    }, [local, scope]);

    const handleUploadPress = React.useCallback(() => {
        if (uploading || !local) return;
        if (Platform.OS === 'web') {
            const input = document.createElement('input');
            input.type = 'file';
            input.multiple = true;
            input.onchange = () => {
                const picked = Array.from(input.files ?? []);
                if (!picked.length) return;
                void (async () => {
                    setUploading(true);
                    setError('');
                    setStatusMessage('');
                    try {
                        for (const file of picked) {
                            await uploadOne(file, file.name, file.type || 'application/octet-stream');
                        }
                        setStatusMessage(`已上传 ${picked.length} 个文件，可直接查看、下载或在对话中引用。`);
                        if (!onFilesChanged && mounted.current) await refresh();
                        onFilesChanged?.();
                    } catch (e) {
                        setError(e instanceof Error ? e.message : '上传失败，请检查连接和机器授权后重试。');
                    } finally {
                        setUploading(false);
                    }
                })();
            };
            input.click();
            return;
        }
        void (async () => {
            try {
                const result = await DocumentPicker.getDocumentAsync({
                    type: '*/*',
                    multiple: true,
                    copyToCacheDirectory: true,
                });
                if (result.canceled || !result.assets?.length) return;
                setUploading(true);
                setError('');
                setStatusMessage('');
                let count = 0;
                for (const asset of result.assets) {
                    let size = typeof asset.size === 'number' && asset.size >= 0 ? asset.size : -1;
                    if (size < 0) {
                        const info = await getInfoAsync(asset.uri);
                        if (info.exists && !info.isDirectory && Number.isFinite(info.size) && info.size >= 0) size = info.size;
                    }
                    if (size < 0) throw new Error(`「${asset.name}」无法读取大小`);
                    await uploadOne({ uri: asset.uri, size }, asset.name, asset.mimeType || 'application/octet-stream');
                    count++;
                }
                setStatusMessage(`已上传 ${count} 个文件，可直接查看、下载或在对话中引用。`);
                if (!onFilesChanged && mounted.current) await refresh();
                onFilesChanged?.();
            } catch (e) {
                setError(e instanceof Error ? e.message : '上传失败，请重试。');
            } finally {
                setUploading(false);
            }
        })();
    }, [uploading, local, uploadOne, refresh, onFilesChanged]);

    const closePreview = () => setPreview(null);

    const viewDotFile = async (dot: FileDot, entry: DotFileEntry) => {
        setBusyId(entry.id);
        setError('');
        try {
            const { name, bytes } = await downloadFile(dot, entry);
            const displayName = name || entry.name;
            const mime = inferMimeType(displayName, entry.mimeType);
            const onDownload = () => {
                void triggerFileDownload(displayName, bytes, mime).catch(() => setError('下载失败，请重试。'));
            };
            if (fileType(displayName, mime) === '图片') {
                setPreview({ kind: 'image', name: displayName, uri: imageUri(bytes, mime) });
                return;
            }
            if (bytes.length <= 512 * 1024 && isTextFile(displayName, mime)) {
                try {
                    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
                    setPreview({
                        kind: 'text',
                        name: displayName,
                        text,
                        isMarkdown: /\.(md|markdown)$/i.test(displayName),
                        onDownload,
                    });
                    return;
                } catch { /* fall through to binary */ }
            }
            setPreview({ kind: 'binary', name: displayName, size: bytes.length, mimeType: mime, onDownload });
        } catch (e) {
            setError(e instanceof Error ? `无法打开文件：${e.message}` : '无法打开文件，请稍后重试。');
        } finally {
            setBusyId(null);
        }
    };

    const downloadEntry = async (dot: FileDot, entry: DotFileEntry) => {
        setBusyId(entry.id);
        setError('');
        try {
            const { name, bytes } = await downloadFile(dot, entry);
            const displayName = name || entry.name;
            await triggerFileDownload(displayName, bytes, inferMimeType(displayName, entry.mimeType));
            setStatusMessage(`已下载「${displayName}」`);
        } catch (e) {
            setError(e instanceof Error ? `下载失败：${e.message}` : '下载失败，请重试。');
        } finally {
            setBusyId(null);
        }
    };

    const removeEntry = async (entry: DotFileEntry) => {
        if (!scope || !local) return;
        const confirmed = await GlobalModal.confirm('从本 Dot 文件列表移除？', entry.name, { confirmText: '移除', destructive: true });
        if (!confirmed) return;
        setBusyId(entry.id);
        setError('');
        try {
            await deleteDotFile(scope, entry.id);
            if (!onFilesChanged && mounted.current) await refresh();
            onFilesChanged?.();
        } catch {
            setError('移除未确认，请刷新重试。');
        } finally {
            setBusyId(null);
        }
    };

    const viewDelivery = async (scope: FileDot, delivery: DotDeliveryFile) => {
        setBusyId(delivery.id);
        setError('');
        try {
            if (onOpenFilePreview && local) {
                const sessionId = scope.dotSessionId;
                const previewId = await storeSessionFilePreview(sessionId, { path: delivery.path, line: null }, {
                    workspaceSessionId: scope.sessionId,
                    workspaceId: scope.workspaceId,
                    dotId: scope.dotId,
                    dotSessionId: scope.dotSessionId,
                    taskId: delivery.taskId,
                });
                if (mounted.current) onOpenFilePreview(`/session/${sessionId}/file-preview/${previewId}` as Href);
                return;
            }
            const res = await readDotFilePreview({
                workspaceSessionId: scope.sessionId,
                workspaceId: scope.workspaceId,
                dotId: scope.dotId,
                dotSessionId: scope.dotSessionId,
                taskId: delivery.taskId,
            }, randomUUID(), delivery.path) as { ok?: boolean; name?: string; text?: string };
            if (!res?.ok || typeof res.text !== 'string') throw new Error('交付文件暂不可预览');
            const name = res.name || delivery.name;
            const bytes = new TextEncoder().encode(res.text);
            setPreview({
                kind: 'text',
                name,
                text: res.text,
                isMarkdown: /\.md$/i.test(name),
                onDownload: () => { void triggerFileDownload(name, bytes, inferMimeType(name)); },
            });
        } catch (e) {
            setError(e instanceof Error ? e.message : '暂时无法预览交付文件。');
        } finally {
            setBusyId(null);
        }
    };

    const downloadDelivery = async (scope: FileDot, delivery: DotDeliveryFile) => {
        setBusyId(delivery.id);
        setError('');
        try {
            const res = await readDotFilePreview({
                workspaceSessionId: scope.sessionId,
                workspaceId: scope.workspaceId,
                dotId: scope.dotId,
                dotSessionId: scope.dotSessionId,
                taskId: delivery.taskId,
            }, randomUUID(), delivery.path) as { ok?: boolean; name?: string; text?: string };
            if (!res?.ok || typeof res.text !== 'string') throw new Error('交付文件暂不可下载，请确认执行机在线');
            const name = res.name || delivery.name;
            await triggerFileDownload(name, new TextEncoder().encode(res.text), inferMimeType(name));
            setStatusMessage(`已下载交付文件「${name}」`);
        } catch (e) {
            setError(e instanceof Error ? e.message : '下载交付文件失败。');
        } finally {
            setBusyId(null);
        }
    };

    const rowStyle = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8 };
    const muted = { color: ink.secondary, fontSize: 13, lineHeight: 20 };
    const heading = { color: colors.text, fontSize: 15, lineHeight: 22, fontWeight: '600' as const };
    const button = (label: string, onPress: () => void, name = label, primary = false, disabled = false) => (
        <Pressable accessibilityRole="button" accessibilityLabel={name} disabled={disabled} onPress={onPress}
            style={{
                minHeight: 32,
                justifyContent: 'center',
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: primary ? colors.surfaceSelected : colors.surfaceHigh,
                opacity: disabled ? 0.5 : 1,
            }}>
            <Text style={{ color: primary ? colors.textLink : colors.text, fontWeight: '600', fontSize: 12 }}>{label}</Text>
        </Pressable>
    );

    const tab = (label: string, selected: boolean, press: () => void, key = label) =>
        <Pressable key={key} accessibilityRole="tab" aria-selected={selected} accessibilityState={{ selected }} onPress={press}
            style={{ paddingHorizontal: 13, paddingVertical: 8, borderRadius: 18, backgroundColor: selected ? '#6650b7' : colors.surfaceHigh }}>
            <Text numberOfLines={1} style={{ color: selected ? '#fff' : colors.text, fontWeight: '500', fontSize: 14 }}>{label}</Text>
        </Pressable>;
    const taskLink = (item: FileTask) => <Pressable accessibilityRole="button" accessibilityLabel={'查看工作项：' + item.title}
        style={{ paddingVertical: 3 }} onPress={() => void openTask(item)}>
        <Text numberOfLines={2} style={{ ...heading, color: colors.textLink }}>{item.title} ↗</Text>
    </Pressable>;
    const card = { padding: 12, gap: 6, backgroundColor: colors.surface, borderRadius: 12, borderWidth: 1, borderColor: colors.divider };
    const renderRow = (row: typeof rows[number]) => {
        const summary = (dot: string, source: string) =>
            <Text numberOfLines={1} style={[muted, { fontSize: 12 }]}>{dot} · {source} · {stamp(row.time)}</Text>;
        if ('output' in row) {
            const item = row.output;
            return <View style={card}>
                {Platform.OS === 'web' || inView.has(row.key) ? <OutputTile sessionId={item.sessionId} image={item.image} grid />
                    : <View style={{ aspectRatio: 1.35, width: '100%', borderRadius: 10, backgroundColor: colors.surfaceHigh }} />}
                {summary(item.dotName, '任务交付')}
                {taskLink(item)}
                <Text numberOfLines={1} style={muted}>{row.name}</Text>
            </View>;
        }
        const { dot } = row;
        const actions = { flexDirection: 'row' as const, flexWrap: 'wrap' as const, gap: 6 };
        if ('entry' in row) {
            const { entry } = row;
            const isBusy = busyId === entry.id;
            const sourceLabel = entry.origin === 'backfill' || entry.taskId
                ? '任务交付'
                : entry.source === 'chat' ? '对话附件' : '已上传';
            return <View testID={`dot-file-row-${entry.id}`} style={card}>
                {row.type === '图片' && (Platform.OS === 'web' || inView.has(row.key)) && <UploadImage dot={dot} entry={entry}
                    onOpen={uri => setPreview({ kind: 'image', name: entry.name, uri })} />}
                <Text numberOfLines={2} style={heading}>{entry.name}</Text>
                {summary(dot.name, sourceLabel + (entry.size ? ' · ' + formatAttachmentSize(entry.size) : ''))}
                {entry.taskId && entry.taskTitle && taskLink({
                    workspace: dot, dotId: dot.dotId, dotSessionId: dot.dotSessionId, taskId: entry.taskId, title: entry.taskTitle,
                })}
                <View style={actions}>
                    {button(isBusy ? '读取中…' : '查看', () => void viewDotFile(dot, entry), `查看文件：${entry.name}`, false, isBusy)}
                    {button('下载', () => void downloadEntry(dot, entry), `下载文件：${entry.name}`, false, isBusy)}
                    {local && onAttachExisting && button('引用到对话', () => onAttachExisting({
                        ref: entry.ref, name: entry.name, size: entry.size, mimeType: entry.mimeType,
                    }), `引用文件到对话：${entry.name}`, true, isBusy)}
                    {local && row.registered && button('移除', () => void removeEntry(entry), `移除文件：${entry.name}`, false, isBusy)}
                </View>
            </View>;
        }
        const { delivery } = row;
        const isBusy = busyId === delivery.id;
        return <View testID={`dot-delivery-row-${delivery.id}`} style={card}>
            <Text numberOfLines={2} style={heading}>{delivery.name}</Text>
            {summary(dot.name, '任务交付')}
            {taskLink({ workspace: dot, dotId: dot.dotId, dotSessionId: dot.dotSessionId, taskId: delivery.taskId, title: delivery.taskTitle })}
            <Text numberOfLines={1} selectable style={[muted, { fontSize: 12 }]}>{delivery.path}</Text>
            <View style={actions}>
                {button(isBusy ? '读取中…' : '查看', () => void viewDelivery(dot, delivery), `查看交付文件：${delivery.name}`, false, isBusy)}
                {button('下载', () => void downloadDelivery(dot, delivery), `下载交付文件：${delivery.name}`, false, isBusy)}
                {local && onQuoteDelivery && button('引用到对话', () => onQuoteDelivery(delivery), `引用交付文件到对话：${delivery.name}`, true, isBusy)}
            </View>
        </View>;
    };

    return <View testID="dot-files-panel" onLayout={e => setWidth(e.nativeEvent.layout.width)}
        style={{ flex: 1, minHeight: 0, padding: 12, gap: 10 }}>
        <View style={rowStyle}>
            <Text accessibilityRole="header" style={{ color: colors.text, fontSize: onClose ? 23 : 18, fontWeight: '600', flex: 1 }}>文件</Text>
            {button('刷新', () => void refresh(), '刷新文件', false, uploading || loading)}
            {local && button(uploading ? '上传中…' : '＋ 上传文件', handleUploadPress, '上传文件到当前 Dot', true, uploading)}
            {onClose && button('关闭', onClose)}
        </View>
        <View style={{ height: 38 }}>
            <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={rowStyle}>
                {tab('全部 Dot', !selected, () => select())}
                {choices.map(dot => tab(scope ? '本 Dot' : dot.name, !!selected && dotKey(dot) === dotKey(selected),
                    () => select(dot), dotKey(dot)))}
            </ScrollView>
        </View>
        <View style={rowStyle}>{fileTypes.map(label => tab(label, type === label, () => setType(label)))}</View>
        <View style={rowStyle}>
            <TextInput testID="dot-files-search" accessibilityLabel="搜索文件" placeholder="筛选文件名或交付任务"
                placeholderTextColor={ink.secondary} value={query} onChangeText={setQuery} maxLength={160}
                style={{ flex: 1, minHeight: 38, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10,
                    borderWidth: 1, borderColor: colors.divider, backgroundColor: colors.surface, color: colors.text, fontSize: 14 }} />
            {query.length > 0 && button('清除', () => { setQuery(''); setActiveQuery(''); }, '清除文件筛选')}
        </View>
        {data?.partial && <Text accessibilityRole="alert" style={muted}>部分文件来源暂不可用，请稍后刷新。</Text>}
        {!!error && <Text accessibilityRole="alert" selectable style={{ ...muted, color: ink.failure }}>{error}</Text>}
        {!!statusMessage && <Text accessibilityLiveRegion="polite" style={muted}>{statusMessage}</Text>}
        <FlatList key={columns + type + activeQuery} data={rows} numColumns={columns} keyExtractor={item => item.key}
            style={{ flex: 1 }} keyboardShouldPersistTaps="handled" initialNumToRender={9} windowSize={3}
            onViewableItemsChanged={onVisible} extraData={inView}
            renderItem={({ item }) => <View style={{ width: `${100 / columns}%`, padding: 4, paddingBottom: 8 }}>{renderRow(item)}</View>}
            ListFooterComponent={loading ? <ActivityIndicator /> : hasMore ? button('加载更多文件', () => void more())
                : !rows.length && !data?.partial ? <Text style={[muted, { textAlign: 'center', padding: 20 }]}>
                    {activeQuery || type !== '全部' ? '没有匹配的文件。' : local ? '本 Dot 暂无文件。' : '还没有文件。'}</Text> : null} />
        {preview?.kind === 'image' ? <AttachmentImagePreview name={preview.name} uri={preview.uri} onClose={closePreview} />
            : preview && <Modal transparent visible animationType="fade" onRequestClose={closePreview}>
            <SafeAreaProvider>
                <SafeAreaView style={{ flex: 1, backgroundColor: '#00000066' }}>
                    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 14 }}>
                        <View testID="dot-file-preview-modal" style={{ width: '100%', maxWidth: 760, maxHeight: '90%',
                            backgroundColor: colors.surface, padding: 16, gap: 12, borderRadius: 16 }}>
                            <View style={rowStyle}>
                                <Text numberOfLines={1} style={[heading, { flex: 1 }]}>{preview.name}</Text>
                                {button('下载', preview.onDownload, '下载预览文件', true)}
                                {button('关闭', closePreview, '关闭文件预览')}
                            </View>
                            {preview.kind === 'text' ? (
                                <ScrollView style={{ maxHeight: 560 }} contentContainerStyle={{ paddingBottom: 16 }}>
                                    {preview.isMarkdown ? (
                                        <MarkdownView markdown={preview.text} />
                                    ) : (
                                        <Text selectable style={{ color: colors.text, fontSize: 13, lineHeight: 20 }}>
                                            {preview.text}
                                        </Text>
                                    )}
                                </ScrollView>
                            ) : (
                                <View style={{ gap: 8, paddingVertical: 16 }}>
                                    <Text style={muted}>类型：{preview.mimeType} · 大小：{formatAttachmentSize(preview.size)}</Text>
                                    <Text style={muted}>该文件类型暂不支持内嵌预览，可点击上方「下载」保存到本机查看。</Text>
                                </View>
                            )}
                        </View>
                    </View>
                </SafeAreaView>
            </SafeAreaProvider>
        </Modal>}
        {uploading && <ActivityIndicator />}
    </View>;
}

async function downloadFile(dot: FileDot, entry: DotFileEntry) {
    await sync.ensureSessionReady(dot.dotSessionId);
    const binding = readTestloopDotsMetadata(storage.getState().sessions[dot.dotSessionId]?.metadata);
    if (sync.encryption !== dot.encryption || binding?.kind !== 'dot' || binding.dotId !== dot.dotId
        || binding.workspaceId !== dot.workspaceId || binding.workspaceSessionId !== dot.sessionId) throw Error('Dot 已变化，请刷新');
    return sync.downloadDotFile(dot.dotSessionId, entry.ref);
}

const imageUri = (bytes: Uint8Array, mime: string) => 'data:' + mime + ';base64,' + encodeBase64(bytes);

function UploadImage({ dot, entry, onOpen }: { dot: FileDot; entry: DotFileEntry; onOpen: (uri: string) => void }) {
    const { theme: { colors } } = useUnistyles();
    const [uri, setUri] = React.useState('');
    const [failed, setFailed] = React.useState(false);
    // After a Dot chat rotation its file index may outlive the source session.
    const sourceId = entry.ref.slice('happy-file:'.length).split('/')[0];
    const canPreview = storage(state => sourceId === dot.dotSessionId || !!state.sessions[sourceId]);
    React.useEffect(() => {
        if (!canPreview) return;
        let active = true;
        void limitAttachmentImageLoad(async () => {
            if (!active) return;
            const { bytes } = await downloadFile(dot, entry);
            if (active) setUri(imageUri(bytes, inferMimeType(entry.name, entry.mimeType)));
        }).catch(() => { if (active) setFailed(true); });
        return () => { active = false; };
    }, [canPreview, dot, entry.ref, entry.name, entry.mimeType]);
    if (!canPreview || (failed && !uri)) return <Text style={{ color: colors.textSecondary }}>
        {canPreview ? '缩略图不可用，可点「查看」重试。' : '原会话未加载，可点「查看」尝试读取。'}
    </Text>;
    return uri ? <Pressable accessibilityLabel={'放大图片 ' + entry.name} accessibilityRole="button" onPress={() => onOpen(uri)}>
        <Image source={{ uri }} style={{ width: '100%', aspectRatio: 1.35, borderRadius: 10 }} resizeMode="cover" />
    </Pressable> : null;
}

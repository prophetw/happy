import * as React from 'react';
import { ActivityIndicator, AppState, Image, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import * as DocumentPicker from 'expo-document-picker';
import { cacheDirectory, getInfoAsync, writeAsStringAsync } from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import type { Href } from 'expo-router';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { Modal as GlobalModal } from '@/modal';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { encodeBase64 } from '@/encryption/base64';
import {
    deleteDotFile,
    extractChatDotFiles,
    listDotFiles,
    registerDotFile,
    type DotDeliveryFile,
    type DotFileEntry,
    type DotFileList,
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
    | { kind: 'image'; name: string; uri: string; onDownload: () => void }
    | { kind: 'binary'; name: string; size: number; mimeType: string; onDownload: () => void };

const stamp = (date: string) => new Date(date).toLocaleString('zh-CN', {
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

function isImageFile(name: string, mimeType: string): boolean {
    return mimeType.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
}

function isTextFile(name: string, mimeType: string): boolean {
    return mimeType.startsWith('text/')
        || mimeType === 'application/json'
        || /\.(txt|md|markdown|json|jsonl|csv|tsv|log|yaml|yml|toml|ini|env|xml|html?|css|js|jsx|ts|tsx|mjs|cjs|py|go|rs|java|c|cpp|h|sh|sql|diff|patch)$/i.test(name);
}

async function triggerFileDownload(name: string, bytes: Uint8Array, mimeType: string): Promise<void> {
    const cleanName = safeFileName(name);
    if (Platform.OS === 'web') {
        const blob = new Blob([new Uint8Array(bytes)], { type: mimeType || 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = cleanName;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        return;
    }
    if (!cacheDirectory) throw new Error('无法写入本地缓存目录');
    const target = `${cacheDirectory}dot_dl_${Date.now()}_${cleanName}`;
    await writeAsStringAsync(target, encodeBase64(bytes), { encoding: 'base64' });
    if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(target, { mimeType, dialogTitle: cleanName });
    } else {
        GlobalModal.alert('已下载', `文件已暂存为 ${cleanName}`);
    }
}

export function DotFilesPanel({
    scope,
    sessionId,
    visible,
    refreshKey = 0,
    onAttachExisting,
    onQuoteDelivery,
    onOpenFilePreview,
    onFilesChanged,
}: {
    scope: DotTodoScope;
    sessionId: string;
    visible: boolean;
    refreshKey?: number;
    onAttachExisting?: (file: { ref: string; name: string; size: number; mimeType: string }) => void;
    onQuoteDelivery?: (delivery: DotDeliveryFile) => void;
    onOpenFilePreview?: (href: Href) => void;
    onFilesChanged?: () => void;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme, ink = dotPanelColors(theme);
    const [list, setList] = React.useState<DotFileList>();
    const [query, setQuery] = React.useState('');
    const [activeQuery, setActiveQuery] = React.useState('');
    const [uploading, setUploading] = React.useState(false);
    const [busyId, setBusyId] = React.useState<string | null>(null);
    const [error, setError] = React.useState('');
    const [statusMessage, setStatusMessage] = React.useState('');
    const [preview, setPreview] = React.useState<PreviewModalState | null>(null);
    const generation = React.useRef(0);
    const objectUrlRef = React.useRef<string | null>(null);

    const sessionMessages = storage(state => state.sessionMessages[sessionId]?.messages);

    React.useEffect(() => {
        return () => {
            if (objectUrlRef.current && Platform.OS === 'web') {
                URL.revokeObjectURL(objectUrlRef.current);
                objectUrlRef.current = null;
            }
        };
    }, []);

    React.useEffect(() => {
        const timer = setTimeout(() => setActiveQuery(query.trim()), 250);
        return () => clearTimeout(timer);
    }, [query]);

    const refresh = React.useCallback(async (offset = 0, search = activeQuery) => {
        const current = ++generation.current;
        try {
            const page = await listDotFiles(scope, search, offset);
            if (current !== generation.current) return;
            setList(old => offset && old ? {
                ...page,
                items: [...old.items, ...page.items.filter(row => !old.items.some(i => i.id === row.id))],
                deliveries: old.deliveries,
            } : page);
            setError('');
        } catch {
            if (current === generation.current) setError('暂时无法读取当前 Dot 文件，请刷新重试。');
        }
    }, [scope, activeQuery]);

    React.useEffect(() => {
        if (!visible) return;
        void refresh(0, activeQuery);
        const timer = setInterval(() => {
            if (AppState.currentState === 'active') void refresh(0, activeQuery);
        }, 30000);
        return () => { clearInterval(timer); generation.current++; };
    }, [visible, refresh, activeQuery, refreshKey]);

    // Merge host-persisted files with any legacy chat `happy-file:` attachments in current loaded messages.
    const mergedFiles = React.useMemo(() => {
        const hostItems = list?.items ?? [];
        const knownRefs = new Set(hostItems.map(item => item.ref));
        const q = activeQuery.toLowerCase();
        const chatFallback = extractChatDotFiles(sessionMessages, sessionId).filter(item =>
            !knownRefs.has(item.ref) && (!q || item.name.toLowerCase().includes(q)),
        );
        return [...hostItems, ...chatFallback];
    }, [list?.items, sessionMessages, sessionId, activeQuery]);

    const deliveries = list?.deliveries ?? [];

    const uploadOne = React.useCallback(async (
        source: File | { uri: string; size: number },
        rawName: string,
        mimeType: string,
    ) => {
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
    }, [sessionId, scope]);

    const handleUploadPress = React.useCallback(() => {
        if (uploading) return;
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
                        await refresh(0, activeQuery);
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
                await refresh(0, activeQuery);
                onFilesChanged?.();
            } catch (e) {
                setError(e instanceof Error ? e.message : '上传失败，请重试。');
            } finally {
                setUploading(false);
            }
        })();
    }, [uploading, uploadOne, refresh, activeQuery, onFilesChanged]);

    const closePreview = () => {
        if (objectUrlRef.current && Platform.OS === 'web') {
            URL.revokeObjectURL(objectUrlRef.current);
            objectUrlRef.current = null;
        }
        setPreview(null);
    };

    const viewDotFile = async (entry: DotFileEntry) => {
        setBusyId(entry.id);
        setError('');
        try {
            const { name, bytes } = await sync.downloadDotFile(sessionId, entry.ref);
            const displayName = name || entry.name;
            const mime = inferMimeType(displayName, entry.mimeType);
            const onDownload = () => {
                void triggerFileDownload(displayName, bytes, mime).catch(() => setError('下载失败，请重试。'));
            };
            if (isImageFile(displayName, mime)) {
                if (Platform.OS === 'web') {
                    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
                    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
                    objectUrlRef.current = url;
                    setPreview({ kind: 'image', name: displayName, uri: url, onDownload });
                } else {
                    setPreview({ kind: 'image', name: displayName, uri: `data:${mime};base64,${encodeBase64(bytes)}`, onDownload });
                }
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

    const downloadEntry = async (entry: DotFileEntry) => {
        setBusyId(entry.id);
        setError('');
        try {
            const { name, bytes } = await sync.downloadDotFile(sessionId, entry.ref);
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
        const confirmed = await GlobalModal.confirm('从本 Dot 文件列表移除？', entry.name, { confirmText: '移除', destructive: true });
        if (!confirmed) return;
        setBusyId(entry.id);
        setError('');
        try {
            await deleteDotFile(scope, entry.id);
            await refresh(0, activeQuery);
            onFilesChanged?.();
        } catch {
            setError('移除未确认，请刷新重试。');
        } finally {
            setBusyId(null);
        }
    };

    const viewDelivery = async (delivery: DotDeliveryFile) => {
        setBusyId(delivery.id);
        setError('');
        try {
            if (onOpenFilePreview) {
                const previewId = await storeSessionFilePreview(sessionId, { path: delivery.path, line: null }, {
                    workspaceSessionId: scope.sessionId,
                    workspaceId: scope.workspaceId,
                    dotId: scope.dotId,
                    dotSessionId: scope.dotSessionId,
                    taskId: delivery.taskId,
                });
                onOpenFilePreview(`/session/${sessionId}/file-preview/${previewId}` as Href);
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

    const downloadDelivery = async (delivery: DotDeliveryFile) => {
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

    const hostIds = React.useMemo(() => new Set((list?.items ?? []).map(i => i.id)), [list?.items]);

    return <View testID="dot-files-panel" style={{ gap: 10 }}>
        <View style={rowStyle}>
            <Text style={{ color: colors.text, fontSize: 18, fontWeight: '600', flex: 1 }}>文件</Text>
            {button('刷新', () => void refresh(0, activeQuery), '刷新文件', false, uploading)}
            {button(uploading ? '上传中…' : '＋ 上传文件', handleUploadPress, '上传文件到当前 Dot', true, uploading)}
        </View>
        <Text style={muted}>
            归集当前 Dot 的上传文件、对话附件和工作交付文件；引用已有文件派活无需重传。
        </Text>
        <View style={[rowStyle, { gap: 6 }]}>
            <TextInput
                testID="dot-files-search"
                accessibilityLabel="搜索当前 Dot 文件"
                placeholder="筛选文件名或交付任务"
                placeholderTextColor={ink.secondary}
                value={query}
                onChangeText={setQuery}
                maxLength={160}
                style={{
                    flex: 1,
                    minHeight: 38,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: colors.divider,
                    backgroundColor: colors.surface,
                    color: colors.text,
                    fontSize: 14,
                }}
            />
            {query.length > 0 && button('清除', () => { setQuery(''); setActiveQuery(''); }, '清除文件筛选')}
        </View>
        {!!error && <Text accessibilityRole="alert" selectable style={{ ...muted, color: ink.failure }}>{error}</Text>}
        {!!statusMessage && <Text accessibilityLiveRegion="polite" style={muted}>{statusMessage}</Text>}
        {!list && !error && <Text style={muted}>正在读取文件…</Text>}

        {mergedFiles.length > 0 && <View style={{ gap: 8 }}>
            <Text accessibilityRole="header" style={heading}>上传与对话附件 · {mergedFiles.length}</Text>
            {mergedFiles.map(entry => {
                const isBusy = busyId === entry.id;
                return <View key={entry.ref} testID={`dot-file-row-${entry.id}`}
                    style={{ padding: 12, gap: 6, backgroundColor: colors.surface, borderRadius: 12, borderWidth: 1, borderColor: colors.divider }}>
                    <Text numberOfLines={2} style={heading}>{entry.name}</Text>
                    <Text style={[muted, { fontSize: 12 }]}>
                        {entry.source === 'chat' ? '对话附件' : '已上传'}
                        {entry.size > 0 ? ` · ${formatAttachmentSize(entry.size)}` : ''}
                        {' · '}{stamp(entry.createdAt)}
                    </Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                        {button(isBusy ? '读取中…' : '查看', () => void viewDotFile(entry), `查看文件：${entry.name}`, false, isBusy)}
                        {button('下载', () => void downloadEntry(entry), `下载文件：${entry.name}`, false, isBusy)}
                        {onAttachExisting && button('引用到对话', () => onAttachExisting({
                            ref: entry.ref,
                            name: entry.name,
                            size: entry.size,
                            mimeType: entry.mimeType,
                        }), `引用文件到对话：${entry.name}`, true, isBusy)}
                        {hostIds.has(entry.id) && button('移除', () => void removeEntry(entry), `移除文件：${entry.name}`, false, isBusy)}
                    </View>
                </View>;
            })}
        </View>}

        {deliveries.length > 0 && <View style={{ gap: 8 }}>
            <Text accessibilityRole="header" style={heading}>工作交付文件 · {deliveries.length}</Text>
            {deliveries.map(delivery => {
                const isBusy = busyId === delivery.id;
                return <View key={delivery.id} testID={`dot-delivery-row-${delivery.id}`}
                    style={{ padding: 12, gap: 6, backgroundColor: colors.surface, borderRadius: 12, borderWidth: 1, borderColor: colors.divider }}>
                    <Text numberOfLines={2} style={heading}>{delivery.name}</Text>
                    <Text numberOfLines={1} style={[muted, { fontSize: 12 }]}>交付 · {delivery.taskTitle}</Text>
                    <Text numberOfLines={1} selectable style={[muted, { fontSize: 12 }]}>{delivery.path}</Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                        {button(isBusy ? '读取中…' : '查看', () => void viewDelivery(delivery), `查看交付文件：${delivery.name}`, false, isBusy)}
                        {button('下载', () => void downloadDelivery(delivery), `下载交付文件：${delivery.name}`, false, isBusy)}
                        {onQuoteDelivery && button('引用到对话', () => onQuoteDelivery(delivery), `引用交付文件到对话：${delivery.name}`, true, isBusy)}
                    </View>
                </View>;
            })}
        </View>}

        {list && mergedFiles.length === 0 && deliveries.length === 0 && (
            <Text style={muted}>
                {activeQuery ? '没有匹配的文件。' : '当前 Dot 还没有文件。可点击「＋ 上传文件」，或在对话中发送附件自动归集。'}
            </Text>
        )}
        {list?.nextOffset != null && button('加载更多文件', () => void refresh(list.nextOffset!, activeQuery))}

        {preview && <Modal transparent visible animationType="fade" onRequestClose={closePreview}>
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
                            ) : preview.kind === 'image' ? (
                                <View style={{ alignItems: 'center', justifyContent: 'center', minHeight: 240 }}>
                                    <Image source={{ uri: preview.uri }} style={{ width: '100%', height: 420 }} resizeMode="contain" />
                                </View>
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

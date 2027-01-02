import * as React from 'react';
import { Platform, ScrollView, Text, TextInput, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { RoundButton } from '@/components/RoundButton';
import { apiSocket } from '@/sync/apiSocket';
import { buildOfflineArchiveReaderHtml } from '@/sync/offlineArchiveReader';
import { runPersonalDataExport, type PersonalExportProgress, type PersonalExportResult } from '@/sync/personalExport';
import { getServerUrl } from '@/sync/serverConfig';
import { sync } from '@/sync/sync';

function triggerBrowserDownload(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export default function PersonalExportScreen() {
    const auth = useAuth();
    const [passphrase, setPassphrase] = React.useState('');
    const [confirmPassphrase, setConfirmPassphrase] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [progress, setProgress] = React.useState<PersonalExportProgress | null>(null);
    const [result, setResult] = React.useState<PersonalExportResult | null>(null);
    const [error, setError] = React.useState('');
    const abortRef = React.useRef<AbortController | null>(null);

    if (Platform.OS !== 'web') {
        return <ScrollView style={styles.screen} contentContainerStyle={styles.page}>
            <View style={styles.card}>
                <Text accessibilityRole="header" style={styles.title}>导出我的全部数据</Text>
                <Text style={styles.muted}>完整含大附件的流式加密归档请在电脑浏览器（Web）中操作，以避免手机端内存不足。</Text>
            </View>
        </ScrollView>;
    }

    const downloadOfflineReader = () => {
        const html = buildOfflineArchiveReaderHtml();
        triggerBrowserDownload(new Blob([html], { type: 'text/html;charset=utf-8' }), 'happy-archive-reader.html');
    };

    const startExport = async () => {
        if (busy) return;
        if (!auth.isAuthenticated || !auth.credentials?.token || !sync.encryption) {
            setError('请先登录你的 Happy 账号。');
            return;
        }
        if (passphrase.length < 8) {
            setError('归档口令至少需要 8 个字符（请与账号恢复密钥分开保管）。');
            return;
        }
        if (passphrase !== confirmPassphrase) {
            setError('两次输入的归档口令不一致。');
            return;
        }

        setBusy(true);
        setError('');
        setResult(null);
        const controller = new AbortController();
        abortRef.current = controller;

        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const filename = `happy-personal-export-${stamp}.hpa`;
        let fileWritable: { write(data: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> } | null = null;
        const fallbackChunks: BlobPart[] = [];

        try {
            const win = window as unknown as {
                showSaveFilePicker?: (opts: unknown) => Promise<{ createWritable(): Promise<typeof fileWritable> }>;
            };
            if (typeof win.showSaveFilePicker === 'function') {
                const handle = await win.showSaveFilePicker({
                    suggestedName: filename,
                    types: [{ description: 'Happy Personal Archive (.hpa)', accept: { 'application/octet-stream': ['.hpa'] } }],
                });
                fileWritable = await handle.createWritable();
            }

            const sink = async (chunk: Uint8Array) => {
                if (fileWritable) {
                    await fileWritable.write(chunk);
                } else {
                    const copy = new Uint8Array(new ArrayBuffer(chunk.byteLength));
                    copy.set(chunk);
                    fallbackChunks.push(copy);
                }
            };

            const exportResult = await runPersonalDataExport({
                serverUrl: getServerUrl(),
                token: auth.credentials.token,
                encryption: sync.encryption,
                passphrase,
                sink,
                signal: controller.signal,
                workspaceRpc: (workspaceSessionId, payload) =>
                    apiSocket.sessionRPC(workspaceSessionId, 'testloop-dots-export', payload),
                onProgress: next => setProgress(next),
            });

            if (fileWritable) {
                await fileWritable.close();
                fileWritable = null;
            } else {
                triggerBrowserDownload(new Blob(fallbackChunks, { type: 'application/octet-stream' }), filename);
            }

            setResult(exportResult);
            setPassphrase('');
            setConfirmPassphrase('');
        } catch (err) {
            if (fileWritable) {
                await fileWritable.abort().catch(() => {});
            }
            if ((err as any)?.name === 'AbortError') {
                setError('已取消导出，未写入完整归档。');
            } else {
                setError(`导出失败：${err instanceof Error ? err.message : String(err)}`);
            }
        } finally {
            setBusy(false);
            abortRef.current = null;
        }
    };

    return <ScrollView style={styles.screen} contentContainerStyle={styles.page}>
        <View style={styles.card}>
            <Text accessibilityRole="header" style={styles.title}>导出我的全部数据（免命令行）</Text>
            <Text style={styles.muted}>
                全程在当前电脑浏览器使用你的账号密钥解密并流式写出认证加密归档（HPA1），无需管理员权限，也不依赖服务器主密钥。
                导出包含：Dot 职责/随记/两层记忆（含删除墓碑与过期时间）、只读聊天与任务回执、解密附件原件、静态引用索引与遗漏/代码风险清单；不包含执行凭据秘密值。
            </Text>

            <View style={styles.field}>
                <Text style={styles.label}>设置独立归档口令（至少 8 位，建议与恢复密钥分开保管）</Text>
                <TextInput
                    testID="personal-export-passphrase"
                    accessibilityLabel="归档口令"
                    style={styles.input}
                    secureTextEntry
                    editable={!busy}
                    value={passphrase}
                    onChangeText={setPassphrase}
                    placeholder="输入归档加密口令"
                />
            </View>
            <View style={styles.field}>
                <Text style={styles.label}>确认归档口令</Text>
                <TextInput
                    testID="personal-export-passphrase-confirm"
                    accessibilityLabel="确认归档口令"
                    style={styles.input}
                    secureTextEntry
                    editable={!busy}
                    value={confirmPassphrase}
                    onChangeText={setConfirmPassphrase}
                    placeholder="再次输入归档口令"
                />
            </View>

            {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}

            {progress && (
                <View style={styles.progressBox} testID="personal-export-progress">
                    <Text style={styles.label}>当前阶段：{progress.detail}</Text>
                    <Text style={styles.muted}>
                        会话 {progress.sessions} · 消息 {progress.messages} · 附件 {progress.attachments} · 遗漏 {progress.omissions} · 已写出 {(progress.encryptedBytes / 1024).toFixed(1)} KB
                    </Text>
                </View>
            )}

            <View style={styles.actions}>
                <RoundButton
                    size="large"
                    title="开始流式加密导出 (.hpa)"
                    loadingTitle="正在流式加密导出…"
                    loading={busy}
                    disabled={busy || passphrase.length < 8 || passphrase !== confirmPassphrase}
                    onPress={() => void startExport()}
                />
                {busy && (
                    <RoundButton
                        display="inverted"
                        title="取消导出"
                        onPress={() => abortRef.current?.abort()}
                    />
                )}
                <RoundButton
                    display="inverted"
                    title="下载离线阅读器 (happy-archive-reader.html)"
                    onPress={downloadOfflineReader}
                />
            </View>

            {result && (
                <View style={styles.resultBox} testID="personal-export-result">
                    <Text style={styles.success}>导出完成并已通过逐文件 SHA-256 封签</Text>
                    <Text selectable style={styles.muted}>归档 ID：{result.manifest.archiveId}</Text>
                    <Text style={styles.muted}>
                        Dots {result.manifest.counts.dots} · 随记 {result.manifest.counts.plans} · Dot 记忆 {result.manifest.counts.dotMemories} · 用户级记忆 {result.manifest.counts.userMemories} · 会话 {result.manifest.counts.sessions} · 附件 {result.manifest.counts.attachments} · 遗漏 {result.manifest.counts.omissions}
                    </Text>
                    {result.omissions.length > 0 && (
                        <Text style={styles.warn}>
                            存在 {result.omissions.length} 项遗漏（离线宿主或缺失附件），已记录在归档 omissions.json 中，请核对后再断源。
                        </Text>
                    )}
                    {result.workspaceRisks.length > 0 && (
                        <View style={styles.field}>
                            <Text style={styles.label}>执行机本地代码风险清单（未随个人包打包）：</Text>
                            {result.workspaceRisks.map((r, i) => (
                                <Text key={`${r.directory}-${i}`} selectable style={styles.muted}>
                                    • [{r.status}] {r.directory} — {r.detail}
                                </Text>
                            ))}
                        </View>
                    )}
                    <Text style={styles.muted}>
                        提示：请下载上方 happy-archive-reader.html 并立即双击本地试解锁一次，确认断源后仍可离线阅读随记原文与附件。
                    </Text>
                </View>
            )}
        </View>
    </ScrollView>;
}

const styles = StyleSheet.create(theme => ({
    screen: { flex: 1, backgroundColor: theme.colors.surface },
    page: { padding: 20, maxWidth: 680, width: '100%', alignSelf: 'center' },
    card: { gap: 16, padding: 20, borderRadius: 14, borderWidth: 1, borderColor: theme.colors.divider, backgroundColor: theme.colors.surfaceHigh },
    title: { fontSize: 22, fontWeight: '700', color: theme.colors.text },
    label: { fontSize: 14, fontWeight: '600', color: theme.colors.text },
    muted: { fontSize: 13, lineHeight: 20, color: theme.colors.textSecondary },
    field: { gap: 6 },
    input: { minHeight: 42, borderWidth: 1, borderColor: theme.colors.divider, borderRadius: 10, paddingHorizontal: 12, color: theme.colors.text, backgroundColor: theme.colors.surface, fontSize: 15 },
    actions: { gap: 10 },
    progressBox: { padding: 12, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.divider, backgroundColor: theme.colors.surface, gap: 4 },
    resultBox: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#16a34a', backgroundColor: theme.colors.surface, gap: 8 },
    error: { color: theme.colors.status.error, fontSize: 14, lineHeight: 20 },
    warn: { color: '#b45309', fontSize: 13, lineHeight: 20 },
    success: { color: '#15803d', fontSize: 15, fontWeight: '700' },
}));

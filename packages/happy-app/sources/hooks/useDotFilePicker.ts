import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import { getInfoAsync } from 'expo-file-system/legacy';
import { Modal } from '@/modal';
import type { AttachmentUploadStatus } from '@/sync/attachmentTypes';
import { DOT_FILE_LIMIT, DOT_MAX_FILES_PER_MESSAGE, formatAttachmentSize, safeFileName } from '@/utils/dotFile';

// Relay accepts 10 MiB total; session blob encryption adds 24-byte nonce + 16-byte tag.
export const SESSION_FILE_LIMIT = 10 * 1024 * 1024 - 40;
export const SESSION_MAX_FILES_PER_MESSAGE = 20;

export type SelectedDotFile = {
    id: string;
    name: string;
    size: number;
    mimeType: string;
    uri?: string;
    file?: File;
    ref?: string;
    lastModified?: number;
    status: AttachmentUploadStatus;
    progress: number;
    error?: string;
};

export type UseDotFilePickerOptions = {
    isDot?: boolean;
    maxCount?: number;
};

function makeFileId(): string {
    return `file_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function fileFingerprint(item: { name: string; size: number; lastModified?: number }): string {
    return `${item.name}\u0000${item.size}\u0000${item.lastModified ?? ''}`;
}

function utf8ByteLength(value: string): number {
    return new TextEncoder().encode(value).length;
}

function reportRejectedFiles(reasons: string[], maxBytes: number, maxCount: number) {
    if (reasons.length === 0) return;
    const summary = reasons.slice(0, 5).join('\n');
    const extra = reasons.length > 5 ? `\n…等共 ${reasons.length} 个文件未能添加` : '';
    Modal.alert(
        '部分文件未能添加',
        `${summary}${extra}\n\n当前限制：单个文件最多 ${formatAttachmentSize(maxBytes)}，单条消息最多 ${maxCount} 个文件。`,
    );
}

export function useDotFilePicker(scope: string | null, options: UseDotFilePickerOptions = {}) {
    const isDot = options.isDot === true;
    const maxBytes = isDot ? DOT_FILE_LIMIT : SESSION_FILE_LIMIT;
    const maxCount = options.maxCount ?? (isDot ? DOT_MAX_FILES_PER_MESSAGE : SESSION_MAX_FILES_PER_MESSAGE);

    const [files, setFiles] = useState<SelectedDotFile[]>([]);
    const filesRef = useRef<SelectedDotFile[]>([]);
    const request = useRef(0);
    const maxBytesRef = useRef(maxBytes);
    const maxCountRef = useRef(maxCount);
    const isDotRef = useRef(isDot);
    maxBytesRef.current = maxBytes;
    maxCountRef.current = maxCount;
    isDotRef.current = isDot;

    useLayoutEffect(() => {
        filesRef.current = [];
        setFiles([]);
        return () => { request.current++; };
    }, [scope]);

    const addValidated = useCallback((candidates: SelectedDotFile[], rejected: string[]) => {
        const current = filesRef.current;
        const limitBytes = maxBytesRef.current;
        const limitCount = maxCountRef.current;
        const seen = new Set(current.map(fileFingerprint));
        const accepted: SelectedDotFile[] = [];

        for (const candidate of candidates) {
            if (current.length + accepted.length >= limitCount) {
                rejected.push(`「${candidate.name}」超过单条消息 ${limitCount} 个文件上限`);
                continue;
            }
            if (candidate.size > limitBytes) {
                rejected.push(`「${candidate.name}」(${formatAttachmentSize(candidate.size)}) 超过 ${formatAttachmentSize(limitBytes)} 上限`);
                continue;
            }
            if (isDotRef.current && utf8ByteLength(candidate.name) > 400) {
                rejected.push(`「${candidate.name}」文件名过长`);
                continue;
            }
            const fp = fileFingerprint(candidate);
            if (seen.has(fp)) {
                rejected.push(`「${candidate.name}」已在待发送列表中（跳过重复）`);
                continue;
            }
            seen.add(fp);
            accepted.push(candidate);
        }

        if (accepted.length > 0) {
            const next = [...current, ...accepted];
            filesRef.current = next;
            setFiles(next);
        }
        if (rejected.length > 0) {
            reportRejectedFiles(rejected, limitBytes, limitCount);
        }
    }, []);

    const pick = useCallback(() => {
        if (!scope) return;
        const id = ++request.current;

        if (Platform.OS === 'web') {
            const input = document.createElement('input');
            input.type = 'file';
            input.multiple = true;
            input.onchange = () => {
                const picked = Array.from(input.files ?? []);
                if (!picked.length || id !== request.current) return;
                const candidates: SelectedDotFile[] = picked.map((file) => ({
                    id: makeFileId(),
                    name: safeFileName(file.name),
                    size: file.size,
                    mimeType: file.type || 'application/octet-stream',
                    file,
                    lastModified: file.lastModified,
                    status: 'pending',
                    progress: 0,
                }));
                addValidated(candidates, []);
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
                if (result.canceled || !result.assets?.length || id !== request.current) return;
                const candidates: SelectedDotFile[] = [];
                const rejected: string[] = [];

                for (const asset of result.assets) {
                    const name = safeFileName(asset.name);
                    let size = typeof asset.size === 'number' && Number.isFinite(asset.size) && asset.size >= 0
                        ? asset.size
                        : -1;
                    if (size < 0) {
                        try {
                            const info = await getInfoAsync(asset.uri);
                            if (info.exists && !info.isDirectory && Number.isFinite(info.size) && info.size >= 0) {
                                size = info.size;
                            }
                        } catch {
                            size = -1;
                        }
                    }
                    if (size < 0) {
                        rejected.push(`「${name}」无法读取文件大小（请确认云盘文件已下载到本机）`);
                        continue;
                    }
                    candidates.push({
                        id: makeFileId(),
                        name,
                        size,
                        mimeType: asset.mimeType || 'application/octet-stream',
                        uri: asset.uri,
                        lastModified: asset.lastModified,
                        status: 'pending',
                        progress: 0,
                    });
                }
                if (id !== request.current) return;
                addValidated(candidates, rejected);
            } catch (error) {
                if (id !== request.current) return;
                const detail = error instanceof Error ? error.message : String(error);
                Modal.alert('无法选择文件', `未能读取所选文件，请确认文件已从云盘下载后重试。\n${detail}`);
            }
        })();
    }, [scope, addValidated]);

    const addExisting = useCallback((existing: { ref: string; name: string; size: number; mimeType?: string }) => {
        if (!scope) return false;
        const current = filesRef.current;
        if (current.some(item => item.ref === existing.ref)) return true;
        if (current.length >= maxCountRef.current) {
            reportRejectedFiles(
                [`「${existing.name}」超过单条消息 ${maxCountRef.current} 个文件上限`],
                maxBytesRef.current,
                maxCountRef.current,
            );
            return false;
        }
        const entry: SelectedDotFile = {
            id: makeFileId(),
            name: safeFileName(existing.name),
            size: existing.size,
            mimeType: existing.mimeType || 'application/octet-stream',
            ref: existing.ref,
            status: 'uploaded',
            progress: 1,
        };
        const next = [...current, entry];
        filesRef.current = next;
        setFiles(next);
        return true;
    }, [scope]);

    const update = useCallback((id: string, patch: Partial<SelectedDotFile>) => {
        const next = filesRef.current.map((item) => item.id === id ? { ...item, ...patch } : item);
        filesRef.current = next;
        setFiles(next);
    }, []);

    const remove = useCallback((id?: string) => {
        request.current++;
        if (!id) {
            filesRef.current = [];
            setFiles([]);
            return;
        }
        const next = filesRef.current.filter((item) => item.id !== id);
        filesRef.current = next;
        setFiles(next);
    }, []);

    const clear = useCallback(() => {
        request.current++;
        filesRef.current = [];
        setFiles([]);
    }, []);

    return {
        files,
        selected: files[0],
        pick: scope ? pick : undefined,
        addExisting: scope ? addExisting : undefined,
        remove,
        update,
        clear,
    };
}

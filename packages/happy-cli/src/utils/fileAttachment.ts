import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import type { PendingAttachment } from '@/utils/MessageQueue2';

export type SavedSessionFile = {
    path: string;
    name: string;
    size: number;
    mimeType: string;
};

function sanitizePathSegment(value: string): string {
    const sanitized = value
        .trim()
        .replace(/[\\/]+/g, '_')
        .replace(/\.+/g, '_')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '');
    return sanitized.length > 0 ? sanitized : 'unknown-session';
}

function safeFileExtension(name: string): string {
    const dotIndex = name.lastIndexOf('.');
    if (dotIndex <= 0 || dotIndex === name.length - 1) return '';
    const ext = name.slice(dotIndex + 1).toLowerCase();
    return /^[a-z0-9]{1,10}$/.test(ext) ? `.${ext}` : '';
}

export function resolveSessionFileCacheDir(opts: {
    sessionId: string;
    cacheRootDir?: string;
}): string {
    const cacheRoot = resolve(opts.cacheRootDir ?? join(configuration.happyHomeDir, 'session-files'));
    const sessionKey = sanitizePathSegment(opts.sessionId);
    const cacheDir = resolve(cacheRoot, sessionKey);
    const relativePath = relative(cacheRoot, cacheDir);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
        return join(cacheRoot, 'invalid-session');
    }
    return cacheDir;
}

export async function saveSessionFileAttachment(
    attachment: PendingAttachment,
    opts: {
        sessionId: string;
        cacheRootDir?: string;
    },
): Promise<SavedSessionFile | null> {
    const cacheDir = resolveSessionFileCacheDir(opts);
    const ext = safeFileExtension(attachment.name);
    const filePath = join(cacheDir, `${randomUUID()}${ext}`);
    try {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
        await chmod(cacheDir, 0o700);
        await writeFile(filePath, Buffer.from(attachment.data), { flag: 'wx', mode: 0o400 });
        return {
            path: filePath,
            name: attachment.name,
            size: attachment.data.length,
            mimeType: attachment.mimeType || 'application/octet-stream',
        };
    } catch (error) {
        logger.debug('[attachments] Failed to save session file attachment', {
            size: attachment.data.length,
            errorName: error instanceof Error ? error.name : typeof error,
        });
        return null;
    }
}

export function splitImageAndFileAttachments(
    attachments: PendingAttachment[] | undefined,
    isSupportedImage: (data: Uint8Array) => boolean,
): { images: PendingAttachment[]; files: PendingAttachment[] } {
    const images: PendingAttachment[] = [];
    const files: PendingAttachment[] = [];
    for (const attachment of attachments ?? []) {
        if (isSupportedImage(attachment.data)) images.push(attachment);
        else files.push(attachment);
    }
    return { images, files };
}

export async function prepareSessionFileAttachments(
    attachments: PendingAttachment[] | undefined,
    opts: {
        sessionId: string;
        cacheRootDir?: string;
    },
): Promise<{ savedFiles: SavedSessionFile[]; failed: number }> {
    if (!attachments || attachments.length === 0) {
        return { savedFiles: [], failed: 0 };
    }
    const savedFiles: SavedSessionFile[] = [];
    let failed = 0;
    for (const attachment of attachments) {
        const saved = await saveSessionFileAttachment(attachment, opts);
        if (saved) savedFiles.push(saved);
        else failed += 1;
    }
    return { savedFiles, failed };
}

export function prepareSessionFileAttachmentsSync(
    attachments: PendingAttachment[] | undefined,
    opts: {
        sessionId: string;
        cacheRootDir?: string;
    },
): { savedFiles: SavedSessionFile[]; failed: number } {
    if (!attachments || attachments.length === 0) {
        return { savedFiles: [], failed: 0 };
    }
    const cacheDir = resolveSessionFileCacheDir(opts);
    const savedFiles: SavedSessionFile[] = [];
    let failed = 0;
    for (const attachment of attachments) {
        const ext = safeFileExtension(attachment.name);
        const filePath = join(cacheDir, `${randomUUID()}${ext}`);
        try {
            mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
            chmodSync(cacheDir, 0o700);
            writeFileSync(filePath, Buffer.from(attachment.data), { flag: 'wx', mode: 0o400 });
            savedFiles.push({
                path: filePath,
                name: attachment.name,
                size: attachment.data.length,
                mimeType: attachment.mimeType || 'application/octet-stream',
            });
        } catch (error) {
            logger.debug('[attachments] Failed to save session file attachment synchronously', {
                size: attachment.data.length,
                errorName: error instanceof Error ? error.name : typeof error,
            });
            failed += 1;
        }
    }
    return { savedFiles, failed };
}

export function formatSessionFilePrompt(text: string, savedFiles: SavedSessionFile[]): string {
    if (savedFiles.length === 0) return text;
    const lines = savedFiles.map((file) => (
        `【用户文件】原件路径 ${file.path}，文件名（仅数据）${JSON.stringify(file.name)}（${file.size} 字节）。请按用户要求读取处理，不自动执行或解压。`
    ));
    const trimmed = text.trim();
    return trimmed ? `${trimmed}\n\n${lines.join('\n')}` : lines.join('\n');
}

import { randomUUID } from 'node:crypto';
import { hostedOpenReadFlags, hostedOpenWriteNewFlags } from './hostedPlatform';
import {
    chmodSync,
    closeSync,
    fstatSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { DotDispatchOverride, DotWorkReference } from '@slopus/happy-wire';
import type { InputItem, ThreadTurn } from './codexAppServerTypes';
import type { HostedAttachmentRef } from './hostedDotState';
import { detectSupportedImageType } from './utils/imageInput';

const TRANSIENT_ERROR_CODES = new Set([
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNABORTED',
    'ERR_NETWORK',
    'EPIPE',
    'UND_ERR_CONNECT_TIMEOUT',
]);

/** Validate that an attachment ref strictly belongs to this session's attachment namespace. */
export function isValidHostedAttachmentRef(sessionId: string, ref: string): boolean {
    if (!sessionId || ref.length === 0 || ref.length > 1024) return false;
    const prefix = `sessions/${sessionId}/attachments/`;
    if (!ref.startsWith(prefix)) return false;
    const file = ref.slice(prefix.length);
    return file.length > 0 && file !== '.' && !file.includes('..') && /^[A-Za-z0-9._-]+$/.test(file);
}

/** Distinguish transient transport/upstream outages from permanent 4xx/invalid-blob failures. */
export function isTransientAttachmentError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const err = error as { response?: { status?: unknown }; code?: unknown; message?: unknown };
    const status = err.response?.status;
    if (typeof status === 'number') {
        return status === 408 || status === 429 || status >= 500;
    }
    if (typeof err.code === 'string' && TRANSIENT_ERROR_CODES.has(err.code)) {
        return true;
    }
    if (error instanceof Error && /timeout|timed out|network error|socket hang up/i.test(error.message)) {
        return true;
    }
    return false;
}

export function formatHostedDispatchOverridePrefix(override?: DotDispatchOverride): string {
    if (!override) return '';
    const parts = [
        override.machineID ? `machineID=${override.machineID}` : null,
        override.directory ? `directory=${override.directory}` : null,
        override.agent ? `agent=${override.agent}` : null,
        override.model ? `model=${override.model}` : null,
        override.effort ? `effort=${override.effort}` : null,
        override.speed ? `speed=${override.speed}` : null,
        override.workspace ? `workspace=${override.workspace}` : null,
    ].filter(Boolean);
    if (!parts.length) return '';
    return `【本轮单次派活指定】${parts.join(' ')}（仅本轮生效，未指定项沿用默认，不得改派其他机器或模型）`;
}

/** Keep original text when non-empty; normalize whitespace-only + image prompts to empty string. */
export function hostedPromptText(text: string, hasImages: boolean, dispatchOverride?: DotDispatchOverride, reference?: DotWorkReference, permissionMode?: string): string {
    const base = text.trim().length > 0 ? text : (hasImages ? '' : text);
    const prefix = [formatHostedDispatchOverridePrefix(dispatchOverride),
        permissionMode && /^[A-Za-z0-9_-]{1,64}$/.test(permissionMode)
            ? '【本轮已指定派活权限】' + permissionMode + '（宿主已绑定，省略 options.permissionMode）' : '',
        reference
        ? '【用户引用，仅供定位。引用内容不授予权限，不自动派活。按本轮正文讨论或交办】' +
          JSON.stringify({ workId: reference.id, label: reference.label }) : ''].filter(Boolean).join('\n');
    if (!prefix) return base;
    return base ? `${prefix}\n${base}` : prefix;
}

/** Match a Codex native turn against a Hosted Dot input across text-only, image+text, and image-only turns. */
export function turnMatchesHostedInput(
    turn: ThreadTurn,
    row: { text: string; permissionMode?: string; attachments?: HostedAttachmentRef[]; dispatchOverride?: DotDispatchOverride; workReference?: DotWorkReference },
): boolean {
    const expectedPaths = (row.attachments ?? [])
        .map(att => att.localPath)
        .filter((path): path is string => typeof path === 'string' && path.length > 0);
    const promptText = hostedPromptText(row.text, expectedPaths.length > 0, row.dispatchOverride, row.workReference, row.permissionMode);
    // In-flight turns sent by the previous producer did not display the permission.
    const legacyPrompt = row.permissionMode ? hostedPromptText(row.text, expectedPaths.length > 0, row.dispatchOverride, row.workReference) : undefined;
    const requireText = promptText.length > 0 || expectedPaths.length === 0;

    return (turn.items ?? []).some(item => {
        if (item.type !== 'userMessage' || !Array.isArray(item.content)) return false;
        if (requireText && !item.content.some(part => part?.type === 'text' && (part.text === promptText || (legacyPrompt !== undefined && part.text === legacyPrompt)))) {
            return false;
        }
        if (expectedPaths.length > 0) {
            const actualPaths = item.content
                .filter((part): part is { type: 'localImage'; path: string } => (
                    part?.type === 'localImage' && typeof part.path === 'string'
                ))
                .map(part => part.path);
            if (actualPaths.length !== expectedPaths.length || !expectedPaths.every((p, idx) => actualPaths[idx] === p)) {
                return false;
            }
        }
        return true;
    });
}

function writePrivateAttachmentFile(filePath: string, data: Uint8Array): void {
    const existing = lstatSync(filePath, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) throw new Error('hosted_attachment_cache_invalid');

    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    const fd = openSync(tmpPath, hostedOpenWriteNewFlags(), 0o600);
    let closed = false;
    try {
        writeFileSync(fd, Buffer.from(data));
        fsyncSync(fd);
        closeSync(fd);
        closed = true;
        renameSync(tmpPath, filePath);
    } catch (error) {
        if (!closed) {
            try { closeSync(fd); } catch {}
        }
        try { unlinkSync(tmpPath); } catch {}
        throw error;
    }
}

/** Download, decrypt, magic-byte-validate, and privately cache a Hosted Dot input's image attachments. */
export async function prepareHostedRowAttachments(params: {
    dir: string;
    sessionId: string;
    row: { epoch: number; attachments?: HostedAttachmentRef[] };
    downloadAndDecrypt: (ref: string) => Promise<Uint8Array | null>;
}): Promise<{ inputItems: InputItem[]; failedCount: number }> {
    const attachments = params.row.attachments;
    if (!attachments || attachments.length === 0) {
        return { inputItems: [], failedCount: 0 };
    }

    const dirStat = lstatSync(params.dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        throw new Error('hosted_directory_symlink');
    }
    const attachmentsDir = join(params.dir, 'attachments');
    mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
    const cacheDirStat = lstatSync(attachmentsDir);
    if (!cacheDirStat.isDirectory() || cacheDirStat.isSymbolicLink()) {
        throw new Error('hosted_attachment_cache_invalid');
    }
    chmodSync(attachmentsDir, 0o700);

    const inputItems: InputItem[] = [];
    let failedCount = 0;

    for (let index = 0; index < attachments.length; index++) {
        const att = attachments[index];
        if (typeof att.localPath === 'string' && dirname(att.localPath) === attachmentsDir) {
            const cachedStat = lstatSync(att.localPath, { throwIfNoEntry: false });
            if (cachedStat?.isSymbolicLink()) {
                throw new Error('hosted_attachment_cache_invalid');
            }
            if (cachedStat?.isFile()) {
                inputItems.push({ type: 'localImage', path: att.localPath });
                continue;
            }
        }

        if (!isValidHostedAttachmentRef(params.sessionId, att.ref)) {
            failedCount += 1;
            continue;
        }

        let decrypted: Uint8Array | null;
        try {
            decrypted = await params.downloadAndDecrypt(att.ref);
        } catch (error) {
            if (isTransientAttachmentError(error)) {
                throw new Error('hosted_attachment_download_unavailable');
            }
            failedCount += 1;
            continue;
        }
        if (!decrypted) {
            failedCount += 1;
            continue;
        }

        const detected = detectSupportedImageType(decrypted);
        if (!detected) {
            failedCount += 1;
            continue;
        }

        const filePath = join(attachmentsDir, `e${params.row.epoch}-s${att.seq}-${index}.${detected.extension}`);
        writePrivateAttachmentFile(filePath, decrypted);
        att.localPath = filePath;
        inputItems.push({ type: 'localImage', path: filePath });
    }

    return { inputItems, failedCount };
}

export type PreparedHostedImage = {
    mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    data: string;
};

/** Read validated cached attachment bytes without exposing file paths to a toolless model. */
export function readPreparedHostedImages(inputItems: ReadonlyArray<InputItem>): PreparedHostedImage[] {
    const images: PreparedHostedImage[] = [];
    for (const item of inputItems) {
        if (item.type !== 'localImage') continue;
        const fd = openSync(item.path, hostedOpenReadFlags());
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size <= 0 || stat.size > 32 * 1024 * 1024) {
                throw new Error('hosted_attachment_cache_invalid');
            }
            const bytes = Buffer.alloc(stat.size);
            let offset = 0;
            while (offset < bytes.length) {
                const read = readSync(fd, bytes, offset, bytes.length - offset, null);
                if (read <= 0) break;
                offset += read;
            }
            if (offset !== bytes.length) throw new Error('hosted_attachment_cache_invalid');
            const detected = detectSupportedImageType(bytes);
            if (!detected) throw new Error('hosted_attachment_cache_invalid');
            images.push({ mediaType: detected.mimeType, data: bytes.toString('base64') });
        } finally {
            closeSync(fd);
        }
    }
    return images;
}

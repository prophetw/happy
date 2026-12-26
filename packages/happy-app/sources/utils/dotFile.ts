import type { DirectoryAccess } from '@/sync/dotHostRead';

// Relay accepts 10 MiB including the authenticated filename, up to 32
// wrapped file keys, nonces and tags. Keep one stable limit for all Dots.
export const DOT_FILE_LIMIT = 10 * 1024 * 1024 - 4096;
// Mirror Worker MAX_REFS_PER_MESSAGE in packages/happy-agent/src/automation/rest/dotFile.ts.
export const DOT_MAX_FILES_PER_MESSAGE = 16;

export function safeFileName(name: string) {
    return Array.from(name.replace(/[\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, '_').trim()).slice(0, 100).join('') || 'file';
}

export function formatAttachmentSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function dotFilesMessage(files: ReadonlyArray<{ name: string; ref: string }>, message: string) {
    const refs = files.map((file) => file.ref).join('\n');
    const names = files.map((file) => '📎 `' + file.name + '`').join(' ');
    const trimmed = message.trim();
    const header = files.length > 1
        ? '【用户附件】用户已授权将此文件交给接活 Agent。派活时请将下方每一行引用原样放入 firstMessage 或 happy_send 正文，执行器自动取回原件。无需确认、下载或索要路径。'
        : '【用户附件】用户已授权将此文件交给接活 Agent。派活时请将下一行原样放入 firstMessage 或 happy_send 正文，执行器自动取回原件。无需确认、下载或索要路径。';
    return {
        text: (trimmed ? message + '\n\n' : '') + header + '\n' + refs,
        displayText: names + (trimmed ? '\n\n' + message : ''),
    };
}

export function dotFileMessage(name: string, ref: string, message: string) {
    return dotFilesMessage([{ name, ref }], message);
}

// Mirror Control's assertExecutor. Offline authorized machines can receive a queued task.
export function dotFileMachines(access: DirectoryAccess, dotId: string) {
    const ids = new Set(access.workers.filter(w => w.roots === null && !w.denied.length).map(w => w.machineID));
    if (access.dotId !== dotId || !ids.size || ids.size > 32) throw new Error('No eligible Dot file recipients');
    return [...ids];
}

import type { DirectoryAccess } from '@/sync/dotHostRead';

// Relay accepts 10 MiB including the authenticated filename, up to 32
// wrapped file keys, nonces and tags. Keep one stable limit for all Dots.
export const DOT_FILE_LIMIT = 10 * 1024 * 1024 - 4096;

export function safeFileName(name: string) {
    return Array.from(name.replace(/[\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, '_').trim()).slice(0, 100).join('') || 'file';
}

export function dotFileMessage(name: string, ref: string, message: string) {
    return {
        text: (message.trim() ? message + '\n\n' : '') +
            '【用户附件】用户已授权将此文件交给接活 Agent。派活时请将下一行原样放入 firstMessage 或 happy_send 正文，执行器自动取回原件。无需确认、下载或索要路径。\n' + ref,
        displayText: '📎 `' + name + '`' + (message.trim() ? '\n\n' + message : ''),
    };
}

// Mirror Control's assertExecutor. Offline authorized machines can receive a queued task.
export function dotFileMachines(access: DirectoryAccess, dotId: string) {
    const ids = new Set(access.workers.filter(w => w.roots === null && !w.denied.length).map(w => w.machineID));
    if (access.dotId !== dotId || !ids.size || ids.size > 32) throw new Error('No eligible Dot file recipients');
    return [...ids];
}

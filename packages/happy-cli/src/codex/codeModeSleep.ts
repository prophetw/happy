import { open, stat } from 'node:fs/promises';

type HistoryPosition = { path: string; dev: number; ino: number; size: number };

export async function codeModeHistoryPosition(path: string | null | undefined): Promise<HistoryPosition | null> {
    if (!path) return null;
    try {
        const file = await stat(path);
        return file.isFile() ? { path, dev: file.dev, ino: file.ino, size: file.size } : null;
    } catch {
        return null;
    }
}

// The app-server terminal inventory does not list yielded JavaScript cells.
// Codex records the exec/wait call and the host's status in extended history.
function codeModeCallsSettled(history: string, allowOrphanedYieldedCells = false) {
    const calls = new Map<string, string | undefined>();
    const cells = new Set<string>();
    for (const line of history.split('\n')) {
        if (!line) continue;
        const row = JSON.parse(line);
        if (row.type !== 'response_item') continue;
        const item = row.payload;
        if (item.type === 'custom_tool_call' && item.name === 'exec' && !item.namespace) {
            if (!item.call_id || calls.has(item.call_id)) return false;
            calls.set(item.call_id, undefined);
        } else if (item.type === 'function_call' && item.name === 'wait' && !item.namespace) {
            const cell = JSON.parse(item.arguments).cell_id;
            if (!cell || typeof cell !== 'string' || !item.call_id || calls.has(item.call_id)) return false;
            calls.set(item.call_id, cell);
        } else if ((item.type === 'custom_tool_call_output' || item.type === 'function_call_output') && calls.has(item.call_id)) {
            const cell = calls.get(item.call_id);
            const output = typeof item.output === 'string' ? item.output : item.output?.[0]?.text;
            if (typeof output !== 'string') return false;
            const status = output.split('\n', 1)[0];
            const yielded = /^Script running with cell ID (\S+)$/.exec(status);
            if (yielded) {
                if (cell && yielded[1] !== cell) return false;
                cells.add(yielded[1]);
            } else if (/^Script (completed|failed|terminated)$/.test(status)) {
                if (cell) cells.delete(cell);
            } else {
                return false;
            }
            calls.delete(item.call_id);
        }
    }
    return calls.size === 0 && (allowOrphanedYieldedCells || cells.size === 0);
}

export async function codeModeHistoryIdle(
    path: string | null | undefined,
    since?: HistoryPosition | null,
    options: { allowOrphanedYieldedCells?: boolean } = {},
) {
    if (!path || since === null || (since && since.path !== path)) return false;
    try {
        const history = await open(path, 'r');
        try {
            const before = await history.stat();
            const start = since?.size ?? 0;
            const length = before.size - start;
            if (!before.isFile() || length <= 0 || length > 32 * 1024 * 1024
                || (since && (before.dev !== since.dev || before.ino !== since.ino))) return false;
            const data = Buffer.alloc(length);
            const { bytesRead } = await history.read(data, 0, length, start);
            const after = await history.stat();
            if (bytesRead !== length || data[length - 1] !== 10 || before.size !== after.size || before.mtimeMs !== after.mtimeMs) return false;
            // Only a caller with fresh proof that every Code Mode host has no
            // live descendants may ignore yielded cells. Every other history
            // validation remains strict, including unfinished exec/wait calls.
            return codeModeCallsSettled(data.toString('utf8'), options.allowOrphanedYieldedCells === true);
        } finally {
            await history.close();
        }
    } catch {
        return false;
    }
}

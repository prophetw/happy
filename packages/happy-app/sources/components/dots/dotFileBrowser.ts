import type { DotDeliveryFile, DotFileEntry, DotFileList } from '@/sync/dotFiles';
import type { OutputWorkspace, RecentOutput } from '@/sync/dotsWorkspaceRead';
import type { DotTodoScope } from '@/sync/dotTodos';

export type FileDot = DotTodoScope & { name: string };
export type FileTask = Pick<RecentOutput, 'dotId' | 'dotSessionId' | 'workspace' | 'taskId' | 'title'>;
export type FilePage = { dot: FileDot; list: DotFileList };
export type FileDirectory = { workspaces: OutputWorkspace[]; dots: FileDot[]; partial: boolean; pending?: boolean };
export const fileTypes = ['全部', '图片', '文档', '其他'] as const;
export type FileType = typeof fileTypes[number];

export function fileType(name: string, mime = '') {
    if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|heic|avif|svg)$/i.test(name)) return '图片';
    if (mime.startsWith('text/') || /^application\/(pdf|json|msword|vnd\.(ms-|openxmlformats|oasis\.opendocument))/.test(mime)
        || /\.(txt|md|markdown|pdf|docx?|xlsx?|pptx?|od[tsp]|rtf|csv|tsv|jsonl?|xml|html?|ya?ml|log)$/i.test(name)) return '文档';
    return '其他';
}

export const dotKey = (dot: DotTodoScope) => JSON.stringify([dot.workspaceId, dot.sessionId, dot.dotId, dot.dotSessionId]);

type Row = { key: string; time: number; name: string; type: FileType } & (
    | { output: RecentOutput }
    | { dot: FileDot; entry: DotFileEntry; registered: boolean }
    | { dot: FileDot; delivery: DotDeliveryFile }
);

export function fileRows(pages: FilePage[], images: RecentOutput[], chat: (dot: FileDot) => DotFileEntry[],
    type: FileType, query: string) {
    const rows: Row[] = [];
    const q = query.toLowerCase();
    for (const { dot, list } of pages) {
        const prefix = dotKey(dot);
        const seen = new Set<string>();
        const add = (entry: DotFileEntry, registered: boolean) => {
            if (seen.has(entry.ref) || ![entry.name, entry.taskTitle ?? ''].some(text => text.toLowerCase().includes(q))) return;
            seen.add(entry.ref);
            rows.push({ key: prefix + entry.ref, time: Date.parse(entry.createdAt), type: fileType(entry.name, entry.mimeType),
                name: entry.name, dot, entry, registered });
        };
        list.items.forEach(item => add(item, true));
        chat(dot).forEach(item => add(item, false));
        for (const delivery of list.deliveries) {
            rows.push({ key: prefix + delivery.id, time: Date.parse(delivery.updatedAt), type: fileType(delivery.name),
                name: delivery.name, dot, delivery });
        }
    }
    const seen = new Set<string>();
    for (const output of images) {
        const key = JSON.stringify([output.workspace.sessionId, output.dotId, output.image.ref]);
        if (seen.has(key) || ![output.title, output.image.name].some(text => text.toLowerCase().includes(q))) continue;
        seen.add(key);
        rows.push({ key, time: output.image.time, type: '图片', name: output.image.name, output });
    }
    return rows.filter(row => type === '全部' || row.type === type).sort((a, b) => b.time - a.time);
}

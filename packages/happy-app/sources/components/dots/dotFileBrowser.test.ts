import { expect, it } from 'vitest';
import type { RecentOutput } from '@/sync/dotsWorkspaceRead';
import { dotKey, fileRows, fileType, type FileDot, type FilePage } from './dotFileBrowser';

const dot = { workspaceId: 'workspace', sessionId: 'ws', dotId: 'a', dotSessionId: 'chat', name: 'A' } as FileDot;
const entry = { id: 'a', ref: 'happy-file:old/chat-file', name: 'photo.JPG', mimeType: 'application/octet-stream',
    createdAt: new Date(200).toISOString(), source: 'upload' as const, sourceSessionId: 'old', size: 100 };
const page: FilePage = { dot, list: { workspaceId: dot.workspaceId, dotId: dot.dotId, requestId: '123', nextOffset: null,
    items: [entry], deliveries: [{ id: 'guide', name: 'guide.md', path: 'docs/guide.md',
        taskId: 'task', taskTitle: '指南', updatedAt: new Date(300).toISOString() }] } };
const output: RecentOutput = { workspace: dot, dotId: 'a', dotSessionId: 'chat', dotName: 'A', title: '封面', taskId: 'task',
    sessionId: 'exec', image: { ref: 'sessions/exec/attachments/photo.enc', name: 'cover.png', time: 250, mimeType: 'image/png',
        size: 100, turnID: 'turn', messageID: 'msg', seq: 2, sentSeq: 1 } };
const chat = () => [entry, { ...entry, name: 'data.zip', ref: 'other', createdAt: new Date(100).toISOString() }];

it('merges all sources newest first and prefers the indexed copy over the loaded chat fallback', () => {
    const rows = fileRows([page], [output, output], chat, '全部', '');
    expect(rows.map(r => r.name)).toEqual(['guide.md', 'cover.png', 'photo.JPG', 'data.zip']);
    expect(rows[2]).toMatchObject({ registered: true, dot });
    expect(rows[3]).toMatchObject({ registered: false });
    expect(rows[1]).toMatchObject({ output: { sessionId: 'exec', dotSessionId: 'chat' } });
});

it('keeps separate Dot and workspace bindings even when ids, names and attachment references overlap', () => {
    const other = { ...dot, sessionId: 'other', dotSessionId: 'other-chat' };
    const rows = fileRows([page, { ...page, dot: other }], [], chat, '全部', '');
    expect(new Set(rows.map(r => r.key)).size).toBe(6);
    expect(dotKey(dot)).not.toEqual(dotKey({ ...dot, dotSessionId: 'rotated' }));
    expect(dotKey(dot)).not.toEqual(dotKey({ ...dot, dotId: 'b' }));
});

it('filters uploads, documents, deliveries and chat files by type and image task title', () => {
    const names = (type: Parameters<typeof fileRows>[3], query = '') =>
        fileRows([page], [output], chat, type, query).map(row => row.name);
    expect(names('图片')).toEqual(['cover.png', 'photo.JPG']);
    expect(names('图片', '封面')).toEqual(['cover.png']);
    expect(names('文档')).toEqual(['guide.md']);
    expect(names('其他')).toEqual(['data.zip']);
    expect(fileType('document', 'application/pdf')).toBe('文档');
    expect(fileType('book.XLSX')).toBe('文档');
    expect(fileType('photo', 'image/png')).toBe('图片');
});

it('matches backfilled Dot file entries by task title and classifies them as images', () => {
    const backfilled = {
        ...entry,
        id: 'backfill-1',
        ref: 'happy-file:chat/11111111-2222-3333-4444-555555555555',
        name: '桌面收起态.png',
        mimeType: 'image/png',
        taskId: '3fbdfb30-ff67-4e97-b84f-2d58c1079c36',
        taskTitle: '精简家庭影音门户导航并适配手机抽屉菜单',
        origin: 'backfill' as const,
    };
    const backfillPage: FilePage = { ...page, list: { ...page.list, items: [backfilled], deliveries: [] } };
    const rows = fileRows([backfillPage], [], () => [], '图片', '家庭影音门户');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: '桌面收起态.png', type: '图片', entry: { taskId: backfilled.taskId, origin: 'backfill' } });
});

import { expect, it } from 'vitest';
import { DOT_FILE_LIMIT, DOT_MAX_FILES_PER_MESSAGE, dotFileMachines, dotFileMessage, dotFilesMessage, formatAttachmentSize, safeFileName } from './dotFile';

it('keeps name and note in history and only the opaque reference in dispatch input', () => {
    const name = safeFileName('目录/原件\n`\u202e.zip');
    expect(name).toBe('目录_原件___.zip');
    const ref = 'happy-file:session/id';
    const message = dotFileMessage(name, ref, '交给 Agent');
    expect(message.text.startsWith('交给 Agent')).toBe(true);
    expect(message.text.endsWith(ref)).toBe(true);
    expect(message.text).not.toContain(name);
    expect(message.displayText).toContain(name);
    expect(message.displayText).not.toContain(ref);
    expect(dotFileMessage(name, ref, '').text).toContain(ref);
});

it('bundles multiple file refs cleanly for Dot dispatch and formats sizes', () => {
    const ref1 = 'happy-file:session/11111111-2222-3333-4444-555555555555';
    const ref2 = 'happy-file:session/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const message = dotFilesMessage([
        { name: '需求说明.pdf', ref: ref1 },
        { name: '附件包.zip', ref: ref2 },
    ], '请一起处理');
    expect(message.text).toContain(ref1);
    expect(message.text).toContain(ref2);
    expect(message.text).toContain('【用户附件】');
    expect(message.displayText).toContain('需求说明.pdf');
    expect(message.displayText).toContain('附件包.zip');
    expect(DOT_MAX_FILES_PER_MESSAGE).toBe(16);
    expect(formatAttachmentSize(0)).toBe('0 B');
    expect(formatAttachmentSize(512)).toBe('512 B');
    expect(formatAttachmentSize(2048)).toBe('2.0 KB');
    expect(formatAttachmentSize(2 * 1024 * 1024)).toBe('2.0 MB');
});

it('reserves room for the largest header and accepts binary and extensionless names', () => {
    expect(DOT_FILE_LIMIT).toBe(10481664);
    expect(DOT_FILE_LIMIT + 2 + 72 * 32 + 40 + 2 + 400).toBeLessThan(10 * 1024 * 1024);
    expect(safeFileName('无扩展')).toBe('无扩展');
    expect(safeFileName('a.bin')).toBe('a.bin');
});

it('includes eligible first dispatch machines without existing tasks and excludes restricted executors', () => {
    const machine = { machineID: 'fresh', name: 'new', online: false, roots: null, denied: [], revision: 0 };
    const access = { dotId: 'dot', dots: [], workers: [machine, machine,
        { ...machine, machineID: 'limited', roots: ['/project'] }, { ...machine, machineID: 'blocked', denied: ['/data'] }] };
    expect(dotFileMachines(access, 'dot')).toEqual(['fresh']);
    expect(() => dotFileMachines(access, 'other')).toThrow();
    expect(() => dotFileMachines({ ...access, workers: access.workers.slice(2) }, 'dot')).toThrow();
});

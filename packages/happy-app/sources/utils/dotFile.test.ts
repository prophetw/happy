import { expect, it } from 'vitest';
import { DOT_FILE_LIMIT, dotFileMachines, dotFileMessage, safeFileName } from './dotFile';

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

import { expect, it } from 'vitest';
import { DOT_FILE_LIMIT, dotFileMessage, safeFileName } from './dotFile';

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

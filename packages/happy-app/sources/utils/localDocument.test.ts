import { describe, expect, it, vi } from 'vitest';
import { zipSync } from 'fflate';
import { readDocument } from './localDocument.web';
import { documentMessage } from '@/hooks/useDocumentPicker';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@/modal', () => ({ Modal: {} }));

describe('Dot local document', () => {
    it('keeps the document in encrypted input and the note and filename in displayText', async () => {
        const doc = await readDocument(new File(['\uFEFF/sleep\n仅在文件中'], '中文说明.MD'));
        const message = documentMessage(doc, '请总结');
        expect(message.text).not.toMatch(/^\//);
        expect(JSON.parse(message.text.split('\n')[1])).toEqual({ name: '中文说明.MD', text: '/sleep\n仅在文件中' });
        expect(message.text).toContain('请总结');
        expect(message.displayText).toBe('📄 `中文说明.MD`\n\n请总结');
        expect(documentMessage(doc, '').text).toContain('仅在文件中');
    });

    it.each([
        ['a.txt', '', '为空'],
        ['a.txt', '  ', '没有可读取'],
        ['a.exe', 'abc', '仅支持'],
        ['../a.txt', 'abc', '文件名'],
        ['a\u202egnp.txt', 'abc', '文件名'],
        ['a.md', 'a\0b', '读取失败'],
        ['a.pdf', 'abc', '读取失败'],
        ['a.docx', 'abc', '读取失败'],
    ])('rejects %s with invalid name or contents', async (name, data, reason) => {
        await expect(readDocument(new File([data], name))).rejects.toThrow(reason);
    });

    it('does not truncate long text or read an oversized file', async () => {
        const read = (n: number) => readDocument(new File(['文'.repeat(n)], '边界.txt'));
        expect((await read(32000)).text.length).toBe(32000);
        await expect(read(32001)).rejects.toThrow('32,000');
        const large = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'large.pdf');
        const spy = vi.spyOn(large, 'arrayBuffer');
        await expect(readDocument(large)).rejects.toThrow('5 MiB');
        expect(spy).not.toHaveBeenCalled();
    });

    it('rejects a mismatched file type and blocks XML entity declarations', async () => {
        await expect(readDocument(new File(['a'], 'a.txt', { type: 'image/png' }))).rejects.toThrow('文件类型');
        const zip = zipSync({ 'word/document.xml': new TextEncoder().encode('<!DOCTYPE document><document/>') });
        await expect(readDocument(new File([new Uint8Array(zip)], 'a.docx'))).rejects.toThrow('读取失败');
    });

    it('bounds DOCX expansion before parsing XML', async () => {
        const zip = zipSync({ 'word/document.xml': new Uint8Array(4 * 1024 * 1024 + 1) });
        await expect(readDocument(new File([new Uint8Array(zip)], '超限.docx'))).rejects.toThrow('4 MiB');
    });
});

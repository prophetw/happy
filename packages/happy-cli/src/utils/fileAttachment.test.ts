import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    formatSessionFilePrompt,
    prepareSessionFileAttachments,
    splitImageAndFileAttachments,
} from './fileAttachment';

const tempDirs: string[] = [];
afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('session file attachments', () => {
    it('saves non-image files privately with safe extensions and preserves Chinese display names', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-session-files-'));
        tempDirs.push(root);
        const bytes = new TextEncoder().encode('你好，这是一个测试 PDF/文本内容');
        const { savedFiles, failed } = await prepareSessionFileAttachments(
            [{ data: bytes, mimeType: 'text/markdown', name: '../测试文档.md' }],
            { sessionId: 'sess-123', cacheRootDir: root },
        );
        expect(failed).toBe(0);
        expect(savedFiles).toHaveLength(1);
        expect(savedFiles[0].path.startsWith(join(root, 'sess-123'))).toBe(true);
        expect(savedFiles[0].path.endsWith('.md')).toBe(true);
        expect(savedFiles[0].path).not.toContain('测试文档');
        expect(statSync(savedFiles[0].path).mode & 0o777).toBe(0o400);
        expect(readFileSync(savedFiles[0].path).toString('utf8')).toBe('你好，这是一个测试 PDF/文本内容');

        const prompt = formatSessionFilePrompt('请帮我总结', savedFiles);
        expect(prompt).toContain('请帮我总结');
        expect(prompt).toContain(savedFiles[0].path);
        expect(prompt).toContain(JSON.stringify('../测试文档.md'));
        expect(formatSessionFilePrompt('', savedFiles)).toContain(savedFiles[0].path);
    });

    it('separates image and non-image attachments without dropping either', () => {
        const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const pdf = new TextEncoder().encode('%PDF-1.4');
        const { images, files } = splitImageAndFileAttachments(
            [
                { data: png, mimeType: 'image/png', name: 'shot.png' },
                { data: pdf, mimeType: 'application/pdf', name: '方案.pdf' },
            ],
            (d) => d[0] === 0x89,
        );
        expect(images.map((a) => a.name)).toEqual(['shot.png']);
        expect(files.map((a) => a.name)).toEqual(['方案.pdf']);
    });
});

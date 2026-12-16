// Hosted Dot file events are image-only. Extract text locally and keep the
// original bytes out of the relay, persistent drafts and the attachment cache.
const maxText = 32_000;
const utf8 = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

export class DocumentError extends Error {}

function checkLength(text: string) {
    if (text.length > maxText) throw new DocumentError('文档正文超过 32,000 个字符，请拆分后再添加。');
}

async function pdfText(bytes: Uint8Array) {
    if (utf8(bytes.subarray(0, 5)) !== '%PDF-') throw new Error('Invalid PDF');
    const { getDocument } = await import('unpdf/pdfjs');
    const task = getDocument({
        data: bytes, disableFontFace: true, useWorkerFetch: false, useWasm: false,
        stopAtErrors: true, verbosity: 0,
    });
    try {
        const pdf = await task.promise;
        if (pdf.numPages > 100) throw new DocumentError('PDF 超过 100 页，请拆分后再添加。');
        let text = '';
        for (let i = 1; i <= pdf.numPages; i++) {
            const page = await pdf.getPage(i);
            const content = await page.getTextContent();
            for (const item of content.items) {
                if ('str' in item) text += item.str + (item.hasEOL ? '\n' : '');
                checkLength(text);
            }
            text += '\n';
            page.cleanup();
        }
        return text;
    } finally {
        await task.destroy();
    }
}

async function docxText(bytes: Uint8Array) {
    const { unzipSync } = await import('fflate');
    const part = 'word/document.xml';
    let size: number | undefined;
    const files = unzipSync(bytes, { filter(entry) {
        if (entry.name !== part) return false;
        if (size !== undefined || entry.originalSize > 4 * 1024 * 1024) {
            throw new DocumentError('DOCX 正文结构异常或超过 4 MiB，请另存为 TXT。');
        }
        size = entry.originalSize;
        return true;
    } });
    const data = files[part];
    if (!data || data.length !== size) throw new Error('Invalid DOCX');
    const xml = utf8(data);
    if (/<!DOCTYPE/i.test(xml)) throw new Error('Unexpected DTD');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const root = doc.documentElement;
    if (root.localName !== 'document' || doc.querySelector('parsererror')
        || !['http://schemas.openxmlformats.org/wordprocessingml/2006/main',
            'http://purl.oclc.org/ooxml/wordprocessingml/main'].includes(root.namespaceURI ?? '')) {
        throw new Error('Invalid Word XML');
    }
    let text = '';
    for (const node of Array.from(root.getElementsByTagNameNS(root.namespaceURI, '*'))) {
        switch (node.localName) {
            case 'p': case 'br': case 'cr': text += '\n'; break;
            case 'tab': text += '\t'; break;
            case 't': text += node.textContent; break;
        }
        checkLength(text);
    }
    return text;
}

export async function readDocument(file: File) {
    const name = file.name.normalize('NFC');
    if (!name.trim() || name.length > 180 || /[\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
        throw new DocumentError('文件名过长或包含非法字符，请重命名后再添加。');
    }
    const ext = name.match(/\.(txt|md|pdf|docx)$/i)?.[1].toLowerCase();
    if (!ext) throw new DocumentError('仅支持 TXT、MD、PDF 和 DOCX 文档。');
    // Browsers sometimes provide no MIME type, or a generic type for a ZIP container.
    const types = ext === 'pdf' ? ['application/pdf']
        : ext === 'docx' ? ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip']
        : ['text/plain', 'text/markdown', 'text/x-markdown'];
    if (file.type && file.type !== 'application/octet-stream' && !types.includes(file.type)) {
        throw new DocumentError('文件类型与扩展名不符，请检查后再添加。');
    }
    if (!file.size) throw new DocumentError('文档为空，请选择有正文的文件。');
    if (file.size > 5 * 1024 * 1024) throw new DocumentError('文档超过 5 MiB，请拆分后再添加。');
    try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const text = ext === 'pdf' ? await pdfText(bytes) : ext === 'docx' ? await docxText(bytes) : utf8(bytes);
        if (!text.trim()) throw new DocumentError('没有可读取的正文。扫描件请先转为文字。');
        if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) throw new Error('Binary content');
        checkLength(text);
        return { name, text };
    } catch (error) {
        if (error instanceof DocumentError) throw error;
        throw new DocumentError('读取失败，请检查文件格式或是否加密。TXT 和 MD 请使用 UTF-8 编码。');
    }
}

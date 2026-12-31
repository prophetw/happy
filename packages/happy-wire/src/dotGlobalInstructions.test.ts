import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    decodeDotGlobalInstructions,
    decodeDotWorkerInstructions,
    DOT_GLOBAL_INSTRUCTIONS_KEY,
    DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH,
    DOT_WORKER_INSTRUCTIONS_KEY,
    DOT_WORKER_INSTRUCTIONS_MAX_LENGTH,
    dotGlobalInstructionsText,
    dotWorkerInstructionsText,
    readDotGlobalInstructions,
    readDotWorkerInstructions,
} from './dotGlobalInstructions';

const encode = (text: string) => Buffer.from(JSON.stringify(text), 'utf8').toString('base64');

describe('dotGlobalInstructions and dotWorkerInstructions', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('decodes UTF-8 instructions while preserving whitespace and enforces max length', () => {
        const sample = '  第一行\n\n  保留缩进 ✨';
        expect(decodeDotGlobalInstructions(encode(sample))).toBe(sample);
        expect(decodeDotGlobalInstructions(encode(sample.repeat(200)))).toBe(sample.repeat(200));
        expect(decodeDotWorkerInstructions(encode(sample))).toBe(sample);
        expect(dotGlobalInstructionsText.safeParse('x'.repeat(DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH)).success).toBe(true);
        expect(dotGlobalInstructionsText.safeParse('x'.repeat(DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH + 1)).success).toBe(false);
        expect(dotWorkerInstructionsText.safeParse('x'.repeat(DOT_WORKER_INSTRUCTIONS_MAX_LENGTH)).success).toBe(true);
        expect(dotWorkerInstructionsText.safeParse('x'.repeat(DOT_WORKER_INSTRUCTIONS_MAX_LENGTH + 1)).success).toBe(false);
        expect(() => decodeDotWorkerInstructions(encode('x'.repeat(DOT_WORKER_INSTRUCTIONS_MAX_LENGTH + 1)))).toThrow();
    });

    it.each([
        {
            label: 'global',
            key: DOT_GLOBAL_INSTRUCTIONS_KEY,
            encodedKey: encodeURIComponent(DOT_GLOBAL_INSTRUCTIONS_KEY),
            read: readDotGlobalInstructions,
            errorCode: 'dot_global_instructions_read_failed',
        },
        {
            label: 'worker',
            key: DOT_WORKER_INSTRUCTIONS_KEY,
            encodedKey: encodeURIComponent(DOT_WORKER_INSTRUCTIONS_KEY),
            read: readDotWorkerInstructions,
            errorCode: 'dot_worker_instructions_read_failed',
        },
    ])('reads $label instructions from KV, handles 404 Key not found, and fails closed on non-404 errors', async entry => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);

        fetchMock.mockResolvedValueOnce(Response.json({ error: 'Key not found' }, { status: 404 }));
        await expect(entry.read('https://relay.example/', 'tok-1', undefined)).resolves.toEqual({ text: '', version: -1 });
        expect(fetchMock).toHaveBeenLastCalledWith(
            `https://relay.example/v1/kv/${entry.encodedKey}`,
            expect.objectContaining({
                headers: expect.objectContaining({ Authorization: 'Bearer tok-1', 'Cache-Control': 'no-cache' }),
                cache: 'no-store',
                redirect: 'error',
            }),
        );

        fetchMock.mockResolvedValueOnce(Response.json({ key: entry.key, version: 3, value: encode('  line1\nline2') }));
        await expect(entry.read('https://relay.example', 'tok-2', undefined)).resolves.toEqual({ text: '  line1\nline2', version: 3 });

        fetchMock.mockResolvedValueOnce(Response.json({ error: 'Route not found' }, { status: 404 }));
        await expect(entry.read('https://relay.example', 'tok-2', undefined)).rejects.toThrow(entry.errorCode);

        fetchMock.mockResolvedValueOnce(Response.json({ error: 'Unauthorized' }, { status: 401 }));
        await expect(entry.read('https://relay.example', 'tok-2', undefined)).rejects.toThrow(entry.errorCode);

        fetchMock.mockResolvedValueOnce(Response.json({ key: 'dots:other', version: 0, value: encode('x') }));
        await expect(entry.read('https://relay.example', 'tok-2', undefined)).rejects.toThrow();
    });
});

import { describe, expect, it } from 'vitest';
import { classifyMarkdownImageUrl } from './attachmentImageRef';

describe('classifyMarkdownImageUrl', () => {
    it('extracts sessionId and canonical ref for valid encrypted session attachments', () => {
        expect(classifyMarkdownImageUrl('sessions/cmy9w043h3ceaql1p923pbqqz/attachments/e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc')).toEqual({
            kind: 'attachment',
            sessionId: 'cmy9w043h3ceaql1p923pbqqz',
            ref: 'sessions/cmy9w043h3ceaql1p923pbqqz/attachments/e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc',
            fileName: 'e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc',
        });

        expect(classifyMarkdownImageUrl('/sessions/cmy9w043h3ceaql1p923pbqqz/attachments/43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc')).toEqual({
            kind: 'attachment',
            sessionId: 'cmy9w043h3ceaql1p923pbqqz',
            ref: 'sessions/cmy9w043h3ceaql1p923pbqqz/attachments/43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc',
            fileName: '43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc',
        });

        expect(classifyMarkdownImageUrl('<sessions/sess_1/attachments/43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc>')).toEqual({
            kind: 'attachment',
            sessionId: 'sess_1',
            ref: 'sessions/sess_1/attachments/43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc',
            fileName: '43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc',
        });

        expect(classifyMarkdownImageUrl('sessions/sess_1/attachments/43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc "inbox.png"')).toEqual({
            kind: 'attachment',
            sessionId: 'sess_1',
            ref: 'sessions/sess_1/attachments/43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc',
            fileName: '43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc',
        });
    });

    it.each([
        'sessions/../other/attachments/e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc',
        'sessions/cmy9w/attachments/../../secret.enc',
        'sessions/cmy9w/attachments/e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc?raw=1',
        'https://desktop-8ut4p0p.taild92624.ts.net/home-relay/v1/sessions/cmy9w/attachments/e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc',
        '/v1/sessions/cmy9w/attachments/e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc',
        'relative/path/secret.enc',
        'sessions/cmy9w/attachments/plain.png',
    ])('blocks malformed or direct encrypted attachment path without raw fallback (%s)', url => {
        expect(classifyMarkdownImageUrl(url)).toEqual({ kind: 'invalid-attachment' });
    });

    it('preserves ordinary external and data image URLs', () => {
        expect(classifyMarkdownImageUrl('https://example.com/chart.png')).toEqual({
            kind: 'external',
            url: 'https://example.com/chart.png',
        });
        expect(classifyMarkdownImageUrl('data:image/png;base64,abc123')).toEqual({
            kind: 'external',
            url: 'data:image/png;base64,abc123',
        });
    });
});

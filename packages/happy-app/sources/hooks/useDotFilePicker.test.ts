import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    platform: { OS: 'ios' },
    getDocumentAsync: vi.fn(),
    getInfoAsync: vi.fn(),
    alert: vi.fn(),
    state: [] as any[],
    setState: vi.fn(),
    refs: [] as Array<{ current: any }>,
    refIndex: 0,
}));

vi.mock('react', () => ({
    useState: (initial: any) => {
        const value = typeof initial === 'function' ? initial() : initial;
        mocks.state = value;
        return [mocks.state, (next: any) => {
            mocks.state = typeof next === 'function' ? next(mocks.state) : next;
            mocks.setState(mocks.state);
        }];
    },
    useRef: (initial: any) => {
        const idx = mocks.refIndex++;
        if (!mocks.refs[idx]) mocks.refs[idx] = { current: initial };
        return mocks.refs[idx];
    },
    useCallback: (fn: any) => fn,
    useLayoutEffect: () => {},
}));

vi.mock('react-native', () => ({ Platform: mocks.platform }));
vi.mock('expo-document-picker', () => ({ getDocumentAsync: mocks.getDocumentAsync }));
vi.mock('expo-file-system/legacy', () => ({ getInfoAsync: mocks.getInfoAsync }));
vi.mock('@/modal', () => ({ Modal: { alert: mocks.alert } }));

import { useDotFilePicker } from './useDotFilePicker';
import { DOT_FILE_LIMIT } from '@/utils/dotFile';

function renderHook(scope: string | null = 'scope', options = {}) {
    mocks.refIndex = 0;
    return useDotFilePicker(scope, options);
}

beforeEach(() => {
    mocks.platform.OS = 'ios';
    mocks.refs = [];
    mocks.state = [];
    mocks.getDocumentAsync.mockReset();
    mocks.getInfoAsync.mockReset();
    mocks.alert.mockReset();
    mocks.setState.mockReset();
});

describe('useDotFilePicker (native multi-select)', () => {
    it('supports multi-select with Chinese filenames, skips oversized/duplicate files explicitly, and preserves list on cancel', async () => {
        mocks.getDocumentAsync.mockResolvedValueOnce({
            canceled: false,
            assets: [
                { name: '测试报告.pdf', size: 1024, uri: 'file:///cache/a.pdf', mimeType: 'application/pdf', lastModified: 1 },
                { name: '超大包.zip', size: DOT_FILE_LIMIT + 1, uri: 'file:///cache/b.zip', mimeType: 'application/zip', lastModified: 2 },
                { name: '测试报告.pdf', size: 1024, uri: 'file:///cache/a2.pdf', mimeType: 'application/pdf', lastModified: 1 },
                { name: '日志.log', uri: 'file:///cache/c.log', mimeType: 'text/plain', lastModified: 3 },
            ],
        });
        mocks.getInfoAsync.mockResolvedValueOnce({ exists: true, isDirectory: false, size: 256 });

        const hook = renderHook('scope', { isDot: true });
        hook.pick!();
        await vi.waitFor(() => expect(mocks.setState).toHaveBeenCalled());

        expect(mocks.state.map((f) => [f.name, f.size, f.status])).toEqual([
            ['测试报告.pdf', 1024, 'pending'],
            ['日志.log', 256, 'pending'],
        ]);
        expect(mocks.alert).toHaveBeenCalledOnce();
        expect(mocks.alert.mock.calls[0][1]).toContain('超大包.zip');
        expect(mocks.alert.mock.calls[0][1]).toContain('跳过重复');

        // Cancel preserves existing selected files.
        mocks.getDocumentAsync.mockResolvedValueOnce({ canceled: true, assets: null });
        hook.pick!();
        await new Promise((r) => setTimeout(r, 20));
        expect(mocks.state).toHaveLength(2);

        // Update marks upload progress and ref; remove drops only targeted file.
        const firstId = mocks.state[0].id;
        hook.update(firstId, { status: 'uploaded', progress: 1, ref: 'happy-file:s/id' });
        expect(mocks.state[0]).toMatchObject({ status: 'uploaded', progress: 1, ref: 'happy-file:s/id' });
        hook.remove(firstId);
        expect(mocks.state).toHaveLength(1);
        expect(mocks.state[0].name).toBe('日志.log');

        // Referencing an already-uploaded Dot file skips re-upload and deduplicates by ref.
        const existingRef = 'happy-file:s/11111111-2222-3333-4444-555555555555';
        expect(hook.addExisting!({ ref: existingRef, name: 'spec.md', size: 512, mimeType: 'text/markdown' })).toBe(true);
        expect(hook.addExisting!({ ref: existingRef, name: 'spec.md', size: 512, mimeType: 'text/markdown' })).toBe(true);
        expect(mocks.state).toHaveLength(2);
        expect(mocks.state[1]).toMatchObject({
            name: 'spec.md',
            ref: existingRef,
            status: 'uploaded',
            progress: 1,
        });
    });
});

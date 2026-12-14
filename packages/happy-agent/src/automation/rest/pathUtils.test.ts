import { describe, expect, it } from 'vitest';
import {
    absoluteSystemPath,
    isAbsoluteSystemPath,
    isCanonicalDirectoryPath,
    isWindowsDriveAbsolutePath,
} from './pathUtils';

describe('cross-platform pathUtils (POSIX + native Windows)', () => {
    it('accepts canonical POSIX and Windows drive-letter paths', () => {
        for (const p of ['/tmp/proj', '/home/dev/中文目录']) {
            expect(isAbsoluteSystemPath(p), p).toBe(true);
            expect(isWindowsDriveAbsolutePath(p), p).toBe(false);
            expect(isCanonicalDirectoryPath(p), p).toBe(true);
            expect(absoluteSystemPath.safeParse(p).success, p).toBe(true);
        }
        for (const p of ['C:\\Users\\Admin\\workspace', 'D:\\happy-win\\中文项目', 'e:\\a\\b']) {
            expect(isWindowsDriveAbsolutePath(p), p).toBe(true);
            expect(isAbsoluteSystemPath(p), p).toBe(true);
            expect(isCanonicalDirectoryPath(p), p).toBe(true);
            expect(absoluteSystemPath.safeParse(p).success, p).toBe(true);
        }
    });

    it('rejects UNC, drive roots, traversal, mixed slashes, trailing slashes, and control chars', () => {
        for (const bad of [
            '',
            '/',
            '/tmp/',
            '/tmp/../etc',
            '/tmp//x',
            '/tmp/\\x',
            '\\\\server\\share\\proj',
            'C:\\',
            'C:',
            'C:\\workspace\\',
            'C:/workspace',
            'C:\\a\\..\\b',
            'C:\\a\\.\\b',
            'C:\\a\\\\b',
            'C:\\a\u0000b',
            'C:\\a\nb',
            'relative\\path',
        ]) {
            expect(isCanonicalDirectoryPath(bad), bad).toBe(false);
        }
        expect(absoluteSystemPath.safeParse('\\\\server\\share').success).toBe(false);
        expect(absoluteSystemPath.safeParse('relative/path').success).toBe(false);
    });
});

import { posix } from 'node:path';
import { z } from 'zod';

/**
 * Matches a canonical Windows drive-letter absolute path (e.g. `C:\Users\dev\proj` or `D:\`).
 * Rejects UNC paths (`\\server\share`), forward slashes, control characters, relative `.`/`..`
 * segments, duplicate backslashes, and trailing backslashes (except drive root `C:\`).
 */
export function isWindowsDriveAbsolutePath(value: string): boolean {
    if (value.length < 3 || value.length > 4096) return false;
    if (!/^[A-Za-z]:\\/.test(value)) return false;
    if (/[\/\x00-\x1f\x7f]/.test(value)) return false;
    if (value.includes('\\\\')) return false;
    if (value.length > 3 && value.endsWith('\\')) return false;
    if (value.length === 3) return true;
    const segments = value.slice(3).split('\\');
    return segments.every(seg => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * Accepts POSIX absolute paths (`/foo/bar`) and canonical Windows drive-letter paths (`D:\foo\bar`).
 */
export function isAbsoluteSystemPath(value: unknown): value is string {
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false;
    if (value.startsWith('/')) return !/[\x00-\x1f\x7f]/.test(value);
    return isWindowsDriveAbsolutePath(value);
}

/**
 * Strict canonical directory path for project scopes and directory selections:
 * - POSIX: `/a/b` (normalized, no backslashes, no trailing slash, min length 2)
 * - Windows: `D:\a\b` (canonical drive path beneath drive root, no trailing slash)
 */
export function isCanonicalDirectoryPath(value: string): boolean {
    if (value.length < 2 || value.length > 4096) return false;
    if (value.startsWith('/')) {
        return !/[\\\x00-\x1f\x7f]/.test(value) && posix.normalize(value) === value && !value.endsWith('/');
    }
    return isWindowsDriveAbsolutePath(value) && value.length > 3;
}

export const absoluteSystemPath = z.string().min(1).max(4096).refine(isAbsoluteSystemPath, 'Absolute path required');

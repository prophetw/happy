import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Logger, pruneLogDirectory } from './logger';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Logger rotation and directory pruning', () => {
    it('rotates active log file when size exceeds maxFileBytes', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-logger-rotate-'));
        dirs.push(dir);
        const logPath = join(dir, `2026-12-08-00-00-00-pid-${process.pid}.log`);
        const instance = new Logger(logPath, { maxFileBytes: 128, autoPrune: false });

        instance.debug('first-entry-' + 'a'.repeat(80));
        expect(existsSync(`${logPath}.1`)).toBe(false);

        instance.debug('second-entry-' + 'b'.repeat(80));
        expect(existsSync(`${logPath}.1`)).toBe(true);
        expect(readFileSync(`${logPath}.1`, 'utf8')).toContain('first-entry-');
        expect(readFileSync(logPath, 'utf8')).toContain('second-entry-');
    });

    it('prunes oldest dead-PID logs while preserving live-PID and active logs', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-logger-prune-'));
        dirs.push(dir);
        const active = join(dir, `2026-12-08-00-00-03-pid-${process.pid}.log`);
        const liveSibling = join(dir, `2026-12-08-00-00-00-pid-${process.pid}-daemon.log`);
        const deadOld = join(dir, '2026-12-01-00-00-00-pid-99999991.log');
        const deadNew = join(dir, '2026-12-07-00-00-00-pid-99999992.log');

        writeFileSync(active, 'a'.repeat(100));
        writeFileSync(liveSibling, 'b'.repeat(100));
        writeFileSync(deadOld, 'c'.repeat(200));
        writeFileSync(deadNew, 'd'.repeat(100));
        utimesSync(deadOld, 1000, 1000);
        utimesSync(deadNew, 2000, 2000);

        const removed = pruneLogDirectory(dir, active, 350, 10);
        expect(removed).toBe(1);
        expect(existsSync(deadOld)).toBe(false);
        expect(existsSync(deadNew)).toBe(true);
        expect(existsSync(liveSibling)).toBe(true);
        expect(existsSync(active)).toBe(true);
    });
});

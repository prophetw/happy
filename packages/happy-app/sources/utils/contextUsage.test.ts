import { describe, expect, it } from 'vitest';
import { formatTokenCount, getContextStatus } from './contextUsage';

const theme = { colors: { warningCritical: 'critical', warning: 'warning', textSecondary: 'secondary' } } as any;

describe('contextUsage', () => {
    it('formats token counts without rounding a real value into the denominator', () => {
        expect(formatTokenCount(999)).toBe('999');
        expect(formatTokenCount(999_499)).toBe('999k');
        expect(formatTokenCount(1_000_000)).toBe('1M');
        expect(formatTokenCount(2_000_000)).toBe('2M');
        expect(formatTokenCount(2_400_000)).toBe('2.4M');
    });

    it('has no status without an honest window', () => {
        expect(getContextStatus(120_000, true, theme, undefined)).toBeNull();
        expect(getContextStatus(120_000, true, theme, 0)).toBeNull();
        expect(getContextStatus(Number.NaN, true, theme, 1_000_000)).toBeNull();
    });

    it('hides a healthy context unless the setting asks for it', () => {
        expect(getContextStatus(280_000, false, theme, 1_000_000)).toBeNull();
        expect(getContextStatus(280_000, true, theme, 1_000_000)).toMatchObject({
            percent: 28,
            color: 'secondary',
            overWindow: false,
        });
    });

    it('keeps the warning thresholds for nearly full contexts', () => {
        expect(getContextStatus(940_000, false, theme, 1_000_000)).toMatchObject({
            percent: 94,
            color: 'warning',
        });
        expect(getContextStatus(970_000, false, theme, 1_000_000)).toMatchObject({
            percent: 97,
            color: 'critical',
        });
    });

    it('reports a real over-window value instead of clipping it to 100%', () => {
        const status = getContextStatus(2_000_000, false, theme, 1_000_000);
        expect(status).toMatchObject({
            percent: 200,
            usedTokens: 2_000_000,
            windowTokens: 1_000_000,
            color: 'critical',
            overWindow: true,
        });
    });
});

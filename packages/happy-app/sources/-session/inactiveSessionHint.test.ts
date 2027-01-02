import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '@/text/translations/en';
import { zhHans } from '@/text/translations/zh-Hans';

const mocks = vi.hoisted(() => ({
    locale: 'zh-Hans' as 'zh-Hans' | 'en',
}));

vi.mock('@/text', () => ({
    t: (key: string) => {
        const dict = mocks.locale === 'en' ? en : zhHans;
        return key.split('.').reduce<any>((acc, part) => acc?.[part], dict) ?? key;
    },
}));

import { resolveInactiveSessionHint } from './inactiveSessionHint';

describe('resolveInactiveSessionHint consistency between copy and available actions', () => {
    beforeEach(() => {
        mocks.locale = 'zh-Hans';
    });

    it('never instructs user to click a missing wake button when external Worker machine is offline (non-sleeping session)', () => {
        const result = resolveInactiveSessionHint({
            sleeping: false,
            canResume: false,
            resumeUnavailableReason: zhHans.sessionInfo.resumeSessionMachineOffline,
            hasResumeCommandBlock: true,
        });

        expect(result.showWakeButton).toBe(false);
        expect(result.showTerminalResume).toBe(true);
        expect(result.hintMessage).toBe(zhHans.sessionInfo.resumeSessionMachineOffline);
        expect(result.hintMessage).not.toContain('点击“唤醒会话”');
        expect(result.hintMessage).toContain('离线');
    });

    it('falls back to offline non-wakeable copy when canResume is false and no explicit reason is provided', () => {
        const result = resolveInactiveSessionHint({
            sleeping: false,
            canResume: false,
            hasResumeCommandBlock: true,
        });

        expect(result.showWakeButton).toBe(false);
        expect(result.showTerminalResume).toBe(true);
        expect(result.hintMessage).toBe(zhHans.session.inactiveOffline);
        expect(result.hintMessage).not.toContain('点击“唤醒会话”');
    });

    it('never mentions clicking Wake session for a sleeping session whose machine is offline', () => {
        const result = resolveInactiveSessionHint({
            sleeping: true,
            canResume: false,
            resumeUnavailableReason: zhHans.sessionInfo.resumeSessionMachineOffline,
            hasResumeCommandBlock: true,
        });

        expect(result.showWakeButton).toBe(false);
        expect(result.showTerminalResume).toBe(false);
        expect(result.hintMessage).not.toContain('点击“唤醒会话”');
        expect(result.hintMessage).toContain(zhHans.session.sleepingOffline);
        expect(result.hintMessage).toContain(zhHans.sessionInfo.resumeSessionMachineOffline);
    });

    it('keeps the wake button and wake copy when the machine is online and resumable', () => {
        const archived = resolveInactiveSessionHint({
            sleeping: false,
            canResume: true,
            hasResumeCommandBlock: true,
        });
        expect(archived.showWakeButton).toBe(true);
        expect(archived.showTerminalResume).toBe(false);
        expect(archived.hintMessage).toBe(zhHans.session.inactiveArchived);

        const sleeping = resolveInactiveSessionHint({
            sleeping: true,
            canResume: true,
            hasResumeCommandBlock: true,
        });
        expect(sleeping.showWakeButton).toBe(true);
        expect(sleeping.showTerminalResume).toBe(false);
        expect(sleeping.hintMessage).toBe(zhHans.session.codexSleeping);
    });

    it('keeps English offline copy consistent without telling the user to click a missing wake button', () => {
        mocks.locale = 'en';
        const offline = resolveInactiveSessionHint({
            sleeping: false,
            canResume: false,
            resumeUnavailableReason: en.sessionInfo.resumeSessionMachineOffline,
            hasResumeCommandBlock: true,
        });
        expect(offline.showWakeButton).toBe(false);
        expect(offline.showTerminalResume).toBe(true);
        expect(offline.hintMessage).toBe(en.sessionInfo.resumeSessionMachineOffline);
        expect(offline.hintMessage).not.toContain('Wake it to continue');
    });
});

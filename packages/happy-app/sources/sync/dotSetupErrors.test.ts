import { describe, expect, it } from 'vitest';

import { dotSetupEn, dotSetupZhHans, dotSetupZhHant } from '@/text/dotSetup';
import { en } from '@/text/translations/en';
import { zhHans } from '@/text/translations/zh-Hans';
import { zhHant } from '@/text/translations/zh-Hant';
import { ja } from '@/text/translations/ja';
import { es } from '@/text/translations/es';
import { it as itLocale } from '@/text/translations/it';
import { pt } from '@/text/translations/pt';
import { ca } from '@/text/translations/ca';
import { ru } from '@/text/translations/ru';
import { pl } from '@/text/translations/pl';
import {
    DOT_SETUP_ERROR_CODES,
    extractDotSetupErrorCode,
    resolveDotSetupConfigureError,
    resolveDotSetupStatusError,
} from './dotSetupErrors';

describe('dotSetupErrors (setup error mapping & localization)', () => {
    it('maps immediate 403 IMPORT_ACCOUNT_MISMATCH to original-export-account relogin prompt, never invalid setup code', () => {
        const res = resolveDotSetupConfigureError({ error: 'IMPORT_ACCOUNT_MISMATCH' });
        expect(res.code).toBe('IMPORT_ACCOUNT_MISMATCH');
        expect(res.isAccountMismatch).toBe(true);
        expect(res.message).toBe(dotSetupZhHans.errors.IMPORT_ACCOUNT_MISMATCH);
        expect(res.message).toContain('原导出账号');
        expect(res.message).not.toContain('验证码');
    });

    it('maps legacy status { error: RUNTIME_SETUP_FAILED, errorCode: IMPORT_ACCOUNT_MISMATCH } to account mismatch via errorCode', () => {
        const res = resolveDotSetupStatusError({
            error: 'RUNTIME_SETUP_FAILED',
            errorCode: 'IMPORT_ACCOUNT_MISMATCH',
        });
        expect(res).not.toBeNull();
        expect(res!.code).toBe('IMPORT_ACCOUNT_MISMATCH');
        expect(res!.isAccountMismatch).toBe(true);
        expect(res!.message).toBe(dotSetupZhHans.errors.IMPORT_ACCOUNT_MISMATCH);
        expect(res!.message).not.toBe(dotSetupZhHans.errors.RUNTIME_SETUP_FAILED);
    });

    it('preserves genuine INVALID_SETUP_CODE and does not mislabel unknown 403/401 or INVALID_ORIGIN as invalid setup code', () => {
        const invalidCode = resolveDotSetupConfigureError({ error: 'INVALID_SETUP_CODE' });
        expect(invalidCode.code).toBe('INVALID_SETUP_CODE');
        expect(invalidCode.isAccountMismatch).toBe(false);
        expect(invalidCode.message).toBe(dotSetupZhHans.errors.INVALID_SETUP_CODE);
        expect(invalidCode.message).toContain('安装验证码无效');

        const invalidOrigin = resolveDotSetupConfigureError({ error: 'INVALID_ORIGIN' });
        expect(invalidOrigin.code).toBe('INVALID_ORIGIN');
        expect(invalidOrigin.isAccountMismatch).toBe(false);
        expect(invalidOrigin.message).toBe(dotSetupZhHans.errors.INVALID_ORIGIN);
        expect(invalidOrigin.message).not.toContain('验证码');

        const unknownForbidden = resolveDotSetupConfigureError({ error: 'UNEXPECTED_FORBIDDEN' });
        expect(unknownForbidden.code).toBeNull();
        expect(unknownForbidden.isAccountMismatch).toBe(false);
        expect(unknownForbidden.message).toBe(dotSetupZhHans.errors.fallback);
        expect(unknownForbidden.message).not.toContain('验证码');

        const emptyBody = resolveDotSetupConfigureError(null);
        expect(emptyBody.code).toBeNull();
        expect(emptyBody.isAccountMismatch).toBe(false);
        expect(emptyBody.message).toBe(dotSetupZhHans.errors.fallback);
        expect(emptyBody.message).not.toContain('验证码');
    });

    it('preserves genuine RUNTIME_SETUP_FAILED when errorCode is absent or unrecognized', () => {
        const plainRuntimeErr = resolveDotSetupStatusError({ error: 'RUNTIME_SETUP_FAILED' });
        expect(plainRuntimeErr).not.toBeNull();
        expect(plainRuntimeErr!.code).toBe('RUNTIME_SETUP_FAILED');
        expect(plainRuntimeErr!.isAccountMismatch).toBe(false);
        expect(plainRuntimeErr!.message).toBe(dotSetupZhHans.errors.RUNTIME_SETUP_FAILED);
        expect(plainRuntimeErr!.message).not.toContain('原导出账号');

        const unknownRuntimeCode = resolveDotSetupStatusError({
            error: 'RUNTIME_SETUP_FAILED',
            errorCode: 'SOME_OTHER_RUNTIME_REASON',
        });
        expect(unknownRuntimeCode!.code).toBe('RUNTIME_SETUP_FAILED');
        expect(unknownRuntimeCode!.isAccountMismatch).toBe(false);
        expect(unknownRuntimeCode!.message).toBe(dotSetupZhHans.errors.RUNTIME_SETUP_FAILED);

        expect(resolveDotSetupStatusError({})).toBeNull();
        expect(extractDotSetupErrorCode({ errorCode: 'IMPORT_ACCOUNT_MISMATCH' })).toBe('IMPORT_ACCOUNT_MISMATCH');
    });

    it('provides localized dotSetup messages across English, Simplified/Traditional Chinese, and all supported locale tables', () => {
        const enMismatch = resolveDotSetupConfigureError(
            { error: 'IMPORT_ACCOUNT_MISMATCH' },
            dotSetupEn.errors.fallback,
            code => dotSetupEn.errors[code],
        );
        expect(enMismatch.message).toContain('original export account');
        expect(enMismatch.message).not.toContain('setup code');

        const zhHantMismatch = resolveDotSetupStatusError(
            { error: 'RUNTIME_SETUP_FAILED', errorCode: 'IMPORT_ACCOUNT_MISMATCH' },
            dotSetupZhHant.errors.fallback,
            code => dotSetupZhHant.errors[code],
        );
        expect(zhHantMismatch!.message).toContain('原匯出帳號');

        const allLocales = [en, zhHans, zhHant, ja, es, itLocale, pt, ca, ru, pl];
        for (const loc of allLocales) {
            expect(loc.dotSetup.reloginWithOriginalAccount.trim().length).toBeGreaterThan(0);
            expect(loc.dotSetup.errors.fallback.trim().length).toBeGreaterThan(0);
            expect(loc.dotSetup.errors.statusReadFailed.trim().length).toBeGreaterThan(0);
            expect(loc.dotSetup.errors.connectionFailed.trim().length).toBeGreaterThan(0);
            for (const code of DOT_SETUP_ERROR_CODES) {
                expect(loc.dotSetup.errors[code].trim().length).toBeGreaterThan(0);
            }
        }
    });
});

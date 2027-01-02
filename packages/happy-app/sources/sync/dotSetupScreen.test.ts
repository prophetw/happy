import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64 } from '@/encryption/base64';
import { dotSetupEn, dotSetupZhHans } from '@/text/dotSetup';

const mocks = vi.hoisted(() => ({
    push: vi.fn(),
    login: vi.fn(),
    locale: 'zh-Hans' as 'zh-Hans' | 'en',
    credentials: null as { token: string; secret: string } | null,
}));

vi.mock('react-native', () => ({
    ActivityIndicator: 'ActivityIndicator',
    Platform: { OS: 'web', select: (v: any) => v.web ?? v.default },
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    Switch: 'Switch',
    Text: 'Text',
    TextInput: 'TextInput',
    View: 'View',
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('expo-crypto', () => ({
    getRandomBytesAsync: async (n: number) => new Uint8Array(n).fill(9),
    digest: async (_algo: string, data: Uint8Array) => {
        const { webcrypto } = await import('node:crypto');
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        return webcrypto.subtle.digest('SHA-256', copy);
    },
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
}));
vi.mock('expo-router', () => ({
    Redirect: 'Redirect',
    useRouter: () => ({ push: mocks.push }),
}));
vi.mock('react-native-unistyles', () => {
    const theme = {
        colors: {
            surface: '#fff',
            surfaceHigh: '#fafafa',
            text: '#111',
            textSecondary: '#666',
            divider: '#ddd',
            status: { error: '#b91c1c' },
            button: { primary: { background: '#111', tint: '#fff' } },
        },
    };
    return {
        StyleSheet: { create: (factory: any) => factory(theme) },
        useUnistyles: () => ({ theme }),
    };
});
vi.mock('@/components/RoundButton', () => ({
    RoundButton: (props: any) => React.createElement('RoundButton', props),
}));
vi.mock('@/auth/AuthContext', () => ({
    useAuth: () => ({
        isAuthenticated: Boolean(mocks.credentials),
        credentials: mocks.credentials,
        login: mocks.login,
    }),
}));
vi.mock('@/auth/authGetToken', () => ({
    authGetToken: vi.fn(async () => 'token-generated'),
}));
vi.mock('@/encryption/libsodium.lib', async () => {
    const mod = await import('libsodium-wrappers');
    await mod.default.ready;
    return { default: mod.default };
});
vi.mock('@/sync/encryption/encryption', () => ({
    Encryption: {
        create: async () => ({ contentDataKey: new Uint8Array(32).fill(3) }),
    },
}));
vi.mock('@/sync/serverConfig', () => ({
    isDotSetupWeb: () => true,
}));
vi.mock('@/sync/storage', () => ({
    storage: {
        getState: () => ({ sessions: {}, machines: {} }),
    },
}));
vi.mock('@/text', () => ({
    t: (key: string) => {
        const dict = mocks.locale === 'en' ? { dotSetup: dotSetupEn } : { dotSetup: dotSetupZhHans };
        return key.split('.').reduce<any>((acc, part) => acc?.[part], dict) ?? key;
    },
}));

import DotSetupScreen from '@/app/(app)/dot-setup';

const WRONG_CREDS = { token: 'token-wrong-account', secret: encodeBase64(new Uint8Array(32).fill(1), 'base64url') };
const ORIGINAL_CREDS = { token: 'token-original-export-account', secret: encodeBase64(new Uint8Array(32).fill(2), 'base64url') };

function findByTestID(renderer: any, testID: string) {
    return renderer.root.findAll((node: any) => node.props?.testID === testID)[0];
}

function getErrorText(renderer: any): string {
    const node = findByTestID(renderer, 'dot-setup-error');
    if (!node) return '';
    return Array.isArray(node.props.children) ? node.props.children.join('') : String(node.props.children ?? '');
}

async function flushAsync() {
    for (let i = 0; i < 6; i++) {
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });
    }
}

async function fillAndSubmit(renderer: any, code = '0123456789abcdef0123456789abcdef', apiKey = 'sk-test-12345678') {
    await act(async () => {
        findByTestID(renderer, 'dot-setup-code').props.onChangeText(code);
        findByTestID(renderer, 'dot-setup-api-key').props.onChangeText(apiKey);
    });
    await act(async () => {
        findByTestID(renderer, 'dot-setup-submit').props.onPress();
    });
    await flushAsync();
}

describe('DotSetupScreen account mismatch prompt, localization, and retry flows', () => {
    beforeEach(() => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        mocks.push.mockReset();
        mocks.login.mockReset();
        mocks.locale = 'zh-Hans';
        mocks.credentials = WRONG_CREDS;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('shows account-mismatch prompt on 403 IMPORT_ACCOUNT_MISMATCH, offers relogin CTA, clears stale mismatch after switching account, and succeeds on retry', async () => {
        let configured = false;
        const configureTokens: string[] = [];

        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url === '/dot-setup/api/status') {
                return Response.json({
                    configured,
                    pending: false,
                    projectPath: '/projects/default',
                    enableWorker: false,
                    publicOrigin: '',
                    lastBackup: null,
                });
            }
            if (url === '/happy-control/v1/site-owner') {
                const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
                return Response.json({ version: 1, ok: true, data: { isOwner: authHeader === `Bearer ${ORIGINAL_CREDS.token}` } });
            }
            if (url === '/dot-setup/api/challenge') {
                return Response.json({ challenge: 'a'.repeat(64) });
            }
            if (url === '/dot-setup/api/configure') {
                const body = JSON.parse(String(init?.body ?? '{}'));
                configureTokens.push(body.token);
                if (body.token !== ORIGINAL_CREDS.token) {
                    return new Response(JSON.stringify({ error: 'IMPORT_ACCOUNT_MISMATCH' }), {
                        status: 403,
                        headers: { 'Content-Type': 'application/json' },
                    });
                }
                configured = true;
                return new Response(JSON.stringify({
                    configured: false,
                    pending: true,
                    projectPath: '/projects/default',
                    enableWorker: false,
                    publicOrigin: '',
                }), { status: 202, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('not found', { status: 404 });
        }));

        let renderer: any;
        await act(async () => {
            renderer = create(React.createElement(DotSetupScreen));
        });

        await fillAndSubmit(renderer);

        // Must show original-export-account relogin prompt, NEVER invalid setup code!
        const errMsg = getErrorText(renderer);
        expect(errMsg).toBe(dotSetupZhHans.errors.IMPORT_ACCOUNT_MISMATCH);
        expect(errMsg).toContain('原导出账号');
        expect(errMsg).not.toContain('安装验证码无效');

        // Relogin CTA must be shown and navigate to /restore/manual.
        const reloginBtn = findByTestID(renderer, 'dot-setup-relogin-original-account');
        expect(reloginBtn).toBeDefined();
        expect(reloginBtn.props.title).toBe(dotSetupZhHans.reloginWithOriginalAccount);
        await act(async () => {
            reloginBtn.props.onPress();
        });
        expect(mocks.push).toHaveBeenCalledWith('/restore/manual');

        // Simulate user signing in with original export account and returning to /dot-setup.
        mocks.credentials = ORIGINAL_CREDS;
        await act(async () => {
            renderer.update(React.createElement(DotSetupScreen));
        });
        expect(getErrorText(renderer)).toBe('');
        expect(findByTestID(renderer, 'dot-setup-relogin-original-account')).toBeUndefined();

        // Retry configure with the original export account -> 202 -> status configured=true!
        await act(async () => {
            findByTestID(renderer, 'dot-setup-submit').props.onPress();
        });
        await flushAsync();
        expect(configureTokens).toEqual([WRONG_CREDS.token, ORIGINAL_CREDS.token]);
        expect(JSON.stringify(renderer.toJSON())).toContain('配置已完成');

        await act(async () => renderer.unmount());
    });

    it('reads errorCode on legacy import status path, prompts original-account relogin instead of generic runtime failure, and retries cleanly', async () => {
        let phase: 'legacy-mismatch' | 'ready' = 'legacy-mismatch';

        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url === '/dot-setup/api/status') {
                if (phase === 'legacy-mismatch') {
                    return Response.json({
                        configured: false,
                        pending: false,
                        projectPath: '/projects/default',
                        enableWorker: false,
                        publicOrigin: '',
                        lastBackup: null,
                        error: 'RUNTIME_SETUP_FAILED',
                        errorCode: 'IMPORT_ACCOUNT_MISMATCH',
                    });
                }
                return Response.json({
                    configured: true,
                    pending: false,
                    projectPath: '/projects/default',
                    enableWorker: false,
                    publicOrigin: '',
                    lastBackup: null,
                });
            }
            if (url === '/happy-control/v1/site-owner') {
                const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
                return Response.json({ version: 1, ok: true, data: { isOwner: authHeader === `Bearer ${ORIGINAL_CREDS.token}` } });
            }
            if (url === '/dot-setup/api/challenge') {
                return Response.json({ challenge: 'b'.repeat(64) });
            }
            if (url === '/dot-setup/api/configure') {
                const body = JSON.parse(String(init?.body ?? '{}'));
                expect(body.token).toBe(ORIGINAL_CREDS.token);
                phase = 'ready';
                return new Response(JSON.stringify({
                    configured: false,
                    pending: true,
                    projectPath: '/projects/default',
                    enableWorker: false,
                    publicOrigin: '',
                }), { status: 202, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('not found', { status: 404 });
        }));

        let renderer: any;
        await act(async () => {
            renderer = create(React.createElement(DotSetupScreen));
        });

        // Must display IMPORT_ACCOUNT_MISMATCH (NOT generic RUNTIME_SETUP_FAILED) and show relogin CTA!
        const errMsg = getErrorText(renderer);
        expect(errMsg).toBe(dotSetupZhHans.errors.IMPORT_ACCOUNT_MISMATCH);
        expect(errMsg).not.toContain('执行器或工作台启动失败');
        expect(findByTestID(renderer, 'dot-setup-relogin-original-account')).toBeDefined();

        // Switch to original export account and retry configure -> configured=true!
        mocks.credentials = ORIGINAL_CREDS;
        await act(async () => {
            renderer.update(React.createElement(DotSetupScreen));
        });
        await fillAndSubmit(renderer);
        expect(JSON.stringify(renderer.toJSON())).toContain('配置已完成');

        await act(async () => renderer.unmount());
    });

    it('keeps genuine INVALID_SETUP_CODE and genuine RUNTIME_SETUP_FAILED distinct without relogin CTA, and renders localized English text', async () => {
        // 1. Genuine INVALID_SETUP_CODE (403)
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/dot-setup/api/status') {
                return Response.json({ configured: false, pending: false, projectPath: '/projects/default', enableWorker: false, publicOrigin: '', lastBackup: null });
            }
            if (url === '/dot-setup/api/challenge') return Response.json({ challenge: 'c'.repeat(64) });
            if (url === '/dot-setup/api/configure') {
                return new Response(JSON.stringify({ error: 'INVALID_SETUP_CODE' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('not found', { status: 404 });
        }));

        let renderer: any;
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        await fillAndSubmit(renderer);
        expect(getErrorText(renderer)).toBe(dotSetupZhHans.errors.INVALID_SETUP_CODE);
        expect(findByTestID(renderer, 'dot-setup-relogin-original-account')).toBeUndefined();
        await act(async () => renderer.unmount());

        // 2. Genuine RUNTIME_SETUP_FAILED without errorCode
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            if (String(input) === '/dot-setup/api/status') {
                return Response.json({
                    configured: false,
                    pending: true,
                    projectPath: '/projects/default',
                    enableWorker: false,
                    publicOrigin: '',
                    lastBackup: null,
                    error: 'RUNTIME_SETUP_FAILED',
                });
            }
            return new Response('not found', { status: 404 });
        }));
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        expect(getErrorText(renderer)).toBe(dotSetupZhHans.errors.RUNTIME_SETUP_FAILED);
        expect(findByTestID(renderer, 'dot-setup-relogin-original-account')).toBeUndefined();
        await act(async () => renderer.unmount());

        // 3. Other 403 errors (INVALID_ORIGIN and unknown 403) MUST NOT be mislabeled as invalid setup code or account mismatch!
        for (const payload of [{ error: 'INVALID_ORIGIN' }, { error: 'UNKNOWN_403_ERROR' }]) {
            vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
                const url = String(input);
                if (url === '/dot-setup/api/status') {
                    return Response.json({ configured: false, pending: false, projectPath: '/projects/default', enableWorker: false, publicOrigin: '', lastBackup: null });
                }
                if (url === '/dot-setup/api/challenge') return Response.json({ challenge: 'd'.repeat(64) });
                if (url === '/dot-setup/api/configure') {
                    return new Response(JSON.stringify(payload), { status: 403, headers: { 'Content-Type': 'application/json' } });
                }
                return new Response('not found', { status: 404 });
            }));
            await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
            await fillAndSubmit(renderer);
            const msg = getErrorText(renderer);
            expect(msg).not.toContain('安装验证码无效');
            expect(msg).not.toContain('原导出账号');
            expect(msg).toBe(payload.error === 'INVALID_ORIGIN' ? dotSetupZhHans.errors.INVALID_ORIGIN : dotSetupZhHans.errors.fallback);
            expect(findByTestID(renderer, 'dot-setup-relogin-original-account')).toBeUndefined();
            await act(async () => renderer.unmount());
        }

        // 4. Unauthenticated user auto-generates random account inside configure() and hits 403 IMPORT_ACCOUNT_MISMATCH:
        //    the mismatch banner MUST persist (not wiped by credentials effect) until the user switches to original account!
        mocks.credentials = null;
        mocks.login.mockImplementation(async (token: string, secret: string) => {
            mocks.credentials = { token, secret };
        });
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/dot-setup/api/status') {
                return Response.json({ configured: false, pending: false, projectPath: '/projects/default', enableWorker: false, publicOrigin: '', lastBackup: null });
            }
            if (url === '/dot-setup/api/challenge') return Response.json({ challenge: 'e'.repeat(64) });
            if (url === '/dot-setup/api/configure') {
                return new Response(JSON.stringify({ error: 'IMPORT_ACCOUNT_MISMATCH' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('not found', { status: 404 });
        }));
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        await fillAndSubmit(renderer);
        await act(async () => { renderer.update(React.createElement(DotSetupScreen)); });
        expect(getErrorText(renderer)).toBe(dotSetupZhHans.errors.IMPORT_ACCOUNT_MISMATCH);
        expect(findByTestID(renderer, 'dot-setup-relogin-original-account')).toBeDefined();
        mocks.credentials = ORIGINAL_CREDS;
        await act(async () => { renderer.update(React.createElement(DotSetupScreen)); });
        expect(getErrorText(renderer)).toBe('');
        await act(async () => renderer.unmount());

        // 5. Localized English IMPORT_ACCOUNT_MISMATCH
        mocks.credentials = WRONG_CREDS;
        mocks.locale = 'en';
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            if (String(input) === '/dot-setup/api/status') {
                return Response.json({
                    configured: false,
                    pending: false,
                    projectPath: '/projects/default',
                    enableWorker: false,
                    publicOrigin: '',
                    lastBackup: null,
                    error: 'RUNTIME_SETUP_FAILED',
                    errorCode: 'IMPORT_ACCOUNT_MISMATCH',
                });
            }
            return new Response('not found', { status: 404 });
        }));
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        expect(getErrorText(renderer)).toBe(dotSetupEn.errors.IMPORT_ACCOUNT_MISMATCH);
        expect(findByTestID(renderer, 'dot-setup-relogin-original-account')?.props.title).toBe(dotSetupEn.reloginWithOriginalAccount);
        await act(async () => renderer.unmount());
    });

    it('blocks completion, foreign recovery key, and workspace entry on stale 409 ALREADY_CONFIGURED from wrong account, then unlocks after switching to owner', async () => {
        let siteConfigured = false;
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url === '/dot-setup/api/status') {
                return Response.json({
                    configured: siteConfigured,
                    pending: false,
                    projectPath: '/projects/default',
                    enableWorker: true,
                    publicOrigin: '',
                    lastBackup: null,
                });
            }
            if (url === '/dot-setup/api/challenge') return Response.json({ challenge: 'f'.repeat(64) });
            if (url === '/dot-setup/api/configure') {
                // Another window already finished configuring the site with ORIGINAL_CREDS.
                siteConfigured = true;
                return new Response(JSON.stringify({ error: 'ALREADY_CONFIGURED' }), {
                    status: 409,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            if (url === '/happy-control/v1/site-owner') {
                const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
                return Response.json({ version: 1, ok: true, data: { isOwner: authHeader === `Bearer ${ORIGINAL_CREDS.token}` } });
            }
            return new Response('not found', { status: 404 });
        }));

        let renderer: any;
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        await flushAsync();

        // Wrong account submits stale form -> receives 409 ALREADY_CONFIGURED
        await fillAndSubmit(renderer);

        const wrongTree = JSON.stringify(renderer.toJSON());
        expect(wrongTree).not.toContain('配置已完成');
        expect(wrongTree).not.toContain('打开 Dots 工作台');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeUndefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeUndefined();
        expect(getErrorText(renderer)).toBe(dotSetupZhHans.errors.ALREADY_CONFIGURED_OTHER_ACCOUNT);

        const switchBtn = findByTestID(renderer, 'dot-setup-relogin-original-account');
        expect(switchBtn).toBeDefined();
        expect(switchBtn.props.title).toBe(dotSetupZhHans.switchToBoundAccount);
        await act(async () => { switchBtn.props.onPress(); });
        expect(mocks.push).toHaveBeenCalledWith('/restore/manual');

        // User switches back to actual site owner -> completion, owner key, and workspace CTA appear!
        mocks.credentials = ORIGINAL_CREDS;
        await act(async () => { renderer.update(React.createElement(DotSetupScreen)); });
        await flushAsync();

        const ownerTree = JSON.stringify(renderer.toJSON());
        expect(ownerTree).toContain('配置已完成');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeDefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeDefined();
        expect(getErrorText(renderer)).toBe('');

        await act(async () => renderer.unmount());
    });

    it('blocks completion on fresh browser with wrong account after restart (including hub/external-only mode) and fails closed when ownership check fails', async () => {
        // 1. Fresh browser logged into wrong account on an already-configured hub (enableWorker=false)
        let ownerApiStatus = 200;
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url === '/dot-setup/api/status') {
                return Response.json({
                    configured: true,
                    pending: false,
                    projectPath: '/projects/default',
                    enableWorker: false,
                    publicOrigin: '',
                    lastBackup: null,
                });
            }
            if (url === '/happy-control/v1/site-owner') {
                if (ownerApiStatus !== 200) {
                    return new Response(JSON.stringify({ ok: false }), { status: ownerApiStatus });
                }
                const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
                return Response.json({ version: 1, ok: true, data: { isOwner: authHeader === `Bearer ${ORIGINAL_CREDS.token}` } });
            }
            return new Response('not found', { status: 404 });
        }));

        let renderer: any;
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        await flushAsync();

        const freshWrongTree = JSON.stringify(renderer.toJSON());
        expect(freshWrongTree).not.toContain('配置已完成');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeUndefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeUndefined();
        expect(getErrorText(renderer)).toBe(dotSetupZhHans.errors.ALREADY_CONFIGURED_OTHER_ACCOUNT);
        expect(findByTestID(renderer, 'dot-setup-relogin-original-account')).toBeDefined();
        await act(async () => renderer.unmount());

        // 2. Ownership verification 503 -> fail closed (never show completion or key), retry recovers for real owner
        mocks.credentials = ORIGINAL_CREDS;
        ownerApiStatus = 503;
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        await flushAsync();

        expect(JSON.stringify(renderer.toJSON())).not.toContain('配置已完成');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeUndefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeUndefined();
        expect(getErrorText(renderer)).toBe(dotSetupZhHans.errors.ownerVerifyFailed);
        const retryBtn = findByTestID(renderer, 'dot-setup-retry-owner-check');
        expect(retryBtn).toBeDefined();

        ownerApiStatus = 200;
        await act(async () => { retryBtn.props.onPress(); });
        await flushAsync();
        expect(JSON.stringify(renderer.toJSON())).toContain('配置已完成');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeDefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeDefined();
        await act(async () => renderer.unmount());

        // 3. Unauthenticated browser on configured site -> no recovery key, no workspace CTA, shows restore account button
        mocks.credentials = null;
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        await flushAsync();
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeUndefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeUndefined();
        expect(findByTestID(renderer, 'dot-setup-restore-bound-account')).toBeDefined();
        await act(async () => renderer.unmount());
    });

    it('re-checks /dot-setup/api/status on retryOwnerCheck and never shows completion/key/workspace while setup is still configured=false,pending=true', async () => {
        mocks.credentials = ORIGINAL_CREDS;
        let statusState: { configured: boolean; pending: boolean } = { configured: true, pending: false };
        let siteOwnerStatus = 502;
        let statusCalls = 0;

        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url === '/dot-setup/api/status') {
                statusCalls++;
                return Response.json({
                    configured: statusState.configured,
                    pending: statusState.pending,
                    projectPath: '/projects/default',
                    enableWorker: true,
                    publicOrigin: '',
                    lastBackup: null,
                });
            }
            if (url === '/happy-control/v1/site-owner') {
                if (siteOwnerStatus !== 200) {
                    return new Response('502 Bad Gateway', { status: siteOwnerStatus });
                }
                const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
                return Response.json({ version: 1, ok: true, data: { isOwner: authHeader === `Bearer ${ORIGINAL_CREDS.token}` } });
            }
            return new Response('not found', { status: 404 });
        }));

        let renderer: any;
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        await flushAsync();

        // 1. Control was stopped during initial check -> 502 fail-closed error + retry CTA (no completion/key/workspace)
        expect(getErrorText(renderer)).toBe(dotSetupZhHans.errors.ownerVerifyFailed);
        expect(JSON.stringify(renderer.toJSON())).not.toContain('配置已完成');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeUndefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeUndefined();
        const retryBtn = findByTestID(renderer, 'dot-setup-retry-owner-check');
        expect(retryBtn).toBeDefined();

        // 2. Control starts listening (/site-owner ALREADY returns 200 isOwner=true),
        //    but /dot-setup/api/status is still { configured: false, pending: true }!
        siteOwnerStatus = 200;
        statusState = { configured: false, pending: true };
        const statusCallsBeforeRetry = statusCalls;

        await act(async () => { retryBtn.props.onPress(); });
        await flushAsync();

        // MUST have re-fetched /dot-setup/api/status AND MUST NOT show premature completion, key, or workspace!
        expect(statusCalls).toBeGreaterThan(statusCallsBeforeRetry);
        const pendingTree = JSON.stringify(renderer.toJSON());
        expect(pendingTree).not.toContain('配置已完成');
        expect(pendingTree).not.toContain('打开 Dots 工作台');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeUndefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeUndefined();
        expect(pendingTree).toContain('正在启动 Dots 工作台与服务');

        // Even an inconsistent { configured: true, pending: true } MUST NOT unlock completion!
        statusState = { configured: true, pending: true };
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 1150));
        });
        await flushAsync();
        expect(JSON.stringify(renderer.toJSON())).not.toContain('配置已完成');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeUndefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeUndefined();

        // 3. Once setup actually reports configured=true, pending=false -> page unlocks completion, key, and workspace!
        statusState = { configured: true, pending: false };
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 1150));
        });
        await flushAsync();

        const readyTree = JSON.stringify(renderer.toJSON());
        expect(readyTree).toContain('配置已完成');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeDefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeDefined();

        await act(async () => renderer.unmount());
    });

    it('refuses to unlock completion if /dot-setup/api/status flips to pending while /site-owner is in flight', async () => {
        mocks.credentials = ORIGINAL_CREDS;
        let statusPollCount = 0;
        let releaseSiteOwner!: (res: Response) => void;

        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/dot-setup/api/status') {
                statusPollCount++;
                // First load sees configured=true; by the time /site-owner finishes, setup flipped back to pending=true!
                const configured = statusPollCount === 1;
                return Response.json({
                    configured,
                    pending: !configured,
                    projectPath: '/projects/default',
                    enableWorker: true,
                    publicOrigin: '',
                    lastBackup: null,
                });
            }
            if (url === '/happy-control/v1/site-owner') {
                return new Promise<Response>(resolve => { releaseSiteOwner = resolve; });
            }
            return new Response('not found', { status: 404 });
        }));

        let renderer: any;
        await act(async () => { renderer = create(React.createElement(DotSetupScreen)); });
        await flushAsync();

        releaseSiteOwner(Response.json({ version: 1, ok: true, data: { isOwner: true } }));
        await flushAsync();

        const tree = JSON.stringify(renderer.toJSON());
        expect(tree).not.toContain('配置已完成');
        expect(findByTestID(renderer, 'dot-setup-recovery-key')).toBeUndefined();
        expect(findByTestID(renderer, 'dot-setup-open-workspace')).toBeUndefined();

        await act(async () => renderer.unmount());
    });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    clearExecutorAuthCache,
    isExecutorOfficiallyAuthenticated,
    probeClaudeOfficialAuth,
    probeClaudeOfficialAuthAsync,
    probeCodexOfficialAuth,
    probeCodexOfficialAuthAsync,
    runCliReadOnly,
    runCliReadOnlyAsync,
    type CliReadOnlyRunner,
} from './executorAuthProbe';
import { probeLocalExecutors } from '@/daemon/modelProvidersHandler';
import type { ModelProvidersState } from '@slopus/happy-wire/modelProviders';

const emptyState: ModelProvidersState = {
    version: 1,
    generation: 1,
    profiles: [],
    bindings: { codex: null, claude: null },
    updatedAt: '2026-12-14T00:00:00.000Z',
};

describe('4-level official CLI executor discovery & auth probe', () => {
    const tempDirs: string[] = [];
    const makeTempDir = () => {
        const d = mkdtempSync(join(tmpdir(), 'happy-exec-probe-'));
        tempDirs.push(d);
        return d;
    };

    afterEach(() => {
        clearExecutorAuthCache();
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    it('distinguishes installed-but-logged-out Claude (real DESKTOP-BNNJ012 output) from logged-in Claude', () => {
        const loggedOutRunner: CliReadOnlyRunner = () => ({
            ok: false,
            exitCode: 1,
            stdout: '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty","configDirectory":"C:\\\\Users\\\\Admin\\\\.claude"}',
            stderr: '',
        });
        expect(probeClaudeOfficialAuth('C:\\npm\\claude.cmd', { runner: loggedOutRunner })).toEqual({
            verified: true,
            loggedIn: false,
            authMode: 'none',
            authSource: 'official-cli-status:logged_out',
        });

        const loggedInRunner: CliReadOnlyRunner = () => ({
            ok: true,
            exitCode: 0,
            stdout: '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}',
            stderr: '',
        });
        expect(probeClaudeOfficialAuth('C:\\npm\\claude.cmd', { runner: loggedInRunner })).toEqual({
            verified: true,
            loggedIn: true,
            authMode: 'official_login',
            authSource: 'official-cli-status:claude.ai',
        });
    });

    it('parses official codex login status for logged-out, ChatGPT subscription, and API key states', () => {
        expect(probeCodexOfficialAuth('C:\\codex.exe', {
            runner: () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'Not logged in\n' }),
        })).toMatchObject({ verified: true, loggedIn: false, authMode: 'none' });

        expect(probeCodexOfficialAuth('C:\\codex.exe', {
            runner: () => ({ ok: true, exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' }),
        })).toMatchObject({ verified: true, loggedIn: true, authMode: 'official_login', authSource: 'official-cli-status:subscription' });

        expect(probeCodexOfficialAuth('C:\\codex.exe', {
            runner: () => ({ ok: true, exitCode: 0, stdout: 'Logged in using an API key\n', stderr: '' }),
        })).toMatchObject({ verified: true, loggedIn: true, authMode: 'api_key', authSource: 'official-cli-status:api_key' });
    });

    it('reports distinct 4-level capabilities (installed, authenticated, canListModels, executable) for Codex, Claude, AGY', async () => {
        const stateDir = makeTempDir();
        const runner: CliReadOnlyRunner = (bin, args) => {
            if (args[0] === '--version') return { ok: true, exitCode: 0, stdout: '1.2.3\n', stderr: '' };
            if (bin.includes('claude')) {
                return { ok: false, exitCode: 1, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' };
            }
            if (bin.includes('codex')) {
                return { ok: true, exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' };
            }
            return { ok: false, exitCode: 1, stdout: '', stderr: '' };
        };

        // Case 1: Codex logged in but model catalog failed -> authenticated=true, canListModels=false, executable=false
        const probe1 = await probeLocalExecutors(stateDir, emptyState, {
            env: {},
            runner,
            whichBinaryFn: (name) => name === 'codex' ? 'C:\\codex.exe' : name === 'claude' ? 'C:\\claude.cmd' : name === 'agy' ? 'C:\\agy.exe' : null,
            discoverCodexModelsFn: async () => null,
            discoverAgyModelsFn: async () => [],
        });
        expect(probe1.codex).toMatchObject({
            installed: true,
            authenticated: true,
            canListModels: false,
            executable: false,
            modelCatalogStatus: 'unavailable',
        });
        expect(probe1.claude).toMatchObject({
            installed: true,
            authenticated: false,
            canListModels: false,
            executable: false,
            modelCatalogStatus: 'skipped_unauthenticated',
        });
        expect(probe1.claude.unavailableReason).toContain('claude auth status');
        expect(probe1.agy).toMatchObject({
            installed: true,
            authenticated: false,
            canListModels: false,
            executable: false,
        });

        // Case 2: Codex model catalog succeeds + Claude bound to BYOK provider + AGY discovers models
        const boundState: ModelProvidersState = {
            ...emptyState,
            profiles: [{
                id: 'custom-claude',
                name: 'Anthropic Test',
                preset: 'custom',
                authMode: 'api_key',
                protocol: 'anthropic-messages',
                baseUrl: 'https://api.anthropic.com',
                headerStyle: 'x-api-key',
                defaultModel: 'claude-sonnet-4-5',
                models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
                hasApiKey: true,
                apiKeyHint: 'sk-****9999',
                updatedAt: '2026-12-14T00:00:00.000Z',
            }],
            bindings: { codex: null, claude: 'custom-claude' },
        };
        const probe2 = await probeLocalExecutors(stateDir, boundState, {
            env: {},
            runner,
            whichBinaryFn: (name) => name === 'codex' ? 'C:\\codex.exe' : name === 'claude' ? 'C:\\claude.cmd' : name === 'agy' ? 'C:\\agy.exe' : null,
            discoverCodexModelsFn: async () => ({ options: [{ code: 'gpt-6.1-sol' }, { code: 'gpt-6.2-sol' }] }),
            discoverAgyModelsFn: async () => [{ code: 'Gemini 3.8 Flash (High)' }, { code: 'Gemini 3.8 Pro' }],
        });
        expect(probe2.codex).toMatchObject({
            installed: true,
            authenticated: true,
            canListModels: true,
            modelsCount: 2,
            executable: true,
        });
        expect(probe2.claude).toMatchObject({
            installed: true,
            authenticated: true,
            authMode: 'api_key',
            canListModels: true,
            modelsCount: 2,
            executable: true,
        });
        expect(probe2.agy).toMatchObject({
            installed: true,
            authenticated: true,
            canListModels: true,
            modelsCount: 2,
            executable: true,
        });
    });

    it('shares pending status without blocking timers and fences cleared results', async () => {
        let calls = 0;
        let finish!: () => void;
        const options = { env: {}, asyncRunner: async (_cmd: string, _args: string[], opts?: { timeoutMs?: number }) => {
            calls++;
            expect(opts?.timeoutMs).toBe(6000);
            await new Promise<void>(resolve => { finish = resolve; });
            return { ok: true, exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
        } };
        const check = () => isExecutorOfficiallyAuthenticated('codex', 'fixture', undefined, options);
        const first = check(), joined = check();
        await new Promise(resolve => setTimeout(resolve, 1));
        expect(calls).toBe(1);
        const stale = finish;
        clearExecutorAuthCache();
        const fresh = check();
        stale();
        expect(await Promise.all([first, joined])).toEqual([false, false]);
        finish();
        expect(await fresh).toBe(true);
        expect(await check()).toBe(true);
        expect(calls).toBe(2);
    });

    it('captures stderr on exit 0 and matches async semantics across real subprocesses', async () => {
        const dir = makeTempDir();
        const makeScript = (name: string, body: string) => {
            const p = join(dir, name);
            writeFileSync(p, body, 'utf8');
            return p;
        };

        // Regression for codex-cli 0.177.1: `codex login status` exits 0 with stdout="" and stderr="Logged in using ChatGPT".
        const codexStderrOk = makeScript('codex-stderr-ok.mjs', `
            if (process.argv.slice(2).join(' ') !== 'login status') process.exit(2);
            if ('CODEX_HOME' in process.env || 'OPENAI_API_KEY' in process.env) process.exit(3);
            process.stderr.write('Logged in using ChatGPT\\n');
        `);
        const expectedSub = {
            verified: true,
            loggedIn: true,
            authMode: 'official_login',
            authSource: 'official-cli-status:subscription',
        };
        const pollutedEnv = { ...process.env, CODEX_HOME: '/tmp/should-be-stripped', OPENAI_API_KEY: 'sk-should-be-stripped' };
        expect(probeCodexOfficialAuth(codexStderrOk, { env: pollutedEnv })).toEqual(expectedSub);
        expect(await probeCodexOfficialAuthAsync(codexStderrOk, { env: pollutedEnv })).toEqual(expectedSub);
        expect(await isExecutorOfficiallyAuthenticated('codex', codexStderrOk, undefined, { env: {}, bypassCache: true })).toBe(true);

        // Stdout success path
        const codexStdoutOk = makeScript('codex-stdout-ok.mjs', `process.stdout.write('Logged in using an API key\\n');`);
        const expectedApiKey = {
            verified: true,
            loggedIn: true,
            authMode: 'api_key',
            authSource: 'official-cli-status:api_key',
        };
        expect(probeCodexOfficialAuth(codexStdoutOk)).toEqual(expectedApiKey);
        expect(await probeCodexOfficialAuthAsync(codexStdoutOk)).toEqual(expectedApiKey);

        // Logged-out negative text (both non-zero exit and exit 0 must never authenticate)
        const codexLoggedOutExit1 = makeScript('codex-logged-out-1.mjs', `process.stderr.write('Not logged in\\n'); process.exit(1);`);
        const codexLoggedOutExit0 = makeScript('codex-logged-out-0.mjs', `process.stderr.write('Not logged in\\n');`);
        const expectedLoggedOut = {
            verified: true,
            loggedIn: false,
            authMode: 'none',
            authSource: 'official-cli-status:logged_out',
        };
        for (const script of [codexLoggedOutExit1, codexLoggedOutExit0]) {
            expect(probeCodexOfficialAuth(script)).toEqual(expectedLoggedOut);
            expect(await probeCodexOfficialAuthAsync(script)).toEqual(expectedLoggedOut);
            expect(await isExecutorOfficiallyAuthenticated('codex', script, undefined, { env: {}, bypassCache: true })).toBe(false);
        }

        // Empty output, non-zero exit with positive text, and Claude stdout/stderr paths
        const codexEmpty = makeScript('codex-empty.mjs', ``);
        const codexNonZeroPositive = makeScript('codex-nonzero.mjs', `process.stderr.write('Logged in using ChatGPT\\n'); process.exit(2);`);
        const expectedUnverified = {
            verified: false,
            loggedIn: false,
            authMode: 'none',
            authSource: 'official-cli-status:unverified',
        };
        for (const script of [codexEmpty, codexNonZeroPositive]) {
            expect(probeCodexOfficialAuth(script)).toEqual(expectedUnverified);
            expect(await probeCodexOfficialAuthAsync(script)).toEqual(expectedUnverified);
        }

        // Claude real subprocess regression + credential env stripping
        const claudeOk = makeScript('claude-ok.mjs', `
            if (process.argv.slice(2).join(' ') !== 'auth status') process.exit(2);
            for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL']) {
                if (k in process.env) process.exit(3);
            }
            process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth_token' }) + '\\n');
        `);
        const claudeEnv = {
            ...process.env,
            ANTHROPIC_API_KEY: 'sk-strip',
            ANTHROPIC_AUTH_TOKEN: 'tok-strip',
            CLAUDE_CONFIG_DIR: '/tmp/strip',
            ANTHROPIC_BASE_URL: 'https://strip.invalid',
        };
        const expectedClaude = {
            verified: true,
            loggedIn: true,
            authMode: 'official_login',
            authSource: 'official-cli-status:oauth_token',
        };
        expect(probeClaudeOfficialAuth(claudeOk, { env: claudeEnv })).toEqual(expectedClaude);
        expect(await probeClaudeOfficialAuthAsync(claudeOk, { env: claudeEnv })).toEqual(expectedClaude);

        // Timeout and maxBuffer limit parity between sync and async readers
        const slowScript = makeScript('slow.mjs', `setTimeout(() => process.stderr.write('Logged in using ChatGPT\\n'), 5000);`);
        const syncTimeout = runCliReadOnly(slowScript, [], { timeoutMs: 120 });
        const asyncTimeout = await runCliReadOnlyAsync(slowScript, [], { timeoutMs: 120 });
        expect(syncTimeout.ok).toBe(false);
        expect(syncTimeout.exitCode).not.toBe(0);
        expect(asyncTimeout.ok).toBe(false);
        expect(asyncTimeout.exitCode).not.toBe(0);

        const hugeScript = makeScript('huge.mjs', `process.stderr.write('x'.repeat(2 * 1024 * 1024));`);
        const syncHuge = runCliReadOnly(hugeScript, [], { timeoutMs: 3000 });
        const asyncHuge = await runCliReadOnlyAsync(hugeScript, [], { timeoutMs: 3000 });
        expect(syncHuge.ok).toBe(false);
        expect(syncHuge.exitCode).not.toBe(0);
        expect(asyncHuge.ok).toBe(false);
        expect(asyncHuge.exitCode).not.toBe(0);
    });
});

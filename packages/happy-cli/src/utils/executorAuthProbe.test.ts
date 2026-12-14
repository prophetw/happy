import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    clearExecutorAuthCache,
    probeClaudeOfficialAuth,
    probeCodexOfficialAuth,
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
});

import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    applyDynamicProviderRuntimeEnv,
    readDynamicProviderCatalogOverrides,
    readProviderRuntimeEnvFile,
} from './providerRuntimeEnv';

describe('providerRuntimeEnv', () => {
    it('loads 0600 runtime-env.json and applies whitelisted set/unset per agent', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-provider-env-'));
        try {
            const file = join(dir, 'runtime-env.json');
            writeFileSync(file, JSON.stringify({
                version: 1,
                generation: 3,
                updatedAt: '2026-12-12T00:00:00.000Z',
                byAgent: {
                    codex: {
                        authMode: 'api_key',
                        profileId: 'deepseek-codex',
                        set: {
                            CODEX_HOME: '/tmp/isolated-codex',
                            OPENAI_API_KEY: 'sk-test-codex-1234',
                            PATH: '/evil/path',
                        },
                        unset: [],
                        defaultModel: 'deepseek-flash',
                        models: ['deepseek-flash', 'deepseek-v4-pro'],
                    },
                    claude: {
                        authMode: 'official_login',
                        profileId: null,
                        set: {},
                        unset: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'PATH'],
                    },
                },
            }), { mode: 0o600 });
            chmodSync(file, 0o600);

            const snapshot = readProviderRuntimeEnvFile(file);
            expect(snapshot?.generation).toBe(3);

            const codexApplied = applyDynamicProviderRuntimeEnv('codex', {
                PATH: '/usr/bin',
                OPENAI_API_KEY: 'sk-old-key',
            }, snapshot);
            expect(codexApplied.env.CODEX_HOME).toBe('/tmp/isolated-codex');
            expect(codexApplied.env.OPENAI_API_KEY).toBe('sk-test-codex-1234');
            // Non-whitelisted key PATH must never be overwritten
            expect(codexApplied.env.PATH).toBe('/usr/bin');

            const claudeApplied = applyDynamicProviderRuntimeEnv('claude', {
                PATH: '/usr/bin',
                ANTHROPIC_API_KEY: 'sk-ant-stale',
                ANTHROPIC_AUTH_TOKEN: 'stale-bearer',
                ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
            }, snapshot);
            expect(claudeApplied.env.ANTHROPIC_API_KEY).toBeUndefined();
            expect(claudeApplied.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
            expect(claudeApplied.env.ANTHROPIC_BASE_URL).toBeUndefined();
            expect(claudeApplied.env.PATH).toBe('/usr/bin');
            expect(claudeApplied.unsetKeys).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']);

            const catalog = readDynamicProviderCatalogOverrides(file);
            expect(catalog).toEqual({
                codex: {
                    defaultModel: 'deepseek-flash',
                    models: ['deepseek-flash', 'deepseek-v4-pro'],
                },
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('rejects world/group-readable files and symlinks', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-provider-env-sec-'));
        try {
            const unsafeFile = join(dir, 'unsafe.json');
            writeFileSync(unsafeFile, JSON.stringify({
                version: 1,
                generation: 1,
                updatedAt: '2026-12-12T00:00:00.000Z',
                byAgent: {},
            }), { mode: 0o644 });
            chmodSync(unsafeFile, 0o644);
            expect(readProviderRuntimeEnvFile(unsafeFile)).toBeNull();

            const safeFile = join(dir, 'safe.json');
            writeFileSync(safeFile, JSON.stringify({
                version: 1,
                generation: 1,
                updatedAt: '2026-12-12T00:00:00.000Z',
                byAgent: {},
            }), { mode: 0o600 });
            chmodSync(safeFile, 0o600);
            const linkFile = join(dir, 'link.json');
            symlinkSync(safeFile, linkFile);
            expect(readProviderRuntimeEnvFile(linkFile)).toBeNull();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

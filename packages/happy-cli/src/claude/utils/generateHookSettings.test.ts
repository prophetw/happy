import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEffortToHookSettings, updateHookSettingsEffort } from './generateHookSettings';

vi.mock('@/configuration', () => ({ configuration: { happyHomeDir: '/tmp/happy-hook-settings-test' } }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('@/projectPath', () => ({ projectPath: () => '/tmp' }));

describe('Claude hook settings effort pin', () => {
    it('adds the selected effort without touching hooks or other env keys', () => {
        const settings = {
            hooks: { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'node forward.cjs 1234' }] }] },
            env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721', CLAUDE_CODE_EFFORT_LEVEL: 'low' },
        };

        expect(applyEffortToHookSettings(settings, 'max')).toEqual({
            hooks: settings.hooks,
            env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721', CLAUDE_CODE_EFFORT_LEVEL: 'max' },
        });
    });

    it('removes only the effort pin when the selected level is absent', () => {
        expect(applyEffortToHookSettings({
            hooks: {},
            env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721', CLAUDE_CODE_EFFORT_LEVEL: 'max' },
        }, undefined)).toEqual({
            hooks: {},
            env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721' },
        });
        expect(applyEffortToHookSettings({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'max' } }, undefined))
            .toEqual({});
    });

    it('updates the existing settings file in place and keeps its hooks', () => {
        const directory = mkdtempSync(join(tmpdir(), 'happy-hook-settings-test-'));
        const filepath = join(directory, 'session-hook.json');
        const hooks = { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'forward' }] }] };
        writeFileSync(filepath, JSON.stringify({ hooks, env: { KEEP: '1', CLAUDE_CODE_EFFORT_LEVEL: 'low' } }));
        try {
            updateHookSettingsEffort(filepath, 'max');
            expect(JSON.parse(readFileSync(filepath, 'utf8'))).toEqual({
                hooks,
                env: { KEEP: '1', CLAUDE_CODE_EFFORT_LEVEL: 'max' },
            });
            updateHookSettingsEffort(filepath, undefined);
            expect(JSON.parse(readFileSync(filepath, 'utf8'))).toEqual({
                hooks,
                env: { KEEP: '1' },
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('does not throw when the hook settings file is unavailable', () => {
        expect(() => updateHookSettingsEffort('/tmp/happy-hook-settings-missing.json', 'max')).not.toThrow();
    });
});

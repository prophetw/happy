import { beforeEach, expect, it, vi } from 'vitest';
import { applyLocalSettings } from './localSettings';
import { loadLocalSettings, saveLocalSettings } from './persistence';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('react-native-mmkv', () => ({ MMKV: class {
    getString(key: string) { return disk.get(key); }
    set(key: string, value: string) { disk.set(key, value); }
} }));
beforeEach(() => disk.clear());

it('keeps the first launch simple after the first account sync and reload', () => {
    expect(loadLocalSettings().menuMode).toBe('simple');
    disk.set('settings', '{}');
    disk.set('profile', '{}');
    expect(loadLocalSettings().menuMode).toBe('simple');
});

it.each(['settings', 'profile', 'local-settings'])('preserves the full menu for an existing %s cache', key => {
    disk.set(key, '{}');
    expect(loadLocalSettings().menuMode).toBe('developer');
});

it('persists both choices without changing developer flags or other device preferences', () => {
    const existing = { themePreference: 'dark', devModeEnabled: false, debugMode: false, sidebarPanelsOpen: ['changes'] };
    disk.set('local-settings', JSON.stringify(existing));
    disk.set('settings', '{}');
    for (const menuMode of ['simple', 'developer', 'simple'] as const) {
        saveLocalSettings(applyLocalSettings(loadLocalSettings(), { menuMode }));
        expect(loadLocalSettings()).toMatchObject({ ...existing, menuMode });
    }
    expect(disk.get('settings')).toBe('{}');
});

it('falls back to the full menu for an unknown mode without losing other settings', () => {
    disk.set('local-settings', JSON.stringify({ menuMode: 'unknown', devModeEnabled: true, themePreference: 'light' }));
    expect(loadLocalSettings()).toMatchObject({ menuMode: 'developer', devModeEnabled: true, themePreference: 'light' });
});

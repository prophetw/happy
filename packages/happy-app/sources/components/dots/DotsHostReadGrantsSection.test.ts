import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { DotsHostReadGrantsSection } from './DotsHostReadGrantsSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const api = vi.hoisted(() => ({ listDotHostRead: vi.fn(), revokeDotHostRead: vi.fn(), formatHostReadRemaining: () => '1min' }));
vi.mock('react-native', () => ({ Text: 'Text', View: 'View', Pressable: 'Pressable', ActivityIndicator: 'ActivityIndicator' }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'revoke-1' }));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: {} } }) }));
vi.mock('@/sync/sync', () => ({ sync: { ensureSessionReady: vi.fn() } }));
vi.mock('@/sync/dotHostRead', () => api);

it('hides expired history while keeping active read grants revocable', async () => {
    const expired = { id: 'old', dotId: 'd', state: 'expired', canonicalDirectory: '/inactive' };
    api.listDotHostRead.mockResolvedValueOnce({ grants: [expired, { ...expired, id: 'current', state: 'active', canonicalDirectory: '/active' }] })
        .mockResolvedValue({ grants: [expired] });
    let view: ReturnType<typeof create>;
    await act(async () => { view = create(React.createElement(DotsHostReadGrantsSection, { sessionId: 's', dotId: 'd', current: () => true })); });
    expect(api.listDotHostRead).toHaveBeenCalledWith('s', { dotId: 'd', includeInactive: false });
    expect(JSON.stringify(view.toJSON())).not.toContain('/inactive');
    await act(async () => { view.root.findByProps({ testID: 'dots-host-read-revoke-current' }).props.onPress(); });
    expect(api.revokeDotHostRead).toHaveBeenCalledWith('s', { grantID: 'current', dotId: 'd', requestId: 'revoke-1' });
    expect(view.root.findAllByType('Pressable').map((btn: any) => btn.props.testID)).toEqual(['dots-host-read-refresh-btn']);
    await act(async () => view.unmount());
});

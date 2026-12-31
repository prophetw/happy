import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('react-native', async () => {
    const module = await import('react');
    const host = (name: string) => (props: any) => module.createElement(name, props, props.children);
    return {
        View: host('View'),
        Text: host('Text'),
        Pressable: host('Pressable'),
        StyleSheet: { create: (value: unknown) => value },
    };
});
vi.mock('./StyledText', async () => {
    const module = await import('react');
    return { Text: (props: any) => module.createElement('Text', props, props.children) };
});
const navigate = vi.fn();
vi.mock('expo-router', () => ({ usePathname: () => '/', useRouter: () => ({ navigate }) }));
vi.mock('react-native-unistyles', () => ({
    useUnistyles: () => ({
        theme: { colors: { divider: '#ccc', surface: '#fff', text: '#000', textSecondary: '#666' } },
    }),
}));
vi.mock('@expo/vector-icons', async () => {
    const module = await import('react');
    return { Ionicons: (props: any) => module.createElement('Ionicons', props) };
});
vi.mock('./FlatSessionRow', async () => {
    const module = await import('react');
    return { FlatSessionRow: (props: any) => module.createElement('FlatSessionRow', props) };
});
vi.mock('@/utils/flatSessionList', () => ({
    toFlatSessionRow: (session: any) => ({ id: session.id, name: session.name }),
}));
vi.mock('@/utils/responsive', () => ({ useIsTablet: () => true }));

import { DotsSessionsGroup } from './DotsSessionsGroup';

const previousAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = previousAct;
});

it('opens the built-in workspace from the header and renders only assistants as rows', () => {
    const sessions = [
        { id: 'ws-1', testloopDotsKind: 'workspace', name: 'Dots 工作台' },
        { id: 'dot-1', testloopDotsKind: 'dot', name: '助理 A' },
    ] as any;
    let renderer: any;
    act(() => {
        renderer = create(React.createElement(DotsSessionsGroup, { sessions }));
    });
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain('个人助理 / Dots');
    expect(text).toContain('1 个助理');
    expect(text).not.toContain('个工作台');
    expect(text).not.toContain('ws-1');
    renderer.root.findByType('Pressable').props.onPress();
    expect(navigate).toHaveBeenCalledWith('/dots');
    expect(text).not.toContain('testloop-dots-manage-btn');
    expect(text).not.toContain('管理工作台');
    expect(text).not.toContain('"管理"');
    expect(renderer.root.findAllByType('FlatSessionRow')).toHaveLength(1);
    act(() => renderer.unmount());
});

it('leaves the count unknown until discovery can hydrate older assistants', () => {
    let renderer: any;
    act(() => { renderer = create(React.createElement(DotsSessionsGroup, {})); });
    expect(JSON.stringify(renderer.toJSON())).not.toContain('0 个助理');
    expect(renderer.root.findByType('Pressable').props.accessibilityLabel).toBe('工作台');
    act(() => renderer.unmount());
});

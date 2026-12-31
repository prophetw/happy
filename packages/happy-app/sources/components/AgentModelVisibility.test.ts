import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', async () => {
    const R = await import('react');
    const host = (name: string) => (props: any) => R.createElement(name, props, props.children);
    return {
        ...Object.fromEntries(['View', 'Text', 'Pressable'].map(name => [name, host(name)])),
        Platform: { OS: 'web' },
        StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    };
});
vi.mock('react-native-unistyles', () => ({
    useUnistyles: () => ({ theme: { colors: {
        text: '#ffffff',
        textSecondary: '#8E8E93',
        divider: '#2A2A2A',
        surface: '#161616',
        surfacePressedOverlay: '#242424',
        radio: { active: '#0A84FF', inactive: '#48484A' },
    } } }),
}));
vi.mock('@expo/vector-icons', async () => {
    const R = await import('react');
    return { Ionicons: (props: any) => R.createElement('Icon', props) };
});

import { AgentModelVisibility, type AgentModelVisibilityItem } from './AgentModelVisibility';

let renderer: ReturnType<typeof create>;
const flatten = (style: unknown): Record<string, any> => {
    const out: Record<string, any> = {};
    const visit = (value: any) => {
        if (!value) return;
        if (Array.isArray(value)) value.forEach(visit);
        else if (typeof value === 'function') visit(value({ pressed: false }));
        else Object.assign(out, value);
    };
    visit(style);
    return out;
};
const render = async (props: React.ComponentProps<typeof AgentModelVisibility>) => {
    await act(async () => {
        renderer = create(React.createElement(AgentModelVisibility, props));
    });
};
const byTestID = (testID: string) => renderer.root.find((node: any) => node.props.testID === testID);
const rows = () => renderer.root.findAll((node: any) =>
    node.type === 'Pressable' && typeof node.props.testID === 'string'
    && node.props.testID.startsWith('agent-model-visibility-')
    && node.props.testID !== 'agent-model-visibility-toggle');

beforeAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const error = console.error;
    vi.spyOn(console, 'error').mockImplementation((message?: unknown, ...args: unknown[]) => {
        if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated')) return;
        error(message, ...args);
    });
});
afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
});

describe('AgentModelVisibility', () => {
    const keys = [
        'gpt-6.3-astra', 'gpt-6.3-sol', 'gpt-6.3-mini', 'gpt-6.2-astra', 'gpt-6.2-sol',
        'gpt-6.1-astra', 'gpt-6.1-sol', 'gpt-6.0', 'gpt-6.0-mini',
    ];
    const items: AgentModelVisibilityItem[] = keys.map(key => ({ key, label: key }));
    const hidden = new Set(keys.slice(1));

    it('summarizes counts, uses a chevron, and expands through the whole header row', async () => {
        const onExpandedChange = vi.fn();
        await render({
            items, hidden, expanded: false, onExpandedChange, onVisibilityChange: vi.fn(),
        });
        const toggle = byTestID('agent-model-visibility-toggle');
        expect(toggle.props.accessibilityLabel).toBe('模型可见性，可见 1 个，已隐藏 8 个');
        expect(toggle.props.accessibilityState).toEqual({ expanded: false, disabled: false });
        expect(toggle.props.onPress).toBeTypeOf('function');
        expect(flatten(toggle.props.style).minHeight).toBeGreaterThanOrEqual(44);
        expect(toggle.findByType('Icon').props.name).toBe('chevron-down');
        expect(toggle.findAllByType('Text').map((node: any) => node.props.children).flat(Infinity).join(''))
            .toContain('可见 1 · 已隐藏 8');
        await act(async () => toggle.props.onPress());
        expect(onExpandedChange).toHaveBeenCalledWith(true);
        expect(() => byTestID('agent-model-visibility-list')).toThrow();
        expect(renderer.root.findAll((node: any) => node.props.accessibilityRole === 'checkbox')).toHaveLength(0);
    });

    it('keeps catalog order, rotates the chevron, and reports the next visibility for the entire row', async () => {
        const onVisibilityChange = vi.fn();
        await render({
            items, hidden, expanded: true, onExpandedChange: vi.fn(), onVisibilityChange,
        });
        expect(byTestID('agent-model-visibility-toggle').findByType('Icon').props.name).toBe('chevron-up');
        const rendered = rows();
        expect(rendered.map((row: any) => row.findAllByType('Text')[0].props.children)).toEqual(keys);
        expect(rendered.map((row: any) => row.props.accessibilityState.checked))
            .toEqual(keys.map((_, index) => index === 0));
        for (const row of rendered) {
            const style = flatten(row.props.style);
            expect(style.minHeight).toBeGreaterThanOrEqual(44);
            expect(style.flexDirection).toBe('row');
            expect(row.props.accessibilityState.disabled).toBe(false);
            const box = flatten(row.findAllByType('View')[0].props.style);
            expect(box.width).toBe(24);
            expect(box.height).toBe(24);
        }
        const checkedBox = flatten(rendered[0].findAllByType('View')[0].props.style);
        expect(checkedBox.backgroundColor).toBe('#0A84FF');
        expect(rendered[0].findByType('Icon').props).toMatchObject({ name: 'checkmark', color: '#FFFFFF' });
        const uncheckedBox = flatten(rendered[1].findAllByType('View')[0].props.style);
        expect(uncheckedBox.backgroundColor).toBe('transparent');
        expect(uncheckedBox.borderColor).toBe('#8E8E93');

        await act(async () => rendered[1].props.onPress());
        expect(onVisibilityChange).toHaveBeenLastCalledWith(items[1], true);
        await act(async () => rendered[0].props.onPress());
        expect(onVisibilityChange).toHaveBeenLastCalledWith(items[0], false);

        const preventDefault = vi.fn();
        await act(async () => rendered[1].props.onKeyDown({ key: ' ', preventDefault }));
        expect(preventDefault).toHaveBeenCalledOnce();
        expect(onVisibilityChange).toHaveBeenLastCalledWith(items[1], true);
        await act(async () => rendered[1].props.onKeyDown({ key: 'Enter', preventDefault }));
        expect(onVisibilityChange).toHaveBeenCalledTimes(3);
    });

    it('disables header and rows while saving without hiding state', async () => {
        await render({
            items, hidden, expanded: true, disabled: true, onExpandedChange: vi.fn(), onVisibilityChange: vi.fn(),
        });
        const toggle = byTestID('agent-model-visibility-toggle');
        expect(toggle.props.disabled).toBe(true);
        expect(toggle.props.accessibilityState).toEqual({ expanded: true, disabled: true });
        expect(rows().every((row: any) => row.props.disabled && row.props.accessibilityState.disabled)).toBe(true);
    });

    it('keeps long names readable inside narrow rows with full accessibility labels', async () => {
        const label = 'Vendor Extremely Long Enterprise Preview Model Name With Extended Context';
        const key = 'vendor-extremely-long-enterprise-preview-model-name-with-extended-context';
        const longItems = [{ key, label }, { key: 'short', label: 'short' }];
        await render({
            items: longItems, hidden: new Set([key]), expanded: true,
            onExpandedChange: vi.fn(), onVisibilityChange: vi.fn(),
        });
        const row = rows()[0];
        expect(row.props.accessibilityLabel).toBe(`${label}（${key}）`);
        const text = row.findByType('Text');
        expect(text.props.children).toBe(label);
        expect(text.props.numberOfLines).toBe(2);
        const style = flatten(text.props.style);
        expect(style.flex).toBe(1);
        expect(style.minWidth).toBe(0);
        expect(flatten(row.props.style).minHeight).toBeGreaterThanOrEqual(44);
    });
});

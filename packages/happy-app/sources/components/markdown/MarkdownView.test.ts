import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';

vi.hoisted(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
vi.mock('react-native', async () => {
    const ReactModule = await import('react');
    const host = (name: string) => (props: any) => ReactModule.createElement(name, props, props.children);
    return { View: host('View'), Text: host('Text'), Pressable: host('Pressable'), Image: host('Image'), ScrollView: host('ScrollView'),
        Platform: { OS: 'web', select: (values: any) => values.web ?? values.default } };
});
vi.mock('react-native-unistyles', () => ({
    useUnistyles: () => ({ theme: { colors: {} } }),
    StyleSheet: { create: (factory: (theme: any) => unknown) => factory({ colors: {} }), hairlineWidth: 1 },
}));
vi.mock('react-native-gesture-handler', () => ({ Gesture: {}, GestureDetector: 'GestureDetector' }));
vi.mock('react-native-webview', () => ({ WebView: 'WebView' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('expo-web-browser', () => ({}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/sync/storage', () => ({ useLocalSetting: () => false }));
vi.mock('@/sync/sessionFilePreview', () => ({ storeSessionFilePreview: vi.fn() }));
vi.mock('@/sync/persistence', () => ({ storeTempText: vi.fn() }));
vi.mock('@/hooks/useNavigateToSession', () => ({ useNavigateToSession: () => vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));

import { MarkdownView } from './MarkdownView';

const renderers: ReturnType<typeof create>[] = [];
const command = '确认工具 173622e9-cfe9-4e54-a6aa-45733ac1b91b';
const markdown = `工具操作需要确认：Notes.write\n参数：{}\n\n<options>\n<option>${command}</option>\n</options>`;
function render(props: React.ComponentProps<typeof MarkdownView>) {
    let renderer!: ReturnType<typeof create>;
    act(() => { renderer = create(React.createElement(MarkdownView, props)); });
    renderers.push(renderer);
    return renderer;
}
afterEach(() => act(() => renderers.splice(0).forEach(renderer => renderer.unmount())));

it('does not expose a confirmation command or make it clickable as ordinary markdown', () => {
    const onOptionPress = vi.fn();
    const renderer = render({ markdown: markdown.replace('</options>', '<option>查看进度</option>\n</options>'), onOptionPress });
    expect(JSON.stringify(renderer.toJSON())).not.toContain(command);
    const button = renderer.root.findByType('Pressable');
    act(() => button.props.onPress());
    expect(onOptionPress).toHaveBeenCalledWith({ title: '查看进度' });
});

it.each(['继续查看', '确认工具 unknown', command + ' please'])('preserves ordinary option text and its sent value (%s)', value => {
    const onOptionPress = vi.fn();
    const renderer = render({ markdown: `<options>\n<option>${value}</option>\n</options>`, onOptionPress });
    const button = renderer.root.findByType('Pressable');
    expect(button.props.accessibilityLabel).toBe(value);
    expect(button.findByType('Text').props.children).toBe(value);
    act(() => button.props.onPress());
    expect(onOptionPress).toHaveBeenCalledWith({ title: value });
});

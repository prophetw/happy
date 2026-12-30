import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    useAttachmentImage: vi.fn((_sessionId: string, _ref: string | undefined, _attempt?: number) => ({
        uri: null as string | null,
        loading: false,
        error: null as string | null,
    })),
}));

vi.hoisted(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
vi.mock('react-native', async () => {
    const ReactModule = await import('react');
    const host = (name: string) => (props: any) => ReactModule.createElement(name, props, props.children);
    return {
        ActivityIndicator: host('ActivityIndicator'),
        View: host('View'),
        Text: host('Text'),
        Pressable: host('Pressable'),
        Image: host('Image'),
        ScrollView: host('ScrollView'),
        Platform: { OS: 'web', select: (values: any) => values.web ?? values.default },
    };
});
vi.mock('expo-image', async () => {
    const ReactModule = await import('react');
    return { Image: (props: any) => ReactModule.createElement('ExpoImage', props) };
});
vi.mock('@/hooks/useAttachmentImage', () => ({
    useAttachmentImage: mocks.useAttachmentImage,
}));
vi.mock('@/components/AttachmentImagePreview', async () => {
    const ReactModule = await import('react');
    return {
        AttachmentImagePreview: (props: any) => ReactModule.createElement('AttachmentImagePreview', props),
    };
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
afterEach(() => {
    act(() => renderers.splice(0).forEach(renderer => renderer.unmount()));
    mocks.useAttachmentImage.mockReset();
    mocks.useAttachmentImage.mockReturnValue({ uri: null, loading: false, error: null });
    vi.unstubAllGlobals();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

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

it('decrypts encrypted session attachment images via OutputTile and opens fullscreen preview on click', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const ref = 'sessions/cmy9w043h3ceaql1p923pbqqz/attachments/e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc';
    mocks.useAttachmentImage.mockReturnValue({
        uri: 'data:image/png;base64,decrypted-selection',
        loading: false,
        error: null,
    });

    const renderer = render({ markdown: `![选文菜单](${ref})` });
    expect(mocks.useAttachmentImage).toHaveBeenCalledWith('cmy9w043h3ceaql1p923pbqqz', ref, 0);
    // Must never issue a raw <Image> request against the encrypted path.
    expect(renderer.root.findAllByType('Image')).toHaveLength(0);
    const expoImage = renderer.root.findByType('ExpoImage');
    expect(expoImage.props.source).toEqual({ uri: 'data:image/png;base64,decrypted-selection' });

    const button = renderer.root.findByProps({ accessibilityLabel: '放大图片 选文菜单' });
    act(() => button.props.onPress());
    const preview = renderer.root.findByType('AttachmentImagePreview');
    expect(preview.props.uri).toBe('data:image/png;base64,decrypted-selection');
    expect(preview.props.name).toBe('选文菜单');

    act(() => preview.props.onClose());
    expect(renderer.root.findAllByType('AttachmentImagePreview')).toHaveLength(0);
});

it('supports retry on transient attachment load failure and stops retrying when session is missing', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const ref = 'sessions/cmy9w043h3ceaql1p923pbqqz/attachments/43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc';
    mocks.useAttachmentImage.mockImplementation((_sessionId, _ref, attempt) => (
        attempt && attempt > 0
            ? { uri: 'data:image/png;base64,recovered', loading: false, error: null }
            : { uri: null, loading: false, error: 'decrypt_failed' }
    ));

    const renderer = render({ markdown: `![收件箱](${ref})` });
    const retryButton = renderer.root.findByProps({ accessibilityLabel: '重试加载图片' });
    expect(retryButton.props.disabled).toBe(false);
    act(() => retryButton.props.onPress());
    expect(mocks.useAttachmentImage).toHaveBeenLastCalledWith('cmy9w043h3ceaql1p923pbqqz', ref, 1);
    expect(renderer.root.findByType('ExpoImage').props.source).toEqual({ uri: 'data:image/png;base64,recovered' });

    mocks.useAttachmentImage.mockReturnValue({ uri: null, loading: false, error: 'missing' });
    const missingRenderer = render({ markdown: `![已删会话图](${ref})` });
    const missingButton = missingRenderer.root.findByProps({ accessibilityLabel: '重试加载图片' });
    expect(missingButton.props.disabled).toBe(true);
    expect(JSON.stringify(missingRenderer.toJSON())).toContain('原执行会话已删除');
});

it('blocks malformed encrypted attachment paths without requesting them and preserves ordinary image URLs', () => {
    const blocked = render({ markdown: '![越界](sessions/../other/attachments/e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc)' });
    expect(mocks.useAttachmentImage).not.toHaveBeenCalled();
    expect(blocked.root.findAllByType('Image')).toHaveLength(0);
    expect(blocked.root.findAllByType('ExpoImage')).toHaveLength(0);
    expect(blocked.root.findByProps({ testID: 'markdown-invalid-attachment-image' })).toBeTruthy();

    const external = render({ markdown: '![普通图](https://example.com/normal.png)' });
    expect(mocks.useAttachmentImage).not.toHaveBeenCalled();
    const img = external.root.findByType('Image');
    expect(img.props.source).toEqual({ uri: 'https://example.com/normal.png' });
});

it('uses occurrence order within one reply and retries only the selected attachment', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const ref = 'sessions/a/attachments/first.enc';
    const other = 'sessions/b/attachments/second.enc';
    let failing = false;
    mocks.useAttachmentImage.mockImplementation((_, key, attempt) => {
        const error = failing && key === other && !attempt ? 'decrypt_failed' : null;
        return { uri: error ? null : key ?? null, error, loading: false };
    });
    render({ markdown: `![别条](${other})` });
    const tree = render({ markdown: [
        `![开头](${ref})`, '![外链](https://example.com/a.png)', '![无效](../bad.enc)',
        `- ![中间](${other})`, `![重复](${ref})`,
    ].join('\n\n') });
    act(() => tree.root.findByProps({ accessibilityLabel: '放大图片 重复' }).props.onPress());
    const preview = () => tree.root.findByType('AttachmentImagePreview').props;
    expect(preview()).toMatchObject({ index: 2, count: 3, name: '重复', uri: ref });
    failing = true;
    act(() => preview().onChange(1));
    expect(preview()).toMatchObject({ name: '中间', uri: null, error: 'decrypt_failed' });
    act(() => preview().onRetry());
    expect(mocks.useAttachmentImage).toHaveBeenLastCalledWith('b', other, 1);
    expect(preview().uri).toBe(other);
    act(() => preview().onChange(0));
    expect(preview()).toMatchObject({ name: '开头', uri: ref });
});

it('opens a single pending tile and follows its loading and retry state', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const markdown = '![单图](sessions/a/attachments/one.enc)';
    mocks.useAttachmentImage.mockReturnValue({ uri: null, loading: true, error: null });
    const tree = render({ markdown });
    act(() => tree.root.findByProps({ accessibilityLabel: '放大图片 单图' }).props.onPress());
    const preview = () => tree.root.findByType('AttachmentImagePreview').props;
    expect(preview()).toMatchObject({ count: 1, uri: null, error: null });
    mocks.useAttachmentImage.mockImplementation((_, key, attempt) => ({
        uri: attempt ? key ?? null : null, loading: false, error: attempt ? null : 'decrypt_failed',
    }));
    act(() => tree.update(React.createElement(MarkdownView, { markdown: markdown + '\n' })));
    expect(preview().error).toBe('decrypt_failed');
    act(() => preview().onRetry());
    expect(preview().uri).toBe('sessions/a/attachments/one.enc');
});

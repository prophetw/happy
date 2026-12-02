import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
vi.mock('react-native', async () => {
    const ReactModule = await import('react');
    const host = (name: string) => (props: any) => ReactModule.createElement(name, props, props.children);
    return {
        View: host('View'),
        Text: host('Text'),
        Platform: { OS: 'ios', select: (values: any) => values.ios ?? values.default },
    };
});
vi.mock('@expo/vector-icons', async () => {
    const ReactModule = await import('react');
    return { Ionicons: (props: any) => ReactModule.createElement('Ionicons', props) };
});
vi.mock('react-native-unistyles', () => {
    const errorBox = { background: '#FFF0F0', border: '#FF3B30', text: '#FF3B30' };
    return {
        useUnistyles: () => ({ theme: { dark: false, colors: { box: { error: errorBox } } } }),
        StyleSheet: { create: (factory: (theme: any) => unknown) => factory({ colors: { box: { error: errorBox } } }) },
    };
});
vi.mock('@/text', () => ({
    t: (key: string, params?: Record<string, unknown>) =>
        params ? `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')})` : key,
}));

import { HostedRetryBanner } from './HostedRetryBanner';

const renderers: ReturnType<typeof create>[] = [];
afterEach(() => {
    act(() => renderers.splice(0).forEach(r => r.unmount()));
    vi.useRealTimers();
});

describe('HostedRetryBanner', () => {
    it('renders nothing when inactive or not retrying', () => {
        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(React.createElement(HostedRetryBanner, {
                active: true,
                input: { queued: [], started: ['m1'], busy: true, retrying: false, rateLimited: false, retry: null },
            }));
        });
        renderers.push(renderer);
        expect(renderer.toJSON()).toBeNull();

        act(() => {
            renderer.update(React.createElement(HostedRetryBanner, {
                active: false,
                input: { queued: [], started: ['m1'], busy: true, retrying: true, rateLimited: true, retry: { reason: 'rate_limit' } },
            }));
        });
        expect(renderer.toJSON()).toBeNull();
    });

    it('renders red alert banner and ticks countdown when retrying', () => {
        vi.useFakeTimers();
        const baseNow = 1_700_000_000_000;
        vi.setSystemTime(baseNow);
        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(React.createElement(HostedRetryBanner, {
                active: true,
                input: {
                    queued: ['m2'],
                    started: ['m1'],
                    busy: true,
                    retrying: true,
                    rateLimited: true,
                    retry: { reason: 'rate_limit', attempt: 1, maxAttempts: 5, delayMs: 12_000, retryAt: baseNow + 12_000 },
                },
            }));
        });
        renderers.push(renderer);

        const banner = renderer.root.findByProps({ testID: 'hosted-retry-banner' });
        expect(banner.props.accessibilityRole).toBe('alert');
        expect(banner.props.style).toMatchObject({ backgroundColor: '#FFF0F0', borderColor: '#FF3B30' });
        const texts = renderer.root.findAllByType('Text').map((n: any) => n.props.children);
        expect(texts[0]).toBe('message.hostedRetryingRateLimit · message.hostedRetryAttempt(attempt=1,max=5)');
        expect(texts[1]).toContain('seconds=12');

        act(() => vi.advanceTimersByTime(3000));
        const updatedTexts = renderer.root.findAllByType('Text').map((n: any) => n.props.children);
        expect(updatedTexts[1]).toContain('seconds=9');
    });
});

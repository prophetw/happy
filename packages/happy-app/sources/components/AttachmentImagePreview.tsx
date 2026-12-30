import * as React from 'react';
import { ActivityIndicator, Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { runOnJS } from 'react-native-worklets';
import { t } from '@/text';

const MAX_SCALE = 5;

function clampOffset(value: number, imageSize: number, viewportSize: number, scale: number) {
    'worklet';
    const limit = Math.max(0, (imageSize * scale - viewportSize) / 2);
    return Math.max(-limit, Math.min(limit, value));
}

export function AttachmentImagePreview({ uri, name, onClose, index = 0, count = 1, onChange, error, onRetry }: {
    uri: string | null;
    index?: number;
    count?: number;
    onChange?: (index: number) => void;
    error?: string | null;
    onRetry?: () => void;
    name: string;
    onClose: () => void;
}) {
    const move = React.useCallback((delta: number) => {
        const next = index + delta;
        if (next >= 0 && next < count) onChange?.(next);
    }, [index, count, onChange]);

    React.useLayoutEffect(() => {
        if (Platform.OS !== 'web') return;
        // Navigation handles keydown, RN Web modals handle keyup, but only
        // after their opening animation. Own both phases even during fade-in.
        const handleKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' && event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            event.preventDefault();
            event.stopImmediatePropagation();
            if (event.key === 'Escape') {
                if (event.type === 'keyup') onClose();
            } else if (event.type === 'keydown') {
                move(event.key === 'ArrowLeft' ? -1 : 1);
            }
        };
        window.addEventListener('keydown', handleKey, { capture: true });
        window.addEventListener('keyup', handleKey, { capture: true });
        return () => {
            window.removeEventListener('keydown', handleKey, { capture: true });
            window.removeEventListener('keyup', handleKey, { capture: true });
        };
    }, [move, onClose]);

    const [saveError, setSaveError] = React.useState<number>();
    const save = async () => {
        if (!uri) return;
        try {
            const { triggerFileDownload } = await import('@/utils/downloadAttachment');
            const { decodeBase64 } = await import('@/encryption/base64');
            const comma = uri.indexOf(',');
            const mime = uri.slice(5, uri.indexOf(';'));
            const extMap: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
            const ext = extMap[mime];
            const downloadName = ext && !/\.(?:png|jpe?g|gif|webp)$/i.test(name) ? `${name}${ext}` : name;
            await triggerFileDownload(downloadName, decodeBase64(uri.slice(comma + 1)), mime);
            setSaveError(undefined);
        } catch { setSaveError(index); }
    };
    const insets = useSafeAreaInsets();
    const [viewport, setViewport] = React.useState({ width: 0, height: 0 });
    const [imageSize, setImageSize] = React.useState({ width: 0, height: 0 });
    const scale = useSharedValue(1);
    const startScale = useSharedValue(1);
    const x = useSharedValue(0);
    const y = useSharedValue(0);
    const startX = useSharedValue(0);
    const startY = useSharedValue(0);
    const drag = useSharedValue<'idle' | 'zoom' | 'pinch' | 'horizontal' | 'vertical'>('idle');
    const offset = useSharedValue(0);

    const fit = imageSize.width > 0 && imageSize.height > 0
        ? Math.min(viewport.width / imageSize.width, viewport.height / imageSize.height)
        : 0;
    const imageWidth = imageSize.width * fit;
    const imageHeight = imageSize.height * fit;

    React.useLayoutEffect(() => {
        // Re-centre when the window rotates or the preview source changes.
        scale.value = 1;
        x.value = 0;
        y.value = 0;
        offset.value = 0;
        drag.value = 'idle';
    }, [uri, index, viewport.width, viewport.height, scale, x, y, offset, drag]);

    const pinch = Gesture.Pinch()
        .onStart(() => {
            drag.value = 'pinch';
            offset.value = 0;
            startScale.value = scale.value;
        })
        .onUpdate(event => {
            scale.value = Math.max(1, Math.min(MAX_SCALE, startScale.value * event.scale));
            x.value = clampOffset(x.value, imageWidth, viewport.width, scale.value);
            y.value = clampOffset(y.value, imageHeight, viewport.height, scale.value);
        });
    const pan = Gesture.Pan().maxPointers(1).minDistance(10)
        .onBegin(() => {
            drag.value = scale.value > 1 ? 'zoom' : 'idle';
            offset.value = 0;
        })
        .onStart(() => {
            startX.value = x.value;
            startY.value = y.value;
        })
        .onUpdate(event => {
            const { translationX: dx, translationY: dy } = event;
            if (drag.value === 'pinch') return;
            if (drag.value === 'zoom') {
                x.value = clampOffset(startX.value + dx, imageWidth, viewport.width, scale.value);
                y.value = clampOffset(startY.value + dy, imageHeight, viewport.height, scale.value);
                return;
            }
            if (drag.value === 'idle') {
                // Web resets translation to zero at activation. Wait for a direction.
                if (Math.max(Math.abs(dx), Math.abs(dy)) < 3) return;
                drag.value = Math.abs(dx) > Math.abs(dy) ? 'horizontal' : 'vertical';
            }
            if (drag.value === 'vertical') {
                offset.value = Math.max(0, dy);
            } else {
                const edge = dx > 0 ? index === 0 : index === count - 1;
                offset.value = edge ? dx * 0.15 : dx;
            }
        })
        .onFinalize((event, success) => {
            if (success && drag.value === 'vertical' && offset.value > Math.min(120, viewport.height * 0.18)) {
                offset.value = withTiming(viewport.height, { duration: 160 }, finished => {
                    if (finished) runOnJS(onClose)();
                });
                return;
            }
            if (success && drag.value === 'horizontal' && Math.abs(event.translationX) > Math.min(80, viewport.width * 0.16)) {
                runOnJS(move)(event.translationX < 0 ? 1 : -1);
            }
            offset.value = withTiming(0, { duration: 160 });
        });
    const doubleTap = Gesture.Tap().numberOfTaps(2).maxDelay(250).maxDistance(10)
        .onEnd((event, success) => {
            if (!success) return;
            const nextScale = scale.value > 1 ? 1 : 3;
            // Zoom towards the tapped part of a long screenshot.
            x.value = clampOffset((viewport.width / 2 - event.x) * (nextScale - 1), imageWidth, viewport.width, nextScale);
            y.value = clampOffset((viewport.height / 2 - event.y) * (nextScale - 1), imageHeight, viewport.height, nextScale);
            scale.value = nextScale;
        });
    const singleTap = Gesture.Tap().maxDistance(10).onEnd((_, success) => {
        if (success) runOnJS(onClose)();
    });
    const gesture = Gesture.Race(Gesture.Simultaneous(pinch, pan), Gesture.Exclusive(doubleTap, singleTap));
    const backdropStyle = useAnimatedStyle(() => ({
        opacity: drag.value === 'vertical' ? Math.max(0, 1 - offset.value / Math.max(1, viewport.height * 0.65)) : 1,
    }));
    const imageStyle = useAnimatedStyle(() => ({
        transform: [
            { translateX: x.value + (drag.value === 'horizontal' ? offset.value : 0) },
            { translateY: y.value + (drag.value === 'vertical' ? offset.value : 0) },
            { scale: scale.value },
        ],
    }));

    return (
        <Modal visible transparent animationType="fade" presentationStyle="overFullScreen" onRequestClose={onClose}>
            <GestureHandlerRootView style={styles.container}>
                <Animated.View testID="preview-backdrop" style={[StyleSheet.absoluteFill, styles.backdrop, backdropStyle]} />
                <View style={[styles.header, { paddingTop: insets.top + 8, paddingLeft: insets.left + 16, paddingRight: insets.right + 8 }]}>
                    <Text numberOfLines={1} style={styles.filename}>{name}</Text>
                    <Pressable disabled={!uri} onPress={save} accessibilityRole="button" accessibilityLabel="保存图片" style={styles.close}>
                        <Ionicons name="download-outline" size={24} color={uri ? '#fff' : '#777'} />
                    </Pressable>
                    <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel={t('common.back')} style={styles.close}>
                        <Ionicons name="close" size={28} color="#fff" />
                    </Pressable>
                </View>
                {saveError === index && <Text accessibilityRole="alert" style={{ color: '#fff' }}>保存失败，请重试</Text>}
                <View style={[styles.container, { marginBottom: insets.bottom }]}>
                    <GestureDetector gesture={gesture} touchAction="none">
                        <View
                            testID="preview-viewport" collapsable={false}
                            style={styles.viewport}
                            onLayout={event => {
                                const { width, height } = event.nativeEvent.layout;
                                setViewport({ width, height });
                            }}
                        >
                            {uri ? <Animated.View testID="preview-image" pointerEvents="none" style={[styles.image, imageStyle]}>
                                <Image
                                    key={index} source={{ uri }}
                                    contentFit="contain"
                                    style={styles.image}
                                    accessibilityLabel={name}
                                    onLoad={event => setImageSize({ width: event.source.width, height: event.source.height })}
                                />
                            </Animated.View> : error ? (
                                <Text style={styles.notice}>{error === 'missing' ? '原执行会话已删除' : '图片不可用，原会话可能已删除'}</Text>
                            ) : <ActivityIndicator color="#fff" />}
                        </View>
                    </GestureDetector>
                    {error && error !== 'missing' && <Pressable accessibilityRole="button" onPress={onRetry}>
                        <Text style={styles.notice}>重试加载图片</Text>
                    </Pressable>}
                    {count > 1 && <View style={styles.footer}>
                        {Platform.OS === 'web' && <Pressable accessibilityRole="button" accessibilityLabel="上一张"
                            disabled={index === 0} onPress={() => move(-1)} style={styles.close}>
                            <Ionicons name="chevron-back" size={22} color={index === 0 ? '#777' : '#fff'} />
                        </Pressable>}
                        <Text testID="preview-position" style={styles.notice}>{index + 1} / {count}</Text>
                        {Platform.OS === 'web' && <Pressable accessibilityRole="button" accessibilityLabel="下一张"
                            disabled={index === count - 1} onPress={() => move(1)} style={styles.close}>
                            <Ionicons name="chevron-forward" size={22} color={index === count - 1 ? '#777' : '#fff'} />
                        </Pressable>}
                    </View>}
                </View>
            </GestureHandlerRootView>
        </Modal>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1 },
    backdrop: { backgroundColor: '#000' },
    footer: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingBottom: 8 },
    notice: { color: '#fff', fontSize: 15, textAlign: 'center', padding: 12 },
    header: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingBottom: 8 },
    filename: { flex: 1, color: '#fff', fontSize: 15 },
    close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    viewport: { flex: 1, overflow: 'hidden', justifyContent: 'center' },
    image: { width: '100%', height: '100%' },
});

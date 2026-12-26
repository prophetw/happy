/**
 * Horizontal scrollable strip showing selected image attachment thumbnails.
 * Each thumbnail shows the image with a remove button.
 * Uses thumbhash as a blurry placeholder while the full image loads.
 */
import * as React from 'react';
import { ScrollView, View, Pressable, Text } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { AttachmentPreview } from '@/sync/attachmentTypes';
import { thumbhashToDataUri } from '@/utils/thumbhash';

const THUMB_SIZE = 64;
const BORDER_RADIUS = 8;

interface AgentInputAttachmentStripProps {
    images: AttachmentPreview[];
    onRemove: (id: string) => void;
    onRetry?: (id: string) => void;
}

export function AgentInputAttachmentStrip({ images, onRemove, onRetry }: AgentInputAttachmentStripProps) {
    const { theme } = useUnistyles();

    if (images.length === 0) return null;

    return (
        <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.strip}
            contentContainerStyle={styles.stripContent}
            keyboardShouldPersistTaps="always"
        >
            {images.map((img) => (
                <AttachmentThumbnail
                    key={img.id}
                    image={img}
                    onRemove={onRemove}
                    onRetry={onRetry}
                    theme={theme}
                />
            ))}
        </ScrollView>
    );
}

function AttachmentThumbnail({
    image,
    onRemove,
    onRetry,
    theme,
}: {
    image: AttachmentPreview;
    onRemove: (id: string) => void;
    onRetry?: (id: string) => void;
    theme: any;
}) {
    // Build placeholder from thumbhash if available
    const placeholder = React.useMemo(() => {
        if (!image.thumbhash) return undefined;
        const uri = thumbhashToDataUri(image.thumbhash);
        return uri ? { uri } : undefined;
    }, [image.thumbhash]);

    const uploading = image.status === 'uploading';
    const failed = image.status === 'failed';
    const pct = Math.round(Math.min(1, Math.max(0, image.progress ?? 0)) * 100);

    return (
        <View style={[
            styles.thumbContainer,
            { borderColor: failed ? theme.colors.box.error.border : theme.colors.divider }
        ]}>
            <Image
                source={{ uri: image.uri }}
                placeholder={placeholder}
                style={[{ width: THUMB_SIZE, height: THUMB_SIZE }, styles.thumb]}
                contentFit="cover"
                transition={150}
            />
            {uploading && (
                <View style={styles.statusOverlay}>
                    <Text style={styles.statusText}>{pct}%</Text>
                </View>
            )}
            {failed && (
                <Pressable
                    onPress={() => onRetry?.(image.id)}
                    accessibilityRole="button"
                    accessibilityLabel="重试上传"
                    style={styles.failedOverlay}
                >
                    <Ionicons name="refresh" size={16} color="#ffffff" />
                    <Text style={styles.statusText}>重试</Text>
                </Pressable>
            )}
            {!uploading && (
                <Pressable
                    onPress={() => onRemove(image.id)}
                    hitSlop={4}
                    style={(p) => [
                        styles.removeButton,
                        { backgroundColor: theme.colors.surfaceHigh, opacity: p.pressed ? 0.7 : 1 }
                    ]}
                >
                    <Ionicons name="close" size={10} color={theme.colors.text} />
                </Pressable>
            )}
        </View>
    );
}

const styles = StyleSheet.create(() => ({
    strip: {
        marginBottom: 8,
        marginHorizontal: 8,
    },
    stripContent: {
        flexDirection: 'row',
        gap: 8,
        paddingHorizontal: 4,
    },
    thumbContainer: {
        width: THUMB_SIZE,
        height: THUMB_SIZE,
        borderRadius: BORDER_RADIUS,
        overflow: 'visible',
        borderWidth: 1,
        position: 'relative',
    },
    thumb: {
        borderRadius: BORDER_RADIUS,
    },
    removeButton: {
        position: 'absolute',
        top: -6,
        right: -6,
        width: 18,
        height: 18,
        borderRadius: 9,
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 10,
    },
    statusOverlay: {
        position: 'absolute',
        inset: 0,
        borderRadius: BORDER_RADIUS,
        backgroundColor: 'rgba(0,0,0,0.48)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    failedOverlay: {
        position: 'absolute',
        inset: 0,
        borderRadius: BORDER_RADIUS,
        backgroundColor: 'rgba(180,35,24,0.78)',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 2,
    },
    statusText: {
        color: '#ffffff',
        fontSize: 11,
        fontWeight: '600',
    },
}));

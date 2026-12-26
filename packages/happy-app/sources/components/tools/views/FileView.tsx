/**
 * View for 'file' tool calls (image & general file attachments sent by user).
 * Images download and decrypt inline with thumbhash placeholder and fullscreen preview.
 * Non-image files render as a clean compact file card with icon, name, and formatted size.
 */
import * as React from 'react';
import { Keyboard, Pressable, View, Text } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { ToolViewProps } from './_all';
import { z } from 'zod';
import { useAttachmentImage } from '@/hooks/useAttachmentImage';
import { thumbhashToDataUri } from '@/utils/thumbhash';
import { formatAttachmentSize } from '@/utils/dotFile';
import { AttachmentImagePreview } from '@/components/AttachmentImagePreview';

const fileInputSchema = z.object({
    ref: z.string(),
    name: z.string(),
    size: z.number().optional(),
    mimeType: z.string().optional(),
    image: z.object({
        width: z.number(),
        height: z.number(),
        thumbhash: z.string().optional(),
    }).optional(),
});

const BORDER_RADIUS = 8;
const MAX_IMAGE_WIDTH = 280;
const MAX_IMAGE_HEIGHT = 360;
const DEFAULT_ASPECT = 4 / 3; // when wire-format omits image{} dimensions

function fileIconName(mimeType?: string, name?: string): React.ComponentProps<typeof Ionicons>['name'] {
    const mime = (mimeType ?? '').toLowerCase();
    const ext = (name ?? '').split('.').pop()?.toLowerCase() ?? '';
    if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'].includes(ext)) return 'musical-notes-outline';
    if (mime.startsWith('video/') || ['mp4', 'mov', 'webm', 'mkv', 'avi'].includes(ext)) return 'videocam-outline';
    if (['zip', '7z', 'rar', 'tar', 'gz', 'bz2'].includes(ext) || mime.includes('zip') || mime.includes('compressed')) return 'archive-outline';
    if (['js', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'json', 'yaml', 'yml', 'toml', 'md', 'log', 'txt', 'sh'].includes(ext)) return 'code-slash-outline';
    return 'document-text-outline';
}

export const FileView = React.memo<ToolViewProps>(({ tool, sessionId }) => {
    const { theme } = useUnistyles();
    const [previewOpen, setPreviewOpen] = React.useState(false);
    const parsed = fileInputSchema.safeParse(tool.input);
    const image = parsed.success ? parsed.data.image : undefined;
    const ref = parsed.success ? parsed.data.ref : undefined;
    const mimeType = parsed.success ? parsed.data.mimeType : undefined;
    const isNonImageFile = parsed.success && !image && !!mimeType && !mimeType.toLowerCase().startsWith('image/');

    const placeholder = React.useMemo(() => {
        if (!image?.thumbhash) return undefined;
        const uri = thumbhashToDataUri(image.thumbhash);
        return uri ? { uri } : undefined;
    }, [image?.thumbhash]);

    const { uri, error } = useAttachmentImage(sessionId ?? '', (!isNonImageFile && sessionId) ? ref : undefined);

    React.useEffect(() => { setPreviewOpen(false); }, [sessionId, ref]);

    if (!parsed.success) return null;
    const { name, size } = parsed.data;

    if (isNonImageFile) {
        return (
            <View style={[styles.fileCard, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                <Ionicons name={fileIconName(mimeType, name)} size={20} color={theme.colors.radio.active} />
                <View style={styles.fileCardMeta}>
                    <Text style={[styles.filename, { color: theme.colors.text }]} numberOfLines={1} ellipsizeMode="middle">
                        {name}
                    </Text>
                    {typeof size === 'number' && size >= 0 && (
                        <Text style={[styles.fileSize, { color: theme.colors.textSecondary }]}>
                            {formatAttachmentSize(size)}
                        </Text>
                    )}
                </View>
            </View>
        );
    }

    // Pick display dimensions. Real w/h drives the aspect ratio when present,
    // but a missing image{} block (older messages, iOS picker that didn't
    // report dimensions) shouldn't downgrade to a compact filename row —
    // the user attached an image, render it inline. Default to 4:3 at the
    // bubble's max width; expo-image's contentFit="cover" handles the
    // mismatch once the real image arrives.
    const aspect = image && image.width > 0 && image.height > 0
        ? image.width / image.height
        : DEFAULT_ASPECT;
    let displayW = Math.min(image?.width && image.width > 0 ? image.width : MAX_IMAGE_WIDTH, MAX_IMAGE_WIDTH);
    let displayH = displayW / aspect;
    if (displayH > MAX_IMAGE_HEIGHT) {
        displayH = MAX_IMAGE_HEIGHT;
        displayW = displayH * aspect;
    }

    return (
        <View style={styles.inlineContainer}>
            <Pressable
                style={styles.inlineWrapper}
                disabled={!uri}
                accessibilityRole="button"
                accessibilityLabel={name}
                onPress={() => {
                    if (!uri) return;
                    Keyboard.dismiss();
                    setPreviewOpen(true);
                }}
            >
                <Image
                    source={uri ? { uri } : undefined}
                    placeholder={placeholder}
                    style={[{ width: displayW, height: displayH }, styles.inlineImage]}
                    contentFit="cover"
                    transition={150}
                />
                {error && !uri && (
                    <View style={[styles.errorOverlay, { backgroundColor: theme.colors.surfaceHigh }]}>
                        <Ionicons name="alert-circle-outline" size={20} color={theme.colors.textSecondary} />
                    </View>
                )}
            </Pressable>
            <Text style={[styles.filename, { color: theme.colors.textSecondary }]} numberOfLines={1}>{name}</Text>
            {previewOpen && uri && (
                <AttachmentImagePreview uri={uri} name={name} onClose={() => setPreviewOpen(false)} />
            )}
        </View>
    );
});

const styles = StyleSheet.create(() => ({
    inlineContainer: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        gap: 4,
    },
    inlineWrapper: {
        borderRadius: BORDER_RADIUS,
        overflow: 'hidden',
        alignSelf: 'flex-start',
        position: 'relative',
    },
    inlineImage: {
        borderRadius: BORDER_RADIUS,
    },
    errorOverlay: {
        position: 'absolute',
        top: 4,
        right: 4,
        width: 24,
        height: 24,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
    },
    fileCard: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        marginHorizontal: 12,
        marginVertical: 6,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: BORDER_RADIUS,
        borderWidth: 1,
        maxWidth: MAX_IMAGE_WIDTH,
    },
    fileCardMeta: {
        flex: 1,
        minWidth: 0,
        gap: 2,
    },
    filename: {
        fontSize: 13,
        fontWeight: '500',
    },
    fileSize: {
        fontSize: 11,
    },
}));

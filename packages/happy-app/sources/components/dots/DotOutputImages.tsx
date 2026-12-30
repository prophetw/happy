import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { useUnistyles } from 'react-native-unistyles';
import { AttachmentImagePreview } from '@/components/AttachmentImagePreview';
import { useAttachmentImage } from '@/hooks/useAttachmentImage';
import type { OutputImage } from '@/sync/testloopDots';

export function OutputTile({ sessionId, image, grid }: { sessionId: string; image: Pick<OutputImage, 'ref' | 'name'>; grid?: boolean }) {
    const { theme: { colors } } = useUnistyles();
    const [preview, setPreview] = React.useState(false);
    const [retry, setRetry] = React.useState(0);
    const [visible, setVisible] = React.useState(Platform.OS !== 'web' || typeof IntersectionObserver === 'undefined');
    const target = React.useRef<View>(null);
    React.useEffect(() => {
        if (Platform.OS !== 'web' || !target.current || typeof IntersectionObserver === 'undefined') return;
        const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)));
        observer.observe(target.current as unknown as Element);
        return () => observer.disconnect();
    }, []);
    const ref = (visible || preview) && image.ref.startsWith(`sessions/${sessionId}/attachments/`) ? image.ref : undefined;
    const { uri, error } = useAttachmentImage(sessionId, ref, retry);
    return <View ref={target} style={{ borderRadius: 10, overflow: 'hidden', aspectRatio: grid ? 1.35 : 1.5,
        width: '100%', backgroundColor: colors.surfaceHigh }}>
        <Pressable disabled={error === 'missing'} accessibilityRole="button" accessibilityLabel={error ? '重试加载图片' : '放大图片 ' + image.name}
            style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}
            onPress={() => {
                if (uri) setPreview(true);
                else if (error && error !== 'missing') setRetry(count => count + 1);
            }}>
            {uri ? <Image testID="dot-output-image" source={{ uri }} style={{ width: '100%', height: '100%' }}
                contentFit={grid ? 'cover' : 'contain'} /> : error
                ? <Text style={{ padding: 8, textAlign: 'center', fontSize: 13, color: colors.textSecondary }}>
                    {error === 'missing' ? '原执行会话已删除' : '图片不可用，原会话可能已删除 · 重试'}
                </Text> : visible && <ActivityIndicator />}
        </Pressable>
        {preview && uri && <AttachmentImagePreview uri={uri} name={image.name} onClose={() => setPreview(false)} />}
    </View>;
}

export function DotOutputImages({ sessionId, images, turn, pendingCount }: {
    sessionId?: string | null; images?: OutputImage[]; turn?: string | null; pendingCount?: number;
}) {
    const { theme: { colors } } = useUnistyles();
    if (!pendingCount && (!sessionId || !images?.length)) return null;
    const tiles = sessionId && images?.length ? images : Array.from({ length: pendingCount ?? 0 }, () => null);
    return <View style={{ gap: 10, flexDirection: 'row', flexWrap: 'wrap' }}>
        {tiles.map((image, index) => <View key={image?.ref ?? index} style={{ width: tiles.length > 1 ? '47%' : '100%', maxWidth: 360, gap: 4 }}>
            {image && sessionId ? <OutputTile sessionId={sessionId} image={image} /> : <View style={{ width: '100%', aspectRatio: 1.5 }} />}
            <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 12 }}>
                {image && turn && image.turnID !== turn ? '此前轮次 · ' : ''}{image?.name ?? ' '}
            </Text>
        </View>)}
    </View>;
}

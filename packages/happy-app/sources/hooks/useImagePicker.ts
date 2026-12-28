/**
 * Image picker hook for attaching images to messages.
 *
 * Wraps expo-image-picker with permission handling and thumbhash generation.
 * Enforces limits: max 20 images per message, 10MB per file.
 *
 * iOS images are downscaled and measured after JPEG conversion. Other
 * platforms retain the picker's optional fileSize (0 when unavailable).
 */
import { useState, useCallback, useRef, useEffect } from 'react';
import * as ImagePicker from 'expo-image-picker';
import * as Clipboard from 'expo-clipboard';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { cacheDirectory, getInfoAsync, writeAsStringAsync } from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import { Modal } from '@/modal';
import { generateThumbhash } from '@/utils/thumbhash';
import { t } from '@/text';
import type { AttachmentPreview } from '@/sync/attachmentTypes';
import {
    forgetComposerAttachment,
    forgetComposerAttachments,
    loadComposerAttachments,
    persistComposerAttachment,
} from '@/sync/composerAttachmentFiles';

export const MAX_IMAGES_PER_MESSAGE = 20;
export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const IOS_ATTACHMENT_JPEG_QUALITY = 0.92;
const IOS_ATTACHMENT_MAX_DIMENSION = 3072;
// encryptBlob adds a 24-byte nonce and 16-byte authentication tag.
const IOS_ATTACHMENT_MAX_FILE_SIZE = MAX_FILE_SIZE - 40;

export type { AttachmentPreview };

type UseImagePickerResult = {
    selectedImages: AttachmentPreview[];
    pickImages: () => Promise<void>;
    pasteImages: () => Promise<boolean>;
    attachImages: () => Promise<void>;
    removeImage: (id: string) => void;
    clearImages: () => void;
    addImages: (images: AttachmentPreview[]) => void;
};

export type UseImagePickerOptions = {
    /**
     * Persist the strip under this key (a session id) and restore it on mount.
     * Omitted or null keeps the old memory-only behavior, which is what the
     * new-session composer wants: its own draft store deliberately carries no
     * image URIs between screens.
     */
    persistKey?: string | null;
    /** Optional document picker callback shown as "Choose File" in the mobile attachment sheet. */
    onPickDocuments?: () => void;
    /** Optional existing Dot file picker callback shown in the mobile attachment sheet. */
    onPickExistingFiles?: () => void;
    onPickCredential?: () => void;
};

/** Splits `data:image/png;base64,AAAA` into its type and its bytes. */
export function readImageDataUri(uri: string): { mimeType: string; base64: string } | null {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(uri.trim());
    if (!match) return null;
    return { mimeType: match[1].toLowerCase(), base64: match[2] };
}

function withJpegExtension(fileName: string | null | undefined): string {
    const fallback = `image_${Date.now()}.jpg`;
    const name = fileName?.trim() || fallback;
    const extensionIndex = name.lastIndexOf('.');
    const stem = extensionIndex > 0 ? name.slice(0, extensionIndex) : name;
    return `${stem}.jpg`;
}

export async function normalizePickedAssetForUpload(asset: ImagePicker.ImagePickerAsset): Promise<{
    uri: string;
    width: number;
    height: number;
    mimeType: string;
    name: string;
    size: number;
}> {
    if (Platform.OS !== 'ios') {
        return {
            uri: asset.uri,
            width: asset.width,
            height: asset.height,
            mimeType: asset.mimeType ?? 'image/jpeg',
            name: asset.fileName ?? `image_${Date.now()}.jpg`,
            size: asset.fileSize ?? 0,
        };
    }

    // Supply only the long edge: Expo preserves aspect ratio without cropping.
    const resize = asset.width >= asset.height
        ? { width: IOS_ATTACHMENT_MAX_DIMENSION }
        : { height: IOS_ATTACHMENT_MAX_DIMENSION };
    const actions = Math.max(asset.width, asset.height) > IOS_ATTACHMENT_MAX_DIMENSION
        ? [{ resize }]
        : [];
    const converted = await manipulateAsync(asset.uri, actions, {
        compress: IOS_ATTACHMENT_JPEG_QUALITY,
        format: SaveFormat.JPEG,
    });

    const info = await getInfoAsync(converted.uri);
    if (!info.exists || info.isDirectory || !Number.isFinite(info.size) || info.size <= 0) {
        throw new Error('Could not determine normalized image size');
    }

    return {
        uri: converted.uri,
        width: converted.width || asset.width,
        height: converted.height || asset.height,
        mimeType: 'image/jpeg',
        name: withJpegExtension(asset.fileName),
        size: info.size,
    };
}

/**
 * One image, normalized and measured, or nothing plus the reason on screen.
 *
 * Shared by picking and pasting so the limits are enforced in one place: a
 * pasted screenshot is as capable of being too large as a chosen photo.
 */
async function previewForAsset(asset: ImagePicker.ImagePickerAsset): Promise<AttachmentPreview | null> {
    let normalized: Awaited<ReturnType<typeof normalizePickedAssetForUpload>>;
    try {
        normalized = await normalizePickedAssetForUpload(asset);
    } catch {
        Modal.alert(
            t('imageUpload.uploadFailedTitle'),
            t('imageUpload.uploadFailedMessage', { count: 1 }),
            [{ text: t('common.ok') }],
        );
        return null;
    }

    const size = normalized.size;
    const maxSize = Platform.OS === 'ios' ? IOS_ATTACHMENT_MAX_FILE_SIZE : MAX_FILE_SIZE;
    if (size > maxSize) {
        Modal.alert(
            t('imageUpload.fileTooLargeTitle'),
            t('imageUpload.fileTooLargeMessage', { name: asset.fileName ?? 'image', maxMb: 10 }),
            [{ text: t('common.ok') }],
        );
        return null;
    }

    // Skip thumbhash if dimensions are unavailable (prevents divide-by-zero).
    const thumbhash = (normalized.width > 0 && normalized.height > 0)
        ? await generateThumbhash(normalized.uri, normalized.width, normalized.height)
        : undefined;

    return {
        id: `${Date.now()}_${Math.random().toString(36).slice(2)}`,
        uri: normalized.uri,
        width: normalized.width,
        height: normalized.height,
        mimeType: normalized.mimeType,
        size,
        name: normalized.name,
        thumbhash,
    };
}

/** Current picks first; restored ones fill in behind them. */
function mergeAttachmentPreviews(
    current: readonly AttachmentPreview[],
    restored: readonly AttachmentPreview[],
): AttachmentPreview[] {
    const seen = new Set(current.map((preview) => preview.id));
    return [...current, ...restored.filter((preview) => !seen.has(preview.id))];
}

export function useImagePicker(options: UseImagePickerOptions = {}): UseImagePickerResult {
    const persistKey = options.persistKey ?? null;
    const [selectedImages, setSelectedImages] = useState<AttachmentPreview[]>([]);
    // Ref tracks the live list for callbacks that outlive a render: the count
    // limit, and whether a saved image is still wanted after its copy lands.
    const selectedImagesRef = useRef<AttachmentPreview[]>([]);
    const selectedCountRef = useRef(0);
    const onPickDocumentsRef = useRef<(() => void) | undefined>(options.onPickDocuments);
    onPickDocumentsRef.current = options.onPickDocuments;
    const credentialPicker = useRef(options.onPickCredential);
    credentialPicker.current = options.onPickCredential;
    const onPickExistingFilesRef = useRef<(() => void) | undefined>(options.onPickExistingFiles);
    onPickExistingFilesRef.current = options.onPickExistingFiles;
    const persistKeyRef = useRef<string | null>(persistKey);
    persistKeyRef.current = persistKey;
    useEffect(() => {
        selectedImagesRef.current = selectedImages;
        selectedCountRef.current = selectedImages.length;
    }, [selectedImages]);

    /**
     * Copies newly picked images to the session's durable store. The preview
     * then swaps to the stored URI (the copy, on native), so sending keeps
     * working after the picker's cache is reclaimed. If the image was removed
     * while its copy was being written, the copy is thrown away with it.
     */
    const persistPreviews = useCallback((previews: AttachmentPreview[]) => {
        const key = persistKeyRef.current;
        if (!key) return;
        for (const preview of previews) {
            void persistComposerAttachment(key, preview)
                .then((saved) => {
                    if (saved.uri === preview.uri) return;
                    if (!selectedImagesRef.current.some((image) => image.id === saved.id)) {
                        void forgetComposerAttachment(key, saved.id);
                        return;
                    }
                    setSelectedImages(prev => prev.map(image => image.id === saved.id
                        ? { ...image, uri: saved.uri }
                        : image));
                })
                .catch((error) => console.warn('Failed to persist composer attachment', error));
        }
    }, []);

    // Restore the strip for a session, and move picks across the one moment a
    // chat's key can appear: a chat being started has no id, then the machine
    // answers and the same composer adopts what was picked for it.
    const loadedPersistKeyRef = useRef<string | null | undefined>(undefined);
    useEffect(() => {
        const key = persistKey;
        const previous = loadedPersistKeyRef.current;
        loadedPersistKeyRef.current = key;

        if (!key) {
            if (previous !== undefined) {
                selectedImagesRef.current = [];
                selectedCountRef.current = 0;
                setSelectedImages([]);
            }
            return;
        }

        // A different persisted session is a different strip; drop it before
        // filling in the new one. A null previous key means adoption instead.
        // An equal key arrives when React re-runs an effect (StrictMode): the
        // strip is already in place, and the load below then merges to nothing.
        const changed = key !== previous;
        if (changed && previous) {
            selectedImagesRef.current = [];
            selectedCountRef.current = 0;
            setSelectedImages([]);
        }
        const adopting = changed && previous === null ? selectedImagesRef.current : [];

        let cancelled = false;
        void (async () => {
            if (adopting.length > 0) {
                const saved = await Promise.all(
                    adopting.map((preview) => persistComposerAttachment(key, preview)),
                );
                if (cancelled) return;
                setSelectedImages(prev => prev.map(image => (
                    saved.find((candidate) => candidate.id === image.id) ?? image
                )));
            }
            const restored = await loadComposerAttachments(key);
            if (cancelled || restored.length === 0) return;
            setSelectedImages(prev => mergeAttachmentPreviews(prev, restored));
        })().catch((error) => console.warn('Failed to restore composer attachments', error));

        return () => {
            cancelled = true;
        };
    }, [persistKey]);

    const requestPermission = useCallback(async (): Promise<boolean> => {
        if (Platform.OS === 'web') return true;

        const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (status !== 'granted') {
            Modal.alert(
                t('imageUpload.permissionTitle'),
                t('imageUpload.permissionMessage'),
                [{ text: t('common.ok') }],
            );
            return false;
        }
        return true;
    }, []);

    const pickImages = useCallback(async () => {
        const hasPermission = await requestPermission();
        if (!hasPermission) return;

        const remaining = MAX_IMAGES_PER_MESSAGE - selectedCountRef.current;
        if (remaining <= 0) {
            Modal.alert(
                t('imageUpload.limitTitle'),
                t('imageUpload.limitMessage', { max: MAX_IMAGES_PER_MESSAGE }),
                [{ text: t('common.ok') }],
            );
            return;
        }

        const result = await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'], // expo-image-picker ~55: MediaTypeOptions deprecated
            allowsMultipleSelection: true,
            selectionLimit: remaining,
            quality: 1, // request full-resolution source; iOS upload is normalized below
            exif: false,
        });

        if (result.canceled || !result.assets.length) return;

        // On web, selectionLimit is not enforced by the browser — clamp here.
        const assets = result.assets.slice(0, remaining);
        const previews: AttachmentPreview[] = [];

        for (const asset of assets) {
            const preview = await previewForAsset(asset);
            if (preview) previews.push(preview);
        }

        if (previews.length > 0) {
            // Keep the live list ahead of the render: a copy that lands before
            // React commits must still see these images as wanted.
            const next = [...selectedImagesRef.current, ...previews].slice(0, MAX_IMAGES_PER_MESSAGE);
            selectedImagesRef.current = next;
            selectedCountRef.current = next.length;
            persistPreviews(previews);
            setSelectedImages(prev => [...prev, ...previews].slice(0, MAX_IMAGES_PER_MESSAGE));
        }
    }, [persistPreviews, requestPermission]);

    /**
     * Attaches the image on the clipboard.
     *
     * A pasted image takes the same road as a picked one — same normalizing,
     * same limits, same thumbhash — so nothing downstream can tell where it
     * came from. It arrives as base64 rather than a file, so it is written to
     * the cache first: the upload reads a file, and on Android the picker's own
     * path never converts.
     *
     * Asked for by name, so an empty clipboard is answered rather than passed
     * over in silence. On iOS 16+ a refused paste looks the same as an empty
     * clipboard and gets the same answer. Answers whether anything was
     * attached.
     */
    const pasteImages = useCallback(async (): Promise<boolean> => {
        if (Platform.OS === 'web') return false;
        if (selectedCountRef.current >= MAX_IMAGES_PER_MESSAGE) {
            Modal.alert(
                t('imageUpload.limitTitle'),
                t('imageUpload.limitMessage', { max: MAX_IMAGES_PER_MESSAGE }),
                [{ text: t('common.ok') }],
            );
            return false;
        }

        let pasted: Clipboard.ClipboardImage | null = null;
        try {
            if (await Clipboard.hasImageAsync()) {
                pasted = await Clipboard.getImageAsync({ format: 'png' });
            }
        } catch {
            pasted = null;
        }
        const image = pasted && readImageDataUri(pasted.data);
        if (!pasted || !image) {
            Modal.alert(
                t('imageUpload.nothingToPasteTitle'),
                t('imageUpload.nothingToPasteMessage'),
                [{ text: t('common.ok') }],
            );
            return false;
        }

        let uri: string;
        let fileSize: number;
        try {
            if (!cacheDirectory) throw new Error('No cache directory to paste into');
            uri = `${cacheDirectory}paste_${Date.now()}.png`;
            await writeAsStringAsync(uri, image.base64, { encoding: 'base64' });
            // Measured here because the clipboard hands over bytes rather than
            // a file. A picked photo arrives with its size already known; off
            // iOS nothing downstream measures, so an unmeasured paste would
            // count as nothing and clear the limit however large it is.
            const written = await getInfoAsync(uri);
            if (!written.exists || written.isDirectory || !Number.isFinite(written.size) || written.size <= 0) {
                throw new Error('Could not determine pasted image size');
            }
            fileSize = written.size;
        } catch {
            Modal.alert(
                t('imageUpload.uploadFailedTitle'),
                t('imageUpload.uploadFailedMessage', { count: 1 }),
                [{ text: t('common.ok') }],
            );
            return false;
        }

        const preview = await previewForAsset({
            uri,
            width: pasted.size.width,
            height: pasted.size.height,
            mimeType: image.mimeType,
            fileName: `pasted_${Date.now()}.png`,
            fileSize,
        } as ImagePicker.ImagePickerAsset);
        if (!preview) return false;

        const room = MAX_IMAGES_PER_MESSAGE - selectedImagesRef.current.length;
        if (room > 0) {
            // Keep the live list ahead of the render, as picking does; a copy
            // that lands early must not look like a removal.
            selectedImagesRef.current = [...selectedImagesRef.current, preview];
            selectedCountRef.current = selectedImagesRef.current.length;
            persistPreviews([preview]);
        }
        setSelectedImages(prev => (
            prev.length >= MAX_IMAGES_PER_MESSAGE ? prev : [...prev, preview]
        ));
        return true;
    }, [persistPreviews]);

    /**
     * What the add button does: asks, every time, whether to paste or to pick.
     *
     * It always asks rather than only when the clipboard holds a picture, so
     * that Paste is somewhere you can see and reach for. A choice that only
     * appeared under a condition read as missing when the condition was not
     * met — and there is no telling from the button whether it was.
     *
     * The web composer already takes a paste and a drop on its own, and there
     * is no cache to paste into there, so on web this stays the button it was.
     * A true native long-press image Paste action is not exposed by React
     * Native and would require a custom native text-input module.
     */
    const attachImages = useCallback(async () => {
        if (Platform.OS === 'web') {
            await pickImages();
            return;
        }
        Modal.alert(t('imageUpload.attachTitle'), undefined, [
            { text: t('imageUpload.pasteFromClipboard'), onPress: () => { void pasteImages(); } },
            { text: t('imageUpload.chooseFromLibrary'), onPress: () => { void pickImages(); } },
            ...(onPickDocumentsRef.current
                ? [{ text: t('imageUpload.chooseFile'), onPress: () => { onPickDocumentsRef.current?.(); } }]
                : []),
            ...(credentialPicker.current
                ? [{ text: '引用凭据', onPress: () => credentialPicker.current?.() }] : []),
            ...(onPickExistingFilesRef.current
                ? [{ text: '选择本 Dot 已有文件', onPress: () => { onPickExistingFilesRef.current?.(); } }]
                : []),
            { text: t('common.cancel'), style: 'cancel' },
        ]);
    }, [pasteImages, pickImages]);

    const removeImage = useCallback((id: string) => {
        // Drop from the live list first: a copy still being written must not
        // put the image back after this removal.
        selectedImagesRef.current = selectedImagesRef.current.filter(img => img.id !== id);
        selectedCountRef.current = selectedImagesRef.current.length;
        setSelectedImages(prev => prev.filter(img => img.id !== id));
        const key = persistKeyRef.current;
        if (key) {
            void forgetComposerAttachment(key, id)
                .catch((error) => console.warn('Failed to forget composer attachment', error));
        }
    }, []);

    const clearImages = useCallback(() => {
        selectedImagesRef.current = [];
        selectedCountRef.current = 0;
        setSelectedImages([]);
        const key = persistKeyRef.current;
        if (key) {
            void forgetComposerAttachments(key)
                .catch((error) => console.warn('Failed to clear composer attachments', error));
        }
    }, []);

    const addImages = useCallback((images: AttachmentPreview[]) => {
        const remaining = MAX_IMAGES_PER_MESSAGE - selectedCountRef.current;
        if (remaining <= 0) return;
        const accepted = images.slice(0, remaining);
        // Keep the live list ahead of the render: a copy that lands before
        // React commits must still see these images as wanted.
        selectedImagesRef.current = [...selectedImagesRef.current, ...accepted];
        selectedCountRef.current = selectedImagesRef.current.length;
        persistPreviews(accepted);
        setSelectedImages(prev => {
            const room = MAX_IMAGES_PER_MESSAGE - prev.length;
            if (room <= 0) return prev;
            return [...prev, ...images.slice(0, room)];
        });
    }, [persistPreviews]);

    return { selectedImages, pickImages, pasteImages, attachImages, removeImage, clearImages, addImages };
}

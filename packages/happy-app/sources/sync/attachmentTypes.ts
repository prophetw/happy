/**
 * Shared types for image and file attachment upload pipeline.
 * Defined here (not in hooks/) to avoid circular dependencies:
 * hooks/ imports from sync/, so sync/ cannot import from hooks/.
 */

export type AttachmentUploadStatus = 'pending' | 'uploading' | 'uploaded' | 'failed';

export type AttachmentPreview = {
    /** Stable unique identifier for use as React key and for removal. */
    id: string;
    uri: string;
    width: number;
    height: number;
    mimeType: string;
    /** May be 0 if the system did not provide the file size. */
    size: number;
    name: string;
    thumbhash?: string;
    /** Distinguishes image thumbnails from general file attachments. */
    kind?: 'image' | 'file';
    /** Optional client-side upload state for progress & retry without re-uploading. */
    status?: AttachmentUploadStatus;
    /** Upload progress ratio in [0, 1]. */
    progress?: number;
    error?: string;
    /** Cached uploaded ref (or happy-file ref) so retries skip already-uploaded items. */
    uploadedRef?: string;
};

/** Result of a successful attachment upload — ready to build a file event. */
export type UploadedAttachment = {
    ref: string;
    name: string;
    size: number;
    mimeType?: string;
    width: number;
    height: number;
    thumbhash?: string;
};

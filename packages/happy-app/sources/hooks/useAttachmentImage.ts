/**
 * Loads, decrypts and exposes a chat attachment as a data URI for inline
 * rendering in chat bubbles. Decrypted blobs are kept in a module-level LRU
 * (max 50 entries) so scrolling back through the chat does not re-decrypt
 * every image. In-flight requests are de-duplicated per ref.
 */
import * as React from 'react';
import { Platform } from 'react-native';
import { getServerUrl } from '@/sync/serverConfig';
import { sync } from '@/sync/sync';
import { downloadEncryptedAttachment } from '@/sync/apiAttachments';
import {
    createAttachmentDiagnostic,
    formatAttachmentDiagnosticForLog,
    getAttachmentDiagnostic,
} from '@/sync/attachmentDiagnostics';
import { decryptBlob } from '@/encryption/blob';
import { encodeBase64 } from '@/encryption/base64';

const MAX_CACHE_ENTRIES = 50;
const cache = new Map<string, string>();
const inFlight = new Map<string, Promise<string | null>>();

// Bound both the number of parallel decryptions and the size of the
// decoded cache. A single original can occupy ~14 MB as a data URI.
const waiting: Array<() => void> = [];
let active = 0;
export async function limitAttachmentImageLoad<T>(load: () => Promise<T>) {
    if (active >= 3) await new Promise<void>(resume => waiting.push(resume));
    else active++;
    try { return await load(); }
    finally {
        const next = waiting.shift();
        if (next) next(); else active--;
    }
}

function rememberInCache(ref: string, dataUri: string) {
    if (cache.has(ref)) cache.delete(ref);
    cache.set(ref, dataUri);
    while (cache.size > MAX_CACHE_ENTRIES || Array.from(cache.values()).reduce((n, uri) => n + uri.length, 0) > 48 * 1024 * 1024) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
    }
}

function detectImageMime(bytes: Uint8Array): string {
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
        return 'image/png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
        return 'image/jpeg';
    }
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
        return 'image/gif';
    }
    if (
        bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
        return 'image/webp';
    }
    return 'image/png';
}

function warnAttachmentImageDiagnostic(reason: string, message?: string) {
    console.warn('[attachment-image] load failed:', formatAttachmentDiagnosticForLog(createAttachmentDiagnostic({
        leg: 'decrypt-render',
        reason,
        message,
    }), {
        platform: Platform.OS,
    }));
}

// Multiple visible images often share one old session. Coalesce its lookup
// and remember only authoritative deletions within this login.
const hydration = new WeakMap<object, Map<string, ReturnType<typeof sync.inspectSessionById>>>();
function hydrate(sessionId: string) {
    const account = sync.encryption;
    const sessions = hydration.get(account) ?? new Map<string, ReturnType<typeof sync.inspectSessionById>>();
    hydration.set(account, sessions);
    let lookup = sessions.get(sessionId);
    if (!lookup) {
        lookup = sync.inspectSessionById(sessionId).then(status => {
            if (status !== 'missing') sessions.delete(sessionId);
            return status;
        }, err => { sessions.delete(sessionId); throw err; });
        sessions.set(sessionId, lookup);
    }
    return lookup;
}

async function loadAttachmentDataUri(sessionId: string, ref: string): Promise<string | null> {
    const credentials = sync.getCredentials();
    if (!credentials) {
        warnAttachmentImageDiagnostic('no-credentials');
        return null;
    }
    if (!sync.encryption.getSessionBlobKey(sessionId)) {
        const result = await hydrate(sessionId);
        if (result !== 'ready') throw Error(result);
        if (sync.getCredentials()?.token !== credentials.token) return null;
    }
    const blobKey = sync.encryption.getSessionBlobKey(sessionId);
    if (!blobKey) {
        warnAttachmentImageDiagnostic('missing-blob-key');
        return null;
    }
    if (blobKey.length !== 32) {
        warnAttachmentImageDiagnostic('invalid-blob-key-length', String(blobKey.length));
        return null;
    }
    let encrypted: Uint8Array;
    try {
        encrypted = await downloadEncryptedAttachment(credentials, sessionId, ref);
    } catch (err) {
        const diagnostic = getAttachmentDiagnostic(err);
        if (diagnostic) {
            console.warn('[attachment-image] download failed:', formatAttachmentDiagnosticForLog(diagnostic, {
                platform: Platform.OS,
            }));
        } else {
            const message = err instanceof Error ? err.message : String(err);
            console.warn('[attachment-image] download failed:', formatAttachmentDiagnosticForLog(createAttachmentDiagnostic({
                leg: 'blob-download',
                message,
            }), {
                platform: Platform.OS,
            }));
        }
        return null;
    }
    const decrypted = decryptBlob(encrypted, blobKey);
    if (!decrypted) {
        warnAttachmentImageDiagnostic('decrypt-returned-null');
        return null;
    }
    const mime = detectImageMime(decrypted);
    return `data:${mime};base64,${encodeBase64(decrypted)}`;
}

export type AttachmentImageState = {
    uri: string | null;
    loading: boolean;
    error: string | null;
};

export function useAttachmentImage(sessionId: string, ref: string | undefined, attempt = 0): AttachmentImageState {
    const cacheKey = JSON.stringify([getServerUrl(), sync.encryption?.anonID, sessionId, ref]);
    const stateKey = attempt > 0 ? `${cacheKey}#${attempt}` : cacheKey;
    const [result, setResult] = React.useState<{ key: string; state: AttachmentImageState }>();
    React.useEffect(() => {
        if (!ref) return;
        const cached = cache.get(cacheKey);
        if (cached && sync.encryption?.getSessionBlobKey(sessionId)) {
            rememberInCache(cacheKey, cached);
            setResult({ key: stateKey, state: { uri: cached, loading: false, error: null } });
            return;
        }
        let cancelled = false;
        let promise = inFlight.get(cacheKey);
        if (!promise) {
            const account = sync.encryption;
            promise = limitAttachmentImageLoad(async () => account === sync.encryption ? loadAttachmentDataUri(sessionId, ref) : null)
                .finally(() => { inFlight.delete(cacheKey); });
            inFlight.set(cacheKey, promise);
        }
        promise.then(uri => {
            if (cancelled) return;
            if (uri) rememberInCache(cacheKey, uri);
            setResult({ key: stateKey, state: { uri, loading: false, error: uri ? null : 'decrypt_failed' } });
        }).catch(err => {
            if (!cancelled) setResult({ key: stateKey, state: { uri: null, loading: false, error: err instanceof Error ? err.message : 'unknown' } });
        });
        return () => { cancelled = true; };
    }, [cacheKey, stateKey, sessionId, ref]);
    return result?.key === stateKey ? result.state : { uri: null, loading: !!ref, error: null };
}

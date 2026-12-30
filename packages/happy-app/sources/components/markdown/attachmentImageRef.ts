export type MarkdownImageTarget =
    | { kind: 'attachment'; sessionId: string; ref: string; fileName: string }
    | { kind: 'invalid-attachment' }
    | { kind: 'external'; url: string };

const CANONICAL_ATTACHMENT_REF = /^(?:\.\/|\/)?(sessions\/([A-Za-z0-9._-]{1,128})\/attachments\/([A-Za-z0-9._-]{1,128}\.enc))$/;
const ENCRYPTED_ATTACHMENT_HINT = /(?:^|\/)(?:v1\/)?sessions\/[^?#]*\/attachments\/|\.enc(?:[?#]|$)/i;

function stripMarkdownDestination(raw: string): string {
    let target = raw.trim();
    if (target.startsWith('<')) {
        const closing = target.indexOf('>');
        if (closing > 1) {
            target = target.slice(1, closing).trim();
        }
    } else {
        const titled = target.match(/^(\S+)\s+(?:"[^"]*"|'[^']*')$/);
        if (titled) {
            target = titled[1];
        }
    }
    return target;
}

/**
 * Classify a Markdown image destination so encrypted Happy session attachments
 * always go through authenticated download + client-side decryption and never
 * fall back to a raw HTTP image request.
 */
export function classifyMarkdownImageUrl(rawUrl: string): MarkdownImageTarget {
    const url = stripMarkdownDestination(rawUrl);
    const match = CANONICAL_ATTACHMENT_REF.exec(url);
    if (match) {
        const [, ref, sessionId, fileName] = match;
        if (
            sessionId !== '.' && sessionId !== '..' && !sessionId.includes('..') &&
            fileName !== '.' && fileName !== '..' && !fileName.includes('..')
        ) {
            return { kind: 'attachment', sessionId, ref, fileName };
        }
        return { kind: 'invalid-attachment' };
    }
    if (ENCRYPTED_ATTACHMENT_HINT.test(url)) {
        return { kind: 'invalid-attachment' };
    }
    return { kind: 'external', url };
}

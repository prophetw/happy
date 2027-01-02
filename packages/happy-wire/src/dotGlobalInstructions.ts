import { z } from 'zod';
import {
    decodeBase64Bytes,
    isEncryptedDotKvBytes,
    openEncryptedDotKvValue,
    type DotKvReadOptions,
} from './dotKvEncryption';

export const DOT_GLOBAL_INSTRUCTIONS_KEY = 'dots:global-instructions';
export const DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH = 12000;
export const DOT_WORKER_INSTRUCTIONS_KEY = 'dots:worker-instructions';
export const DOT_WORKER_INSTRUCTIONS_MAX_LENGTH = 2000;

export const dotGlobalInstructionsText = z.string().max(DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH);
export const dotWorkerInstructionsText = z.string().max(DOT_WORKER_INSTRUCTIONS_MAX_LENGTH);

export type DotGlobalInstructions = { text: string; version: number };
export type DotWorkerInstructions = { text: string; version: number };

const kvRecordFor = <K extends string>(key: K) => z.object({
    key: z.literal(key),
    version: z.number().int().nonnegative(),
    value: z.string(),
});

function decodeInstructions(value: string, textSchema: z.ZodType<string>): string {
    const bytes = decodeBase64Bytes(value);
    if (isEncryptedDotKvBytes(bytes)) {
        throw new Error('dot_kv_decryption_failed');
    }
    return textSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
}

async function decodeInstructionsAsync(
    key: string,
    value: string,
    textSchema: z.ZodType<string>,
    options?: DotKvReadOptions,
): Promise<string> {
    if (!options?.crypto && options?.requireEncrypted !== true) {
        return decodeInstructions(value, textSchema);
    }
    const decoded = await openEncryptedDotKvValue({
        key,
        encoded: value,
        crypto: options?.crypto,
        requireEncrypted: options?.requireEncrypted,
    });
    return textSchema.parse(decoded);
}

async function readInstructions<K extends string>(
    key: K,
    textSchema: z.ZodType<string>,
    errorCode: string,
    serverUrl: string,
    token: string,
    signal: RequestInit['signal'],
    options?: DotKvReadOptions,
): Promise<{ text: string; version: number }> {
    const request = {
        headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache' },
        cache: 'no-store' as const,
        redirect: 'error' as const,
        signal,
    };
    const response = await fetch(`${serverUrl.replace(/\/$/, '')}/v1/kv/${encodeURIComponent(key)}`, request);
    if (response.status === 404) {
        let body: unknown;
        try {
            body = await response.json();
        } catch {
            throw Error(errorCode);
        }
        if (z.object({ error: z.literal('Key not found') }).safeParse(body).success) {
            return { text: '', version: -1 };
        }
        throw Error(errorCode);
    }
    if (!response.ok) throw Error(errorCode);
    const { value, version } = kvRecordFor(key).parse(await response.json());
    return { text: await decodeInstructionsAsync(key, value, textSchema, options), version };
}

export function decodeDotGlobalInstructions(value: string): string {
    return decodeInstructions(value, dotGlobalInstructionsText);
}

export function decodeDotWorkerInstructions(value: string): string {
    return decodeInstructions(value, dotWorkerInstructionsText);
}

export function decodeDotGlobalInstructionsEncrypted(value: string, options: DotKvReadOptions): Promise<string> {
    return decodeInstructionsAsync(DOT_GLOBAL_INSTRUCTIONS_KEY, value, dotGlobalInstructionsText, options);
}

export function decodeDotWorkerInstructionsEncrypted(value: string, options: DotKvReadOptions): Promise<string> {
    return decodeInstructionsAsync(DOT_WORKER_INSTRUCTIONS_KEY, value, dotWorkerInstructionsText, options);
}

export function readDotGlobalInstructions(
    serverUrl: string,
    token: string,
    signal: RequestInit['signal'],
    options?: DotKvReadOptions,
): Promise<DotGlobalInstructions> {
    return readInstructions(DOT_GLOBAL_INSTRUCTIONS_KEY, dotGlobalInstructionsText, 'dot_global_instructions_read_failed', serverUrl, token, signal, options);
}

export function readDotWorkerInstructions(
    serverUrl: string,
    token: string,
    signal: RequestInit['signal'],
    options?: DotKvReadOptions,
): Promise<DotWorkerInstructions> {
    return readInstructions(DOT_WORKER_INSTRUCTIONS_KEY, dotWorkerInstructionsText, 'dot_worker_instructions_read_failed', serverUrl, token, signal, options);
}

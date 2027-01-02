import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useMemo, useState } from 'react';
import { z } from 'zod';
import {
    decodeDotGlobalInstructionsEncrypted,
    decodeDotWorkerInstructionsEncrypted,
    DOT_GLOBAL_INSTRUCTIONS_KEY,
    DOT_WORKER_INSTRUCTIONS_KEY,
    dotGlobalInstructionsText,
    dotWorkerInstructionsText,
    readDotGlobalInstructions,
    readDotWorkerInstructions,
    sealEncryptedDotKvValue,
    type DotGlobalInstructions,
    type DotKvReadOptions,
    type DotWorkerInstructions,
} from '@slopus/happy-wire';
import {
    collectAuthorizedDotKvRecipientKeys,
    createAppDotKvOpenCrypto,
    createAppDotKvSealCrypto,
    getAppDotKvReadOptions,
    shouldRequireStrictDotKvEncryption,
} from './dotKvCrypto';
import { sync } from './sync';

type InstructionValue = { text: string; version: number };

function useInstructionKV(
    readFn: (server: string, token: string, signal: AbortSignal, options?: DotKvReadOptions) => Promise<InstructionValue>,
    server: string,
    token: string | undefined,
) {
    const scope = useMemo(() => ({ server, token }), [server, token]);
    const [result, setResult] = useState<{ scope: typeof scope; value: InstructionValue | null }>();
    const [attempt, setAttempt] = useState(0);
    useFocusEffect(useCallback(() => {
        if (!scope.token) return;
        const controller = new AbortController();
        let focused = true;
        const timer = setTimeout(() => controller.abort(), 8000);
        setResult(undefined);
        const readOptions = getAppDotKvReadOptions(sync.encryption);
        readFn(scope.server, scope.token, controller.signal, readOptions).then(
            value => { if (focused) setResult({ scope, value }); },
            () => { if (focused) setResult({ scope, value: null }); },
        ).finally(() => clearTimeout(timer));
        return () => { focused = false; controller.abort(); clearTimeout(timer); };
    }, [readFn, scope, attempt]));
    return {
        value: result?.scope === scope ? result.value : undefined,
        reload: () => setAttempt(value => value + 1),
        acceptSaved: (value: InstructionValue) => setResult({ scope, value }),
    };
}

export function useDotGlobalInstructions(server: string, token: string | undefined) {
    return useInstructionKV(readDotGlobalInstructions, server, token);
}

export function useDotWorkerInstructions(server: string, token: string | undefined) {
    return useInstructionKV(readDotWorkerInstructions, server, token);
}

const savedFor = <K extends string>(key: K) => z.object({
    success: z.literal(true),
    results: z.array(z.object({ key: z.literal(key), version: z.number().int().nonnegative() })).length(1),
});
const conflictFor = <K extends string>(key: K) => z.object({
    success: z.literal(false),
    errors: z.array(z.object({
        key: z.literal(key), error: z.literal('version-mismatch'),
        version: z.number().int().min(-1), value: z.string().nullable(),
    })).length(1),
});

async function saveInstructionKV<K extends string>(
    key: K,
    textSchema: z.ZodType<string>,
    decodeFn: (raw: string, options: DotKvReadOptions) => Promise<string>,
    errorCode: string,
    includeDotSessions: boolean,
    server: string,
    token: string,
    version: number,
    text: string,
): Promise<{ saved: boolean; current: InstructionValue }> {
    const encryption = sync.encryption;
    const open = createAppDotKvOpenCrypto(encryption);
    if (!encryption || !open) throw Error(errorCode);
    const parsedText = textSchema.parse(text);
    const value = await sealEncryptedDotKvValue({
        key,
        value: parsedText,
        ownerPublicKey: encryption.contentDataKey,
        recipientKeys: collectAuthorizedDotKvRecipientKeys(encryption, { includeDotSessions }),
        crypto: createAppDotKvSealCrypto(),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        // Keep the KV version when clearing so an old editor cannot recreate stale text.
        const response = await fetch(`${server}/v1/kv`, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mutations: [{ key, value, version }] }),
        });
        if (response.status === 409) {
            const [current] = conflictFor(key).parse(await response.json()).errors;
            const currentText = current.value === null
                ? ''
                : await decodeFn(current.value, { crypto: open, requireEncrypted: shouldRequireStrictDotKvEncryption() });
            return { saved: currentText === parsedText, current: { text: currentText, version: current.version } };
        }
        if (!response.ok) throw Error(errorCode);
        const [item] = savedFor(key).parse(await response.json()).results;
        return { saved: true, current: { text: parsedText, version: item.version } };
    } finally { clearTimeout(timer); }
}

export function saveDotGlobalInstructions(server: string, token: string, version: number, text: string): Promise<{ saved: boolean; current: DotGlobalInstructions }> {
    return saveInstructionKV(
        DOT_GLOBAL_INSTRUCTIONS_KEY,
        dotGlobalInstructionsText,
        decodeDotGlobalInstructionsEncrypted,
        'dot_global_instructions_save_failed',
        true,
        server,
        token,
        version,
        text,
    );
}

export function saveDotWorkerInstructions(server: string, token: string, version: number, text: string): Promise<{ saved: boolean; current: DotWorkerInstructions }> {
    const normalized = text.trim() ? text : '';
    return saveInstructionKV(
        DOT_WORKER_INSTRUCTIONS_KEY,
        dotWorkerInstructionsText,
        decodeDotWorkerInstructionsEncrypted,
        'dot_worker_instructions_save_failed',
        false,
        server,
        token,
        version,
        normalized,
    );
}

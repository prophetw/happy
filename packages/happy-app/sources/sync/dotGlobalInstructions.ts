import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useMemo, useState } from 'react';
import { z } from 'zod';
import { decodeDotGlobalInstructions, DOT_GLOBAL_INSTRUCTIONS_KEY, dotGlobalInstructionsText, readDotGlobalInstructions, type DotGlobalInstructions } from '@slopus/happy-wire';
import { encodeBase64 } from '@/encryption/base64';
import { encodeUTF8 } from '@/encryption/text';

export function useDotGlobalInstructions(server: string, token: string | undefined) {
    const scope = useMemo(() => ({ server, token }), [server, token]);
    const [result, setResult] = useState<{ scope: typeof scope; value: DotGlobalInstructions | null }>();
    const [attempt, setAttempt] = useState(0);
    useFocusEffect(useCallback(() => {
        if (!scope.token) return;
        const controller = new AbortController();
        let focused = true;
        const timer = setTimeout(() => controller.abort(), 8000);
        setResult(undefined);
        readDotGlobalInstructions(scope.server, scope.token, controller.signal).then(
            value => { if (focused) setResult({ scope, value }); },
            () => { if (focused) setResult({ scope, value: null }); },
        ).finally(() => clearTimeout(timer));
        return () => { focused = false; controller.abort(); clearTimeout(timer); };
    }, [scope, attempt]));
    return {
        value: result?.scope === scope ? result.value : undefined,
        reload: () => setAttempt(value => value + 1),
        acceptSaved: (value: DotGlobalInstructions) => setResult({ scope, value }),
    };
}

const saved = z.object({ success: z.literal(true), results: z.array(z.object({
    key: z.literal(DOT_GLOBAL_INSTRUCTIONS_KEY), version: z.number().int().nonnegative(),
})).length(1) });
const conflict = z.object({ success: z.literal(false), errors: z.array(z.object({
    key: z.literal(DOT_GLOBAL_INSTRUCTIONS_KEY), error: z.literal('version-mismatch'),
    version: z.number().int().min(-1), value: z.string().nullable(),
})).length(1) });

export async function saveDotGlobalInstructions(server: string, token: string, version: number, text: string) {
    const value = encodeBase64(encodeUTF8(JSON.stringify(dotGlobalInstructionsText.parse(text))));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        // Keep the KV version when clearing so an old editor cannot recreate stale text.
        const response = await fetch(`${server}/v1/kv`, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mutations: [{ key: DOT_GLOBAL_INSTRUCTIONS_KEY, value, version }] }),
        });
        if (response.status === 409) {
            const [current] = conflict.parse(await response.json()).errors;
            const currentText = current.value === null ? '' : decodeDotGlobalInstructions(current.value);
            return { saved: currentText === text, current: { text: currentText, version: current.version } };
        }
        if (!response.ok) throw Error('dot_global_instructions_save_failed');
        const [item] = saved.parse(await response.json()).results;
        return { saved: true, current: { text, version: item.version } };
    } finally { clearTimeout(timer); }
}

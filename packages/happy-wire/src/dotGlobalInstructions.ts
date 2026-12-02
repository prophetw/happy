import { z } from 'zod';

export const DOT_GLOBAL_INSTRUCTIONS_KEY = 'dots:global-instructions';
export const DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH = 2000;

export const dotGlobalInstructionsText = z.string().max(DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH);
const record = z.object({
    key: z.literal(DOT_GLOBAL_INSTRUCTIONS_KEY),
    version: z.number().int().nonnegative(),
    value: z.string(),
});

export type DotGlobalInstructions = { text: string; version: number };

export function decodeDotGlobalInstructions(value: string): string {
    const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
    return dotGlobalInstructionsText.parse(JSON.parse(new TextDecoder().decode(bytes)));
}

export async function readDotGlobalInstructions(serverUrl: string, token: string, signal: RequestInit['signal']): Promise<DotGlobalInstructions> {
    const request = {
        headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache' },
        cache: 'no-store' as const,
        redirect: 'error' as const,
        signal,
    };
    const response = await fetch(`${serverUrl.replace(/\/$/, '')}/v1/kv/${encodeURIComponent(DOT_GLOBAL_INSTRUCTIONS_KEY)}`, request);
    if (response.status === 404 && z.object({ error: z.literal('Key not found') }).safeParse(await response.json()).success)
        return { text: '', version: -1 };
    if (!response.ok) throw Error('dot_global_instructions_read_failed');
    const { value, version } = record.parse(await response.json());
    return { text: decodeDotGlobalInstructions(value), version };
}

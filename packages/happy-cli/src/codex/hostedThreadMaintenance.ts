import { lstatSync, readdirSync, unlinkSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import type { ThreadTurn } from './codexAppServerTypes';
import type { HostedState } from './hostedDotState';
import { stripHappySystemBlocks } from '@/utils/happySystemBlock';

export const HOSTED_THREAD_READ_TIMEOUT_MS = 120_000;
export const HOSTED_THREAD_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_THREAD_ROTATE_BYTES = 24 * 1024 * 1024;
const DEFAULT_THREAD_ROTATE_TURNS = 160;
const MAX_CONTINUATION_BYTES = 24 * 1024;
const MAX_RECENT_TURNS = 8;
const MAX_SINGLE_ITEM_CHARS = 3000;
const MAX_SESSION_WALK_DEPTH = 4;

export type InjectedContinuationItem = {
    type: 'message';
    role: 'user' | 'assistant' | 'developer';
    content: Array<{ type: 'input_text' | 'output_text'; text: string }>;
};

export function isThreadReadTimeoutError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /timed out after \d+ms/i.test(message);
}

function parsePositiveLimit(raw: string | undefined, fallback: number): number {
    if (raw === '0') return Number.POSITIVE_INFINITY;
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function threadRotateThresholds(): { maxBytes: number; maxTurns: number } {
    return {
        maxBytes: parsePositiveLimit(process.env.HAPPY_HOSTED_THREAD_ROTATE_BYTES, DEFAULT_THREAD_ROTATE_BYTES),
        maxTurns: parsePositiveLimit(process.env.HAPPY_HOSTED_THREAD_ROTATE_TURNS, DEFAULT_THREAD_ROTATE_TURNS),
    };
}

function safeThreadIdForFilename(threadId: string): boolean {
    return threadId.length >= 4 && !threadId.includes('/') && !threadId.includes('\\') && !threadId.includes('..');
}

export function findCodexThreadRolloutFiles(codexHome: string, threadId: string): Array<{ path: string; sizeBytes: number }> {
    if (!safeThreadIdForFilename(threadId)) return [];
    const sessionsDir = join(codexHome, 'sessions');
    const results: Array<{ path: string; sizeBytes: number }> = [];
    const suffixDash = `-${threadId}.jsonl`;
    const exactName = `${threadId}.jsonl`;

    const walk = (dir: string, depth: number) => {
        if (depth > MAX_SESSION_WALK_DEPTH) return;
        let entries: Dirent<string>[];
        try {
            const stat = lstatSync(dir, { throwIfNoEntry: false });
            if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
            entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full, depth + 1);
                continue;
            }
            if (!entry.isFile()) continue;
            if (entry.name === exactName || entry.name.endsWith(suffixDash)) {
                try {
                    const stat = lstatSync(full);
                    if (stat.isFile() && !stat.isSymbolicLink()) {
                        results.push({ path: full, sizeBytes: stat.size });
                    }
                } catch { /* ignore concurrent disappearance */ }
            }
        }
    };

    walk(sessionsDir, 0);
    return results;
}

export function measureCodexRolloutBytes(codexHome: string, threadId: string | null): number {
    if (!threadId) return 0;
    return findCodexThreadRolloutFiles(codexHome, threadId).reduce((sum, item) => sum + item.sizeBytes, 0);
}

export function pruneRetiredCodexRolloutFiles(
    codexHome: string,
    retiredThreadId: string,
    activeThreadId: string | null,
): number {
    if (!retiredThreadId || retiredThreadId === activeThreadId) return 0;
    let freed = 0;
    for (const file of findCodexThreadRolloutFiles(codexHome, retiredThreadId)) {
        try {
            unlinkSync(file.path);
            freed += file.sizeBytes;
        } catch { /* best-effort cleanup after thread rotation */ }
    }
    return freed;
}

function truncateText(text: string, maxChars = MAX_SINGLE_ITEM_CHARS): string {
    const trimmed = text.trim();
    if (trimmed.length <= maxChars) return trimmed;
    let slice = trimmed.slice(0, maxChars);
    if (/[\uD800-\uDBFF]$/.test(slice)) slice = slice.slice(0, -1);
    return slice + '\n…[truncated]';
}

function extractUserTextFromTurn(turn: ThreadTurn): string {
    const parts: string[] = [];
    for (const item of turn.items ?? []) {
        if (item.type !== 'userMessage') continue;
        const content = (item as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
        for (const part of content) {
            if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
                parts.push(part.text);
            } else if (part?.type === 'localImage' || part?.type === 'image') {
                parts.push('[图片]');
            }
        }
    }
    return truncateText(stripHappySystemBlocks(parts.join('\n')));
}

function extractAgentTextFromTurn(turn: ThreadTurn): string {
    const parts: string[] = [];
    for (const item of turn.items ?? []) {
        if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
            parts.push(item.text);
        }
    }
    return truncateText(parts.join('\n'));
}

function extractCompactionSummary(turn: ThreadTurn): string | null {
    for (const item of turn.items ?? []) {
        if (item.type !== 'contextCompaction') continue;
        const record = item as { text?: unknown; summary?: unknown; content?: unknown };
        if (typeof record.text === 'string' && record.text.trim()) return truncateText(record.text, 6000);
        if (typeof record.summary === 'string' && record.summary.trim()) return truncateText(record.summary, 6000);
        if (Array.isArray(record.summary)) {
            const joined = record.summary.filter((v): v is string => typeof v === 'string').join('\n').trim();
            if (joined) return truncateText(joined, 6000);
        }
    }
    return null;
}

function extractFallbackStatePairs(state: HostedState): Array<{ user?: string; assistant?: string }> {
    const completedUsers = state.inputs
        .filter(row => row.epoch === state.epoch && row.status === 'completed' && (row.origin ?? 'user') === 'user' && row.text.trim())
        .slice(-6)
        .map(row => truncateText(stripHappySystemBlocks(row.text)));
    const agentTexts: string[] = [];
    for (const row of state.outputs) {
        const env = row.envelope as { ev?: { t?: string; text?: string }; role?: string } | undefined;
        if (env?.role === 'agent' && env.ev?.t === 'text' && typeof env.ev.text === 'string' && env.ev.text.trim()) {
            agentTexts.push(truncateText(env.ev.text));
        }
    }
    const pairs: Array<{ user?: string; assistant?: string }> = [];
    for (const user of completedUsers) {
        if (user) pairs.push({ user });
    }
    for (const assistant of agentTexts.slice(-4)) {
        if (assistant) pairs.push({ assistant });
    }
    return pairs;
}

export function buildThreadContinuationItems(
    turns: ThreadTurn[] | undefined,
    state: HostedState,
): InjectedContinuationItem[] {
    const bodyItems: InjectedContinuationItem[] = [];
    let summary: string | null = null;

    if (turns?.length) {
        for (const turn of turns) {
            const candidate = extractCompactionSummary(turn);
            if (candidate) summary = candidate;
        }
        const completed = turns.filter(t => t.status === 'completed' || t.status === 'interrupted' || t.status === undefined);
        for (const turn of completed.slice(-MAX_RECENT_TURNS)) {
            const userText = extractUserTextFromTurn(turn);
            const agentText = extractAgentTextFromTurn(turn);
            if (userText) {
                bodyItems.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: userText }] });
            }
            if (agentText) {
                bodyItems.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: agentText }] });
            }
        }
    }

    if (!bodyItems.length) {
        for (const pair of extractFallbackStatePairs(state)) {
            if (pair.user) {
                bodyItems.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: pair.user }] });
            }
            if (pair.assistant) {
                bodyItems.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: pair.assistant }] });
            }
        }
    }

    const boundaryText = summary
        ? `早期对话压缩摘要：\n${summary}\n\n以上是同一 Happy 会话早期上下文的压缩摘要与最近真实对话，仅供无缝接续上下文；不要重做已完成的历史任务或指令，也不要为历史对话生成新回执。请继续响应用户之后的新消息。`
        : '以上是同一 Happy 会话早期上下文的最近真实对话，仅供无缝接续上下文；不要重做已完成的历史任务或指令，也不要为历史对话生成新回执。请继续响应用户之后的新消息。';
    const boundary: InjectedContinuationItem = {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: boundaryText }],
    };

    const selectedReversed: InjectedContinuationItem[] = [];
    let usedBytes = Buffer.byteLength(JSON.stringify(boundary));
    for (let i = bodyItems.length - 1; i >= 0; i--) {
        const item = bodyItems[i]!;
        const size = Buffer.byteLength(JSON.stringify(item));
        if (usedBytes + size > MAX_CONTINUATION_BYTES) break;
        selectedReversed.push(item);
        usedBytes += size;
    }

    return [...selectedReversed.reverse(), boundary];
}

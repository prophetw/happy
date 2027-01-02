import { describe, expect, it, vi } from 'vitest';
import {
    DOT_GLOBAL_INSTRUCTIONS_KEY,
    DOT_WORKER_INSTRUCTIONS_KEY,
    dotFileOwnerContextBytes,
    readAndVerifyHpaArchive,
    sealEncryptedDotKvValue,
    sha256Hex,
} from '@slopus/happy-wire';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { encryptBox } from '@/encryption/libsodium';
import { encryptBlob } from '@/encryption/blob';
import { encodeBase64 } from '@/encryption/base64';
import { Encryption } from '@/sync/encryption/encryption';
import { AES256Encryption } from '@/sync/encryption/encryptor';
import { createAppDotKvSealCrypto, sha256Bytes } from '@/sync/dotKvCrypto';
import { runPersonalDataExport } from './personalExport';
import { buildOfflineArchiveReaderHtml } from './offlineArchiveReader';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('react-native-mmkv', () => ({
    MMKV: class extends Map {
        getString(k: string) { return this.get(k); }
    },
}));
vi.mock('@/sync/serverConfig', () => ({
    getServerUrl: () => 'https://dot.example.com',
    isDotSetupWeb: () => false,
}));
vi.mock('@/sync/storage', () => ({
    storage: {
        getState: () => ({ sessions: {}, machines: {} }),
    },
}));
vi.mock('@/encryption/libsodium.lib', async () => {
    const mod = await import('libsodium-wrappers');
    await mod.default.ready;
    return { default: mod.default };
});
vi.mock('@/encryption/aes', async () => import('@/encryption/aes.web'));
vi.mock('expo-crypto', () => ({
    randomUUID: () => webcrypto.randomUUID(),
    getRandomBytes: (n: number) => {
        const b = new Uint8Array(n);
        webcrypto.getRandomValues(b);
        return b;
    },
    digest: async (_algo: string, data: Uint8Array) => {
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        return webcrypto.subtle.digest('SHA-256', copy);
    },
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
}));

function concatBytes(chunks: Uint8Array[]): Uint8Array {
    const total = chunks.reduce((s, c) => s + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

describe('V1.1 Desktop Web personal export & offline reader', () => {
    it('exports >1000 KV, >200 artifacts, multi-session chats, v2 0-machine attachments, large attachments, offline host omissions, and cross-account isolation without admin or server master key', async () => {
        const secretA = new Uint8Array(32).fill(11);
        const encA = await Encryption.create(secretA);
        const ownerPubA = 'a'.repeat(64);
        const sealCryptoA = createAppDotKvSealCrypto();

        // Encrypt global & worker instructions with HKE1 (owner-only slot!)
        const sealedGlobal = await sealEncryptedDotKvValue({
            key: DOT_GLOBAL_INSTRUCTIONS_KEY,
            value: '请始终使用中文回复并保持简洁',
            ownerPublicKey: encA.contentDataKey.slice(),
            recipientKeys: [],
            crypto: sealCryptoA,
        });
        const sealedWorker = await sealEncryptedDotKvValue({
            key: DOT_WORKER_INSTRUCTIONS_KEY,
            value: '所有命令必须带 timeout',
            ownerPublicKey: encA.contentDataKey.slice(),
            recipientKeys: [],
            crypto: sealCryptoA,
        });

        // Account A has 1050 KV items (breaks 1000-item wall) and 215 artifacts (breaks 200-item wall).
        const kvRowsA: Array<{ key: string; value: string; version: number }> = [
            { key: DOT_GLOBAL_INSTRUCTIONS_KEY, value: sealedGlobal, version: 3 },
            { key: DOT_WORKER_INSTRUCTIONS_KEY, value: sealedWorker, version: 5 },
        ];
        for (let i = 0; i < 1048; i++) {
            kvRowsA.push({ key: `k:${String(i).padStart(4, '0')}`, value: `v-${i}`, version: 1 });
        }
        kvRowsA.sort((a, b) => a.key.localeCompare(b.key));

        const artDek = new Uint8Array(32).fill(7);
        const artEnc = new AES256Encryption(artDek);
        const wrappedArtDek = encodeBase64(await encA.encryptEncryptionKey(artDek));
        const [encArtHeader] = await artEnc.encrypt([{ title: 'Artifact' }]);
        const [encArtBody] = await artEnc.encrypt([{ body: 'Secret body' }]);
        const artHeaderB64 = encodeBase64(encArtHeader!);
        const artBodyB64 = encodeBase64(encArtBody!);
        const artifactsA = Array.from({ length: 215 }, (_, i) => ({
            id: `art-${String(i).padStart(4, '0')}`,
            header: artHeaderB64,
            body: artBodyB64,
            dataEncryptionKey: wrappedArtDek,
            seq: i + 1,
            createdAt: 1700000000000 + i,
            updatedAt: 1700000000000 + i,
        }));

        // Account B data MUST NEVER leak into Account A export.
        const tokenA = 'user-a-token-no-admin';
        const workspaceIdOnline = '11111111-1111-4111-8111-111111111111';
        const workspaceIdOffline = '22222222-2222-4222-8222-222222222222';
        const dotId = '33333333-3333-4333-8333-333333333333';
        const planId = '44444444-4444-4444-8444-444444444444';

        // Prepare session keys & encrypted metadata/messages for workspace + dot sessions
        const wsDek = new Uint8Array(32).fill(21);
        const dotDek = new Uint8Array(32).fill(22);
        const wsOffDek = new Uint8Array(32).fill(23);
        await encA.initializeSessions(new Map([['sess-ws-on', wsDek], ['sess-dot', dotDek], ['sess-ws-off', wsOffDek]]));
        const wsMeta = await encA.getSessionEncryption('sess-ws-on')!.encryptMetadata({
            path: '/tmp', host: 'h',
            testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId: workspaceIdOnline },
        } as any);
        const wsOffMeta = await encA.getSessionEncryption('sess-ws-off')!.encryptMetadata({
            path: '/tmp', host: 'h2',
            testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId: workspaceIdOffline },
        } as any);
        const dotMeta = await encA.getSessionEncryption('sess-dot')!.encryptMetadata({
            path: '/tmp', host: 'h',
            testloopDots: { schemaVersion: 1, kind: 'dot', workspaceId: workspaceIdOnline, workspaceSessionId: 'sess-ws-on', dotId },
        } as any);
        const dotMsgEnc = await encA.getSessionEncryption('sess-dot')!.encryptRaw({
            role: 'user',
            content: { type: 'text', text: '这是随记的原始聊天内容，用于验证断源后离线原文跳转' },
        });
        // Real wire-format session envelopes: { role: 'session', content: { id, time, role, turn, ev } }
        const dotEventEnc = await encA.getSessionEncryption('sess-dot')!.encryptRaw({
            role: 'session',
            content: { id: 'env-srv-1', time: 1700000002000, role: 'agent', turn: 't-1', ev: { t: 'service', text: '任务已派发至 Worker' } },
        });
        const dotToolEnc = await encA.getSessionEncryption('sess-dot')!.encryptRaw({
            role: 'session',
            content: { id: 'env-tool-1', time: 1700000003000, role: 'agent', turn: 't-1', ev: { t: 'tool-call-start', call: 'c-1', name: 'read', title: 'Read marker', description: '', args: { path: 'install-marker.txt' } } },
        });
        const dotToolEndEnc = await encA.getSessionEncryption('sess-dot')!.encryptRaw({
            role: 'session',
            content: { id: 'env-tool-end-1', time: 1700000004000, role: 'agent', turn: 't-1', ev: { t: 'tool-call-end', call: 'c-1', result: 'DOT_PROJECT_FILE_136', isError: false } },
        });
        const dotAgentTextEnc = await encA.getSessionEncryption('sess-dot')!.encryptRaw({
            role: 'session',
            content: { id: 'env-txt-1', time: 1700000005000, role: 'agent', turn: 't-1', ev: { t: 'text', text: '读取结果：DOT_OK_FIRST' } },
        });
        const dotEmptyServiceEnc = await encA.getSessionEncryption('sess-dot')!.encryptRaw({
            role: 'session',
            content: { id: 'env-srv-empty', time: 1700000006000, role: 'agent', turn: 't-1', ev: { t: 'service', text: '' } },
        });

        // Build a v2 happy-file attachment with 0 machines (owner box ONLY!) and 1.5 MiB binary payload!
        const fileId = 'att-large-v2';
        const largeBytes = new Uint8Array(1536 * 1024 + 19);
        for (let i = 0; i < largeBytes.length; i++) largeBytes[i] = (i * 17 + 3) & 0xff;
        const largeSha = await sha256Hex(largeBytes);
        const nameBytes = new TextEncoder().encode('report.bin');
        const inner = new Uint8Array(2 + nameBytes.length + largeBytes.length);
        inner[0] = nameBytes.length >> 8;
        inner[1] = nameBytes.length & 255;
        inner.set(nameBytes, 2);
        inner.set(largeBytes, 2 + nameBytes.length);
        const fk = new Uint8Array(32).fill(99);
        const ctxHash = await sha256Bytes(dotFileOwnerContextBytes(workspaceIdOnline, dotId, 'sess-dot', fileId));
        const ownerPayload = new Uint8Array(64);
        ownerPayload.set(fk, 0);
        ownerPayload.set(ctxHash, 32);
        const ownerBox = encryptBox(ownerPayload, encA.contentDataKey.slice());
        const encryptedBody = encryptBlob(inner, fk);
        const v2Blob = new Uint8Array(2 + ownerBox.length + encryptedBody.length);
        v2Blob[0] = 2; // v2
        v2Blob[1] = 0; // ZERO machines! Owner must still decrypt independently!
        v2Blob.set(ownerBox, 2);
        v2Blob.set(encryptedBody, 2 + ownerBox.length);

        const sessionsList = [
            { id: 'sess-ws-on', metadata: wsMeta, metadataVersion: 1, dataEncryptionKey: encodeBase64(await encA.encryptEncryptionKey(wsDek)) },
            { id: 'sess-ws-off', metadata: wsOffMeta, metadataVersion: 1, dataEncryptionKey: encodeBase64(await encA.encryptEncryptionKey(wsOffDek)) },
            { id: 'sess-dot', metadata: dotMeta, metadataVersion: 1, dataEncryptionKey: encodeBase64(await encA.encryptEncryptionKey(dotDek)) },
        ];

        const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const authHeader = (init?.headers as Record<string, string>)?.Authorization;
            if (authHeader !== `Bearer ${tokenA}`) {
                return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
            }
            const url = new URL(String(input));
            if (url.pathname === '/v1/account/profile') {
                return Response.json({ id: 'acc-a', publicKey: ownerPubA, firstName: 'OwnerA' });
            }
            if (url.pathname === '/v1/account/settings') {
                return Response.json({ settings: await encA.encryptRaw({ theme: 'dark' }), settingsVersion: 1 });
            }
            if (url.pathname === '/v1/kv') {
                const cursor = url.searchParams.get('cursor');
                const limit = Number(url.searchParams.get('limit') || '500');
                const filtered = cursor ? kvRowsA.filter(r => r.key > cursor) : kvRowsA;
                const slice = filtered.slice(0, limit);
                const nextCursor = filtered.length > limit ? slice[slice.length - 1]!.key : null;
                return Response.json({ items: slice, nextCursor });
            }
            if (url.pathname === '/v2/artifacts') {
                const cursor = url.searchParams.get('cursor');
                const limit = Number(url.searchParams.get('limit') || '50');
                const filtered = cursor ? artifactsA.filter(a => a.id > cursor) : artifactsA;
                const slice = filtered.slice(0, limit);
                const nextCursor = filtered.length > limit ? slice[slice.length - 1]!.id : null;
                return Response.json({ items: slice, nextCursor });
            }
            if (url.pathname === '/v2/sessions') {
                return Response.json({ sessions: sessionsList, nextCursor: null, hasNext: false });
            }
            if (url.pathname === '/v3/sessions/sess-dot/messages') {
                const afterSeq = Number(url.searchParams.get('after_seq') || '0');
                if (afterSeq > 0) return Response.json({ messages: [], hasMore: false });
                return Response.json({
                    messages: [
                        { id: 'msg-orig-1', seq: 1, createdAt: 1700000001000, content: { t: 'encrypted', c: dotMsgEnc } },
                        { id: 'msg-srv-2', seq: 2, createdAt: 1700000002000, content: { t: 'encrypted', c: dotEventEnc } },
                        { id: 'msg-tool-3', seq: 3, createdAt: 1700000003000, content: { t: 'encrypted', c: dotToolEnc } },
                        { id: 'msg-tool-end-4', seq: 4, createdAt: 1700000004000, content: { t: 'encrypted', c: dotToolEndEnc } },
                        { id: 'msg-agent-5', seq: 5, createdAt: 1700000005000, content: { t: 'encrypted', c: dotAgentTextEnc } },
                        { id: 'msg-srv-empty-6', seq: 6, createdAt: 1700000006000, content: { t: 'encrypted', c: dotEmptyServiceEnc } },
                    ],
                    hasMore: false,
                });
            }
            if (url.pathname.endsWith('/messages')) {
                return Response.json({ messages: [], hasMore: false });
            }
            if (url.pathname === '/v1/sessions/sess-dot/attachments') {
                return Response.json({
                    items: [
                        { filename: `${fileId}.enc`, ref: `sessions/sess-dot/attachments/${fileId}.enc`, size: v2Blob.length },
                        { filename: 'missing-file.enc', ref: 'sessions/sess-dot/attachments/missing-file.enc', size: 128 },
                    ],
                    nextCursor: null,
                });
            }
            if (url.pathname.endsWith('/attachments')) {
                return Response.json({ items: [], nextCursor: null });
            }
            if (url.pathname === `/v1/sessions/sess-dot/attachments/${fileId}.enc`) {
                return new Response(v2Blob, { status: 200 });
            }
            if (url.pathname === '/v1/sessions/sess-dot/attachments/missing-file.enc') {
                return new Response('not found', { status: 404 });
            }
            return new Response('not found', { status: 404 });
        }) as unknown as typeof fetch;

        const outChunks: Uint8Array[] = [];
        const res = await runPersonalDataExport({
            serverUrl: 'https://dot.example.com',
            token: tokenA,
            encryption: encA,
            passphrase: 'my-export-passphrase-2027',
            iterations: 10_000,
            fetchFn: mockFetch,
            sink: async c => { outChunks.push(c.slice()); },
            workspaceRpc: async (wsSessionId, payload) => {
                if (wsSessionId === 'sess-ws-off') throw new Error('host_offline');
                const section = payload.section;
                if (section === 'overview') {
                    return {
                        ok: true,
                        data: {
                            workspace: { id: workspaceIdOnline, title: '主工作台', accountDigest: 'sha256:' + 'c'.repeat(64) },
                            excludedCredentials: { credentialNames: ['prod-api-key'], externalCredentialsToRotate: ['模型 API Key'] },
                            workspaceRisks: [{ directory: '/home/dev/repo', status: 'dirty_or_untracked', detail: '存在未提交改动' }],
                        },
                    };
                }
                if (section === 'dots') {
                    return { ok: true, data: { items: [{ id: dotId, name: '研发助手', status: 'active', instruction: '帮我写代码', createdAt: '2027-01-01T00:00:00.000Z' }], nextOffset: null } };
                }
                if (section === 'plans') {
                    return {
                        ok: true,
                        data: {
                            items: [{
                                scope: 'dot',
                                dotId,
                                item: {
                                    id: planId,
                                    title: '迁移随记',
                                    body: '正文内容',
                                    revision: 1,
                                    updatedAt: '2027-01-02T00:00:00.000Z',
                                    source: {
                                        kind: 'user',
                                        id: 'msg-orig-1',
                                        sessionId: 'sess-dot',
                                        at: '2027-01-02T00:00:00.000Z',
                                        excerpt: '这是随记的原始聊天内容',
                                        attachments: [{ ref: `happy-file:sess-dot/${fileId}`, name: 'report.bin' }],
                                    },
                                },
                            }],
                            nextOffset: null,
                        },
                    };
                }
                if (section === 'dot-memories') return { ok: true, data: { items: [], nextOffset: null } };
                if (section === 'user-memories') return { ok: true, data: { present: false, namespace: null, moves: [], items: [], nextOffset: null } };
                if (section === 'tasks') return { ok: true, data: { items: [{ id: 'task-1', dotId, title: '旧任务', status: 'running', readOnlyFrozen: true, frozenDisplayStatus: 'pending_manual_reconcile', instruction: 'do work', createdAt: '2027-01-02T00:00:00.000Z' }], nextOffset: null } };
                return { ok: false, error: 'unknown' };
            },
        });

        expect(res.manifest.counts.kv).toBe(1050);
        expect(res.manifest.counts.artifacts).toBe(215);
        expect(res.manifest.counts.sessions).toBe(3);
        expect(res.manifest.counts.messages).toBe(6);
        expect(res.manifest.counts.attachments).toBe(1);
        expect(res.manifest.counts.omissions).toBe(2); // offline workspace + missing attachment

        const archive = concatBytes(outChunks);
        const files = new Map<string, Uint8Array>();
        const verified = await readAndVerifyHpaArchive({
            source: archive,
            passphrase: 'my-export-passphrase-2027',
            onEntry: ({ path, bytes }) => { files.set(path, bytes); },
        });

        expect(verified.manifest.ownerPublicKey).toBe(ownerPubA);
        const prefs = JSON.parse(new TextDecoder().decode(files.get('knowledge/preferences.json')!));
        expect(prefs.globalInstructions).toBe('请始终使用中文回复并保持简洁');
        expect(prefs.workerInstructions).toBe('所有命令必须带 timeout');

        // Verify v2 0-machine 1.5 MiB attachment decrypted byte-for-byte with owner key ONLY!
        const index = JSON.parse(new TextDecoder().decode(files.get('archive-index.json')!));
        const attArchivePath = index.attachments[`happy-file:sess-dot/${fileId}`];
        expect(attArchivePath).toBe(`attachments/sess-dot/${fileId}-report.bin`);
        expect(await sha256Hex(files.get(attArchivePath)!)).toBe(largeSha);
        expect(index.messages['msg-orig-1'].sessionId).toBe('sess-dot');
        const exportedLines = new TextDecoder().decode(files.get('history/sessions/sess-dot.jsonl')!).trim().split('\n').map(l => JSON.parse(l));
        expect(exportedLines[0].text).toBe('这是随记的原始聊天内容，用于验证断源后离线原文跳转');
        expect(exportedLines[1].role).toBe('agent');
        expect(exportedLines[1].text).toBe('任务已派发至 Worker');
        expect(exportedLines[2].text).toBe('');
        expect(exportedLines[2].content.content.ev.t).toBe('tool-call-start');
        expect(exportedLines[4].text).toBe('读取结果：DOT_OK_FIRST');
        const readableChatMd = new TextDecoder().decode(files.get('readable/chats/sess-dot.md')!);
        expect(readableChatMd).toContain('读取结果：DOT_OK_FIRST');
        expect(readableChatMd).toContain('[工具结束 · 完成] c-1');
        expect(readableChatMd).not.toContain('"isError"');
        expect(readableChatMd).not.toContain('"ev":');

        // Verify omissions record offline host AND missing attachment
        const omissionsDoc = JSON.parse(new TextDecoder().decode(files.get('omissions.json')!));
        expect(omissionsDoc.omissions.map((o: any) => o.kind).sort()).toEqual(['attachment_missing', 'host_offline']);
        expect(omissionsDoc.workspaceRisks[0].status).toBe('dirty_or_untracked');
        expect(omissionsDoc.excludedCredentialNames).toEqual(['prod-api-key']);
    });

    it('generates a strictly zero-network XSS-safe offline archive reader HTML with valid inline JS and full session envelope parsing', () => {
        const html = buildOfflineArchiveReaderHtml();
        expect(html).toContain('Content-Security-Policy');
        expect(html).toContain("connect-src 'none'");
        expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
        expect(html).not.toMatch(/https?:\/\//);
        expect(html).toContain('function extractSessionEnvelope(c)');
        expect(html).toContain('function formatSessionEvent(ev)');
        expect(html).toContain('function formatChatMessage(msg)');
        expect(html).toContain('function extractChatAttachments(msg, sid, text, attIndex)');
        expect(html).toContain('card.replaceChildren(...summaryNodes)');
        expect(html).not.toContain('m.counts.omissions > 0 && el(');
        const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
        expect(scriptMatch).not.toBeNull();
        expect(() => new vm.Script(scriptMatch![1]!)).not.toThrow();
    });
});

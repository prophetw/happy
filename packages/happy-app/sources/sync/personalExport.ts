/**
 * V1.1 No-CLI Desktop Web Complete Personal Exporter.
 *
 * - Requires ONLY the user's authenticated client session (`credentials.token` + `Encryption`).
 * - NEVER requires server admin permissions or `HANDY_MASTER_SECRET`.
 * - Paginates ALL Relay endpoints (`/v1/kv?cursor=`, `/v2/artifacts?cursor=`,
 *   `/v2/sessions?cursor=`, `/v3/sessions/:id/messages`, `/v1/sessions/:id/attachments?cursor=`)
 *   and ALL online Dot workspaces (`testloop-dots-export`).
 * - Fetches & decrypts attachments sequentially (`concurrency = 1`) and streams directly
 *   into an `HPA1` authenticated encrypted TAR archive (constant memory via `showSaveFilePicker`
 *   in Chromium/Edge/WebView2, with automatic Blob download fallback).
 * - Produces static `archive-index.json`, `omissions.json`, human-readable Markdown,
 *   and verified `manifest.json`.
 */
import { randomUUID } from 'expo-crypto';
import {
    DOT_DISPATCH_DEFAULTS_KEY,
    DOT_DISPATCH_MODELS_KEY,
    DOT_GLOBAL_INSTRUCTIONS_KEY,
    DOT_WORKER_INSTRUCTIONS_KEY,
    dotFileOwnerContextBytes,
    HpaArchiveWriter,
    openEncryptedDotKvValue,
    sha256Hex,
    type PersonalArchiveManifest,
} from '@slopus/happy-wire';
import { decryptBlob } from '@/encryption/blob';
import { decodeBase64 } from '@/encryption/base64';
import { deriveKey } from '@/encryption/deriveKey';
import { AES256Encryption } from '@/sync/encryption/encryptor';
import type { Encryption } from '@/sync/encryption/encryption';
import { createAppDotKvOpenCrypto, sha256Bytes, shouldRequireStrictDotKvEncryption } from '@/sync/dotKvCrypto';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';
import { safeFileName } from '@/utils/dotFile';

export type PersonalExportProgress = {
    stage: 'profile' | 'kv' | 'artifacts' | 'sessions' | 'workspaces' | 'attachments' | 'finalizing' | 'done';
    detail: string;
    sessions: number;
    messages: number;
    attachments: number;
    omissions: number;
    encryptedBytes: number;
};

export type PersonalExportOmission = {
    kind: 'host_offline' | 'attachment_missing' | 'attachment_decrypt_failed' | 'kv_decrypt_failed' | 'session_decrypt_failed';
    ref: string;
    reason: string;
};

export type PersonalExportResult = {
    manifest: PersonalArchiveManifest;
    encryptedBytes: number;
    plainBytes: number;
    omissions: PersonalExportOmission[];
    workspaceRisks: Array<{ workspaceId: string; directory: string; status: string; detail: string }>;
    externalCredentialsToRotate: string[];
};

export type PersonalExportDeps = {
    serverUrl: string;
    token: string;
    encryption: Encryption;
    passphrase: string;
    sink: (chunk: Uint8Array) => Promise<void>;
    workspaceRpc?: (workspaceSessionId: string, payload: Record<string, unknown>) => Promise<unknown>;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    onProgress?: (progress: PersonalExportProgress) => void;
    iterations?: number;
};

async function fetchJson(
    fetchFn: typeof fetch,
    url: string,
    token: string,
    signal?: AbortSignal,
): Promise<any> {
    const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache' },
        cache: 'no-store',
        redirect: 'error',
        signal,
    });
    if (!res.ok) throw new Error(`export_http_${res.status}`);
    return res.json();
}

function tryDecryptDotFileBlob(params: {
    blob: Uint8Array;
    encryption: Encryption;
    workspaceId?: string;
    dotId?: string;
    sessionId: string;
    fileId: string;
}): Promise<{ name: string; bytes: Uint8Array } | null> {
    return (async () => {
        const { blob, encryption, workspaceId, dotId, sessionId, fileId } = params;
        const version = blob[0];
        const count = blob[1];
        const ownerSlotBytes = version === 2 ? 136 : 0;
        if ((version !== 1 && version !== 2) || (version === 1 && !count) || count > 32
            || blob.length < 2 + 72 * count + ownerSlotBytes + 43) {
            return null;
        }
        const payloadOffset = 2 + count * 72 + ownerSlotBytes;
        let plain: Uint8Array | null = null;

        if (version === 2 && workspaceId && dotId) {
            const opened = encryption.decryptOwnerBox(blob.slice(2 + count * 72, payloadOffset));
            if (opened && opened.length === 64) {
                const expected = await sha256Bytes(dotFileOwnerContextBytes(workspaceId, dotId, sessionId, fileId));
                let diff = 0;
                for (let i = 0; i < 32; i++) diff |= opened[32 + i]! ^ expected[i]!;
                if (diff === 0) {
                    plain = decryptBlob(blob.slice(payloadOffset), opened.slice(0, 32));
                }
            }
        }
        if (!plain && count > 0 && workspaceId && dotId) {
            for (const machineKey of encryption.getAllMachineDataKeys()) {
                const wrapKey = await deriveKey(machineKey, 'Happy Dot File', [workspaceId, dotId, sessionId, fileId]);
                for (let i = 0; i < count; i++) {
                    const fk = decryptBlob(blob.slice(2 + i * 72, 2 + (i + 1) * 72), wrapKey);
                    if (fk && fk.length === 32) {
                        plain = decryptBlob(blob.slice(payloadOffset), fk);
                        if (plain) break;
                    }
                }
                if (plain) break;
            }
        }
        if (!plain || plain.length < 3) return null;
        const nameLen = plain[0]! * 256 + plain[1]!;
        if (!nameLen || nameLen > 400 || nameLen + 2 > plain.length) return null;
        const name = new TextDecoder('utf-8', { fatal: true }).decode(plain.slice(2, 2 + nameLen));
        return { name: safeFileName(name), bytes: plain.slice(2 + nameLen) };
    })();
}

export async function runPersonalDataExport(deps: PersonalExportDeps): Promise<PersonalExportResult> {
    const fetchFn = deps.fetchFn ?? fetch;
    const base = deps.serverUrl.replace(/\/+$/, '');
    const { token, encryption, signal } = deps;
    const archiveId = randomUUID();
    const exportedAt = new Date().toISOString();

    const writer = await HpaArchiveWriter.create({
        passphrase: deps.passphrase,
        sink: deps.sink,
        iterations: deps.iterations,
    });

    const omissions: PersonalExportOmission[] = [];
    const workspaceRisks: Array<{ workspaceId: string; directory: string; status: string; detail: string }> = [];
    const credentialNames: string[] = [];
    const externalCredentialsToRotate = new Set<string>([
        '模型 API Key（OPENAI_API_KEY / 供应商密钥）',
        'Git 推送凭据 / SSH Key / PAT',
        'Control 机器授权与外部 REST / MCP 服务令牌',
    ]);

    const archiveIndex = {
        schemaVersion: 1,
        archiveId,
        workspaces: {} as Record<string, string>,
        dots: {} as Record<string, string>,
        sessions: {} as Record<string, string>,
        messages: {} as Record<string, { sessionId: string; path: string; seq: number }>,
        plans: {} as Record<string, string>,
        tasks: {} as Record<string, string>,
        attachments: {} as Record<string, string>,
    };

    const counts = {
        sessions: 0,
        messages: 0,
        kv: 0,
        artifacts: 0,
        workspaces: 0,
        dots: 0,
        plans: 0,
        dotMemories: 0,
        userMemories: 0,
        tasks: 0,
        attachments: 0,
        omissions: 0,
    };

    const emitProgress = (stage: PersonalExportProgress['stage'], detail: string) => {
        deps.onProgress?.({
            stage,
            detail,
            sessions: counts.sessions,
            messages: counts.messages,
            attachments: counts.attachments,
            omissions: omissions.length,
            encryptedBytes: writer.encryptedBytesWritten,
        });
    };

    // 1. Profile & account settings (verified owner identity — NO HANDY_MASTER_SECRET).
    emitProgress('profile', '读取账号身份与设置…');
    const profile = await fetchJson(fetchFn, `${base}/v1/account/profile`, token, signal);
    const ownerPublicKey = typeof profile.publicKey === 'string' ? profile.publicKey.toLowerCase() : undefined;
    const accountFingerprint = await sha256Hex(
        new TextEncoder().encode(ownerPublicKey ? `happy-account-v1:${ownerPublicKey}` : `happy-anon:${encryption.anonID}`),
    );

    let decryptedSettings: unknown = null;
    try {
        const settingsRes = await fetchJson(fetchFn, `${base}/v1/account/settings`, token, signal);
        if (typeof settingsRes?.settings === 'string') {
            decryptedSettings = await encryption.decryptRaw(settingsRes.settings);
        }
    } catch {}

    await writer.addFile('archive-info.json', JSON.stringify({
        schemaVersion: 1,
        archiveId,
        exportedAt,
        sourceServer: base,
        accountFingerprint,
        ...(ownerPublicKey ? { ownerPublicKey } : {}),
        profile: {
            id: profile.id,
            firstName: profile.firstName ?? null,
            lastName: profile.lastName ?? null,
            username: profile.username ?? null,
        },
    }, null, 2) + '\n');

    // 2. Paginate ALL KV entries (breaks 1000-item wall) & decrypt instructions/dispatch policies/drafts.
    emitProgress('kv', '分页导出账号偏好与加密指令…');
    const kvOpenCrypto = createAppDotKvOpenCrypto(encryption);
    const strictKv = shouldRequireStrictDotKvEncryption();
    const allKv: Array<{ key: string; version: number; value: unknown; encrypted: boolean }> = [];
    const preferences: Record<string, unknown> = {
        accountSettings: decryptedSettings,
        globalInstructions: '',
        workerInstructions: '',
        dispatchModels: null,
        dispatchDefaults: null,
        dispatchByMachine: {} as Record<string, unknown>,
    };
    let kvCursor: string | null = null;
    for (;;) {
        const qs = new URLSearchParams({ limit: '500', ...(kvCursor ? { cursor: kvCursor } : {}) });
        const page = await fetchJson(fetchFn, `${base}/v1/kv?${qs.toString()}`, token, signal);
        const items = Array.isArray(page?.items) ? page.items : [];
        for (const row of items) {
            counts.kv++;
            const isDotPolicyKey = row.key === DOT_GLOBAL_INSTRUCTIONS_KEY
                || row.key === DOT_WORKER_INSTRUCTIONS_KEY
                || row.key === DOT_DISPATCH_MODELS_KEY
                || row.key === DOT_DISPATCH_DEFAULTS_KEY
                || row.key.startsWith('dots:dispatch-machine:');
            if (isDotPolicyKey) {
                try {
                    const decoded = await openEncryptedDotKvValue({
                        key: row.key,
                        encoded: row.value,
                        crypto: kvOpenCrypto,
                        requireEncrypted: strictKv,
                    });
                    allKv.push({ key: row.key, version: row.version, value: decoded, encrypted: true });
                    if (row.key === DOT_GLOBAL_INSTRUCTIONS_KEY) preferences.globalInstructions = decoded;
                    else if (row.key === DOT_WORKER_INSTRUCTIONS_KEY) preferences.workerInstructions = decoded;
                    else if (row.key === DOT_DISPATCH_MODELS_KEY) preferences.dispatchModels = decoded;
                    else if (row.key === DOT_DISPATCH_DEFAULTS_KEY) preferences.dispatchDefaults = decoded;
                    else if (row.key.startsWith('dots:dispatch-machine:')) {
                        (preferences.dispatchByMachine as Record<string, unknown>)[row.key.slice('dots:dispatch-machine:'.length)] = decoded;
                    }
                } catch {
                    omissions.push({ kind: 'kv_decrypt_failed', ref: row.key, reason: '加密 KV 解密失败，未写入明文' });
                }
            } else if (row.key.startsWith('dot-draft-v1:')) {
                const decrypted = await encryption.decryptRaw(row.value).catch(() => null);
                allKv.push({ key: row.key, version: row.version, value: decrypted, encrypted: true });
            } else {
                allKv.push({ key: row.key, version: row.version, value: row.value, encrypted: false });
            }
        }
        kvCursor = typeof page?.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
        if (!kvCursor) break;
    }
    await writer.addFile('knowledge/preferences.json', JSON.stringify(preferences, null, 2) + '\n');
    await writer.addFile('history/kv.json', JSON.stringify(allKv, null, 2) + '\n');

    // 3. Paginate ALL Artifacts via GET /v2/artifacts (breaks 200-item wall).
    emitProgress('artifacts', '分页导出加密文档 (Artifacts)…');
    const decryptedArtifacts: unknown[] = [];
    let artCursor: string | null = null;
    for (;;) {
        const qs = new URLSearchParams({ limit: '50', includeBody: 'true', ...(artCursor ? { cursor: artCursor } : {}) });
        const page = await fetchJson(fetchFn, `${base}/v2/artifacts?${qs.toString()}`, token, signal);
        const items = Array.isArray(page?.items) ? page.items : [];
        for (const item of items) {
            counts.artifacts++;
            const dek = await encryption.decryptEncryptionKey(item.dataEncryptionKey);
            let header: unknown = null;
            let body: unknown = null;
            if (dek) {
                const enc = new AES256Encryption(dek);
                try {
                    const [h] = await enc.decrypt([decodeBase64(item.header, 'base64')]);
                    header = h ?? null;
                } catch {}
                if (typeof item.body === 'string') {
                    try {
                        const [b] = await enc.decrypt([decodeBase64(item.body, 'base64')]);
                        body = b ?? null;
                    } catch {}
                }
            }
            decryptedArtifacts.push({
                id: item.id,
                seq: item.seq,
                createdAt: item.createdAt,
                updatedAt: item.updatedAt,
                header,
                body,
            });
        }
        artCursor = typeof page?.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
        if (!artCursor) break;
    }
    await writer.addFile('history/artifacts.json', JSON.stringify(decryptedArtifacts, null, 2) + '\n');

    // 4. Paginate ALL Sessions & Messages (streaming per session into JSONL + Markdown).
    emitProgress('sessions', '分页导出全部会话与聊天历史…');
    const sessionMetaById = new Map<string, {
        metadata: any;
        dotMeta: ReturnType<typeof readTestloopDotsMetadata>;
        blobKey: Uint8Array | null;
    }>();
    const workspaceSessions: Array<{ sessionId: string; workspaceId: string }> = [];

    let sessCursor: string | null = null;
    for (;;) {
        const qs = new URLSearchParams({ limit: '100', ...(sessCursor ? { cursor: sessCursor } : {}) });
        const page = await fetchJson(fetchFn, `${base}/v2/sessions?${qs.toString()}`, token, signal);
        const sessions = Array.isArray(page?.sessions) ? page.sessions : [];
        for (const sess of sessions) {
            counts.sessions++;
            const dek = typeof sess.dataEncryptionKey === 'string'
                ? await encryption.decryptEncryptionKey(sess.dataEncryptionKey)
                : null;
            await encryption.initializeSessions(new Map([[sess.id, dek]]));
            const sessEnc = encryption.getSessionEncryption(sess.id);
            const blobKey = encryption.getSessionBlobKey(sess.id);
            let metadata: any = null;
            try {
                if (sessEnc && typeof sess.metadata === 'string') {
                    metadata = await sessEnc.decryptMetadata(sess.metadataVersion ?? 0, sess.metadata);
                }
            } catch {
                omissions.push({ kind: 'session_decrypt_failed', ref: sess.id, reason: '会话元数据解密失败' });
            }
            const dotMeta = readTestloopDotsMetadata(metadata);
            sessionMetaById.set(sess.id, { metadata, dotMeta, blobKey });
            if (dotMeta?.kind === 'workspace') {
                workspaceSessions.push({ sessionId: sess.id, workspaceId: dotMeta.workspaceId });
            }

            // Paginate all messages for this session via /v3/sessions/:id/messages.
            const jsonlLines: string[] = [];
            const mdLines: string[] = [`# 会话 ${sess.id}`, ''];
            let afterSeq = 0;
            for (;;) {
                const msgPage = await fetchJson(
                    fetchFn,
                    `${base}/v3/sessions/${encodeURIComponent(sess.id)}/messages?after_seq=${afterSeq}&limit=100`,
                    token,
                    signal,
                );
                const msgs = Array.isArray(msgPage?.messages) ? msgPage.messages : [];
                for (const m of msgs) {
                    counts.messages++;
                    afterSeq = Math.max(afterSeq, Number(m.seq ?? 0));
                    let decrypted: any = null;
                    try {
                        if (sessEnc && m.content?.t === 'encrypted' && typeof m.content.c === 'string') {
                            const dec = await sessEnc.decryptRaw(m.content.c);
                            decrypted = dec ?? null;
                        }
                    } catch {}
                    const sessionEnvelope = decrypted?.content?.ev && typeof decrypted.content.ev === 'object'
                        ? decrypted.content
                        : (decrypted?.content?.data?.ev && typeof decrypted.content.data.ev === 'object'
                            ? decrypted.content.data
                            : (decrypted?.data?.ev && typeof decrypted.data.ev === 'object'
                                ? decrypted.data
                                : (decrypted?.ev && typeof decrypted.ev === 'object' ? decrypted : null)));
                    const ev = sessionEnvelope?.ev ?? null;
                    const effectiveRole = sessionEnvelope?.role ?? decrypted?.role ?? null;
                    const text = typeof decrypted?.content?.text === 'string' && decrypted.content.text
                        ? decrypted.content.text
                        : typeof decrypted?.content?.data?.message === 'string' && decrypted.content.data.message
                            ? decrypted.content.data.message
                            : ev && typeof ev === 'object' && (ev.t === 'text' || ev.t === 'service') && typeof ev.text === 'string' && ev.text
                                ? ev.text
                                : typeof decrypted?.content?.data?.text === 'string' && decrypted.content.data.text
                                    ? decrypted.content.data.text
                                    : '';
                    const readableMd = text
                        || (ev && typeof ev === 'object'
                            ? (ev.t === 'service' ? '[系统]（无正文）'
                                : ev.t === 'tool-call-start' ? `[工具调用] ${ev.title || ev.name || ev.call || 'tool'}`
                                : ev.t === 'tool-call-end' ? `[工具结束${ev.isError ? ' · 失败' : ' · 完成'}] ${ev.call || ''}${typeof ev.result === 'string' && ev.result.trim() ? `\n${ev.result}` : ''}`
                                : ev.t === 'tool-call-update' ? `[工具更新] ${ev.name || ev.call || ''}`
                                : ev.t === 'file' ? `[附件] ${ev.name || ev.ref || ''}`
                                : ev.t === 'turn-start' ? '[事件] 轮次开始'
                                : ev.t === 'turn-end' ? `[事件] 轮次结束${ev.status ? `（${ev.status}）` : ''}`
                                : ev.t === 'start' ? `[事件] 子任务开始${ev.title ? `：${ev.title}` : ''}`
                                : ev.t === 'stop' ? '[事件] 子任务结束'
                                : `[事件] ${ev.t}`)
                            : '（无内容）');
                    const row = {
                        id: m.id,
                        seq: m.seq,
                        createdAt: m.createdAt ? new Date(m.createdAt).toISOString() : null,
                        role: effectiveRole,
                        text,
                        content: decrypted ?? null,
                    };
                    jsonlLines.push(JSON.stringify(row));
                    mdLines.push(`## [${row.seq}] ${row.role ?? 'unknown'} (${row.id})`, '', readableMd, '');
                    archiveIndex.messages[m.id] = { sessionId: sess.id, path: `history/sessions/${sess.id}.jsonl`, seq: m.seq };
                }
                if (!msgPage?.hasMore || !msgs.length) break;
            }
            const sessPath = `history/sessions/${sess.id}.jsonl`;
            await writer.addFile(sessPath, jsonlLines.join('\n') + (jsonlLines.length ? '\n' : ''));
            await writer.addFile(`readable/chats/${sess.id}.md`, mdLines.join('\n'));
            archiveIndex.sessions[sess.id] = sessPath;
        }
        sessCursor = typeof page?.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
        if (!sessCursor || !page?.hasNext) break;
    }

    // 5. Export Dot Host workspaces via encrypted `testloop-dots-export` RPC (with offline fallback omission!).
    emitProgress('workspaces', '通过加密 RPC 导出 Dot 工作台、随记、两层记忆与任务历史…');
    const allWorkspaces: unknown[] = [];
    const allDots: any[] = [];
    const allPlans: any[] = [];
    const allDotMemories: any[] = [];
    const userMemoryEntriesByKey = new Map<string, any>();
    let userMemoryMoves: any[] = [];
    let userMemoryNamespace: string | null = null;
    const allTasks: any[] = [];

    for (const ws of workspaceSessions) {
        counts.workspaces++;
        if (!deps.workspaceRpc) {
            omissions.push({ kind: 'host_offline', ref: ws.workspaceId, reason: '未连接宿主 RPC，跳过工作台导出' });
            continue;
        }
        try {
            const callSection = async (section: string, offset = 0) => {
                const res = await deps.workspaceRpc!(ws.sessionId, {
                    schemaVersion: 1,
                    workspaceId: ws.workspaceId,
                    requestId: randomUUID(),
                    section,
                    offset,
                    limit: 50,
                }) as any;
                if (!res?.ok) throw new Error(res?.error || 'export_rpc_failed');
                return res.data;
            };

            const overview = await callSection('overview');
            allWorkspaces.push(overview.workspace);
            archiveIndex.workspaces[ws.workspaceId] = 'knowledge/workspaces.json';
            for (const r of overview.workspaceRisks ?? []) {
                workspaceRisks.push({ workspaceId: ws.workspaceId, ...r });
            }
            for (const name of overview.excludedCredentials?.credentialNames ?? []) {
                credentialNames.push(name);
            }
            for (const rot of overview.excludedCredentials?.externalCredentialsToRotate ?? []) {
                externalCredentialsToRotate.add(rot);
            }

            const pullPages = async (section: string, onPage: (data: any) => void) => {
                let offset = 0;
                for (;;) {
                    const data = await callSection(section, offset);
                    onPage(data);
                    if (data.nextOffset === null || data.nextOffset === undefined) break;
                    offset = data.nextOffset;
                }
            };

            await pullPages('dots', data => {
                for (const dot of data.items ?? []) {
                    allDots.push({ workspaceId: ws.workspaceId, ...dot });
                    counts.dots++;
                    archiveIndex.dots[dot.id] = `readable/dots/${dot.id}.md`;
                }
            });
            await pullPages('plans', data => {
                for (const p of data.items ?? []) {
                    allPlans.push({ workspaceId: ws.workspaceId, ...p });
                    counts.plans++;
                    const planId = p.item?.id;
                    if (planId) archiveIndex.plans[planId] = `readable/plans/${p.scope}-${planId}.md`;
                }
            });
            await pullPages('dot-memories', data => {
                for (const m of data.items ?? []) {
                    allDotMemories.push({ workspaceId: ws.workspaceId, ...m });
                    counts.dotMemories++;
                }
            });
            await pullPages('user-memories', data => {
                if (data.namespace) userMemoryNamespace = data.namespace;
                if (Array.isArray(data.moves) && data.moves.length) userMemoryMoves = data.moves;
                for (const entry of data.items ?? []) {
                    if (entry?.keyDigest && !userMemoryEntriesByKey.has(entry.keyDigest)) {
                        userMemoryEntriesByKey.set(entry.keyDigest, entry);
                    }
                }
            });
            await pullPages('tasks', data => {
                for (const t of data.items ?? []) {
                    allTasks.push({ workspaceId: ws.workspaceId, ...t });
                    counts.tasks++;
                    archiveIndex.tasks[t.id] = 'history/tasks.json';
                }
            });
        } catch (error) {
            omissions.push({
                kind: 'host_offline',
                ref: ws.workspaceId,
                reason: `宿主离线或导出 RPC 失败（${error instanceof Error ? error.message : 'offline'}），未能包含该工作台的随记、记忆与工作项`,
            });
        }
    }

    const userMemoryEntries = [...userMemoryEntriesByKey.values()];
    counts.userMemories = userMemoryEntries.length;

    await writer.addFile('knowledge/workspaces.json', JSON.stringify(allWorkspaces, null, 2) + '\n');
    await writer.addFile('knowledge/dots.json', JSON.stringify(allDots, null, 2) + '\n');
    await writer.addFile('knowledge/plans.json', JSON.stringify(allPlans, null, 2) + '\n');
    await writer.addFile('knowledge/memories-dot.json', JSON.stringify(allDotMemories, null, 2) + '\n');
    await writer.addFile('knowledge/memories-user.json', JSON.stringify({
        namespace: userMemoryNamespace,
        entries: userMemoryEntries,
        moves: userMemoryMoves,
    }, null, 2) + '\n');
    await writer.addFile('history/tasks.json', JSON.stringify(allTasks, null, 2) + '\n');

    // Human-readable Markdown copies for direct offline browsing even without reader HTML.
    for (const dot of allDots) {
        await writer.addFile(
            `readable/dots/${dot.id}.md`,
            `# ${dot.name}\n\n- Dot UUID: ${dot.id}\n- Status: ${dot.status}\n\n## 职责\n\n${dot.instruction || ''}\n`,
        );
    }
    for (const p of allPlans) {
        const item = p.item;
        if (!item?.id) continue;
        const srcText = item.source?.excerpt ? `\n\n> 独立原文摘录 (${item.source.sessionId}/${item.source.id}): ${item.source.excerpt}\n` : '';
        await writer.addFile(
            `readable/plans/${p.scope}-${item.id}.md`,
            `# ${item.title || '无标题随记'}\n\n- UUID: ${item.id}\n- Scope: ${p.scope}\n- Updated: ${item.updatedAt}\n${srcText}\n${item.body || ''}\n`,
        );
    }

    // 6. Sequentially enumerate, fetch, decrypt & stream ALL session attachments (concurrency = 1 -> constant memory!).
    emitProgress('attachments', '逐个流式解密并写入附件原件…');
    for (const [sid, info] of sessionMetaById.entries()) {
        let attCursor: string | null = null;
        for (;;) {
            let page: any;
            try {
                const qs = new URLSearchParams({ limit: '200', ...(attCursor ? { cursor: attCursor } : {}) });
                page = await fetchJson(fetchFn, `${base}/v1/sessions/${encodeURIComponent(sid)}/attachments?${qs.toString()}`, token, signal);
            } catch {
                break;
            }
            const items = Array.isArray(page?.items) ? page.items : [];
            for (const att of items) {
                const fileId = String(att.filename || '').replace(/\.enc$/i, '');
                const ref = String(att.ref || `sessions/${sid}/attachments/${att.filename}`);
                const happyFileRef = `happy-file:${sid}/${fileId}`;
                try {
                    const dlRes = await fetchFn(`${base}/v1/${ref}`, {
                        headers: { Authorization: `Bearer ${token}` },
                        redirect: 'follow',
                        signal,
                    });
                    if (!dlRes.ok) {
                        omissions.push({ kind: 'attachment_missing', ref, reason: `HTTP ${dlRes.status}` });
                        continue;
                    }
                    const blob = new Uint8Array(await dlRes.arrayBuffer());
                    let outName = `${fileId}.bin`;
                    let outBytes: Uint8Array | null = null;

                    if (info.dotMeta?.kind === 'dot') {
                        const dotDec = await tryDecryptDotFileBlob({
                            blob,
                            encryption,
                            workspaceId: info.dotMeta.workspaceId,
                            dotId: info.dotMeta.dotId,
                            sessionId: sid,
                            fileId,
                        });
                        if (dotDec) {
                            outName = `${fileId}-${dotDec.name}`;
                            outBytes = dotDec.bytes;
                        }
                    }
                    if (!outBytes && info.blobKey) {
                        const sessDec = decryptBlob(blob, info.blobKey);
                        if (sessDec) {
                            outBytes = sessDec;
                        }
                    }
                    if (!outBytes) {
                        omissions.push({ kind: 'attachment_decrypt_failed', ref, reason: '缺少对应解密密钥（可能是已删机器的旧格式 v1 附件）' });
                        continue;
                    }
                    const archivePath = `attachments/${sid}/${safeFileName(outName)}`;
                    await writer.addFile(archivePath, outBytes);
                    archiveIndex.attachments[ref] = archivePath;
                    archiveIndex.attachments[happyFileRef] = archivePath;
                    counts.attachments++;
                    emitProgress('attachments', `已导出附件 ${counts.attachments} 个…`);
                } catch (error) {
                    omissions.push({
                        kind: 'attachment_missing',
                        ref,
                        reason: error instanceof Error ? error.message : 'download_failed',
                    });
                }
            }
            attCursor = typeof page?.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
            if (!attCursor) break;
        }
    }

    counts.omissions = omissions.length;

    // 7. Write static archive-index.json, omissions.json, readable README, and final authenticated manifest.json!
    emitProgress('finalizing', '生成静态引用索引、遗漏清单并完成归档封签…');
    await writer.addFile('archive-index.json', JSON.stringify(archiveIndex, null, 2) + '\n');
    await writer.addFile('omissions.json', JSON.stringify({
        schemaVersion: 1,
        archiveId,
        omissions,
        workspaceRisks,
        excludedCredentialNames: credentialNames,
        externalCredentialsToRotate: [...externalCredentialsToRotate],
    }, null, 2) + '\n');
    await writer.addFile('readable/README.md', [
        `# Happy 个人数据导出归档 (${archiveId})`,
        '',
        `- 导出时间：${exportedAt}`,
        `- 来源服务器：${base}`,
        `- 账号指纹：${accountFingerprint}`,
        `- Dots：${counts.dots} · 随记：${counts.plans} · Dot 记忆：${counts.dotMemories} · 用户级记忆：${counts.userMemories}`,
        `- 会话：${counts.sessions} · 消息：${counts.messages} · 附件：${counts.attachments} · 任务历史（只读）：${counts.tasks}`,
        `- 遗漏项：${counts.omissions}（详情见 omissions.json）`,
        '',
        '请使用随同下载的 happy-archive-reader.html 双击离线解锁阅读，或用 dot-admin import-personal 导入空白自建实例。',
    ].join('\n') + '\n');

    const finalized = await writer.finalize({
        archiveId,
        exportedAt,
        sourceServer: base,
        accountFingerprint,
        ...(ownerPublicKey ? { ownerPublicKey } : {}),
        counts,
    });

    emitProgress('done', '导出完成并已通过摘要封签。');
    return {
        manifest: finalized.manifest,
        encryptedBytes: finalized.encryptedBytes,
        plainBytes: finalized.plainBytes,
        omissions,
        workspaceRisks,
        externalCredentialsToRotate: [...externalCredentialsToRotate],
    };
}

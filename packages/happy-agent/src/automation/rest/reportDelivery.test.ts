import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutomationControl, methods, type Policy } from '../control';
import { Journal } from '../journal';
import { readTurnResult, sliceSafeUtf16 } from '../sessionRead';
import type { MessagePage, Transport } from '../relay';
import type { DecryptedMachine, DecryptedSession } from '../../api';
import type { OptionCatalogEntry } from './options';
import { appendTaskCloseoutInstruction, TASK_CLOSEOUT_INSTRUCTION_HEADER, preserveCheckoutInstruction } from './taskWorkspaces';
import { sessionReadQuerySchema } from './schema';
import { toolContracts } from './mcp';

const fixturePath = new URL('../../../examples/rest-fixture.ts', import.meta.url).pathname;
const dirs: string[] = [];
const rigs: any[] = [];
afterEach(async () => {
    await Promise.all(rigs.splice(0).map(r => r.close()));
    dirs.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }));
});

const agentRow = (seq: number, ev: Record<string, unknown>, turn = 't1', extra: Record<string, unknown> = {}): MessagePage['messages'][number] => ({
    id: `m${seq}`,
    seq,
    localId: null,
    content: { role: 'session', content: { role: 'agent', turn, ev, ...extra } },
});
const turnStart = (seq: number, turn = 't1') => agentRow(seq, { t: 'turn-start' }, turn);
const turnEnd = (seq: number, turn = 't1', status = 'completed') => agentRow(seq, { t: 'turn-end', status }, turn);
const toolStart = (seq: number, call: string, turn = 't1') => agentRow(seq, { t: 'tool-call-start', call }, turn);
const toolEnd = (seq: number, call: string, turn = 't1') => agentRow(seq, { t: 'tool-call-end', call }, turn);
const textRow = (seq: number, text: string, turn = 't1', extra: Record<string, unknown> = {}) => agentRow(seq, { t: 'text', text }, turn, extra);
const deltaRow = (seq: number, itemID: string, offset: number, text: string, turn = 't1', snapshot = false) =>
    agentRow(seq, { t: 'text', text, textOffset: offset, ...(snapshot ? { textSnapshot: true } : {}) }, turn, { codexItemId: itemID });

function setupControl(
    rows: MessagePage['messages'],
    flavor: 'codex' | 'claude' | 'agy' | 'codebuddy' = 'agy',
    active = true,
    resultWindow?: { seq: number; cursor: number; closeout?: boolean },
) {
    const dir = mkdtempSync(join(tmpdir(), 'happy-report-delivery-'));
    dirs.push(dir);
    const policy: Policy = {
        version: 1,
        serverUrl: 'https://relay.invalid',
        methods: [...methods],
        machines: [{ id: 'm1', directories: ['/fixture'] }],
        sessionIDs: ['s1'],
    };
    const session = {
        id: 's1',
        active,
        metadata: { machineId: 'm1', path: '/fixture', flavor },
        encryption: { key: new Uint8Array([9, 8, 7]), variant: 'dataKey' },
        agentState: {},
    } as unknown as DecryptedSession;
    const machine = { id: 'm1', active: true, encryption: session.encryption, metadata: {} } as DecryptedMachine;
    const transport = {
        machines: vi.fn(async () => [machine]),
        sessions: vi.fn(async () => ({ sessions: [session], nextCursor: null })),
        rpc: vi.fn(async () => ({ version: 1, process: active ? 'running' : 'stopped' })),
        messages: vi.fn(async (_s: DecryptedSession, cursor: number, limit: number): Promise<MessagePage> => {
            const tail = rows.filter(row => row.seq > cursor);
            return { messages: tail.slice(0, limit), hasMore: tail.length > limit };
        }),
        messagesBefore: vi.fn(async (_s: DecryptedSession, before: number, limit: number): Promise<MessagePage> => {
            const found = rows.filter(row => row.seq < before).reverse();
            return { messages: found.slice(0, limit), hasMore: found.length > limit };
        }),
        send: vi.fn(async () => ({ id: 'm', seq: 1 })),
    };
    return { control: new AutomationControl(transport as Transport, policy, new Journal(dir), undefined, resultWindow), transport };
}

function hasUnpairedSurrogate(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
            const next = text.charCodeAt(i + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
            i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
            return true;
        }
    }
    return false;
}

describe('unified closeout prompt injection', () => {
    it('appends unified closeout guidance idempotently, preserves user requirements and skip guard', () => {
        const userText = '请输出完整逐行审计表格（用户明确格式优先）';
        const once = appendTaskCloseoutInstruction(userText);
        expect(once).toContain(userText);
        expect(once).toContain(TASK_CLOSEOUT_INSTRUCTION_HEADER);
        expect(once).toContain('普通任务建议500字内');
        expect(once).toContain('复杂任务建议1500字内');
        expect(once).toContain('用户有明确格式或详细报告要求时优先遵从');
        expect(once).toContain('不得据此砍掉必要正文或省掉真实错误');
        expect(appendTaskCloseoutInstruction(once)).toBe(once);
        expect(appendTaskCloseoutInstruction(userText, { skip: true })).toBe(userText);
        expect(preserveCheckoutInstruction + '\n' + once).toContain(TASK_CLOSEOUT_INSTRUCTION_HEADER);
    });

    it('injects closeout prompt for all 4 executors (codex/claude/agy/codebuddy) without touching ordinary chat', async () => {
        const fourExecutorCatalog: OptionCatalogEntry[] = [
            { agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default'], efforts: ['low', 'medium', 'high'], defaultModel: 'gpt-6.1-sol', defaultPermissionMode: 'default', defaultEffort: 'high' },
            { agent: 'claude', models: ['default'], permissionModes: ['default'], efforts: ['low', 'medium', 'high'], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' },
            { agent: 'agy', models: ['default', 'Gemini 3.8 Flash (High)'], permissionModes: ['default'], efforts: [], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' },
            { agent: 'codebuddy', models: ['default'], permissionModes: ['default'], efforts: [], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' },
        ];
        const receivedBySession = new Map<string, string[]>();
        const { fixtureRig } = await import(fixturePath);
        const rig = await fixtureRig({
            workerIntervalMs: 10,
            catalog: () => fourExecutorCatalog,
            launchOptions: {
                version: 1,
                agents: [
                    { agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default'] },
                    { agent: 'claude', models: ['default'], permissionModes: ['default'] },
                    { agent: 'agy', models: ['default', 'Gemini 3.8 Flash (High)'], permissionModes: ['default'] },
                    { agent: 'codebuddy', models: ['default'], permissionModes: ['default'] },
                ],
            },
            executeText: (text: string, _dir: string) => {
                return `ack:${text.includes(TASK_CLOSEOUT_INSTRUCTION_HEADER) ? 'injected' : 'raw'}`;
            },
        });
        rigs.push(rig);
        const origSend = rig.transport.send;
        rig.transport.send = async (s: DecryptedSession, requestID: string, text: string, model?: string) => {
            const list = receivedBySession.get(s.id) ?? [];
            list.push(text);
            receivedBySession.set(s.id, list);
            return origSend(s, requestID, text, model);
        };
        const grant = await rig.connect({ sessionIDs: ['existing'] });
        await rig.startWorker();

        // Ordinary direct session chat (bypassing automation worker) is never mutated.
        rig.append('existing', { role: 'user', content: { type: 'text', text: '普通聊天：今天天气怎么样？' } }, 'human:1');
        const ordinaryPage = await rig.transport.messages({ id: 'existing' } as any, 0, 10);
        expect(JSON.stringify(ordinaryPage.messages)).not.toContain(TASK_CLOSEOUT_INSTRUCTION_HEADER);

        for (const agent of ['codex', 'claude', 'agy', 'codebuddy'] as const) {
            const created = await rig.client.request('POST', '/tasks', {
                requestID: `create-${agent}`,
                machineID: 'machineA',
                projectID: 'projectA',
                options: { agent },
            }, grant);
            expect(created.ok, JSON.stringify(created)).toBe(true);
            const sid = created.data.sessionID;
            const sent = await rig.client.request('POST', `/sessions/${sid}/messages`, {
                requestID: `send-${agent}`,
                text: `执行器 ${agent} 任务`,
            }, grant);
            expect(sent.ok, JSON.stringify(sent)).toBe(true);
            await expect.poll(() => receivedBySession.get(sid)?.length ?? 0, { timeout: 6000 }).toBe(1);
            const delivered = receivedBySession.get(sid)![0]!;
            expect(delivered).toContain(`执行器 ${agent} 任务`);
            expect(delivered).toContain(TASK_CLOSEOUT_INSTRUCTION_HEADER);
            expect(delivered.split('【Worker 执行环境】')).toHaveLength(2);
            expect(delivered).toContain(JSON.stringify(rig.registration.name));
            expect(delivered).toContain(JSON.stringify(rig.project));
            expect(delivered).toContain('运行环境');
            expect(delivered).toContain('禁工具或仅凭已有信息时不查随记');
            // Only appended once even if caller already included the header.
            expect(delivered.split(TASK_CLOSEOUT_INSTRUCTION_HEADER).length).toBe(2);
        }
    }, 15_000);
});

describe('protocol-based final reply separation & bounded lossless paging', () => {
    it('strips long pre-tool progress and returns only the short post-tool final reply', async () => {
        const rows = [
            turnStart(1),
            textRow(2, '正在检查代码库…' + '进度日志'.repeat(2000)),
            toolStart(3, 'call-1'),
            toolEnd(4, 'call-1'),
            textRow(5, '正在运行测试…' + '更多日志'.repeat(1500)),
            toolStart(6, 'call-2'),
            toolEnd(7, 'call-2'),
            textRow(8, '结论：修复已完成，核心测试 12/12 通过。'),
            turnEnd(9, 't1', 'completed'),
        ];
        const { control } = setupControl(rows, 'agy');
        const res: any = await control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 't1', view: 'compact' });
        expect(res.ok).toBe(true);
        expect(res.data.truncated).toBe(false);
        expect(res.data.hasMoreChars).toBe(false);
        expect(res.data.lastToolSeq).toBe(7);
        const texts = res.data.messages.filter((m: any) => m.kind === 'text');
        expect(texts).toHaveLength(1);
        expect(texts[0].text).toBe('结论：修复已完成，核心测试 12/12 通过。');
        expect(texts[0].phase).toBe('final');
    });

    it('keeps multi-block final reply (Claude) and preserves real errors / pre-tool text on failed or partial turns', async () => {
        const claudeRows = [
            turnStart(1),
            textRow(2, '先查看文件'),
            toolStart(3, 'read-1'),
            toolEnd(4, 'read-1'),
            textRow(5, '结论段落一：已修复边界。'),
            textRow(6, '结论段落二：提交 abc1234。'),
            turnEnd(7, 't1', 'completed'),
        ];
        const claude = setupControl(claudeRows, 'claude');
        const okRes: any = await claude.control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 't1', view: 'compact' });
        expect(okRes.data.messages.filter((m: any) => m.kind === 'text').map((m: any) => m.text)).toEqual([
            '结论段落一：已修复边界。',
            '结论段落二：提交 abc1234。',
        ]);

        const failedRows = [
            turnStart(1, 't_fail'),
            textRow(2, '已完成步骤1，准备部署', 't_fail'),
            toolStart(3, 'deploy-1', 't_fail'),
            agentRow(4, { t: 'service', text: 'Error: deployment failed with exit code 1' }, 't_fail'),
            toolEnd(5, 'deploy-1', 't_fail'),
            turnEnd(6, 't_fail', 'failed'),
        ];
        const failed = setupControl(failedRows, 'agy');
        const failRes: any = await failed.control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 't_fail', view: 'compact' });
        expect(failRes.data.outcome).toBe('failed');
        const failTexts = failRes.data.messages.filter((m: any) => m.kind === 'text');
        expect(failTexts.map((m: any) => m.text)).toEqual([
            '已完成步骤1，准备部署',
            'Error: deployment failed with exit code 1',
        ]);
        expect(failTexts[1].serviceError).toBe(true);

        const noTerminal = setupControl([turnStart(1, 't_open'), textRow(2, 'still working', 't_open')], 'codex');
        const openRes: any = await noTerminal.control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 't_open', view: 'compact' });
        expect(openRes.data.ready).toBe(false);
        expect(openRes.data.outcome).toBe('unknown');
    });

    it('reproduces 4f0b4829 (CodeBuddy streaming 89-char progress + 13,057-char final) with zero tail loss', async () => {
        const rows: MessagePage['messages'] = [turnStart(1)];
        let seq = 2;
        const progress = '我先核实一下主干状态、已有改动以及服务基线，然后逐项执行验证并回报。'.padEnd(89, '。');
        rows.push(deltaRow(seq++, 'item_prog', 0, progress));
        rows.push(toolStart(seq++, 'call-1'), toolEnd(seq++, 'call-1'));
        const tailMarker = '【尾部验收标记-4f0b4829-END】';
        const finalReport = '中文结论头段\n' + '明细行0123456789\n'.repeat(940) + tailMarker;
        expect(finalReport.length).toBeGreaterThan(13000);
        // Split into 2-char streaming deltas (thousands of rows, mirroring 4f0b4829's 7,011 deltas)
        for (let offset = 0; offset < finalReport.length; offset += 2) {
            rows.push(deltaRow(seq++, 'item_final', offset, finalReport.slice(offset, offset + 2)));
        }
        rows.push(turnEnd(seq++, 't1', 'completed'));

        const { control } = setupControl(rows, 'codebuddy', true, { seq: 0, cursor: rows.at(-1)!.seq });
        const res: any = await control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 't1', view: 'compact' });
        expect(res.ok).toBe(true);
        expect(res.data.truncated).toBe(false);
        expect(res.data.hasMoreChars).toBe(false);
        expect(res.data.totalChars).toBe(finalReport.length);
        const texts = res.data.messages.filter((m: any) => m.kind === 'text');
        expect(texts).toHaveLength(1);
        expect(texts[0].text).toBe(finalReport);
        expect(texts[0].text.endsWith(tailMarker)).toBe(true);
        expect(texts[0].text).not.toContain(progress);
    });

    it('reproduces ce03be49/cb557925 (>16k single segment with Chinese, emoji surrogate boundary & cross-boundary secret) losslessly', async () => {
        const secret = 'sk-proj-' + 'AbCdEf1234567890'.repeat(2);
        // Place an emoji surrogate pair (length 2) right across index 15999/16000, and a secret across another 16k boundary.
        const head = '甲'.repeat(15999) + '📋' + '乙'.repeat(15980) + secret + '丙'.repeat(18000) + '【FINAL-TAIL-50K】';
        const rows = [
            turnStart(1),
            toolStart(2, 'call-1'),
            toolEnd(3, 'call-1'),
            textRow(4, head),
            turnEnd(5, 't1', 'completed'),
        ];
        const { control } = setupControl(rows, 'agy');
        const first: any = await control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 't1', view: 'compact' });
        expect(first.ok).toBe(true);
        expect(first.data.hasMoreChars).toBe(true);
        expect(first.data.charOffset).toBe(0);
        expect(first.data.nextCharOffset).toBe(15999); // stopped cleanly before 📋 surrogate pair!
        const firstText = first.data.messages.find((m: any) => m.kind === 'text').text;
        expect(firstText.length).toBe(15999);
        expect(hasUnpairedSurrogate(firstText)).toBe(false);

        const chunks = [firstText];
        let offset: number | undefined = first.data.nextCharOffset;
        let reads = 1;
        while (offset !== undefined && reads < 10) {
            const page: any = await control.handle({
                version: 1,
                method: 'sessions.result',
                sessionID: 's1',
                turnID: 't1',
                view: 'compact',
                char_offset: offset,
                max_chars: 16_000,
            });
            expect(page.ok).toBe(true);
            const txt = page.data.messages.find((m: any) => m.kind === 'text').text;
            expect(txt.length).toBeLessThanOrEqual(16_000);
            expect(hasUnpairedSurrogate(txt)).toBe(false);
            chunks.push(txt);
            offset = page.data.hasMoreChars ? page.data.nextCharOffset : undefined;
            reads++;
        }
        const reassembled = chunks.join('');
        expect(reads).toBe(4);
        expect(reassembled.length).toBe(first.data.totalChars);
        expect(reassembled).not.toContain(secret);
        expect(reassembled).toContain('[REDACTED]');
        expect(reassembled).toContain('📋');
        expect(reassembled.endsWith('【FINAL-TAIL-50K】')).toBe(true);
        expect(hasUnpairedSurrogate(reassembled)).toBe(false);

        // Also test direct sliceSafeUtf16 boundary helper
        const s = sliceSafeUtf16('a📋b', 2, 2);
        expect(s.text).toBe('b');
    });

    it('preserves d101fe04d omitted-row stripping while reporting lastToolSeq and textMode on paginated result', async () => {
        const rows: MessagePage['messages'] = [turnStart(1), textRow(2, '进度1')];
        for (let seq = 3; seq <= 52; seq++) rows.push(toolStart(seq, `call-${seq}`));
        rows.push(textRow(53, '最终结果'), turnEnd(54, 't1', 'completed'));
        const { control } = setupControl(rows, 'agy');
        const paged: any = await control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 't1', cursor: 0, limit: 100 });
        expect(paged.ok).toBe(true);
        expect(paged.data.omittedCount).toBe(50);
        expect(paged.data.lastToolSeq).toBe(52);
        expect(JSON.stringify(paged.data)).not.toContain('"kind":"omitted"');
        const textMsgs = paged.data.messages.filter((m: any) => m.kind === 'text');
        expect(textMsgs.every((m: any) => m.textMode === 'whole')).toBe(true);
    });

    it('supports archived inactive session paging, isolates multi-turn history, validates schema and blocks cross-grant reads', async () => {
        const longA = '轮次A正文'.repeat(4000) + 'END_A';
        const shortB = '轮次B简短结论';
        const rows = [
            turnStart(1, 'turn_a'),
            toolStart(2, 'c1', 'turn_a'),
            toolEnd(3, 'c1', 'turn_a'),
            textRow(4, longA, 'turn_a'),
            turnEnd(5, 'turn_a', 'completed'),
            turnStart(6, 'turn_b'),
            textRow(7, '轮次B进度', 'turn_b'),
            toolStart(8, 'c2', 'turn_b'),
            toolEnd(9, 'c2', 'turn_b'),
            textRow(10, shortB, 'turn_b'),
            turnEnd(11, 'turn_b', 'completed'),
        ];
        // Archived / inactive session (active: false)
        const { control } = setupControl(rows, 'agy', false);
        const pageA2: any = await control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 'turn_a', view: 'compact', char_offset: 16000, max_chars: 16000 });
        expect(pageA2.ok).toBe(true);
        expect(pageA2.data.messages.find((m: any) => m.kind === 'text').text).toBe(longA.slice(16000));
        expect(pageA2.data.hasMoreChars).toBe(false);

        const resB: any = await control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 'turn_b', view: 'compact' });
        expect(resB.ok).toBe(true);
        expect(resB.data.messages.filter((m: any) => m.kind === 'text').map((m: any) => m.text)).toEqual([shortB]);
        expect(resB.data.lastToolSeq).toBe(9);

        // Unauthorized session denied even with char_offset
        const denied: any = await control.handle({ version: 1, method: 'sessions.result', sessionID: 'foreign_s2', turnID: 'turn_a', view: 'compact', char_offset: 0, max_chars: 1000 });
        expect(denied.ok).toBe(false);
        expect(denied.error.code).toBe('FORBIDDEN');

        // Schema rejects conflicting or out-of-range paging parameters
        expect(sessionReadQuerySchema.safeParse({ turnID: 'turn_a', view: 'compact', char_offset: 0, max_chars: 16000 }).success).toBe(true);
        expect(sessionReadQuerySchema.safeParse({ turnID: 'turn_a', view: 'compact', cursor: 0, char_offset: 0 }).success).toBe(false);
        expect(sessionReadQuerySchema.safeParse({ turnID: 'turn_a', char_offset: 0 }).success).toBe(false);
        expect(sessionReadQuerySchema.safeParse({ turnID: 'turn_a', view: 'compact', max_chars: 16001 }).success).toBe(false);
        expect(toolContracts.happy_result.schema.safeParse({ sessionID: 's1', turnID: 'turn_a', char_offset: 16000, max_chars: 8000 }).success).toBe(true);
        expect(toolContracts.happy_result.schema.safeParse({ sessionID: 's1', turnID: 'turn_a', after_seq: 1, char_offset: 0 }).success).toBe(false);

        // Direct readTurnResult verifies empty/whitespace-only edge case safely
        const direct = await readTurnResult(async () => ({ messages: [], hasMore: false }), 'missing', false);
        expect(direct.ready).toBe(false);
    });
});

it('preserves only explicit agent files from the bound result across Worker and Control projections', async () => {
    const { projectResponse } = await import('./projection');
    const id = 'deliver:' + 'a'.repeat(64);
    const ev = { t: 'file', mimeType: 'image/png', name: '结果.png', size: 42,
        ref: 'sessions/s1/attachments/12345678-1234-4567-8910-123456789abc.enc' };
    const file = (seq: number, turn = 't1', extra = {}) => ({
        ...agentRow(seq, ev, turn, { id, time: 100, ...extra }), localId: id,
    });
    const { control } = setupControl([turnStart(2), file(3, 't1', { role: 'user' }), file(4, 'other'),
        file(5, 't1', { subagent: 'other' }), agentRow(6, ev), file(7), textRow(8, 'done'), turnEnd(9)]);
    for (const opts of [{ view: 'compact' }, { cursor: 1 }]) {
        const reply = await control.handle({ version: 1, method: 'sessions.result', sessionID: 's1', turnID: 't1', ...opts });
        expect(projectResponse(projectResponse(reply))).toMatchObject({ data: { ready: true, outputImages: [
            { seq: 7, turnID: 't1', messageID: 'm7', name: ev.name, ref: ev.ref },
        ] } });
    }
});

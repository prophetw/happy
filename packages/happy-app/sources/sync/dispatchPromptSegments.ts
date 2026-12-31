import type { DispatchRound, DispatchSection } from './dotsWorkspaceRead';
import type { NoteEvidence } from './dispatchEvidence';
import type { TestloopDotWork } from './testloopDots';

export type PromptSegmentSource =
    | 'delegation'
    | 'preference'
    | 'criteria'
    | 'worker_instructions_header'
    | 'worker_instruction_account'
    | 'worker_instruction_dot'
    | 'note_reference'
    | 'worker_candidate'
    | 'worker_checkout_rule'
    | 'worker_delivery_rule'
    | 'worker_workspace_report'
    | 'worker_closeout_rule'
    | 'worker_environment'
    | 'worker_unclassified'
    | 'unclassified';

export type PromptSegmentStage = 'dot' | 'host' | 'worker' | 'unknown';

export type PromptSegment = {
    id: string;
    source: PromptSegmentSource;
    stage: PromptSegmentStage;
    label: string;
    detail?: string;
    version?: number;
    revision?: number;
    text: string;
    chars: number;
};

export type ObservablePromptResult = {
    basis: 'execution_combined' | 'execution_rewritten' | 'execution_only' | 'host_only' | 'host_partial' | 'empty';
    fullText: string;
    totalChars: number;
    loadedChars: number;
    hasMoreHost: boolean;
    workerAddedChars?: number;
    workerBlocks: PromptSegment[];
    segments: PromptSegment[];
};

const WORKER_HEADERS: Array<{ marker: string; source: PromptSegmentSource; label: string }> = [
    { marker: '\n\n【共享目录协作规则】', source: 'worker_checkout_rule', label: 'Worker 附加 · 共享目录协作规则' },
    { marker: '\n\n【本单交付】', source: 'worker_delivery_rule', label: 'Worker 附加 · 本单交付规则' },
    { marker: '\n\n【主干交付】', source: 'worker_delivery_rule', label: 'Worker 附加 · 主干交付规则' },
    { marker: '\n\n【原任务卡回报】', source: 'worker_workspace_report', label: 'Worker 附加 · 原任务卡回报要求' },
    { marker: '\n\n【Worker 执行环境】', source: 'worker_environment', label: 'Worker 附加 · 执行机与工作目录' },
    { marker: '\n\n【任务收尾回报】', source: 'worker_closeout_rule', label: 'Worker 附加 · 任务收尾回报要求' },
];

const WORKER_CANDIDATE_PREFIXES = [
    '\n\n只读验收候选为原执行目录 ',
    '\n\n本次测试的候选提交为 ',
    '\n\n请只读取绑定的提交 ',
];

const roundDelegationLabel = (kind: DispatchRound['kind']) =>
    kind === 'initial' ? 'Dot 实际交办' : kind === 'supplement' ? '本轮补充内容' : '本轮续办内容';

export function sectionDisplayMeta(section: DispatchSection, kind: DispatchRound['kind']): {
    stage: PromptSegmentStage;
    label: string;
    detail?: string;
} {
    switch (section.kind) {
        case 'delegation':
            return { stage: 'dot', label: roundDelegationLabel(kind) };
        case 'preference':
            return { stage: 'host', label: '宿主附加 · 项目工程偏好', detail: '已确认项目偏好' };
        case 'criteria':
            return {
                stage: 'host',
                label: section.revision !== undefined ? `宿主附加 · 宿主验收 v${section.revision}` : '宿主附加 · 宿主验收',
                detail: section.revision !== undefined ? `criteriaRevision v${section.revision}` : undefined,
            };
        case 'worker_instructions_header':
            return { stage: 'host', label: '宿主附加 · 接单指令说明头' };
        case 'worker_instruction_account':
            return {
                stage: 'host',
                label: section.version !== undefined ? `宿主附加 · 账号级接单指令 v${section.version}` : '宿主附加 · 账号级接单指令',
                detail: section.version !== undefined ? `source="account" · v${section.version}` : 'source="account"',
            };
        case 'worker_instruction_dot':
            return {
                stage: 'host',
                label: section.version !== undefined ? `宿主附加 · 本 Dot 接单指令 v${section.version}` : '宿主附加 · 本 Dot 接单指令',
                detail: section.version !== undefined ? `source="dot" · v${section.version}` : 'source="dot"',
            };
        case 'note_reference':
            return {
                stage: 'host',
                label: '宿主附加 · 随记参考提示',
                detail: section.extraNoteIds?.length ? `补充 ${section.extraNoteIds.length} 条原对话全局随记引用` : '按需通过 dot_plan_read 读取',
            };
        case 'unclassified':
            return { stage: 'unknown', label: '未拆分原文（无法可靠识别分段边界）' };
    }
}

export function segmentWorkerSuffix(suffix: string): PromptSegment[] {
    if (!suffix) return [];
    const hits: Array<{ index: number; source: PromptSegmentSource; label: string }> = [];
    for (const def of WORKER_HEADERS) {
        const idx = suffix.indexOf(def.marker);
        if (idx >= 0) hits.push({ index: idx, source: def.source, label: def.label });
    }
    hits.sort((a, b) => a.index - b.index);
    const out: PromptSegment[] = [];
    let cursor = 0;
    const firstHit = hits[0]?.index ?? suffix.length;
    if (firstHit > 0) {
        const lead = suffix.slice(0, firstHit);
        const isCandidate = WORKER_CANDIDATE_PREFIXES.some(prefix => lead.startsWith(prefix));
        out.push({
            id: isCandidate ? 'worker-candidate-0' : 'worker-unclassified-0',
            source: isCandidate ? 'worker_candidate' : 'worker_unclassified',
            stage: 'worker',
            label: isCandidate ? 'Worker 附加 · 验收候选绑定' : 'Worker 附加（未拆分原文）',
            text: lead,
            chars: lead.length,
        });
        cursor = firstHit;
    }
    for (let i = 0; i < hits.length; i++) {
        const hit = hits[i]!;
        if (hit.index < cursor) continue;
        const end = hits[i + 1]?.index ?? suffix.length;
        const slice = suffix.slice(hit.index, end);
        if (!slice) continue;
        out.push({
            id: `worker-${hit.source}-${hit.index}`,
            source: hit.source,
            stage: 'worker',
            label: hit.label,
            text: slice,
            chars: slice.length,
        });
        cursor = end;
    }
    return out;
}

function splitTailWorkerBlocksFromExecution(executionText: string, hostText?: string): { prefix: string; workerBlocks: PromptSegment[] } {
    // Only extract known Worker tail blocks that do NOT already appear in hostText.
    const hits: Array<{ index: number; source: PromptSegmentSource; label: string }> = [];
    for (const def of WORKER_HEADERS) {
        if (hostText && hostText.includes(def.marker)) continue;
        const idx = executionText.lastIndexOf(def.marker);
        if (idx >= 0) hits.push({ index: idx, source: def.source, label: def.label });
    }
    if (!hits.length) return { prefix: executionText, workerBlocks: [] };
    hits.sort((a, b) => a.index - b.index);
    const start = hits[0]!.index;
    return {
        prefix: executionText.slice(0, start),
        workerBlocks: segmentWorkerSuffix(executionText.slice(start)),
    };
}

function validContiguousSections(sections: DispatchSection[] | undefined, total: number): sections is DispatchSection[] {
    if (!sections || !sections.length) return false;
    let pos = 0;
    for (const s of sections) {
        if (s.start !== pos || s.end <= s.start || s.chars !== s.end - s.start) return false;
        pos = s.end;
    }
    return pos === total;
}

function sliceHostSections(round: DispatchRound, hostText: string): PromptSegment[] {
    if (!hostText) return [];
    if (!validContiguousSections(round.sections, round.total)) {
        return [{
            id: 'host-unclassified-0',
            source: 'unclassified',
            stage: 'unknown',
            label: '未拆分原文（缺少宿主分段依据）',
            text: hostText,
            chars: hostText.length,
        }];
    }
    const out: PromptSegment[] = [];
    for (let i = 0; i < round.sections.length; i++) {
        const s = round.sections[i]!;
        if (s.start >= hostText.length) break;
        const sliceEnd = Math.min(s.end, hostText.length);
        const text = hostText.slice(s.start, sliceEnd);
        if (!text) continue;
        const meta = sectionDisplayMeta(s, round.kind);
        out.push({
            id: `host-${s.kind}-${i}`,
            source: s.kind,
            stage: meta.stage,
            label: meta.label,
            detail: sliceEnd < s.end ? `${meta.detail ? meta.detail + ' · ' : ''}已加载 ${text.length}/${s.chars} 字符` : meta.detail,
            version: s.version,
            revision: s.revision,
            text,
            chars: text.length,
        });
    }
    return out;
}

export function buildObservablePromptSegments(params: {
    round: DispatchRound;
    hostText: string;
    executionText?: string;
    preferredSource?: 'execution' | 'host';
}): ObservablePromptResult {
    const { round, hostText, executionText, preferredSource = 'execution' } = params;
    const hostComplete = round.total === 0 ? true : hostText.length >= round.total;
    const hasMoreHost = round.total > hostText.length;

    if (preferredSource !== 'host' && executionText !== undefined) {
        if (hostComplete && hostText.length > 0 && executionText.startsWith(hostText)) {
            const suffix = executionText.slice(hostText.length);
            const workerBlocks = segmentWorkerSuffix(suffix);
            const hostSegments = sliceHostSections(round, hostText);
            return {
                basis: 'execution_combined',
                fullText: executionText,
                totalChars: executionText.length,
                loadedChars: executionText.length,
                hasMoreHost: false,
                workerAddedChars: suffix.length,
                workerBlocks,
                segments: [...hostSegments, ...workerBlocks],
            };
        }
        const { prefix, workerBlocks } = splitTailWorkerBlocksFromExecution(executionText, hostText || undefined);
        const segments: PromptSegment[] = [];
        if (prefix) {
            segments.push({
                id: 'exec-prefix-0',
                source: 'unclassified',
                stage: 'unknown',
                label: hostComplete
                    ? '执行会话消息前缀（与宿主正文存在改写，保留原文）'
                    : '执行会话观测原文（尚未加载完整宿主正文进行分段）',
                text: prefix,
                chars: prefix.length,
            });
        }
        segments.push(...workerBlocks);
        return {
            basis: hostComplete ? 'execution_rewritten' : 'execution_only',
            fullText: executionText,
            totalChars: executionText.length,
            loadedChars: executionText.length,
            hasMoreHost,
            workerAddedChars: workerBlocks.reduce((acc, item) => acc + item.chars, 0),
            workerBlocks,
            segments,
        };
    }

    if (hostText.length > 0) {
        return {
            basis: hostComplete ? 'host_only' : 'host_partial',
            fullText: hostText,
            totalChars: round.total,
            loadedChars: hostText.length,
            hasMoreHost,
            workerBlocks: [],
            segments: sliceHostSections(round, hostText),
        };
    }

    return {
        basis: 'empty',
        fullText: '',
        totalChars: round.total,
        loadedChars: 0,
        hasMoreHost,
        workerBlocks: [],
        segments: [],
    };
}

// Surface the actual wording (including negations and quotations). This is never
// used to decide permissions or to attribute authorship to a previous turn.
export function restrictionExcerpts(sources: [string, string | undefined][]) {
    const terms = /工具|shell|命令|只读|禁止|不得|不许|不要|只(?:能|看|回答)|仅(?:凭|依据|根据|用|限|回答)|不(?:改|修改|读取)|read.only|no tools/i;
    return sources.flatMap(([source, text]) => {
        if (!text) return [];
        const matches = text.replace(/\[\[随记:(?:global|dot):[\da-f-]+\]\]/gi, '〔随记引用〕').split(/[。！？\n]/).filter(line => terms.test(line)).slice(0, 3);
        if (!matches.length) return [];
        return [{ source, excerpt: matches.map(line => {
            const start = Math.max(0, line.search(terms) - 60);
            return (start ? '…' : '') + line.slice(start, start + 160).trim() + (line.length > start + 160 ? '…' : '');
        }).join('。') }];
    });
}

export type NoteAuditStatus = 'ok' | 'partial_failed' | 'failed' | 'unconfirmed';

export type NoteAuditItem = {
    id: string;
    status: NoteAuditStatus;
    summary: string;
    evidenceLines: string[];
};

// Strictly distinguish read success, failure, and insufficient evidence.
// Never treat missing tool-call records as "not read" or "failed".
export function evaluateNoteAudit(
    note: DispatchRound['notes'][number],
    call?: NoteEvidence,
    sessionLoaded?: boolean | null,
): NoteAuditItem {
    const revision = call?.revision ?? note.revision;
    const anySuccess = Boolean(revision || call?.success);
    const anyFailed = Boolean(call?.failed || note.failed);
    const lines: string[] = [];

    if (call?.called) lines.push('执行会话观测到 dot_plan_read 调用');
    else if (sessionLoaded === true) lines.push('当前执行会话回读窗口内未观测到 dot_plan_read 调用记录（仅表示缺少调用证据）');
    else if (sessionLoaded === false) lines.push('未能读取执行会话工具调用记录');
    else lines.push('正在核对执行会话工具调用记录');

    if (call?.success) lines.push('执行会话工具返回成功' + (call.revision ? `（revision ${call.revision}）` : '（版本未知）'));
    if (call?.failed) lines.push('执行会话工具返回失败');
    if (note.revision) lines.push(`宿主读取回执确认成功（revision ${note.revision}）`);
    if (note.failed) lines.push('宿主读取回执记录读取失败（可能已迁出、删除或无权访问）');
    if (!note.revision && !note.failed) lines.push('宿主未记录本轮该随记的读取回执');

    if (anySuccess && anyFailed) {
        return {
            id: note.id,
            status: 'partial_failed',
            summary: [
                call?.called && '已调用 dot_plan_read',
                '曾读取成功' + (revision ? ` · revision ${revision}` : ''),
                call?.revision && note.revision && note.revision !== call.revision && `宿主最近成功 · revision ${note.revision}`,
                '也有读取失败记录，先后未知',
            ].filter(Boolean).join(' · '),
            evidenceLines: lines,
        };
    }
    if (anyFailed) {
        return {
            id: note.id,
            status: 'failed',
            summary: [call?.called && '已调用 dot_plan_read', '读取失败'].filter(Boolean).join(' · '),
            evidenceLines: lines,
        };
    }
    if (anySuccess) {
        return {
            id: note.id,
            status: 'ok',
            summary: [
                call?.called && '已调用 dot_plan_read',
                '读取成功' + (revision ? ` · revision ${revision}` : ' · 版本未知'),
                call?.revision && note.revision && note.revision !== call.revision && `宿主最近成功 · revision ${note.revision}`,
            ].filter(Boolean).join(' · '),
            evidenceLines: lines,
        };
    }
    if (call?.called) {
        return {
            id: note.id,
            status: 'unconfirmed',
            summary: '已调用 dot_plan_read · 结果无法确认',
            evidenceLines: lines,
        };
    }
    return {
        id: note.id,
        status: 'unconfirmed',
        summary: '仅有引用证据 · 是否读取无法确认',
        evidenceLines: lines,
    };
}

export type TimelineNodeId =
    | 'origin'
    | 'delegation'
    | 'environment'
    | 'model'
    | 'host_injections'
    | 'worker_assembly'
    | 'notes'
    | 'outcome';

export type AttentionItem = {
    id: string;
    nodeId: TimelineNodeId;
    tone: 'error' | 'warning' | 'info';
    text: string;
};

const SOURCE_LABELS: Record<string, string> = {
    single: '本轮单次覆盖',
    pending: '延续选择',
    dot: '本 Dot',
    machine: '机器保存值',
    account: '账号保存值',
    auto: '自动建议',
    fixed: '固定执行器',
    worker: 'Worker 默认',
    catalog: '目录匹配',
    unknown: '来源未知',
};

export function collectAttentionItems(params: {
    round: DispatchRound;
    task?: Pick<TestloopDotWork, 'status' | 'dispatchSelection' | 'dispatchSource' | 'reason' | 'observationError'>;
    noteAudits: NoteAuditItem[];
    workerBlockCount?: number;
}): AttentionItem[] {
    const { round, task, noteAudits, workerBlockCount } = params;
    const items: AttentionItem[] = [];

    // 1. Model / executor override, filter, or worker mismatch
    const selection = task?.dispatchSelection;
    if (round.primary && selection) {
        if (selection.mismatched) {
            items.push({ id: 'model-mismatch', nodeId: 'model', tone: 'error', text: 'Worker 确认配置与宿主请求不符' });
        }
        const overrides: string[] = [];
        for (const key of ['agent', 'model', 'effort'] as const) {
            const sug = selection.suggestion[key];
            const decided = selection.host[key];
            const src = selection.sources[key];
            if (!selection.filtered && sug && decided && src !== 'auto' && sug !== decided) {
                const srcLabel = src === 'single' && task?.dispatchSource !== 'override' ? '单次指定' : (SOURCE_LABELS[src] ?? src);
                const fieldLabel = key === 'agent' ? '执行器' : key === 'model' ? '模型' : '强度';
                overrides.push(`${fieldLabel}由「${srcLabel}」覆盖建议（${sug} → ${decided}）`);
            }
        }
        if (overrides.length) {
            items.push({ id: 'model-override', nodeId: 'model', tone: 'warning', text: overrides[0]! + (overrides.length > 1 ? ` 等 ${overrides.length} 项` : '') });
        } else if (selection.filtered === 'fixed') {
            items.push({ id: 'model-fixed', nodeId: 'model', tone: 'info', text: '固定执行器仅使用 Worker 默认，已过滤自动建议' });
        } else if (selection.filtered === 'agent') {
            items.push({ id: 'model-agent-filter', nodeId: 'model', tone: 'warning', text: '建议执行器不匹配，已过滤建议模型与强度' });
        }
        if (selection.incompatibleEffort) {
            items.push({ id: 'model-effort-filter', nodeId: 'model', tone: 'warning', text: `${SOURCE_LABELS[selection.incompatibleEffort] ?? selection.incompatibleEffort}的强度与所选模型不兼容，已过滤` });
        }
    } else if (!round.primary && (round.model || round.speed)) {
        items.push({
            id: 'round-model-override',
            nodeId: 'model',
            tone: 'info',
            text: `本轮请求指定：${[round.model, round.speed].filter(Boolean).join(' / ')}`,
        });
    }

    // 2. Host redacted unavailable/private note references
    if (round.redactedNoteRefs && round.redactedNoteRefs > 0) {
        items.push({
            id: 'redacted-notes',
            nodeId: 'host_injections',
            tone: 'warning',
            text: `宿主已将 ${round.redactedNoteRefs} 处不可用/私有随记引用脱敏替换`,
        });
    }

    // 3. Delivery failure / unlocatable execution message
    if (round.state === 'failed') {
        items.push({
            id: 'delivery-failed',
            nodeId: 'worker_assembly',
            tone: 'error',
            text: `本轮派发失败${round.errorCode ? `（${round.errorCode}）` : ''}`,
        });
    } else if (!round.sessionId) {
        items.push({
            id: 'no-session-pos',
            nodeId: 'worker_assembly',
            tone: 'info',
            text: '本轮缺少独立会话消息定位依据，无法核对 Worker 组装结果',
        });
    } else if (workerBlockCount && workerBlockCount > 0) {
        items.push({
            id: 'worker-appended',
            nodeId: 'worker_assembly',
            tone: 'info',
            text: `Worker 执行端额外附加了 ${workerBlockCount} 段规则`,
        });
    }

    // 4. Note read failures or unconfirmed reads
    const failedNotes = noteAudits.filter(n => n.status === 'failed' || n.status === 'partial_failed');
    const unconfirmedNotes = noteAudits.filter(n => n.status === 'unconfirmed');
    if (failedNotes.length) {
        items.push({
            id: 'notes-failed',
            nodeId: 'notes',
            tone: 'error',
            text: `${failedNotes.length} 条随记存在读取失败记录`,
        });
    }
    if (unconfirmedNotes.length) {
        items.push({
            id: 'notes-unconfirmed',
            nodeId: 'notes',
            tone: 'warning',
            text: `${unconfirmedNotes.length} 条随记引用缺少读取证据，无法确认是否读取`,
        });
    }

    // 5. Execution failure / observation error
    if (task && (task.status === 'failed' || task.observationError)) {
        items.push({
            id: 'outcome-error',
            nodeId: 'outcome',
            tone: 'error',
            text: task.status === 'failed'
                ? `任务执行失败${task.reason ? `（${task.reason}）` : ''}`
                : `回报/观察存在异常（${task.observationError}）`,
        });
    }

    return items;
}

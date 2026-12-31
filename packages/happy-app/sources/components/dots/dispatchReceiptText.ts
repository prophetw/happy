import type { TestloopDotWork } from '@/sync/testloopDots';

const labels = {
    single: '本轮单次覆盖', pending: '延续选择', dot: '本 Dot', machine: '机器保存值', account: 'Agents 账号偏好',
    auto: '自动建议', fixed: '固定执行器', worker: 'Worker 默认', catalog: '目录匹配', unknown: '来源未知',
};
const fields = ['agent', 'model', 'effort'] as const;

export function dispatchReceiptText(task: Pick<TestloopDotWork, 'dispatchSelection' | 'dispatchOptions' | 'dispatchSource' | 'status'>) {
    const { dispatchSelection: selection, dispatchOptions: options, dispatchSource } = task;
    const waiting = ['queued', 'waiting-resource', 'preparing'].includes(task.status);
    const values = (row: Partial<Record<typeof fields[number], string>>, missing: string) =>
        fields.map(key => row[key] ?? missing).join(' / ');
    const rows: string[] = [];
    if (selection) {
        const { suggestion, host, sources, filtered, incompatibleEffort, savedAgentScope } = selection;
        rows.push('自动建议 · ' + (fields.some(key => suggestion[key]) ? values(suggestion, '未提供') : '未提供'));
        rows.push('宿主决定 · ' + fields.map(key => {
            const source = sources[key] === 'single' && dispatchSource !== 'override' ? '单次指定' : labels[sources[key]];
            const overridden = !filtered && suggestion[key] && sources[key] !== 'auto' && suggestion[key] !== host[key];
            return host[key] ? `${host[key]}（${source}${overridden ? '覆盖建议' : ''}）` : source;
        }).join(' / '));
        if (filtered === 'fixed') rows.push('固定执行器仅使用 Worker 默认，已过滤自动建议');
        if (filtered === 'agent') rows.push('建议的执行器不匹配，已过滤其模型和强度');
        if (savedAgentScope) rows.push(`Worker 默认执行器有${labels[savedAgentScope]}，优先于建议的执行器`);
        if (incompatibleEffort) rows.push(`${labels[incompatibleEffort]}的强度与所选模型不兼容，已过滤`);
    } else {
        const legacy = { override: '本轮单次覆盖', directive: '/dispatch', spoken: '单次指定', pending: '延续选择',
            defaults: '本 Dot', worker: 'Worker 默认', ambient: '既有授权', tool: '来源未知' };
        rows.push('自动建议与逐项来源 · 历史未知');
        if (options && !options.confirmed) rows.push('派活参数 · ' + values(options, '未记录'));
        if (dispatchSource && dispatchSource !== 'tool') rows.push('原回执来源 · ' + legacy[dispatchSource]);
    }
    const worker = selection ? selection.worker : options?.confirmed ? options : undefined;
    rows.push(worker
        ? 'Worker 确认配置 · ' + values(worker, '未确认') : 'Worker 配置未确认');
    if (selection?.mismatched) rows.push('Worker 回执与请求不符');
    if (waiting) rows.push('排队或准备中，尚未确认执行');
    return rows.join('\n');
}

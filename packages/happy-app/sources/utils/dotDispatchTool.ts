import type { ToolCall } from '@/sync/typesMessage';

export const dispatchRefusals: Record<string, string> = {
    mandate_session_operation_unknown: '原会话有一条消息尚未确认送达',
    hosted_task_supplement_pending: '上一条补充尚未确认送达，本次追加未发送',
    mandate_operation_unknown: '上一次创建会话的结果尚未确认',
    mandate_session_not_owned: '该会话不属于本次持续授权',
    mandate_concurrency_limit: '已达本次授权的并发上限，未入队',
    mandate_paused: '持续推进已暂停',
    mandate_canceled: '持续授权已撤销',
    mandate_expired: '持续授权已到期',
    mandate_budget_exhausted: '已达到原授权的派发或会话上限',
    DOT_AGENT_NOT_ALLOWED: '执行器未通过此 Dot 的授权校验',
    DOT_PERMISSION_NOT_ALLOWED: '所选权限超出此 Dot 的允许范围',
    DOT_MACHINE_NOT_ALLOWED: '此 Dot 未启用目标机器',
    hosted_task_fixed_agent_conflict: '所选执行器或模型与机器的固定配置冲突',
    hosted_task_dot_default_unavailable: '该机器上保存的派活默认值不可用',
    hosted_task_agent_unavailable: '该机器当前无法使用所选执行器',
    hosted_task_dispatch_effort_unavailable: '所选模型不支持这个推理强度',
    hosted_task_dispatch_model_unavailable: '所选执行器无法使用这个模型',
    hosted_task_permission_mode_unavailable: '执行器不支持当前授权的权限模式',
    mandate_permission_escalation: '请求的权限超出持续授权范围',
    mandate_permission_mode_conflict: '本次持续授权仅允许只读操作',
};

export function dispatchGuidance(code: string) {
    switch (code) {
        case 'hosted_task_dot_default_unavailable':
            return '请在「本 Dot → 自动选择模型」核对固定偏好，或在「本 Dot → 执行机器与权限」核对授权。';
        case 'hosted_task_dispatch_model_unavailable':
        case 'hosted_task_dispatch_effort_unavailable':
            return '请核对本次点名的模型和强度。若沿用账号偏好，请在「设置 → Agents」核对。';
        case 'mandate_session_operation_unknown':
        case 'mandate_operation_unknown':
            return '请让 Dot 在原连接核对上一次请求的回执和任务进度。确认前不要重复发送或另开会话。';
        case 'hosted_task_supplement_pending':
            return '请先按原回查指引核对上一条待确认补充的回执；本次未登记的追加请求不要查回执或自动重发，待上一条补充确认后再继续。';
        case 'mandate_session_not_owned':
            return '请核对原会话和发起任务时的持续授权，不能跨授权续办。';
        case 'mandate_concurrency_limit':
            return '本次请求不会自动执行。请核对在途工作，等待空出名额后再交办，避免重复派发。';
        case 'mandate_paused':
            return '请先核对在途任务。如需继续，请在原对话中明确恢复。';
        case 'mandate_expired':
        case 'mandate_canceled':
        case 'mandate_budget_exhausted':
            return '原有限制仍然有效。请先核对已完成和在途的工作，不会自动重启或追加授权。';
        default:
            return '请在「本 Dot → 执行机器与权限」核对原机器的可用执行器和默认设置。确认授权与选择一致后，再让 Dot 继续。';
    }
}

// A request lookup can also describe a pending or uncertain send. Only summarize a proven refusal.
export function dotDispatchRefusal(tool: ToolCall) {
    const rawName = tool.name === 'McpTool' && /^(?:happy_|mcp_host_read)/.test(tool.input?.server ?? '')
        ? tool.input.tool : tool.name.replace(/^mcp__(?:happy|mcp_host_read)[^ ]*__/, '');
    const name = rawName === 'happy_host_task_follow' && typeof tool.input?.tool === 'string'
        ? tool.input.tool : rawName;
    if (!['happy_create_task', 'happy_request_status', 'happy_send'].includes(name) || !tool.result) return;
    let reply;
    try { reply = typeof tool.result === 'string' ? JSON.parse(tool.result) : tool.result; } catch { return; }
    const code = reply?.error?.code;
    if (reply?.ok !== false || reply.error?.retryable !== false
        || typeof code !== 'string' || !Object.hasOwn(dispatchRefusals, code)) return;
    if (reply.dispatch !== 'not_sent') {
        if (code === 'mandate_session_not_owned' && name === 'happy_send' && reply.dispatch === undefined)
            return { title: '无法续办', reason: dispatchRefusals[code], choice: '', code };
        return;
    }
    const conflict = reply.data?.conflict;
    const choice = conflict?.requestedOptions ?? conflict?.savedDefaults;
    const fields = [choice?.agent, choice?.model, choice?.effort].filter(v => typeof v === 'string' && v.length <= 256);
    const title = reply.data?.firstMessage?.stage === 'blocked' ? '首次交办未发送'
        : name === 'happy_send' && code === 'hosted_task_supplement_pending' ? '本次补充未发送'
        : name === 'happy_send' && code.startsWith('mandate_') ? '本次续办未发送'
        : name === 'happy_create_task' ? '创建请求未发送' : '请求未发送';
    return { title, reason: dispatchRefusals[code], choice: fields.join(' / '), code };
}

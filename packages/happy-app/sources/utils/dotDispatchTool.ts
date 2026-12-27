import type { ToolCall } from '@/sync/typesMessage';

export const dispatchRefusals: Record<string, string> = {
    DOT_AGENT_NOT_ALLOWED: '执行器未通过此 Dot 的授权校验',
    DOT_PERMISSION_NOT_ALLOWED: '所选权限超出此 Dot 的允许范围',
    DOT_MACHINE_NOT_ALLOWED: '此 Dot 未启用目标机器',
    hosted_task_fixed_agent_conflict: '所选执行器或模型与机器的固定配置冲突',
    hosted_task_dot_default_unavailable: '该机器上保存的派活默认值不可用',
    hosted_task_agent_unavailable: '该机器当前无法使用所选执行器',
    hosted_task_dispatch_model_unavailable: '所选执行器无法使用这个模型',
    hosted_task_permission_mode_unavailable: '执行器不支持当前授权的权限模式',
    mandate_permission_escalation: '请求的权限超出持续授权范围',
    mandate_permission_mode_conflict: '本次持续授权仅允许只读操作',
};

export const dispatchGuidance = '请在「本 Dot → 机器与派活」核对原机器的可用执行器和默认设置。确认授权与选择一致后，再让 Dot 继续。';

// A request lookup can also describe a pending or uncertain send. Only summarize a proven refusal.
export function dotDispatchRefusal(tool: ToolCall) {
    const name = tool.name === 'McpTool' && /^happy_/.test(tool.input?.server ?? '')
        ? tool.input.tool : tool.name.replace(/^mcp__happy[^ ]*__/, '');
    if (!['happy_create_task', 'happy_request_status', 'happy_send'].includes(name) || !tool.result) return;
    let reply;
    try { reply = typeof tool.result === 'string' ? JSON.parse(tool.result) : tool.result; } catch { return; }
    const code = reply?.error?.code;
    if (reply?.ok !== false || reply.dispatch !== 'not_sent' || reply.error?.retryable !== false
        || typeof code !== 'string' || !Object.hasOwn(dispatchRefusals, code)) return;
    const conflict = reply.data?.conflict;
    const choice = conflict?.requestedOptions ?? conflict?.savedDefaults;
    const fields = [choice?.agent, choice?.model, choice?.effort].filter(v => typeof v === 'string' && v.length <= 256);
    const title = reply.data?.firstMessage?.stage === 'blocked' ? '首次交办未发送'
        : name === 'happy_create_task' ? '创建请求未发送' : '请求未发送';
    return { title, reason: dispatchRefusals[code], choice: fields.join(' / '), code };
}

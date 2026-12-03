import type { WorkspaceLocalMain } from '@slopus/happy-wire';

const reasons:Record<string,string>={
    local_ahead:'请项目 Owner 核对本地独有提交。',local_diverged:'请项目 Owner 整合双方独有提交后再次核对。',
    checkout_dirty:'检出含暂存、未暂存或未跟踪的修改，请原使用者处理后重试。',
    worktree_locked:'检出已锁定，请联系加锁人。',git_operation_in_progress:'Git 操作仍在进行，请原使用者完成后重试。',
    checkout_task_in_use:'同目录有任务或待审检出，待占用结束后重试。',local_fast_forward_not_authorized:'项目 Owner 可为这个检出授权本地快进。',
    live_session_or_process:'检出仍有进程使用。',open_file_reference:'检出仍有打开的文件。',process_entrypoint_reference:'有进程引用此检出。',
    activity_visibility_unconfirmed:'执行机占用探针尚未确认此检出，请 Owner 核对探针配置和连接。',
    WORKSPACE_AUTHORIZATION_CHANGED:'项目策略已变化，请 Owner 核对当前授权。',WORKSPACE_GRANT_UNCONFIRMED:'原派发授权已变化，请项目 Owner 核实。',
    mount_reference:'此检出有挂载引用。',activity_unconfirmed:'执行机尚未证实目录空闲。',process_visibility_unconfirmed:'占用探针无法读取完整的进程状态。',
    local_ref_unconfirmed:'请项目 Owner 核对原仓库中的本地主干引用。',
    main_not_checked_out:'没有工作树检出目标分支，请项目 Owner 核对登记。',checkout_identity_unconfirmed:'请核对检出登记、路径和 HEAD。',
    checkout_changed:'核对期间本地检出有变化，请重试。',remote_changed:'核对期间远端有变化，请重试。',
    remote_unconfirmed:'可信远端暂不可读，恢复连接后可重试。',remote_integration_unconfirmed:'本次远端读回未证实原成果，请核对目标历史。',
    fast_forward_unconfirmed:'Git 未确认快进，请核对本地文件和 HEAD 后重试。',fast_forward_in_progress:'等待按原编号回读快进结果。',
    shallow_history:'仓库历史不完整，请项目 Owner 核对完整历史后重试。',
    local_integration_pending_push:'已保留本单在本地主干的合入结果，请按原交付编号核对远端。',
    index_visibility_unconfirmed:'索引标记隐藏部分文件，请原使用者核对。',local_state_unconfirmed:'请执行机 Owner 核对本地检出和占用探针。',
};
export function localMainStatus(value?:WorkspaceLocalMain) {
    if (!value) return '待核对';
    if (value.reasons.includes('local_integration_pending_push')) return '本地已合入 · 远端推送待确认';
    if (value.state==='fast-forwarded') return '已快进并回读';
    if (value.state==='current') return '与远端一致';
    return '待同步 · '+({equal:'提交一致',behind:'只落后',ahead:'只领先',diverged:'已分叉',unknown:'关系待核实'}[value.relation]);
}
export function localMainEvidence(value:WorkspaceLocalMain|undefined,full:boolean) {
    if (!value) return '';
    return ['',
        value.localOnly!==undefined && '本地独有 '+value.localOnly+'，远端独有 '+value.remoteOnly,
        value.directory && '检出 '+value.directory,
        full && value.previousLocal && '快进前 '+value.previousLocal,
        full && value.localCommit && '本地 ref '+value.localCommit, full && value.checkoutHead && '检出 HEAD '+value.checkoutHead,
        !full && value.localCommit && '本地 '+value.localCommit.slice(0,12)+(value.remoteCommit?' · 远端 '+value.remoteCommit.slice(0,12):''),
        full && value.remoteCommit && '远端 '+value.remoteCommit,
        full && value.remoteProof && '本次远端证据 · '+({ancestor:'包含任务提交','exact-content':'任务改动一致','pull-request':'包含 PR 合入提交',unconfirmed:'待核实'}[value.remoteProof]),
        full && '核对时间 '+new Date(value.observedAt).toLocaleString(),
        ...value.reasons.map(reason=>reasons[reason]??reason),
    ].filter(line=>line!==undefined && line!==false).join('\n');
}

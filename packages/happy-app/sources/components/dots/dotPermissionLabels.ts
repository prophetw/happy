/**
 * Friendly Chinese labels for Dot default-permission choices.
 *
 * Availability always comes from the selected machine/executor's live catalog.
 * This file only names modes; unknown future modes keep the catalog label/key.
 */
const MODE_LABELS: Record<string, Record<string, string>> = {
    claude: {
        default: '不覆盖设置',
        auto: '自动判断（必要时询问）',
        acceptEdits: '自动接受编辑',
        plan: '计划模式（只读规划）',
        bypassPermissions: 'YOLO（跳过权限询问）',
        'read-only': '只读（禁止写入）',
        yolo: 'YOLO（跳过权限询问）',
    },
    codex: {
        default: '询问后执行',
        auto: '自动判断（必要时询问）',
        'safe-yolo': '工作区（沙箱免询问）',
        'read-only': '只读（禁止写入）',
        yolo: 'YOLO（无沙箱免询问）',
        bypassPermissions: 'YOLO（跳过权限询问）',
    },
    agy: {
        default: '沙箱内不询问',
        auto: '自动判断（必要时询问）',
        bypassPermissions: 'YOLO（跳过权限询问）',
        'read-only': '只读（禁止写入）',
        yolo: 'YOLO（跳过权限询问）',
    },
    codebuddy: {
        default: '执行器默认询问',
        auto: '自动判断（必要时询问）',
        acceptEdits: '自动接受编辑',
        plan: '计划模式（只读规划）',
        bypassPermissions: '跳过审批（高危仍确认）',
        fullAccess: '完全访问（跳过全部检查）',
        'read-only': '只读（禁止写入）',
        yolo: '跳过审批（高危仍确认）',
    },
};

function normalizedAgent(agent: string | undefined): string {
    const key = agent?.toLowerCase() ?? '';
    return Object.hasOwn(MODE_LABELS, key) ? key : '';
}

function fallbackLabel(mode: string, fallbackName?: string): string {
    const name = fallbackName?.trim();
    return name && name !== mode ? name : mode;
}

export function dotPermissionModeLabel(agent: string | undefined, mode: string, fallbackName?: string): string {
    const labels = MODE_LABELS[normalizedAgent(agent)];
    if (labels && Object.hasOwn(labels, mode)) return labels[mode];
    return fallbackLabel(mode, fallbackName);
}

/** Label for an explicit picker row; `default` is visibly different from Worker inheritance. */
export function dotExplicitPermissionLabel(agent: string | undefined, mode: string, fallbackName?: string): string {
    const label = dotPermissionModeLabel(agent, mode, fallbackName);
    return mode === 'default' ? `显式 Default（${label}）` : label;
}

/** Label for the inherit row, using the selected executor's actual effective Worker default. */
export function dotInheritPermissionLabel(agent: string | undefined, defaultMode?: string, fallbackName?: string): string {
    return defaultMode
        ? `跟随 Worker（${dotPermissionModeLabel(agent, defaultMode, fallbackName)}）`
        : '跟随 Worker';
}

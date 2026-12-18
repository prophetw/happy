export type AuthErrorKind =
    | 'allowlist_restricted'
    | 'invalid_secret_key'
    | 'unauthorized'
    | 'not_found'
    | 'network_or_gateway'
    | 'unknown';

export type AuthErrorContext = 'create' | 'restore' | 'qr' | 'terminal-connect';

export interface ClassifiedAuthError {
    kind: AuthErrorKind;
    status?: number;
    title: string;
    message: string;
    suggestRestoreKey: boolean;
    suggestServerCheck: boolean;
}

function extractHttpStatus(error: unknown): number | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const rec = error as {
        status?: unknown;
        response?: { status?: unknown };
    };
    if (typeof rec.response?.status === 'number') return rec.response.status;
    if (typeof rec.status === 'number') return rec.status;
    return undefined;
}

function extractServerErrorMessage(error: unknown): string {
    if (!error || typeof error !== 'object') return '';
    const rec = error as {
        message?: unknown;
        response?: { data?: { error?: unknown; message?: unknown } | string };
    };
    const data = rec.response?.data;
    if (typeof data === 'string') return data;
    if (data && typeof data === 'object') {
        if (typeof data.error === 'string') return data.error;
        if (typeof data.message === 'string') return data.message;
    }
    return typeof rec.message === 'string' ? rec.message : '';
}

function isNetworkError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const rec = error as { code?: unknown; message?: unknown; request?: unknown; response?: unknown };
    const code = typeof rec.code === 'string' ? rec.code : '';
    const msg = typeof rec.message === 'string' ? rec.message : '';
    if (code === 'ECONNABORTED' || code === 'ERR_NETWORK' || code === 'ETIMEDOUT' || code === 'ECONNREFUSED') {
        return true;
    }
    if (/network error|failed to fetch|timeout|load failed|ecconn|socket hang up/i.test(msg)) {
        return true;
    }
    return Boolean(rec.request && !rec.response);
}

export function isSecretKeyFormatError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const msg = typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : '';
    return /invalid secret key|invalid key|invalid base64|invalid base32|key length/i.test(msg);
}

export function classifyAuthError(error: unknown, context: AuthErrorContext): ClassifiedAuthError {
    const status = extractHttpStatus(error);
    const serverMsg = extractServerErrorMessage(error);

    if (context === 'restore' && !status && isSecretKeyFormatError(error)) {
        return {
            kind: 'invalid_secret_key',
            title: '恢复密钥格式无效',
            message: '请检查恢复密钥是否完整粘贴（支持 XXXXX-XXXXX-... 或 Base64URL 格式，无多余文字）。',
            suggestRestoreKey: false,
            suggestServerCheck: false,
        };
    }

    if (status === 403 || /not allowed on this relay/i.test(serverMsg)) {
        if (context === 'create') {
            return {
                kind: 'allowlist_restricted',
                status: 403,
                title: '无法创建新账号（Relay 白名单限制）',
                message: '当前 Relay 服务已开启账号白名单（HTTP 403），不支持自助注册新账号。请点击「使用恢复密钥登录（免手机）」输入已有或管理员分配的恢复密钥，或在设置中核对 Relay 服务地址。',
                suggestRestoreKey: true,
                suggestServerCheck: true,
            };
        }
        if (context === 'restore') {
            return {
                kind: 'allowlist_restricted',
                status: 403,
                title: '该账号未在当前 Relay 白名单中',
                message: '恢复密钥格式正确，但当前 Relay 拒绝了该账号登录（HTTP 403）。请确认使用的是管理员分配的受邀账号恢复密钥，并核对当前连接的 Relay 服务地址。',
                suggestRestoreKey: false,
                suggestServerCheck: true,
            };
        }
        return {
            kind: 'allowlist_restricted',
            status: 403,
            title: '当前 Relay 拒绝了此账号请求（HTTP 403）',
            message: '该账号不在当前 Relay 的允许列表中。请改用已授权账号的恢复密钥登录，或核对当前连接的 Relay 地址。',
            suggestRestoreKey: true,
            suggestServerCheck: true,
        };
    }

    if (status === 401) {
        return {
            kind: 'unauthorized',
            status: 401,
            title: '账号凭据已失效（HTTP 401）',
            message: context === 'terminal-connect'
                ? '当前浏览器登录态已失效，请重新登录后再批准本机配对。'
                : '服务端验证凭据失败（HTTP 401），请检查恢复密钥是否正确后重试。',
            suggestRestoreKey: context !== 'restore',
            suggestServerCheck: false,
        };
    }

    if (status === 404 && context === 'terminal-connect') {
        return {
            kind: 'not_found',
            status: 404,
            title: '配对请求已过期或不存在',
            message: '该一次性配对链接已超时或已被使用。请返回本机控制台（/client-setup）重新点击「配对本机 Worker」。',
            suggestRestoreKey: false,
            suggestServerCheck: false,
        };
    }

    if ((typeof status === 'number' && status >= 500) || isNetworkError(error)) {
        const statusHint = typeof status === 'number' ? `HTTP ${status}` : '网络连接异常/超时';
        return {
            kind: 'network_or_gateway',
            status,
            title: `无法连接到 Relay 服务（${statusHint}）`,
            message: `当前请求未能到达或被网关返回 ${statusHint}（可能是短暂瞬态波动或网络代理问题）。请稍后重试，或打开本机控制台（/client-setup）重新探测网关连通性。`,
            suggestRestoreKey: false,
            suggestServerCheck: true,
        };
    }

    if (context === 'restore') {
        return {
            kind: 'unknown',
            status,
            title: '恢复账号失败',
            message: serverMsg
                ? `登录失败：${serverMsg}。请核对恢复密钥和 Relay 地址后重试。`
                : '恢复账号失败，请核对恢复密钥是否完整以及当前 Relay 服务是否连通。',
            suggestRestoreKey: false,
            suggestServerCheck: true,
        };
    }

    return {
        kind: 'unknown',
        status,
        title: context === 'create' ? '创建账号失败' : '操作失败',
        message: serverMsg
            ? `请求失败：${serverMsg}。`
            : '请求未能完成，请检查网络连接或稍后重试。',
        suggestRestoreKey: context === 'create',
        suggestServerCheck: true,
    };
}

import type { WorkerRegistrationItem } from '@/auth/automationApproval';

export type Host = {
    workspaceId: string;
    sessionId: string;
    count: number;
    error?: string;
    inFlightCount?: number;
    dispatchHint?: string;
    lastPlanError?: { dotId: string; code: string; message: string; at: string };
};
export type Profile = { id: string; name: string; protocol: string; baseUrl: string; defaultModel: string; hasApiKey: boolean };
export type LocalExecutorStatus = {
    installed?: boolean;
    bundled?: boolean;
    version?: string | null;
    executable: boolean;
    boundProviderId?: string | null;
    boundProviderName?: string | null;
    authSource?: string;
    authenticated: boolean;
    boundModel?: string | null;
    unavailableReason?: string | null;
};
export type ExecutorLoginState = { status: 'idle' | 'pending' | 'completed' | 'failed'; authUrl?: string; error?: string; updatedAt?: string };
export type Local = {
    worker: {
        registration: WorkerRegistrationItem['registration'];
        enrollment?: WorkerRegistrationItem | null;
        status?: {
            paired: boolean;
            bindingState: string;
            providers: { profiles: Profile[] };
            machineID: string;
            userID: string;
            workerID: string;
            enrollment?: WorkerRegistrationItem | null;
            workerProcess?: { running: boolean; pid: number | null };
            relayConnection?: { checked: boolean; connected: boolean; machineId?: string | null };
            projectMapping: { effectiveProjectDir: string; windowsProjectDir?: string };
            executors: {
                codex: LocalExecutorStatus;
                claude?: LocalExecutorStatus;
                agy?: LocalExecutorStatus;
                codebuddy?: LocalExecutorStatus;
            };
        };
    };
    pairState?: { status: string };
    probeError?: { code: string };
    localHost?: Host;
    codexLogin: string;
    executorLogins?: {
        codex: ExecutorLoginState;
        claude: ExecutorLoginState;
        agy: ExecutorLoginState;
    };
    launcherIntent: { workerDesired: string; updatedAt: string };
};
export function localDispatchHint(data: Local) {
    const worker = data.worker.status;
    if (!worker?.paired || worker.enrollment?.state !== 'approved')
        return '请从本机引导核对账号和配对，在助手连接确认本机登记已批准。';
    if (!worker.workerProcess?.running || !data.localHost)
        return '请从本机引导启动已批准的 Worker 和本地 Dot，再刷新授权目录。';
    if (!data.localHost.count) return '请从本机引导创建或启用本地 Dot，再刷新授权目录。';
    return data.localHost.dispatchHint || '正在核对本机 Dot 的派活授权。请稍后刷新，若持续为空，请核对助手连接和 Worker 所属账号。';
}

export const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export async function local(path: string, body?: object) {
    const response = await fetch('/api/local/' + path, {
        method: body ? 'POST' : 'GET', cache: 'no-store', signal: AbortSignal.timeout(60000),
        headers: { 'X-Happy-Local': '1', 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    if (!response.ok || !data.ok) {
        const providerMsg = path.startsWith('providers') && typeof data.message === 'string' && data.message.trim()
            ? data.message.trim()
            : null;
        throw Error(providerMsg || data.errorCode || data.code || data.error);
    }
    return data;
}

type Worker = NonNullable<Local['worker']['status']>;

export type ComputerMismatchCode =
    | 'partial_credentials'
    | 'account_mismatch'
    | 'machine_mismatch'
    | 'directory_mismatch';

export class ComputerMismatchError extends Error {
    constructor(
        public readonly code: ComputerMismatchCode,
        public readonly details: {
            existingUserID?: string;
            incomingUserID?: string;
            machineID?: string;
            directory?: string;
        } = {},
    ) {
        super(code);
        this.name = 'ComputerMismatchError';
    }
}

export function classifyComputerMismatch(before: Local, data: Local, account: string): ComputerMismatchCode | null {
    const initial = before.worker.status;
    const now = data.worker.status;
    if (!initial || !now || data.probeError || !account) return 'partial_credentials';
    if (now.bindingState === 'partial_credentials') return 'partial_credentials';
    if (!now.projectMapping.effectiveProjectDir || initial.projectMapping.effectiveProjectDir !== now.projectMapping.effectiveProjectDir) {
        return 'directory_mismatch';
    }
    if (initial.machineID !== now.machineID
        || initial.workerID !== now.workerID
        || !before.worker.registration?.publicKey
        || before.worker.registration.publicKey !== data.worker.registration?.publicKey) {
        return 'machine_mismatch';
    }
    if (now.paired && now.userID !== account) return 'account_mismatch';
    return null;
}

export function verifyComputer(before: Local, data: Local, account: string) {
    const reason = classifyComputerMismatch(before, data, account);
    if (reason) {
        const now = data.worker.status;
        throw new ComputerMismatchError(reason, {
            existingUserID: now?.userID,
            incomingUserID: account,
            machineID: now?.machineID,
            directory: now?.projectMapping?.effectiveProjectDir,
        });
    }
    return data.worker.status!;
}

export async function verifyRegistration(worker: Worker, key: string, item?: WorkerRegistrationItem) {
    const expected = worker.enrollment;
    const r = item?.registration;
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    const fingerprint = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
    if (!worker.paired || !expected || !item || !r || !item.digest || !item.challenge || !item.id
        || item.id !== expected.id || item.userID !== worker.userID || expected.userID !== worker.userID
        || item.digest !== expected.digest || item.challenge !== expected.challenge
        || item.workerFingerprint !== fingerprint || expected.workerFingerprint !== fingerprint
        || r.publicKey !== key || r.id !== worker.workerID || r.machineID !== worker.machineID
        || (r.userID && r.userID !== worker.userID) || r.projects.length !== 1
        || r.projects[0].directory !== worker.projectMapping.effectiveProjectDir) throw Error('mismatch');
    return item;
}

export function preferredProfile(st: Worker) {
    const codex = st.executors.codex;
    const profiles = st.providers.profiles.filter(p => p.hasApiKey && p.protocol === 'openai-responses' && p.defaultModel);
    if (codex.boundProviderId) return profiles.find(p => p.id === codex.boundProviderId);
    if (!codex.authenticated && profiles.length === 1) return profiles[0];
}

export type LocalDotModelInfo = {
    model: string | null;
    providerName: string | null;
    supportedEfforts: string[] | null;
};

/** Read active local Dot planner model from /api/local/status without triggering subprocess probes. */
export async function readLocalDotModel(): Promise<LocalDotModelInfo | null> {
    try {
        const data: Local = await local('status');
        const st = data.worker.status;
        if (!st) return null;
        const codex = st.executors.codex;
        const profile = preferredProfile(st);
        const model = codex.boundModel || profile?.defaultModel || null;
        const providerName = codex.boundProviderName || profile?.name || null;
        const isDeepSeek = Boolean(
            (profile?.baseUrl && profile.baseUrl.toLowerCase().includes('deepseek.com'))
            || (model && /^deepseek-/i.test(model)),
        );
        const isOpenAi = Boolean(
            (profile?.baseUrl && profile.baseUrl.toLowerCase().includes('api.openai.com'))
            || (model && /^(gpt-|o\d)/i.test(model)),
        );
        const supportedEfforts = isDeepSeek ? ['low', 'high', 'max'] : isOpenAi ? ['low', 'medium', 'high', 'xhigh', 'max'] : null;
        return { model, providerName, supportedEfforts };
    } catch {
        return null;
    }
}

// One request per local workspace, including concurrent browser profiles.
export function personalAssistant(workspaceId: string) {
    return { schemaVersion: 1 as const, action: 'create' as const,
        requestId: ((parseInt(workspaceId[0], 16) ^ 8).toString(16) + workspaceId.slice(1)),
        name: '个人助手', instruction: '负责对话、随记、文件、记忆与工作跟进。用户明确要求派活时交给本机 Worker，跟踪回执并如实汇报。' };
}

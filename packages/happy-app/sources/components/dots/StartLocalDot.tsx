import * as React from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { automationApprovalApi } from '@/auth/automationApproval';
import { useConnectTerminal } from '@/hooks/useConnectTerminal';
import { useNewSessionDraft } from '@/hooks/useNewSessionDraft';
import { getServerUrl } from '@/sync/serverConfig';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import {
    ComputerMismatchError,
    local,
    personalAssistant,
    preferredProfile,
    verifyComputer,
    verifyRegistration,
    wait,
    type ComputerMismatchCode,
    type Local,
    type Host,
    type Profile,
} from '@/sync/windowsDot';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';
import { readDotsWorkspace } from '@/sync/dotsWorkspaceRead';
import { requestDotsWorkspaceCommand, readDotsWorkspaceCommandReceipt, loadDotsWorkspaceCommandStates,
    saveDotsWorkspaceCommand, settleDotsWorkspaceCommand } from '@/sync/dotsWorkspaceCommand';

async function assistant(host: Host, check: () => void, custom?: { name: string; instruction: string }) {
    const scope = { serverUrl: getServerUrl(), workspaceId: host.workspaceId, sessionId: host.sessionId, encryption: sync.encryption };
    await sync.ensureSessionReady(host.sessionId);
    const meta = readTestloopDotsMetadata(storage.getState().sessions[host.sessionId]?.metadata);
    if (meta?.kind !== 'workspace' || meta.workspaceId !== host.workspaceId) throw Error('mismatch');
    const snapshot = await readDotsWorkspace(host.sessionId, { schemaVersion: 1, action: 'list',
        workspaceId: host.workspaceId, requestId: crypto.randomUUID() });
    const baseCommand = personalAssistant(host.workspaceId);
    const command = {
        ...baseCommand,
        name: custom?.name?.trim() || baseCommand.name,
        instruction: custom?.instruction?.trim() || baseCommand.instruction,
    };
    const existing = snapshot.dots.find(d => d.id === command.requestId) ?? snapshot.dots[0];
    if (existing) return existing.sessionId;
    if (host.count) throw Error('create');
    const pending = (await loadDotsWorkspaceCommandStates(scope)).find(s => !s.result && s.command.action === 'create');
    if (pending && pending.command.requestId !== command.requestId) throw Error('create');
    check();
    const fresh = await saveDotsWorkspaceCommand(scope, command);
    check();
    let result = await (fresh ? requestDotsWorkspaceCommand : readDotsWorkspaceCommandReceipt)(host.sessionId, host.workspaceId, command);
    // A tab can close between saving the intent and submitting the request.
    if (!fresh && result.status === 'unknown') {
        check();
        result = await requestDotsWorkspaceCommand(host.sessionId, host.workspaceId, command);
    }
    for (let i = 0; i < 12 && ['queued', 'processing'].includes(result.status); i++) {
        await wait(1200);
        check();
        result = await readDotsWorkspaceCommandReceipt(host.sessionId, host.workspaceId, command);
    }
    if (result.status === 'applied' || result.status === 'rejected') await settleDotsWorkspaceCommand(scope, command, result);
    const dot = result.snapshot?.dots.find(d => d.id === command.requestId);
    if (result.status !== 'applied' || !dot) throw Error('create');
    return dot.sessionId;
}

const hints: Record<string, string> = {
    mismatch: '账号、本机身份或工作目录不一致。请用原账号登录，在高级设置中核对本机绑定。',
    account_mismatch: '这台电脑当前仍绑定到另一个账号。退出登录不会解除本机绑定或删除旧账号云端历史。',
    machine_mismatch: '本机身份（machineID / workerID / 公钥）已变化。不能通过切换账号绕过，请在高级设置核对或执行恢复出厂设置。',
    directory_mismatch: '授权工作目录缺失或已变化。不能通过切换账号绕过，请在高级设置核对目录绑定。',
    partial_credentials: '本机凭据或状态不完整。请先刷新或到高级设置修复权限，或执行恢复出厂设置后重新安装引导。',
    DOT_INTENT_CHANGED: '运行状态已变化，请重新检查后确认是否启动。',
    STOPPED: '本机已手动停止。需要继续时，请确认重新启动。',
    stopped: '本机已手动停止。需要继续时，请确认重新启动。',
    pair: '配对未完成。请检查网络，稍后重试。如果已有请求，请等待该请求结束。',
    pair_canceled: '已取消切换账号。原账号本机绑定未被修改，你可以返回原账号继续使用。',
    approval: '登记未获确认。请在高级设置核对本机审批状态，再重试。',
    permissionMismatch: '待批准登记与所选全权限范围不一致。请核对助手连接中的登记，需要更改时撤销旧申请后重新登记。',
    WORKER_ALREADY_REGISTERED: '当前登记编号在 Control 已有其他有效记录（可能是恢复出厂/换绑前遗留，或已被其他实例/账号占用）。不会覆盖、删除或接管旧记录；可点击下方「分配新登记编号并继续登记」。',
    'ENROLL_REJECTED:WORKER_ALREADY_REGISTERED': '当前登记编号在 Control 已有其他有效记录（可能是恢复出厂/换绑前遗留，或已被其他实例/账号占用）。不会覆盖、删除或接管旧记录；可点击下方「分配新登记编号并继续登记」。',
    WORKER_REGISTRATION_CONFLICT: '当前登记编号已有待审批记录（可能是旧实例遗留或正在审批中）。不会覆盖或接管旧申请；可先刷新核对，或点击下方「分配新登记编号并继续登记」。',
    'ENROLL_REJECTED:WORKER_REGISTRATION_CONFLICT': '当前登记编号已有待审批记录（可能是旧实例遗留或正在审批中）。不会覆盖或接管旧申请；可先刷新核对，或点击下方「分配新登记编号并继续登记」。',
    ENROLL_ID_STILL_CONFLICTS: '分配的新登记编号仍与 Control 现有记录冲突（可能涉及本机 machineID 重复）。为避免覆盖或复制设备身份，已停止自动换号，请在高级设置核对或执行恢复出厂设置。',
    OWNER_MISMATCH: '当前登记请求与登录账号不匹配，已拒绝提交。请核对账号后重试或切换账号。',
    'ENROLL_REJECTED:OWNER_MISMATCH': '当前登记请求与登录账号不匹配，已拒绝提交。请核对账号后重试或切换账号。',
    INVALID_PROOF: '本机签名校验失败，请检查系统时间是否准确后重试。',
    'ENROLL_REJECTED:INVALID_PROOF': '本机签名校验失败，请检查系统时间是否准确后重试。',
    PROOF_REPLAY: '登记请求已重复提交，请刷新状态核对当前登记结果。',
    'ENROLL_REJECTED:PROOF_REPLAY': '登记请求已重复提交，请刷新状态核对当前登记结果。',
    WORKER_RUNNING_BEFORE_REENROLL: '本机 Worker 仍在运行，请先停止 Worker 后再更换登记编号重试。',
    create: '还未确认助手状态。请重试以查询原请求，或到高级设置查看本机工作台。',
    model: '模型连接失败。请检查地址、模型名称、密钥和额度，或选择其他模型。',
    login: '尚未完成浏览器登录授权。请完成登录后返回此页（会自动刷新），也可以改用 API Key 配置。',
    STATE_ACL_EPERM: '本机权限异常。请在高级设置中修复权限后重试。',
    DOT_CODEX_REQUIRED: 'Codex 暂时无法使用此模型。请检查登录、网络和模型权限。',
    host: '本机助手还未连上。请检查网络和本机运行状态后重试，无需重复配对。',
    projectDir: '工作目录无效。请填写本机存在的磁盘路径（例如 D:\\my-workspace）。',
};

function shortId(id?: string): string {
    if (!id) return '未知';
    return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

export function StartLocalDot({ account, token }: { account: string; token: string }) {
    const auth = useAuth();
    const { theme: { colors } } = useUnistyles();
    const { processAuthUrl } = useConnectTerminal({ onError: () => {} });
    const [state, set] = React.useState<Local>();
    const [mismatch, setMismatch] = React.useState<{ code: ComputerMismatchCode; data: Local } | null>(null);
    const [enrollConflict, setEnrollConflict] = React.useState<{ code: string; workerID?: string } | null>(null);
    const [showResetConfirm, setShowResetConfirm] = React.useState(false);
    const [showSwitchConfirm, setShowSwitchConfirm] = React.useState(false);
    const [switchCancelRequested, setSwitchCancelRequested] = React.useState(false);
    const [busy, progress] = React.useState('正在检查本机');
    const [error, warn] = React.useState('');
    const [showApiKeyForm, setShowApiKeyForm] = React.useState(false);
    const [allowClaudeModes, setAllowClaudeModes] = React.useState(false);
    const [allowClaudeBypass, setAllowClaudeBypass] = React.useState(false);
    const [allowCodexYolo, setAllowCodexYolo] = React.useState(false);
    const [projectDirInput, setProjectDirInput] = React.useState('');
    const [base, setBase] = React.useState('https://api.deepseek.com');
    const [model, setModel] = React.useState('deepseek-flash');
    const [key, setKey] = React.useState('');
    const [dotName, setDotName] = React.useState('个人助手');
    const [dotInstruction, setDotInstruction] = React.useState('负责对话、记忆和待办。用户明确要求派活时交给本机 Worker，跟踪回执并如实汇报。');
    const [loginAuthUrl, setLoginAuthUrl] = React.useState('');
    const alive = React.useRef(false);
    const lock = React.useRef(false);
    const cancelSwitchRef = React.useRef(false);
    const lastFocusProbeRef = React.useRef(0);
    const check = () => {
        if (!alive.current || !account || new URL(getServerUrl()).origin !== location.origin || storage.getState().profile.id !== account) throw Error('mismatch');
    };
    const api = React.useMemo(
        () => automationApprovalApi(getServerUrl(), () => { check(); return 'Bearer ' + token; }),
        [account, token],
    );
    const inspect = async (
        probe = false,
        options: boolean | { allowDirChange?: boolean; allowWorkerIdRotation?: boolean } = false,
    ): Promise<Local> => {
        const allowDirChange = typeof options === 'boolean' ? options : Boolean(options.allowDirChange);
        const allowWorkerIdRotation = typeof options === 'object' && Boolean(options.allowWorkerIdRotation);
        check();
        const data: Local = await local(probe ? 'status?probe=1' : 'status');
        check();
        if (data.probeError || !data.worker.status) throw Error(data.probeError?.code || 'host');
        try {
            if (!allowDirChange && !allowWorkerIdRotation && state) {
                verifyComputer(state, data, account);
            } else {
                verifyComputer(data, data, account);
            }
        } catch (err) {
            if (err instanceof ComputerMismatchError) {
                setMismatch({ code: err.code, data });
                set(undefined);
            }
            throw err;
        }
        setMismatch(null);
        if (data.worker.status.enrollment?.id) {
            setEnrollConflict(null);
        }
        set(data);
        const dir = data.worker.status.projectMapping.effectiveProjectDir;
        if (dir) {
            setProjectDirInput((prev) => prev || dir);
            useNewSessionDraft.getState().setPath(dir);
        }
        return data;
    };

    React.useEffect(() => {
        alive.current = true;
        if (account) sessionStorage.setItem('dot-visit-' + account, '1');
        if (account) void inspect(true).then(async data => {
            const st = data.worker.status!;
            const dir = st.projectMapping.effectiveProjectDir;
            if (dir) {
                setProjectDirInput(dir);
                useNewSessionDraft.getState().setPath(dir);
            }
            if (new URLSearchParams(location.search).has('resume') && st.paired && data.localHost?.count
                && !data.localHost.error && data.launcherIntent.workerDesired !== 'stopped') {
                const session = await assistant(data.localHost, check);
                check();
                location.replace('/session/' + encodeURIComponent(session));
            }
        }).catch(e => {
            const code = e instanceof Error ? e.message : '';
            warn(hints[code] ?? hints.host);
        }).finally(() => progress(''));
        return () => { alive.current = false; };
    }, [account, token]);

    // Auto-refresh when returning from browser OAuth callback, throttled to prevent focus-loop probe storms.
    React.useEffect(() => {
        const onFocus = () => {
            if (!alive.current || lock.current) return;
            const st = state?.worker.status;
            const loginPending = state?.executorLogins && Object.values(state.executorLogins).some(l => l.status === 'pending');
            const needsRefresh = !st?.paired || Boolean(loginPending) || !(st.executors.codex.executable || preferredProfile(st));
            if (!needsRefresh) return;
            const now = Date.now();
            if (now - lastFocusProbeRef.current < 30_000) return;
            lastFocusProbeRef.current = now;
            void inspect(false).catch(() => {});
        };
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, [account, token, state]);

    async function authorize(
        data: Local,
        desiredDir?: string,
        options?: { rotateWorkerId?: boolean },
    ): Promise<Local> {
        let currentData = data;
        let worker = currentData.worker.status!;
        const rotateWorkerId = Boolean(options?.rotateWorkerId);

        // Allow updating the authorized working directory before enrollment/approval.
        const trimmedDir = desiredDir?.trim();
        if (trimmedDir && trimmedDir !== worker.projectMapping.effectiveProjectDir && !worker.enrollment) {
            if (!/^[A-Za-z]:[\\/]/.test(trimmedDir) || trimmedDir.startsWith('\\\\')) {
                throw Error('projectDir');
            }
            progress('正在保存授权工作目录');
            await local('config', { windowsProjectDir: trimmedDir });
            currentData = await inspect(true, true);
            worker = currentData.worker.status!;
            useNewSessionDraft.getState().setPath(worker.projectMapping.effectiveProjectDir);
        }

        if (!worker.paired) {
            progress('正在连接这台电脑');
            if (currentData.pairState?.status === 'waiting') throw Error('pair');
            const pair = await local('pair/start', {});
            const url = new URL(pair.connectUrl);
            check();
            if (url.origin !== location.origin || url.pathname !== '/terminal/connect' || !/^#key=[\w-]{43}=?$/.test(url.hash)
                || !await processAuthUrl('happy://terminal?' + url.hash.slice(5))) throw Error('pair');
            for (let i = 0; i < 60; i++) {
                await wait(1000);
                check();
                const next = await local('pair/status');
                if (next.status !== 'waiting') break;
            }
            currentData = await inspect(true);
            worker = currentData.worker.status!;
            if (!worker.paired) throw Error('pair');
        }

        progress(rotateWorkerId ? '正在分配新登记编号并重新登记' : '正在核对本机与授权工作目录');
        if (!worker.enrollment || ['revoked', 'expired', 'rejected'].includes(worker.enrollment.state)) {
            check();
            const beforeEnroll = currentData;
            let submitted: { enrollment?: { id?: string; registration?: { id?: string } } };
            try {
                submitted = await local('worker/enroll', { rotateWorkerId, allowCodexYolo, allowClaudeModes, allowClaudeBypass });
            } catch (err) {
                const code = err instanceof Error ? err.message : '';
                if (code === 'WORKER_ALREADY_REGISTERED'
                    || code === 'ENROLL_REJECTED:WORKER_ALREADY_REGISTERED'
                    || code === 'WORKER_REGISTRATION_CONFLICT'
                    || code === 'ENROLL_REJECTED:WORKER_REGISTRATION_CONFLICT') {
                    setEnrollConflict({ code, workerID: worker.workerID });
                } else if (code === 'ENROLL_ID_STILL_CONFLICTS') {
                    setEnrollConflict(null);
                }
                throw err;
            }
            currentData = await inspect(true, { allowWorkerIdRotation: rotateWorkerId });
            worker = currentData.worker.status!;
            if (rotateWorkerId) {
                // Only workerID is allowed to change during explicit rotation; machineID, key, directory, and account must stay identical.
                if (beforeEnroll.worker.status?.machineID !== worker.machineID
                    || beforeEnroll.worker.registration?.publicKey !== currentData.worker.registration?.publicKey
                    || beforeEnroll.worker.status?.projectMapping.effectiveProjectDir !== worker.projectMapping.effectiveProjectDir
                    || beforeEnroll.worker.status?.userID !== worker.userID
                    || !submitted.enrollment?.id
                    || worker.enrollment?.id !== submitted.enrollment.id
                    || (submitted.enrollment?.registration?.id && submitted.enrollment.registration.id !== worker.workerID)) {
                    throw Error('mismatch');
                }
            } else if (!submitted.enrollment?.id || worker.enrollment?.id !== submitted.enrollment.id) {
                throw Error('mismatch');
            }
            setEnrollConflict(null);
        }

        const identity = currentData.worker.registration.publicKey;
        const match = (await api.listWorkerRegistrations()).find(r => r.id === worker.enrollment?.id);
        let item = await verifyRegistration(worker, identity, match);
        if (item.state === 'pending') {
            const offersYolo = item.registration.launchOptions?.agents.some(row =>
                row.agent === 'codex' && row.permissionModes.includes('yolo')) ?? false;
            const modes = item.registration.launchOptions?.agents.find(row => row.agent === 'claude')?.permissionModes ?? [];
            if (offersYolo !== allowCodexYolo || modes.includes('bypassPermissions') !== allowClaudeBypass
                || ['auto', 'acceptEdits', 'plan'].some(mode => modes.includes(mode) !== allowClaudeModes)) {
                throw Error('permissionMismatch');
            }
            progress('正在批准这台电脑');
            check();
            item = await verifyRegistration(worker, identity, await api.approveWorkerRegistration(item));
            // Sync approved state back to local worker status immediately so UI never stays on pending.
            currentData = await inspect(true);
            worker = currentData.worker.status!;
        }
        if (item.state !== 'approved') throw Error('approval');

        if (!worker.workerProcess?.running) {
            progress('正在启动本机 Worker');
            await local('worker/start', {});
            for (let i = 0; i < 12; i++) {
                await wait(800);
                currentData = await inspect(false);
                if (currentData.worker.status?.workerProcess?.running) break;
            }
        }
        return currentData;
    }

    async function runOfficialLogin(executor: 'codex' | 'claude' | 'agy', { autoContinueDot = false } = {}) {
        if (!state || lock.current) return;
        lock.current = true;
        setLoginAuthUrl('');
        warn('');
        try {
            let data = await inspect(true);
            const intent = state.launcherIntent;
            if (data.launcherIntent.workerDesired === 'stopped'
                && (intent.workerDesired !== 'stopped' || data.launcherIntent.updatedAt !== intent.updatedAt)) {
                throw Error('stopped');
            }
            if (executor === 'codex') {
                data = await authorize(data, projectDirInput);
                const codex = data.worker.status!.executors.codex;
                if (codex.boundProviderId) {
                    await local('providers/bind', { harness: 'codex', profileId: null });
                    data = await inspect(true);
                }
            }
            const label = executor === 'codex' ? 'Codex' : executor === 'claude' ? 'Claude Code' : 'AGY';
            progress(`正在启动 ${label} 官方登录`);
            const started = await local('executor/login', { executor, account });
            if (!started.alreadyAuthenticated) {
                if (started.state?.authUrl) setLoginAuthUrl(started.state.authUrl);
                progress(`请在浏览器完成 ${label} 登录，授权回调后会自动刷新继续`);
                for (let i = 0; i < 95; i++) {
                    await wait(1800);
                    const next = await inspect(false);
                    const loginState = next.executorLogins?.[executor];
                    if (loginState?.authUrl) setLoginAuthUrl(loginState.authUrl);
                    if (loginState?.status !== 'pending') break;
                }
            }
            data = await inspect(true);
            const execStatus = data.worker.status!.executors[executor];
            if (!execStatus?.authenticated || (executor === 'codex' && !execStatus.executable)) {
                throw Error('login');
            }
            setLoginAuthUrl('');
            if (autoContinueDot && executor === 'codex') {
                await ensureDotHostAndMaybeOpen(data, intent, false);
            }
        } catch (e) {
            const code = e instanceof Error ? e.message : '';
            warn(hints[code] ?? '登录未完成，请完成浏览器授权后点击刷新，或改用 API Key 配置。');
        } finally {
            progress('');
            lock.current = false;
        }
    }

    async function ensureDotHostAndMaybeOpen(data: Local, intent: Local['launcherIntent'], openDotNow: boolean) {
        let ready = data;
        // worker/start has written a fresh running intent. Respect any later manual stop.
        if (ready.launcherIntent.workerDesired === 'stopped' &&
            (intent.workerDesired !== 'stopped' || ready.launcherIntent.updatedAt !== intent.updatedAt)) throw Error('stopped');
        if (!ready.localHost?.sessionId || ready.localHost.error) {
            progress('正在启动本地 Dot 工作台');
            await local('dot/start', { account, expectedIntent: ready.launcherIntent });
            for (let i = 0; i < 30 && (!ready.localHost?.sessionId || ready.localHost.error); i++) {
                await wait(1200);
                ready = await inspect(false);
            }
        }
        if (!ready.localHost?.sessionId || ready.localHost.error) throw Error('host');
        if (openDotNow) {
            progress('正在创建并打开你的首个 Dot');
            const session = await assistant(ready.localHost, check, { name: dotName, instruction: dotInstruction });
            await sync.ensureSessionReady(session);
            check();
            useNewSessionDraft.getState().setPath(ready.worker.status!.projectMapping.effectiveProjectDir);
            localStorage.setItem('local-dot-intro-' + account, 'seen');
            location.replace('/session/' + encodeURIComponent(session));
        }
    }

    async function switchToCurrentAccount() {
        if (lock.current || mismatch?.code !== 'account_mismatch') return;
        lock.current = true;
        cancelSwitchRef.current = false;
        setSwitchCancelRequested(false);
        setShowSwitchConfirm(false);
        warn('');
        try {
            progress('正在停用旧实例绑定并准备切换到当前账号');
            const pair = await local('pair/start', { forceRebind: true, stopWorkerFirst: true });
            const url = new URL(pair.connectUrl);
            check();
            if (cancelSwitchRef.current) {
                await local('pair/cancel', {}).catch(() => {});
                throw Error('pair_canceled');
            }
            if (url.origin !== location.origin || url.pathname !== '/terminal/connect' || !/^#key=[\w-]{43}=?$/.test(url.hash)
                || !await processAuthUrl('happy://terminal?' + url.hash.slice(5))) {
                await local('pair/cancel', {}).catch(() => {});
                throw Error('pair');
            }
            progress('正在等待新账号完成安全换绑');
            let pairedOk = false;
            for (let i = 0; i < 60; i++) {
                if (cancelSwitchRef.current) {
                    await local('pair/cancel', {}).catch(() => {});
                    throw Error('pair_canceled');
                }
                await wait(1000);
                check();
                const next = await local('pair/status');
                if (next.status === 'paired') { pairedOk = true; break; }
                if (next.status !== 'waiting' && next.status !== 'starting') break;
            }
            if (!pairedOk) throw Error('pair');
            setMismatch(null);
            await inspect(true);
        } catch (e) {
            const code = e instanceof Error ? e.message : '';
            warn(hints[code] ?? '切换账号未完成，原账号本机绑定未被破坏。你可以重试或返回原账号。');
        } finally {
            cancelSwitchRef.current = false;
            setSwitchCancelRequested(false);
            progress('');
            lock.current = false;
        }
    }

    async function cancelAccountSwitch() {
        cancelSwitchRef.current = true;
        setSwitchCancelRequested(true);
        await local('pair/cancel', {}).catch(() => {});
    }

    async function runFactoryReset() {
        if (lock.current) return;
        lock.current = true;
        setShowResetConfirm(false);
        warn('');
        try {
            progress('正在重置当前 Happy 安装实例的本地数据');
            await local('factory-reset', { confirm: 'FACTORY_RESET' });
            try {
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const k = localStorage.key(i);
                    if (k && k.startsWith('local-dot-intro-')) localStorage.removeItem(k);
                }
                for (let i = sessionStorage.length - 1; i >= 0; i--) {
                    const k = sessionStorage.key(i);
                    if (k && k.startsWith('dot-visit-')) sessionStorage.removeItem(k);
                }
            } catch {}
            setMismatch(null);
            setEnrollConflict(null);
            await inspect(true);
        } catch (e) {
            const code = e instanceof Error ? e.message : '';
            warn(hints[code] ?? `恢复出厂设置未完成（${code || '未知错误'}）。请在高级设置查看本机状态或重试。`);
        } finally {
            progress('');
            lock.current = false;
        }
    }

    async function reenrollWithFreshWorkerId() {
        if (!state || lock.current) return;
        lock.current = true;
        warn('');
        try {
            const data = await inspect(true);
            const intent = state.launcherIntent;
            if (data.launcherIntent.workerDesired === 'stopped'
                && (intent.workerDesired !== 'stopped' || data.launcherIntent.updatedAt !== intent.updatedAt)) {
                throw Error('stopped');
            }
            const ready = await authorize(data, projectDirInput, { rotateWorkerId: true });
            setEnrollConflict(null);
            const st = ready.worker.status!;
            const hasModel = st.executors.codex.executable || Boolean(preferredProfile(st));
            if (hasModel) {
                await ensureDotHostAndMaybeOpen(ready, intent, false);
            }
        } catch (e) {
            const code = e instanceof Error ? e.message : '';
            warn(hints[code] ?? '更换登记编号未完成，请核对本机状态或打开高级设置。');
        } finally {
            progress('');
            lock.current = false;
        }
    }

    async function returnToOriginalAccount() {
        try {
            await auth.logout();
        } finally {
            location.assign('/');
        }
    }

    async function enableComputerOnly() {
        if (!state || lock.current) return;
        lock.current = true;
        warn('');
        try {
            const data = await inspect(true);
            const intent = state.launcherIntent;
            if (data.launcherIntent.workerDesired === 'stopped'
                && (intent.workerDesired !== 'stopped' || data.launcherIntent.updatedAt !== intent.updatedAt)) {
                throw Error('stopped');
            }
            const ready = await authorize(data, projectDirInput);
            const st = ready.worker.status!;
            const hasModel = st.executors.codex.executable || Boolean(preferredProfile(st));
            if (hasModel) {
                await ensureDotHostAndMaybeOpen(ready, intent, false);
            }
        } catch (e) {
            const code = e instanceof Error ? e.message : '';
            warn(hints[code] ?? '操作未完成，请检查网络后重试。需要核对运行状态时可打开高级设置。');
        } finally {
            progress('');
            lock.current = false;
        }
    }

    async function connectApiKeyOrExisting(mode: 'existing' | 'custom', selected?: Profile, openDotNow = false) {
        if (!state || lock.current) return;
        lock.current = true;
        progress('正在检查本机');
        warn('');
        try {
            let data = await inspect(true);
            const intent = state.launcherIntent;
            if (data.launcherIntent.workerDesired === 'stopped'
                && (intent.workerDesired !== 'stopped' || data.launcherIntent.updatedAt !== intent.updatedAt)) {
                throw Error('stopped');
            }
            data = await authorize(data, projectDirInput);
            check();
            progress('正在验证模型连接');
            const current = (await inspect(true)).worker.status!;
            const codex = current.executors.codex;
            const profile = selected ?? preferredProfile(current);
            if (mode === 'custom' || profile) {
                const trimmedBase = base.trim();
                const trimmedModel = model.trim();
                let isDeepSeek = false;
                if (mode === 'custom') {
                    try { isDeepSeek = new URL(trimmedBase).hostname.toLowerCase().endsWith('deepseek.com'); } catch { isDeepSeek = trimmedBase.toLowerCase().includes('deepseek.com'); }
                }
                const payload = mode === 'custom'
                    ? {
                        id: isDeepSeek ? 'deepseek-codex' : 'custom-setup',
                        name: isDeepSeek ? 'DeepSeek (Codex)' : trimmedModel,
                        preset: isDeepSeek ? 'deepseek-codex' : 'custom',
                        protocol: 'openai-responses',
                        baseUrl: trimmedBase,
                        headerStyle: 'bearer',
                        defaultModel: trimmedModel,
                        models: isDeepSeek && trimmedModel === 'deepseek-flash' ? ['deepseek-flash', 'deepseek-v4-pro'] : [trimmedModel],
                        disableServerWebSearch: true,
                        apiKey: key.trim(),
                        bindToHarness: 'codex',
                    }
                    : {
                        profileId: profile!.id,
                        preset: (profile as { preset?: string }).preset,
                        baseUrl: profile!.baseUrl,
                        protocol: profile!.protocol,
                        defaultModel: profile!.defaultModel,
                    };
                try {
                    const testRes = await local('providers/test', { ...payload, checkCodexCompat: true });
                    check();
                    if (testRes?.warnings?.includes('SCHEMA_FALLBACK_MODE')) {
                        progress('已检测到该接口不支持严格 json_schema，本地 Dot 将自动使用同模型 JSON 回退校验');
                    }
                    if (mode === 'custom') {
                        await local('providers', payload);
                        setKey('');
                        setShowApiKeyForm(false);
                    } else if (codex.boundProviderId !== profile!.id) {
                        await local('providers/bind', { harness: 'codex', profileId: profile!.id });
                    }
                } catch (err) {
                    const msg = err instanceof Error ? err.message.trim() : '';
                    if (msg && msg !== 'mismatch' && msg !== 'stopped') {
                        throw Error('modelDetail:' + msg.slice(0, 240));
                    }
                    throw Error('model');
                }
            } else if (!codex.executable || codex.boundProviderId) {
                throw Error('model');
            }
            const afterModel = await inspect(true);
            await ensureDotHostAndMaybeOpen(afterModel, intent, openDotNow);
        } catch (e) {
            const code = e instanceof Error ? e.message : '';
            if (code.startsWith('modelDetail:')) {
                setShowApiKeyForm(true);
                warn(code.slice('modelDetail:'.length));
            } else {
                if (['model', 'DOT_CODEX_REQUIRED'].includes(code)) setShowApiKeyForm(true);
                warn(hints[code] ?? '操作未完成，请检查网络后重试。需要核对运行状态时可打开高级设置。');
            }
        } finally {
            progress('');
            lock.current = false;
        }
    }

    const worker = state?.worker.status;
    const profile = worker && preferredProfile(worker);
    const codex = worker?.executors.codex;
    const claude = worker?.executors.claude;
    const agy = worker?.executors.agy;
    const stopped = state?.launcherIntent.workerDesired === 'stopped';
    const isPaired = Boolean(worker?.paired);
    const isApproved = worker?.enrollment?.state === 'approved';
    const isWorkerRunning = Boolean(worker?.workerProcess?.running);
    const computerReady = isPaired && isApproved && isWorkerRunning && !stopped;
    const modelReady = Boolean(codex?.executable || profile);
    const dotReady = Boolean(state?.localHost?.sessionId && !state.localHost.error && (state.localHost.count ?? 0) > 0);

    const activeStep = !computerReady ? 0 : !modelReady ? 1 : !dotReady ? 2 : 3;
    const stepLabels = ['1. 启用这台电脑', '2. 连接模型', '3. 创建首个 Dot', '4. 开始使用'];

    const body = { color: colors.text, fontSize: 15, lineHeight: 23 };
    const hint = { color: colors.textSecondary, fontSize: 13, lineHeight: 20 };
    const card = {
        padding: 16,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: colors.divider,
        backgroundColor: colors.surface,
        gap: 12,
    };
    const button = (label: string, action: () => void, main = false, disabled = false, testID?: string) =>
        <Pressable key={label} testID={testID} accessibilityRole="button" disabled={!!busy || disabled} onPress={action}
            style={{
                paddingVertical: main ? 14 : 10,
                paddingHorizontal: 14,
                borderRadius: 11,
                opacity: (!!busy || disabled) ? 0.55 : 1,
                borderWidth: main ? 0 : 1,
                borderColor: colors.divider,
                backgroundColor: main ? '#2358bd' : colors.surfaceHigh,
            }}>
            <Text style={{ color: main ? 'white' : colors.text, textAlign: 'center', fontSize: main ? 16 : 14, fontWeight: '600' }}>{label}</Text>
        </Pressable>;
    const input = (label: string, value: string, update: (v: string) => void, secret = false, testID?: string) =>
        <TextInput key={label} testID={testID} accessibilityLabel={label} placeholder={label} value={value} editable={!busy}
            secureTextEntry={secret} onChangeText={update} autoCapitalize="none" autoCorrect={false}
            placeholderTextColor={colors.input.placeholder}
            style={{ ...body, borderWidth: 1, borderColor: colors.divider, padding: 12, borderRadius: 10 }} />;

    return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 24, alignItems: 'center', flexGrow: 1, justifyContent: 'center' }}>
        <View style={{ width: '100%', maxWidth: 560, gap: 16 }}>
            <Text style={hint}>Happy　/　Windows 本机引导</Text>
            <Text style={{ ...body, fontSize: 28, lineHeight: 36, fontWeight: '700' }}>
                {activeStep === 0 ? '启用这台电脑' : activeStep === 1 ? '连接可用模型' : activeStep === 2 ? '创建你的首个 Dot' : '已就绪，开始使用'}
            </Text>

            <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
                {stepLabels.map((label, i) => {
                    const done = i < activeStep || (i === 3 && dotReady);
                    const currentStep = i === activeStep;
                    return (
                        <View key={label} style={{
                            paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999,
                            backgroundColor: done ? '#166534' : currentStep ? '#2358bd' : colors.surfaceHigh,
                        }}>
                            <Text style={{ fontSize: 12, fontWeight: '600', color: (done || currentStep) ? '#ffffff' : colors.textSecondary }}>
                                {done ? '✓ ' : ''}{label}
                            </Text>
                        </View>
                    );
                })}
            </View>

            {!!busy && <View style={card}>
                <Text accessibilityLiveRegion="polite" style={{ ...body, fontWeight: '600' }}>{busy}…</Text>
                {!!loginAuthUrl && (
                    <Text style={hint}>
                        如果浏览器没有自动弹出，请打开授权页面完成登录：
                        <Text onPress={() => window.open(loginAuthUrl, '_blank', 'noopener')} style={{ color: '#2563eb', textDecorationLine: 'underline' }}>
                            打开官方登录页
                        </Text>
                    </Text>
                )}
                {mismatch?.code === 'account_mismatch' && !switchCancelRequested && (
                    <Pressable accessibilityRole="button" testID="local-dot-cancel-switch-btn" onPress={() => void cancelAccountSwitch()}
                        style={{ paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.divider, alignSelf: 'flex-start' }}>
                        <Text style={{ color: colors.text, fontSize: 13 }}>取消切换</Text>
                    </Pressable>
                )}
            </View>}

            {!busy && mismatch && (
                <View style={{ ...card, borderColor: '#d97706' }} testID={`local-dot-conflict-${mismatch.code}`}>
                    <Text style={{ ...body, fontWeight: '700', color: '#b45309' }}>
                        {mismatch.code === 'account_mismatch'
                            ? '当前电脑已绑定到另一个账号'
                            : mismatch.code === 'machine_mismatch'
                                ? '本机身份已变化'
                                : mismatch.code === 'directory_mismatch'
                                    ? '授权工作目录不一致'
                                    : '本机绑定状态不完整'}
                    </Text>
                    <Text style={body}>{hints[mismatch.code]}</Text>
                    <Text style={hint}>
                        {mismatch.code === 'account_mismatch'
                            ? `已绑定账号：${shortId(mismatch.data.worker.status?.userID)} · 当前登录账号：${shortId(account)} · 工作目录：${mismatch.data.worker.status?.projectMapping.effectiveProjectDir || '未配置'}`
                            : `本机 ID：${shortId(mismatch.data.worker.status?.machineID)} · 工作目录：${mismatch.data.worker.status?.projectMapping.effectiveProjectDir || '未配置'}`}
                    </Text>
                    {(mismatch.data.localHost?.inFlightCount ?? 0) > 0 && (
                        <Text accessibilityRole="alert" style={{ ...hint, color: '#dc2626', fontWeight: '600' }}>
                            检测到当前仍有 {mismatch.data.localHost?.inFlightCount} 个在途任务。切换账号或重置会先停止本机 Worker，请确认任务已收尾后再操作。
                        </Text>
                    )}
                    {mismatch.code === 'account_mismatch' && !showSwitchConfirm && !showResetConfirm && (
                        <View style={{ gap: 8 }}>
                            <Pressable testID="local-dot-switch-account-btn" accessibilityRole="button"
                                onPress={() => setShowSwitchConfirm(true)}
                                style={{ paddingVertical: 14, paddingHorizontal: 14, borderRadius: 11, backgroundColor: '#2358bd' }}>
                                <Text style={{ color: 'white', textAlign: 'center', fontSize: 16, fontWeight: '600' }}>切换到新账号</Text>
                            </Pressable>
                            <Pressable testID="local-dot-conflict-reset-btn" accessibilityRole="button"
                                onPress={() => setShowResetConfirm(true)}
                                style={{ paddingVertical: 10, paddingHorizontal: 14, borderRadius: 11, borderWidth: 1, borderColor: '#dc2626', backgroundColor: colors.surfaceHigh }}>
                                <Text style={{ color: '#dc2626', textAlign: 'center', fontSize: 14, fontWeight: '600' }}>恢复出厂设置</Text>
                            </Pressable>
                            <Pressable testID="local-dot-return-original-btn" accessibilityRole="button"
                                onPress={() => void returnToOriginalAccount()}
                                style={{ paddingVertical: 10, paddingHorizontal: 14, borderRadius: 11, borderWidth: 1, borderColor: colors.divider, backgroundColor: colors.surfaceHigh }}>
                                <Text style={{ color: colors.text, textAlign: 'center', fontSize: 14, fontWeight: '600' }}>返回原账号</Text>
                            </Pressable>
                        </View>
                    )}
                    {mismatch.code !== 'account_mismatch' && !showResetConfirm && (
                        <View style={{ gap: 8 }}>
                            <Pressable testID="local-dot-conflict-reset-btn" accessibilityRole="button"
                                onPress={() => setShowResetConfirm(true)}
                                style={{ paddingVertical: 10, paddingHorizontal: 14, borderRadius: 11, borderWidth: 1, borderColor: '#dc2626', backgroundColor: colors.surfaceHigh }}>
                                <Text style={{ color: '#dc2626', textAlign: 'center', fontSize: 14, fontWeight: '600' }}>恢复出厂设置</Text>
                            </Pressable>
                        </View>
                    )}
                    {showSwitchConfirm && mismatch.code === 'account_mismatch' && (
                        <View style={{ ...card, borderColor: '#2358bd', backgroundColor: colors.surfaceHigh }} testID="local-dot-switch-confirm">
                            <Text style={{ ...body, fontWeight: '600' }}>确认将这台电脑切换到当前新账号？</Text>
                            <Text style={hint}>• 将先停止本机 Worker，停用旧账号的本地实例绑定（备份隔离旧凭据/模型/状态，不删除旧账号云端历史）。</Text>
                            <Text style={hint}>• 新账号不会继承旧账号的会话、身份、密钥、模型配置或任务。</Text>
                            <Text style={hint}>• 切换过程中如取消或失败，原账号本地绑定保持不变。</Text>
                            <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                                <Pressable testID="local-dot-switch-confirm-btn" accessibilityRole="button"
                                    onPress={() => void switchToCurrentAccount()}
                                    style={{ paddingVertical: 10, paddingHorizontal: 14, borderRadius: 10, backgroundColor: '#2358bd' }}>
                                    <Text style={{ color: 'white', fontWeight: '600' }}>确认停用旧绑定并切换</Text>
                                </Pressable>
                                <Pressable accessibilityRole="button" onPress={() => setShowSwitchConfirm(false)}
                                    style={{ paddingVertical: 10, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1, borderColor: colors.divider }}>
                                    <Text style={{ color: colors.text }}>取消</Text>
                                </Pressable>
                            </View>
                        </View>
                    )}
                </View>
            )}

            {!busy && showResetConfirm && (
                <View style={{ ...card, borderColor: '#dc2626', backgroundColor: colors.surfaceHigh }} testID="local-dot-reset-confirm">
                    <Text style={{ ...body, fontWeight: '700', color: '#dc2626' }}>确认恢复出厂设置？</Text>
                    <Text style={hint}>仅清除当前 Happy 安装实例的本地数据：配对绑定、凭据、模型配置、Worker/Dot 状态与引导缓存。重置后将重新进入首次安装流程。</Text>
                    <Text style={hint}>不会删除：你的项目工作目录、个人 ~/.codex / ~/.claude 配置、其他 Happy 安装实例、以及任何云端账号与历史记录。</Text>
                    <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                        <Pressable testID="local-dot-reset-confirm-btn" accessibilityRole="button"
                            onPress={() => void runFactoryReset()}
                            style={{ paddingVertical: 10, paddingHorizontal: 14, borderRadius: 10, backgroundColor: '#dc2626' }}>
                            <Text style={{ color: 'white', fontWeight: '600' }}>确认重置本实例</Text>
                        </Pressable>
                        <Pressable accessibilityRole="button" onPress={() => setShowResetConfirm(false)}
                            style={{ paddingVertical: 10, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1, borderColor: colors.divider }}>
                            <Text style={{ color: colors.text }}>取消</Text>
                        </Pressable>
                    </View>
                </View>
            )}

            {!busy && enrollConflict && !mismatch && !showResetConfirm && (
                <View style={{ ...card, borderColor: '#d97706' }} testID="local-dot-enroll-conflict-card">
                    <Text accessibilityRole="alert" style={{ ...body, fontWeight: '700', color: '#b45309' }}>
                        登记编号已被占用（无需重置或重装）
                    </Text>
                    <Text style={body}>{hints[enrollConflict.code] ?? hints.WORKER_ALREADY_REGISTERED}</Text>
                    <Text style={hint}>
                        当前冲突编号：{enrollConflict.workerID || worker?.workerID || '未知'} · 将仅更新本机登记编号并重新发起审批，不会覆盖、删除或接管 Control 上原有记录，也不会影响项目目录与旧账号历史。
                    </Text>
                    <View style={{ gap: 8 }}>
                        {button('分配新登记编号并继续登记', () => void reenrollWithFreshWorkerId(), true, false, 'local-dot-reenroll-rotate-btn')}
                    </View>
                </View>
            )}

            {!!error && !mismatch && !enrollConflict && <View style={{ ...card, borderColor: '#dc2626' }}>
                <Text accessibilityRole="alert" style={{ ...body, color: '#dc2626' }}>{error}</Text>
            </View>}

            {!!state?.localHost?.lastPlanError?.message && !error && (
                <View style={{ ...card, borderColor: '#d97706' }}>
                    <Text accessibilityRole="alert" style={{ ...hint, color: '#b45309' }}>
                        最近一次对话决策失败：{state.localHost.lastPlanError.message}
                    </Text>
                </View>
            )}

            {!busy && worker && activeStep === 0 && (
                <View style={card} testID="local-dot-step-enable">
                    <Text style={body}>
                        一次确认即可完成本机连接、Control 登记、批准并启动本机 Worker（已完成的步骤会自动跳过）。
                    </Text>
                    <Text style={hint}>
                        默认沿用这台电脑上当前用户的可用权限，无需绑定项目。下方目录是任务的起始位置。执行器仍按自己的权限设置运行，可能要求确认。其他已登录你 Happy 账号的设备也可查看会话并派发任务。
                    </Text>
                    <Text style={{ ...body, fontWeight: '600' }}>默认工作目录</Text>
                    {worker.enrollment ? (
                        <Text selectable style={{ ...body, padding: 10, borderRadius: 8, backgroundColor: colors.surfaceHigh }}>
                            {worker.projectMapping.effectiveProjectDir}
                        </Text>
                    ) : (
                        input('例如 D:\\happy-workspace', projectDirInput, setProjectDirInput, false, 'local-dot-project-dir-input')
                    )}
                    <Text style={hint}>
                        状态：配对 {isPaired ? '✓' : '待完成'} · 登记批准 {isApproved ? '✓' : (worker.enrollment?.state || '待完成')} · Worker {isWorkerRunning ? '运行中 ✓' : (stopped ? '已手动停止' : '待启动')}
                    </Text>
                    {!isApproved && <>
                        <Text style={hint}>Codex 默认提供 Default、Read、Auto 和 Workspace（工作区沙箱内免询问）。以下授权允许账号在此机选用对应模式，请核对账号默认值。</Text>
                        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: allowCodexYolo }}
                            onPress={() => setAllowCodexYolo(value => !value)} style={{ paddingVertical: 8 }}>
                            <Text style={body}>{allowCodexYolo ? '☑' : '☐'} 允许选择 Codex yolo（全权限，无沙箱、无询问）</Text>
                        </Pressable>
                        <Text style={hint}>Claude 独立授权，需安装可用的 Claude Code。本机 Windows Dot 目前只派发 Codex。</Text>
                        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: allowClaudeModes }}
                            onPress={() => setAllowClaudeModes(value => !value)} style={{ paddingVertical: 8 }}>
                            <Text style={body}>{allowClaudeModes ? '☑' : '☐'} 允许 Claude 自动审查、自动接受编辑和计划模式</Text>
                        </Pressable>
                        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: allowClaudeBypass }}
                            onPress={() => setAllowClaudeBypass(value => !value)} style={{ paddingVertical: 8 }}>
                            <Text style={body}>{allowClaudeBypass ? '☑' : '☐'} 允许 Claude bypassPermissions（跳过权限询问）</Text>
                        </Pressable>
                    </>}
                    {!modelReady ? (
                        <>
                            {button(stopped ? '确认重启本机并登录 Codex（推荐）' : '同意并启用这台电脑，登录 Codex（推荐）', () => void runOfficialLogin('codex', { autoContinueDot: false }), true, false, 'local-dot-enable-codex-btn')}
                            {button(stopped ? '仅重新启动这台电脑（稍后配模型）' : '同意并先启用这台电脑', () => void enableComputerOnly(), false, false, 'local-dot-enable-only-btn')}
                        </>
                    ) : (
                        button(stopped ? '确认重新启动并继续' : '同意并启用这台电脑', () => void enableComputerOnly(), true, false, 'local-dot-enable-btn')
                    )}
                </View>
            )}

            {!busy && worker && activeStep === 1 && (
                <View style={card} testID="local-dot-step-model">
                    <Text style={body}>
                        这台电脑已启用并在线。连接一个可用模型后即可创建你的首个 Dot（内置 Codex 可直接用 ChatGPT 账号登录，免填 API Key）。
                    </Text>
                    {button('登录 Codex（推荐）', () => void runOfficialLogin('codex', { autoContinueDot: true }), true, false, 'local-dot-codex-login-primary-btn')}

                    {(claude?.installed || agy?.installed) && (
                        <View style={{ gap: 8, paddingTop: 4 }}>
                            <Text style={{ ...hint, fontWeight: '600' }}>本机自动发现的其他模型 CLI（自动复用已登录态，无需重复授权）</Text>
                            {claude?.installed && (
                                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                    <Text style={hint}>Claude Code：{claude.authenticated ? '已登录，可直接用于新会话 ✓' : '已安装，未登录'}</Text>
                                    {!claude.authenticated && button('登录 Claude', () => void runOfficialLogin('claude'), false, false, 'local-dot-claude-login-btn')}
                                </View>
                            )}
                            {agy?.installed && (
                                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                    <Text style={hint}>AGY (Antigravity)：{agy.authenticated ? '已登录，可直接用于新会话 ✓' : '已安装，未登录'}</Text>
                                    {!agy.authenticated && button('登录 AGY', () => void runOfficialLogin('agy'), false, false, 'local-dot-agy-login-btn')}
                                </View>
                            )}
                        </View>
                    )}

                    {worker.providers.profiles.filter(p => p.hasApiKey && p.protocol === 'openai-responses').map(p =>
                        button('复用已保存供应商：' + p.name + ' · ' + p.defaultModel, () => void connectApiKeyOrExisting('existing', p, false), false)
                    )}

                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                        {button(showApiKeyForm ? '收起 API Key 配置' : '使用 API Key 配置（DeepSeek / OpenAI / 自定义）', () => setShowApiKeyForm(v => !v), false, false, 'local-dot-toggle-apikey-btn')}
                        {button('完整供应商管理', () => window.location.assign('/settings/providers'), false, false, 'local-dot-open-providers-btn')}
                    </View>

                    {showApiKeyForm && (
                        <View style={{ gap: 10, paddingTop: 4 }}>
                            <Text style={hint}>填写支持 OpenAI Responses 的供应商，API Key 仅保存在本机当前用户私有目录。</Text>
                            {input('服务地址（例如 https://api.deepseek.com 或 https://api.openai.com/v1）', base, setBase, false, 'local-dot-apikey-base')}
                            {input('模型名称（例如 deepseek-flash）', model, setModel, false, 'local-dot-apikey-model')}
                            {input('API 密钥（sk-...）', key, setKey, true, 'local-dot-apikey-secret')}
                            {button('测试并绑定此 API Key', () => void connectApiKeyOrExisting('custom', undefined, false), false, !(base.trim() && model.trim() && key.trim()), 'local-dot-apikey-submit-btn')}
                        </View>
                    )}
                </View>
            )}

            {!busy && worker && activeStep === 2 && (
                <View style={card} testID="local-dot-step-create-dot">
                    <Text style={body}>
                        本机已就绪 · 模型：{profile ? `${profile.name} · ${profile.defaultModel}` : `Codex (${codex?.boundModel || '已登录'})`} · 目录：{worker.projectMapping.effectiveProjectDir}
                    </Text>
                    <Text style={{ ...body, fontWeight: '600' }}>Dot 名称</Text>
                    {input('个人助手', dotName, setDotName, false, 'local-dot-name-input')}
                    <Text style={{ ...body, fontWeight: '600' }}>职责说明</Text>
                    <TextInput
                        testID="local-dot-instruction-input"
                        accessibilityLabel="职责说明"
                        value={dotInstruction}
                        onChangeText={setDotInstruction}
                        multiline
                        editable={!busy}
                        style={{ ...body, borderWidth: 1, borderColor: colors.divider, padding: 12, borderRadius: 10, minHeight: 84 }}
                    />
                    {button('创建首个 Dot 并开始使用', () => void connectApiKeyOrExisting('existing', profile, true), true, !(dotName.trim() && dotInstruction.trim()), 'local-dot-create-btn')}
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                        {button('直接发起新会话', () => {
                            useNewSessionDraft.getState().setPath(worker.projectMapping.effectiveProjectDir);
                            localStorage.setItem('local-dot-intro-' + account, 'seen');
                            location.assign('/new');
                        })}
                        {button('切换模型 / 供应商', () => location.assign('/settings/providers'))}
                    </View>
                </View>
            )}

            {!busy && worker && activeStep === 3 && (
                <View style={card} testID="local-dot-step-ready">
                    <Text style={body}>
                        这台电脑、模型和本地 Dot 均已就绪（目录：{worker.projectMapping.effectiveProjectDir}）。
                    </Text>
                    {button('打开我的 Dot 开始使用', () => void connectApiKeyOrExisting('existing', profile, true), true, false, 'local-dot-open-assistant-btn')}
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                        {button('打开 Dots 工作台', () => {
                            localStorage.setItem('local-dot-intro-' + account, 'seen');
                            location.assign('/dots?workspace=' + encodeURIComponent(state!.localHost!.sessionId));
                        })}
                        {button('新建本地会话', () => {
                            useNewSessionDraft.getState().setPath(worker.projectMapping.effectiveProjectDir);
                            localStorage.setItem('local-dot-intro-' + account, 'seen');
                            location.assign('/new');
                        })}
                    </View>
                </View>
            )}

            {!busy && <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}>
                {button('刷新状态', () => void inspect(true).catch(e => warn(hints[e.message] ?? hints.host)))}
                {!mismatch && button('恢复出厂设置', () => setShowResetConfirm(true), false, false, 'local-dot-footer-reset-btn')}
                {button('高级设置', () => location.assign('/local-dot?advanced=1'))}
                {button('返回 Happy', () => { localStorage.setItem('local-dot-intro-' + account, 'seen'); location.assign('/'); })}
            </View>}
        </View>
    </ScrollView>;
}

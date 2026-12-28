import * as React from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { automationApprovalApi, type WorkerRegistrationItem } from '@/auth/automationApproval';
import { getServerUrl, isLocalDotWeb, openLocalClientSetup } from '@/sync/serverConfig';
import { storage, useProfile } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { requestDotsWorkspaceCommand, readDotsWorkspaceCommandReceipt, loadDotsWorkspaceCommandStates, saveDotsWorkspaceCommand, settleDotsWorkspaceCommand } from '@/sync/dotsWorkspaceCommand';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';

import { local, wait, type Host, type Local } from '@/sync/windowsDot';
import { StartLocalDot } from '@/components/dots/StartLocalDot';

export default function LocalDot() {
    const auth = useAuth();
    const { id } = useProfile();
    if (!isLocalDotWeb() || !auth.credentials?.token)
        return <Text onPress={() => window.location.assign('/')}>请从本机 Happy 网页登录后继续</Text>;
    if (!new URLSearchParams(location.search).has('advanced'))
        return <StartLocalDot key={id} account={id} token={auth.credentials.token} />;
    return <Setup key={id} account={id} token={auth.credentials.token} />;
}

function Setup({ account, token }: { account: string; token: string }) {
    const { theme: { colors } } = useUnistyles();
    const api = React.useMemo(() => automationApprovalApi(getServerUrl(), () => 'Bearer ' + token), [token]);
    const [state, setState] = React.useState<Local>();
    const [registration, setRegistration] = React.useState<WorkerRegistrationItem>();
    const [busy, setBusy] = React.useState('');
    const [error, setError] = React.useState('');
    const [name, setName] = React.useState('本机助理');
    const [instruction, setInstruction] = React.useState('负责整理我的工作、随记和文件，按要求派给本机 Worker 执行，核对结果并向我汇报。');
    const [pending, setPending] = React.useState(false);
    const [showResetConfirm, setShowResetConfirm] = React.useState(false);
    const [enrollConflict, setEnrollConflict] = React.useState(false);
    const active = React.useRef(true);
    const lastFocusProbeRef = React.useRef(0);
    const scope = (host: Host) => ({ serverUrl: getServerUrl(), workspaceId: host.workspaceId, sessionId: host.sessionId, encryption: sync.encryption });
    const unfinished = async (host: Host) => (await loadDotsWorkspaceCommandStates(scope(host)))
        .find(s => !s.result && s.command.action === 'create')?.command;
    const current = () => active.current && storage.getState().profile.id === account;
    const st = state?.worker.status;
    const host = state?.localHost;
    const codex = st?.executors.codex;
    const mismatch = st?.paired && account !== st.userID;
    const approved = registration?.state === 'approved';
    const failedProbe = state?.probeError;
    const step = !st?.paired || failedProbe || mismatch ? 0 : !approved ? 1 : !codex?.executable ? 2 : 3;

    async function run(label: string, action: () => Promise<void>) {
        setBusy(label); setError('');
        try { await action(); }
        catch (e) {
            const code = e instanceof Error ? e.message : '';
            const hints: Record<string, string> = {
                STATE_ACL_EPERM: '本机权限受损。请点下方「修复权限」后重试。',
                pairTimeout: '配对还在进行。请确认已接受连接并检查网络，然后刷新状态。如果关闭了确认页，请重新配对。',
                pairError: '本机没有完成配对。请检查网络后重新配对，或在本机控制台查看诊断。',
                DOT_PAIR_REQUIRED: '配对尚未完成，请稍候刷新。若更换账号，请在控制台明确换绑。',
                DOT_APPROVAL_REQUIRED: '请刷新并核对这台电脑的审批状态。',
                WORKER_ALREADY_REGISTERED: '当前登记编号在 Control 已有其他有效记录（可能是恢复出厂/换绑前遗留，或已被其他实例/账号占用）。不会覆盖、删除或接管旧记录；可点击「使用新登记编号重新登记」。',
                'ENROLL_REJECTED:WORKER_ALREADY_REGISTERED': '当前登记编号在 Control 已有其他有效记录（可能是恢复出厂/换绑前遗留，或已被其他实例/账号占用）。不会覆盖、删除或接管旧记录；可点击「使用新登记编号重新登记」。',
                WORKER_REGISTRATION_CONFLICT: '当前登记编号已有待审批记录，不会覆盖或接管旧申请。可先刷新核对，或点击「使用新登记编号重新登记」。',
                'ENROLL_REJECTED:WORKER_REGISTRATION_CONFLICT': '当前登记编号已有待审批记录，不会覆盖或接管旧申请。可先刷新核对，或点击「使用新登记编号重新登记」。',
                ENROLL_ID_STILL_CONFLICTS: '分配的新登记编号仍与 Control 现有记录冲突（可能涉及本机 machineID 重复）。已停止自动换号，请核对本机身份或执行恢复出厂设置。',
                OWNER_MISMATCH: '当前登记请求与登录账号不匹配，已拒绝提交。',
                'ENROLL_REJECTED:OWNER_MISMATCH': '当前登记请求与登录账号不匹配，已拒绝提交。',
                INVALID_PROOF: '本机签名校验失败，请检查系统时间是否准确后重试。',
                'ENROLL_REJECTED:INVALID_PROOF': '本机签名校验失败，请检查系统时间是否准确后重试。',
                PROOF_REPLAY: '登记请求已重复提交，请刷新状态核对。',
                'ENROLL_REJECTED:PROOF_REPLAY': '登记请求已重复提交，请刷新状态核对。',
                WORKER_RUNNING_BEFORE_REENROLL: '本机 Worker 仍在运行，请先停止 Worker 后再更换登记编号。',
                DOT_CODEX_REQUIRED: '请先完成 Codex 登录或绑定可用的模型。',
                mismatch: '登记指纹、机器或目录不一致。请到本机控制台核对，未批准任何申请。',
                login: 'Codex 尚未登录。请完成浏览器授权后刷新，也可以选择配置供应商。',
                host: '本地 Dot 尚未连接，请检查 Worker 和网络后刷新。无需重新登记。',
                create: '创建结果尚未确认。请刷新后查询回执，或到工作台核对待处理请求。',
            };
            setError(hints[code] ?? '操作未完成，请检查网络后刷新，或打开本机控制台查看诊断。');
        } finally { setBusy(''); }
    }

    async function refresh() {
        let data: Local = await local('status?probe=1');
        if (!data.probeError && !data.worker.status?.paired && data.pairState?.status === 'waiting') {
            setBusy('正在等待本机完成配对，请勿重复申请');
            for (let i = 0; i < 30 && current(); i++) {
                await wait(1500);
                if (!current()) return;
                const pair = await local('pair/status');
                if (pair.status !== 'waiting') break;
            }
            data = await local('status?probe=1');
            if (!data.worker.status?.paired && !data.probeError) {
                setState(data);
                throw Error(data.pairState?.status === 'error' ? 'pairError' : 'pairTimeout');
            }
        }
        setState(data); setRegistration(undefined);
        const worker = data.worker.status;
        if (data.probeError || !worker?.paired || worker.userID !== account || !worker.enrollment) return;
        const expected = worker.enrollment;
        const item = (await api.listWorkerRegistrations()).find(row => row.id === expected.id);
        if (!item) return;
        if (item.userID !== account || item.digest !== expected.digest || item.workerFingerprint !== expected.workerFingerprint
            || item.registration.id !== worker.workerID || item.registration.machineID !== worker.machineID
            || item.registration.projects.length !== 1 || item.registration.projects[0].directory !== worker.projectMapping.effectiveProjectDir)
            throw Error('mismatch');
        setRegistration(item);
        setEnrollConflict(false);
        if (item.state === 'approved' && data.localHost?.sessionId) {
            const command = await unfinished(data.localHost);
            setPending(!!command);
            if (command?.action === 'create') { setName(command.name); setInstruction(command.instruction); }
        }
    }
    React.useEffect(() => {
        active.current = true;
        if (account) void run('正在检查本机', refresh);
        return () => { active.current = false; };
    }, [account, api]);

    React.useEffect(() => {
        if (step !== 2 || busy) return;
        const onFocus = () => {
            if (!current()) return;
            const now = Date.now();
            if (now - lastFocusProbeRef.current < 30_000) return;
            lastFocusProbeRef.current = now;
            void run('正在检查模型配置', refresh);
        };
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, [step, busy, account, api]);

    async function pair() {
        const { connectUrl } = await local('pair/start', {});
        const url = new URL(connectUrl);
        if (url.origin !== location.origin || url.pathname !== '/terminal/connect') throw Error('pair');
        if (current()) location.replace(url.href);
    }
    async function login() {
        const started = await local('executor/login', { executor: 'codex', account });
        if (started.alreadyAuthenticated) {
            await refresh();
            return;
        }
        for (let i = 0; i < 90 && current(); i++) {
            await wait(2000);
            const data: Local = await local('status');
            if (data.codexLogin === 'pending') continue;
            await refresh();
            if (data.codexLogin === 'failed') throw Error('login');
            return;
        }
        throw Error('login');
    }
    async function start() {
        await local('dot/start', { account });
        for (let i = 0; i < 12 && current(); i++) {
            await wait(1800);
            const data: Local = await local('status');
            if (data.localHost?.error === 'STATE_ACL_EPERM') throw Error('STATE_ACL_EPERM');
            if (data.localHost?.sessionId && !data.localHost.error) { setState(data); return; }
        }
        throw Error('host');
    }
    async function create() {
        if (!host || !current()) return;
        const identity = scope(host);
        try {
            await sync.refreshDotsSessions(AbortSignal.timeout(15000));
            await sync.ensureSessionReady(host.sessionId);
            const binding = readTestloopDotsMetadata(storage.getState().sessions[host.sessionId]?.metadata);
            if (!current() || binding?.kind !== 'workspace' || binding.workspaceId !== host.workspaceId) throw Error();
            const command = await unfinished(host) ?? {
                schemaVersion: 1 as const, action: 'create' as const, requestId: window.crypto.randomUUID(), name: name.trim(), instruction: instruction.trim(),
            };
            const fresh = await saveDotsWorkspaceCommand(identity, command);
            setPending(true);
            if (!current()) return;
            let result = await (fresh ? requestDotsWorkspaceCommand : readDotsWorkspaceCommandReceipt)(host.sessionId, host.workspaceId, command);
            for (let i = 0; i < 5 && current() && ['queued', 'processing'].includes(result.status); i++) {
                await wait(1500);
                result = await readDotsWorkspaceCommandReceipt(host.sessionId, host.workspaceId, command);
            }
            await settleDotsWorkspaceCommand(identity, command, result);
            setPending(false);
            if (result.status === 'rejected') { setError('工作台拒绝了请求，请核对名称和职责后再试。'); return; }
            const dot = result.snapshot?.dots.find(d => d.id === command.requestId);
            if (result.status !== 'applied' || !dot) throw Error();
            await sync.refreshDotsSessions(AbortSignal.timeout(15000));
            if (current()) {
                window.localStorage.setItem('local-dot-intro-' + account, 'seen');
                location.replace('/session/' + encodeURIComponent(dot.sessionId));
            }
        } catch { throw Error('create'); }
    }
    const button = (title: string, action: () => void, primary = false) =>
        <Pressable accessibilityRole="button" disabled={!!busy} onPress={action}
            style={{ paddingHorizontal: 16, paddingVertical: 12, borderRadius: 10,
                opacity: busy ? 0.6 : 1, backgroundColor: primary ? '#2358bd' : colors.surface }}>
            <Text style={{ color: primary ? '#ffffff' : colors.text, fontWeight: '600' }}>{title}</Text>
        </Pressable>;
    const body = { color: colors.text, fontSize: 16, lineHeight: 25 };
    const field = { ...body, padding: 12, backgroundColor: colors.surface, borderColor: colors.divider, borderWidth: 1, borderRadius: 10 };
    const steps = ['配对本机', '批准执行机', '连接模型', '创建本地 Dot'];
    return <ScrollView contentContainerStyle={{ padding: 24, alignItems: 'center' }}>
        <View style={{ width: '100%', maxWidth: 600, gap: 18, paddingVertical: 24 }}>
            <Text style={{ color: colors.textSecondary }}>Windows　/　本地 Dot　　{step + 1} / 4</Text>
            <View style={{ flexDirection: 'row', gap: 6 }}>{steps.map((label, i) =>
                <View key={label} style={{ flex: 1, height: 4, backgroundColor: i <= step ? '#3973df' : colors.divider }} />)}</View>
            <Text style={{ ...body, fontSize: 26, lineHeight: 34, fontWeight: '600' }}>{steps[step]}</Text>
            {!account && <Text style={body}>正在读取当前 Happy 账号，请检查网络。</Text>}
            {failedProbe ? <Text style={body}>本机状态读取失败，请检查权限或在控制台查看诊断。</Text>
            : mismatch ? <Text style={body}>这台电脑已配对其他账号。请登录原账号，或在控制台确认换绑。</Text>
            : step === 0 && st ? <>
                <Text style={body}>把这台电脑连接到当前 Happy 账号。配对后，其他已登录设备也能查看它的会话。下一页请确认是你本人发起。</Text>
                {button(state?.pairState?.status === 'waiting' ? '重新配对' : '配对这台电脑', () => run('正在请求配对', pair), true)}
            </> : step === 1 ? <>
                <Text style={body}>本地 Dot 负责对话、决策和跟踪。批准后，Control 可将授权任务交给这台电脑的 Worker，按你的 Windows 用户权限执行。请只批准本人设备。</Text>
                <Text selectable style={field}>{st?.projectMapping.effectiveProjectDir}</Text>
                {registration?.state === 'pending' ? <>
                    <Text selectable style={body}>{registration.registration.name}{'\n'}已与本机核对指纹 {registration.workerFingerprint}</Text>
                    {button('批准本机执行任务', () => run('正在确认批准结果', async () => {
                        await api.approveWorkerRegistration(registration); await refresh();
                    }), true)}
                </> : <>
                    {button('向 Control 登记本机', () => run('正在登记', async () => {
                        try {
                            await local('worker/enroll', {});
                            setEnrollConflict(false);
                            await refresh();
                        } catch (err) {
                            const code = err instanceof Error ? err.message : '';
                            if (code === 'WORKER_ALREADY_REGISTERED'
                                || code === 'ENROLL_REJECTED:WORKER_ALREADY_REGISTERED'
                                || code === 'WORKER_REGISTRATION_CONFLICT'
                                || code === 'ENROLL_REJECTED:WORKER_REGISTRATION_CONFLICT') {
                                setEnrollConflict(true);
                            } else if (code === 'ENROLL_ID_STILL_CONFLICTS') {
                                setEnrollConflict(false);
                            }
                            throw err;
                        }
                    }), true)}
                    {enrollConflict && button('使用新登记编号重新登记', () => run('正在分配新编号并重新登记', async () => {
                        try {
                            await local('worker/enroll', { rotateWorkerId: true });
                            setEnrollConflict(false);
                            await refresh();
                        } catch (err) {
                            const code = err instanceof Error ? err.message : '';
                            if (code === 'ENROLL_ID_STILL_CONFLICTS') setEnrollConflict(false);
                            throw err;
                        }
                    }), false)}
                </>}
            </> : step === 2 ? <>
                <Text style={body}>{codex?.authenticated ? '已检测到登录，暂时读不到模型，请检查网络后刷新。' : '内置 Codex 可用你的 ChatGPT 账号登录。也可以绑定支持 Responses 的供应商，模型调用按你的账号计费。'}</Text>
                {button('登录内置 Codex', () => run('请在浏览器完成 Codex 登录，完成后自动检查', login), true)}
                {button('配置模型供应商', () => window.open('/settings/providers', '_blank', 'noopener'))}
            </> : step === 3 ? <>
                <Text style={body}>已批准本机执行任务 · Codex {codex?.boundModel || '已就绪'}。本机 Worker 退出时，本地 Dot 会随之停止。</Text>
                {!host?.sessionId ? button(state?.launcherIntent.workerDesired === 'stopped' ? '重新启动 Worker 与本地 Dot' : '启动本地 Dot 与 Worker',
                    () => run('正在启动本机工作台', start), true) : <>
                    {host.error && <Text style={body}>正在恢复本机连接或任务回执，请检查网络后刷新。</Text>}
                    {(pending || host.count > 0) && button('打开本机工作台', () => location.assign('/dots?workspace=' + host.sessionId), true)}
                    <Text style={body}>名称</Text>
                    <TextInput editable={!pending} accessibilityLabel="名称" maxLength={80} value={name} onChangeText={setName} style={field} />
                    <Text style={body}>职责</Text>
                    <TextInput editable={!pending} accessibilityLabel="职责" multiline maxLength={2000} value={instruction} onChangeText={setInstruction} style={[field, { minHeight: 104 }]} />
                    <Text style={body}>创建后可以直接说「请派本机 Worker 只读列出工作目录的文件名，回报结果」。如需授权，请在执行会话核对命令。</Text>
                    {!!name.trim() && !!instruction.trim() && button(pending ? '查询创建回执' : '创建并打开对话', () => run('正在创建本地 Dot', create), true)}
                </>}
            </> : null}
            {!!busy && <Text accessibilityLiveRegion="polite" style={body}>{busy}…</Text>}
            {!!error && <Text accessibilityRole="alert" style={[body, { color: '#c44e3a' }]}>{error}</Text>}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {button('刷新状态', () => run('正在检查', refresh))}
                {failedProbe && button('修复权限', () => run('正在修复', async () => { await local('repair-acl', {}); await refresh(); }))}
                {button('恢复出厂设置', () => setShowResetConfirm(true))}
                {button('本机控制台', openLocalClientSetup)}
                {button('返回 Happy', () => { localStorage.setItem('local-dot-intro-' + account, 'seen'); location.assign('/'); })}
            </View>
            {showResetConfirm && (
                <View style={{ padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#dc2626', backgroundColor: colors.surface, gap: 8 }}>
                    <Text style={{ ...body, fontWeight: '700', color: '#dc2626' }}>确认恢复出厂设置？</Text>
                    <Text style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 20 }}>
                        仅清除当前 Happy 安装实例的本地配对、凭据、模型配置与 Worker/Dot 状态。不影响项目目录、个人 ~/.codex / ~/.claude 配置、其他 Happy 实例与云端历史。
                    </Text>
                    <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                        {button('确认重置本实例', () => run('正在重置本实例', async () => {
                            await local('factory-reset', { confirm: 'FACTORY_RESET' });
                            setShowResetConfirm(false);
                            localStorage.removeItem('local-dot-intro-' + account);
                            location.replace('/local-dot');
                        }), true)}
                        {button('取消', () => setShowResetConfirm(false))}
                    </View>
                </View>
            )}
        </View>
    </ScrollView>;
}

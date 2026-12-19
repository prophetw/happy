import * as React from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { automationApprovalApi } from '@/auth/automationApproval';
import { useConnectTerminal } from '@/hooks/useConnectTerminal';
import { getServerUrl } from '@/sync/serverConfig';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { local, personalAssistant, preferredProfile, verifyComputer, verifyRegistration, wait, type Local, type Host, type Profile } from '@/sync/windowsDot';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';
import { readDotsWorkspace } from '@/sync/dotsWorkspaceRead';
import { requestDotsWorkspaceCommand, readDotsWorkspaceCommandReceipt, loadDotsWorkspaceCommandStates,
    saveDotsWorkspaceCommand, settleDotsWorkspaceCommand } from '@/sync/dotsWorkspaceCommand';

async function assistant(host: Host, check: () => void) {
    const scope = { serverUrl: getServerUrl(), workspaceId: host.workspaceId, sessionId: host.sessionId, encryption: sync.encryption };
    await sync.ensureSessionReady(host.sessionId);
    const meta = readTestloopDotsMetadata(storage.getState().sessions[host.sessionId]?.metadata);
    if (meta?.kind !== 'workspace' || meta.workspaceId !== host.workspaceId) throw Error('mismatch');
    const snapshot = await readDotsWorkspace(host.sessionId, { schemaVersion: 1, action: 'list',
        workspaceId: host.workspaceId, requestId: crypto.randomUUID() });
    const command = personalAssistant(host.workspaceId);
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
    DOT_INTENT_CHANGED: '运行状态已变化，请重新检查后确认是否启动。',
    stopped: '本机已手动停止。需要继续时，请确认重新启动。',
    pair: '配对未完成。请检查网络，稍后重试。如果已有请求，请等待该请求结束。',
    approval: '登记未获确认。请在高级设置核对本机审批状态，再重试。',
    create: '还未确认助手状态。请重试以查询原请求，或到高级设置查看本机工作台。',
    model: '模型连接失败。请检查地址、模型名称、密钥和额度，或选择其他模型。',
    login: '尚未完成 Codex 登录。请完成浏览器授权后重试，也可以填写模型配置。',
    STATE_ACL_EPERM: '本机权限异常。请在高级设置中修复权限后重试。',
    DOT_CODEX_REQUIRED: 'Codex 暂时无法使用此模型。请检查登录、网络和模型权限。',
    host: '本机助手还未连上。请检查网络和本机运行状态后重试，无需重复配对。',
};

export function StartLocalDot({ account, token }: { account: string; token: string }) {
    const { theme: { colors } } = useUnistyles();
    const { processAuthUrl } = useConnectTerminal({ onError: () => {} });
    const [state, set] = React.useState<Local>();
    const [busy, progress] = React.useState('正在检查本机');
    const [error, warn] = React.useState('');
    const [change, showModels] = React.useState(false);
    const [base, setBase] = React.useState('');
    const [model, setModel] = React.useState('');
    const [key, setKey] = React.useState('');
    const alive = React.useRef(false);
    const lock = React.useRef(false);
    const check = () => {
        if (!alive.current || !account || new URL(getServerUrl()).origin !== location.origin || storage.getState().profile.id !== account) throw Error('mismatch');
    };
    const api = automationApprovalApi(getServerUrl(), () => { check(); return 'Bearer ' + token; });
    const inspect = async (probe = false): Promise<Local> => {
        check();
        const data: Local = await local(probe ? 'status?probe=1' : 'status');
        check();
        if (data.probeError || !data.worker.status) throw Error(data.probeError?.code || 'host');
        verifyComputer(state ?? data, data, account);
        set(data);
        return data;
    };
    React.useEffect(() => {
        alive.current = true;
        if (account) sessionStorage.setItem('dot-visit-' + account, '1');
        if (account) void inspect(true).then(async data => {
            const st = data.worker.status!;
            if (!st.executors.codex.executable && !preferredProfile(st)) showModels(true);
            else if (new URLSearchParams(location.search).has('resume') && st.paired && data.localHost?.count
                && !data.localHost.error && data.launcherIntent.workerDesired !== 'stopped') {
                const session = await assistant(data.localHost, check);
                check();
                location.replace('/session/' + encodeURIComponent(session));
            }
        }).catch(e => warn(hints[e.message] ?? hints.host)).finally(() => progress(''));
        return () => { alive.current = false; };
    }, [account, token]);

    async function authorize(data: Local) {
        let worker = data.worker.status!;
        if (!worker.paired) {
            progress('正在连接这台电脑');
            if (data.pairState?.status === 'waiting') throw Error('pair');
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
            worker = (await inspect()).worker.status!;
            if (!worker.paired) throw Error('pair');
        }
        progress('正在核对本机和工作目录');
        if (!worker.enrollment) {
            check();
            const submitted = await local('worker/enroll', {});
            worker = (await inspect()).worker.status!;
            if (!submitted.enrollment?.id || worker.enrollment?.id !== submitted.enrollment.id) throw Error('mismatch');
        }
        const identity = data.worker.registration.publicKey;
        const match = (await api.listWorkerRegistrations()).find(r => r.id === worker.enrollment?.id);
        let item = await verifyRegistration(worker, identity, match);
        if (item.state === 'pending') {
            check();
            item = await verifyRegistration(worker, identity, await api.approveWorkerRegistration(item));
        }
        if (item.state !== 'approved') throw Error('approval');
    }

    async function connect(mode: 'existing' | 'login' | 'custom', selected?: Profile) {
        if (!state || lock.current) return;
        lock.current = true;
        progress('正在检查本机');
        warn('');
        try {
            const data = await inspect();
            const intent = state.launcherIntent;
            if (data.launcherIntent.workerDesired === 'stopped' && (intent.workerDesired !== 'stopped' || data.launcherIntent.updatedAt !== intent.updatedAt)) throw Error('stopped');
            await authorize(data);
            check();
            progress('正在验证模型连接');
            const current = (await inspect()).worker.status!;
            const codex = current.executors.codex;
            if (mode === 'login') {
                if (codex.boundProviderId) throw Error('login');
                await local('codex/login', { account });
                progress('请在浏览器完成 Codex 登录');
                for (let i = 0; i < 95; i++) {
                    await wait(2000);
                    const next = await inspect();
                    if (next.codexLogin !== 'pending') break;
                }
                if (!(await inspect(true)).worker.status!.executors.codex.executable) throw Error('login');
            } else {
                const profile = selected ?? preferredProfile(current);
                if (!selected && mode === 'existing' && profile?.id !== preferredProfile(state.worker.status!)?.id) throw Error('model');
                if (mode === 'custom' || profile) {
                    const payload = mode === 'custom' ? { id: 'dot-' + crypto.randomUUID(), name: model.trim(), preset: 'custom',
                        protocol: 'openai-responses', baseUrl: base.trim(), defaultModel: model.trim(), models: [model.trim()], apiKey: key.trim(), bindToHarness: 'codex' }
                        : { profileId: profile!.id, baseUrl: profile!.baseUrl, protocol: profile!.protocol, defaultModel: profile!.defaultModel };
                    try {
                        await local('providers/test', payload);
                        check();
                        if (mode === 'custom') {
                            await local('providers', payload);
                            setKey('');
                        } else if (codex.boundProviderId !== profile!.id) await local('providers/bind', { harness: 'codex', profileId: profile!.id });
                    } catch { throw Error('model'); }
                } else if (!codex.executable || codex.boundProviderId) throw Error('model');
            }
            progress('正在启动本机助手');
            let ready = await inspect();
            if (!ready.localHost?.sessionId) {
                check();
                await local('dot/start', { account, expectedIntent: intent });
            }
            for (let i = 0; i < 30 && (!ready.localHost?.sessionId || ready.localHost.error); i++) {
                await wait(1200);
                ready = await inspect();
            }
            if (!ready.localHost?.sessionId || ready.localHost.error) throw Error('host');
            progress('正在打开个人助手');
            const session = await assistant(ready.localHost, check);
            await sync.ensureSessionReady(session);
            check();
            localStorage.setItem('local-dot-intro-' + account, 'seen');
            location.replace('/session/' + encodeURIComponent(session));
        } catch (e) {
            const code = e instanceof Error ? e.message : '';
            if (['model', 'login', 'DOT_CODEX_REQUIRED'].includes(code)) showModels(true);
            warn(hints[code] ?? '操作未完成，请检查网络后重试。需要核对运行状态时可打开高级设置。');
        } finally { progress(''); lock.current = false; }
    }

    const worker = state?.worker.status;
    const profile = worker && preferredProfile(worker);
    const codex = worker?.executors.codex;
    const stopped = state?.launcherIntent.workerDesired === 'stopped';
    const body = { color: colors.text, fontSize: 16, lineHeight: 24 };
    const hint = { color: colors.textSecondary, fontSize: 14, lineHeight: 22 };
    const button = (label: string, action: () => void, main = false, disabled = false) =>
        <Pressable key={label} accessibilityRole="button" disabled={!!busy || disabled} onPress={action}
            style={{ padding: main ? 15 : 9, borderRadius: 12, opacity: disabled ? 0.5 : 1, backgroundColor: main ? '#2358bd' : colors.surface }}>
            <Text style={{ color: main ? 'white' : colors.text, textAlign: 'center', fontSize: 16, fontWeight: '600' }}>{label}</Text>
        </Pressable>;
    const input = (label: string, value: string, update: (v: string) => void, secret = false) =>
        <TextInput key={label} accessibilityLabel={label} placeholder={label} value={value} editable={!busy}
            secureTextEntry={secret} onChangeText={update} autoCapitalize="none" autoCorrect={false}
            placeholderTextColor={colors.input.placeholder}
            style={{ ...body, borderWidth: 1, borderColor: colors.divider, padding: 12, borderRadius: 10 }} />;
    const confirm = stopped ? '确认重新启动' : !worker?.paired || !worker.enrollment ? '同意并启用本机' : '确认并继续';
    return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 24, alignItems: 'center', flexGrow: 1, justifyContent: 'center' }}>
        <View style={{ width: '100%', maxWidth: 520, gap: 14 }}>
            <Text style={hint}>Happy　/　Windows</Text>
            <Text style={{ ...body, fontSize: 30, lineHeight: 38, fontWeight: '700' }}>开始使用 Dot</Text>
            {worker && <>
                <Text style={body}>Dot 负责对话、记忆和待办。确认后会连接当前账号，登记并批准这台电脑，启动本地助手。其他已登录设备也可访问会话、派发任务。</Text>
                <Text style={hint}>Worker 以你的 Windows 权限执行，默认工作目录为{worker.projectMapping.effectiveProjectDir}。请逐次核对命令后再授权。</Text>
                <Text style={hint}>会话经远端服务同步。对话、相关记忆与任务内容会发送给所选模型，连接测试与使用可能按你的账号计费。</Text>
                {stopped && <Text style={body}>你已手动停止本机，确认后才会重新启动。</Text>}
            </>}
            {!!busy && <Text accessibilityLiveRegion="polite" style={body}>{busy}…</Text>}
            {!!error && <Text accessibilityRole="alert" style={{ ...body, color: '#bc4538' }}>{error}</Text>}
            {!busy && worker && (change ? <>
                <Text style={{ ...body, fontWeight: '600' }}>选择模型</Text>
                {!codex?.boundProviderId && button(confirm + '，登录 Codex', () => connect('login'))}
                {worker.providers.profiles.filter(p => p.hasApiKey && p.protocol === 'openai-responses').map(p =>
                    button(confirm + '，使用 ' + p.name + ' · ' + p.defaultModel, () => connect('existing', p)))}
                <Text style={hint}>或连接支持 Responses 的供应商，密钥保存在本机。</Text>
                {input('服务地址（含 /v1）', base, setBase)}
                {input('模型名称', model, setModel)}
                {input('API 密钥', key, setKey, true)}
                {button(confirm + '，测试并使用此模型', () => connect('custom'), true, !(base.trim() && model.trim() && key.trim()))}
                {(profile || codex?.executable) && button('返回当前模型', () => showModels(false))}
            </> : <>
                <Text style={body}>使用 {profile ? profile.name + ' · ' + profile.defaultModel : '已登录的 Codex'}</Text>
                {button(confirm, () => connect('existing'), true)}
                {button('切换模型', () => showModels(true))}
            </>)}
            {!busy && <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center' }}>
                {error && button('重新检查', () => location.reload())}
                {button('高级设置', () => location.assign('/local-dot?advanced=1'))}
                {button('返回 Happy', () => { localStorage.setItem('local-dot-intro-' + account, 'seen'); location.assign('/'); })}
            </View>}
        </View>
    </ScrollView>;
}

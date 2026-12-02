import * as React from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { randomUUID } from 'expo-crypto';
import { z } from 'zod';
import { useUnistyles } from 'react-native-unistyles';
import {
    workspaceDiscardRequestSchema, workspaceDiscardTaskSchema, workspaceMutationResultSchema,
    type WorkspaceDiscardTask, type WorkspaceTicket,
} from '@slopus/happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import { storage } from '@/sync/storage';
import { readDotWorkDiscardTarget, type DotWorkDiscardBinding, type DotWorkDiscardTarget } from '@/sync/dotsWorkspaceRead';
import { WorkspaceManagerError, workspaceManagerClient, workspaceManagerRpcClient } from '@/sync/workspaceManagement';
import { workspaceReason } from './WorkspaceReclaimNotice';

const attemptSchema = z.strictObject({
    request: workspaceDiscardRequestSchema,
    task: workspaceDiscardTaskSchema,
    phase: z.enum(['pending','released','done']),
});
type Attempt = z.infer<typeof attemptSchema>;
const sameTask = (a: WorkspaceDiscardTask, b: WorkspaceDiscardTask) =>
    a.queueID === b.queueID && a.requestID === b.requestID && a.sessionID === b.sessionID;
const sameTarget = (a: DotWorkDiscardTarget, b: DotWorkDiscardTarget) =>
    a.machineID === b.machineID && a.projectID === b.projectID && sameTask(a.task,b.task);

export function DotWorkDiscard({ binding, workspaceSessionId, accountScope, token, current, hasBinding, dismissed, dismiss, onReleased }: {
    binding: DotWorkDiscardBinding; workspaceSessionId: string; accountScope: string; token: string;
    current: () => boolean; hasBinding: boolean; dismissed: boolean;
    dismiss: (task: WorkspaceDiscardTask) => Promise<unknown>;
    onReleased: () => void;
}) {
    const { theme: { colors } } = useUnistyles();
    const scopeKey = 'dot-work-discard:'+JSON.stringify([accountScope, workspaceSessionId, binding.workspaceId, binding.dotId, binding.dotSessionId, binding.taskId]);
    const [attempt, setAttempt] = React.useState<Attempt | null>(null);
    const [ready, setReady] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [preview, setPreview] = React.useState<{ target: DotWorkDiscardTarget; ticket: WorkspaceTicket; project: string }>();
    const lock = React.useRef(false);
    const active = React.useRef(false);
    const authority = React.useRef(current);
    authority.current = current;
    const valid = () => active.current && authority.current();
    React.useEffect(() => {
        if (attempt && attempt.phase!=='pending' && current()) onReleased();
    },[attempt?.phase,current,onReleased]);
    React.useEffect(() => {
        active.current = true;
        let canceled = false;
        void AsyncStorage.getItem(scopeKey).then(raw => {
            if (!canceled && raw !== null) setAttempt(attemptSchema.parse(JSON.parse(raw)));
        }).catch(() => {
            if (!canceled) setError('本机无法读取原操作回执。请检查设备存储后重新打开。');
        }).finally(() => { if (!canceled) setReady(true); });
        return () => { canceled = true; active.current = false; };
    },[scopeKey]);

    const owner = (machineID: string) => {
        if (Platform.OS === 'web') return workspaceManagerClient(token,valid);
        if (!storage.getState().machines[machineID]) throw Error('WORKSPACE_MACHINE_UNAVAILABLE');
        return workspaceManagerRpcClient(machineID,valid,(id,method,request)=>apiSocket.machineRPC(id,method,request));
    };
    const persist = async (value: Attempt | null) => {
        if (value) await AsyncStorage.setItem(scopeKey,JSON.stringify(value));
        else await AsyncStorage.removeItem(scopeKey);
        if (valid()) setAttempt(value);
    };
    const run = async (work: () => Promise<void>) => {
        if (!valid() || lock.current || !ready) return;
        lock.current = true;
        setBusy(true);
        setError(undefined);
        try { await work(); }
        catch(cause) {
            if (valid()) setError(workspaceReason(cause instanceof Error ? cause.message : 'WORKSPACE_RESULT_UNKNOWN'));
        } finally {
            lock.current = false;
            if (valid()) setBusy(false);
        }
    };
    const readTarget = () => readDotWorkDiscardTarget(workspaceSessionId,randomUUID(),binding);
    const prepare = () => void run(async()=>{
        const { target, dismissed: alreadyHidden } = await readTarget();
        if (!target || alreadyHidden || !valid()) throw Error('WORKSPACE_TASK_DISCARD_BINDING');
        const client=owner(target.machineID);
        const catalog=await client.catalog();
        if (catalog.machineID!==target.machineID) throw Error('WORKSPACE_SCOPE_DENIED');
        const project=catalog.projects.find(project=>project.id===target.projectID);
        if (!project) throw Error('WORKSPACE_SCOPE_DENIED');
        if (!project.allowApply || !project.allowDiscard) {
            setError('此项目未授权永久删除工作区。仍可普通移出待办。');
            return;
        }
        if (!catalog.taskDiscard) {
            setError('此执行电脑的 Workspace Owner 尚未提供按失败任务删除。');
            return;
        }
        const ticket=await client.plan({ action:'task-discard-plan',...target });
        if (valid()) setPreview({ target,ticket,project:project.name });
    });
    const reconcile = async (entry: Attempt, submit: boolean) => {
        const { request, task }=entry;
        const client=owner(request.machineID);
        const readReceipt=async()=>workspaceMutationResultSchema.parse(await client.result({action:'result',
            machineID:request.machineID,projectID:request.projectID,workspaceID:request.workspaceID,operationID:request.operationID,task}));
        let state=await readReceipt();
        if (submit && entry.phase==='pending' && state.status!=='settled' && valid()) {
            const latest=await readTarget();
            if (!latest.target || !sameTarget(latest.target,{machineID:request.machineID,projectID:request.projectID,task}) || !valid())
                throw Error('WORKSPACE_TASK_DISCARD_BINDING');
            try { await client.mutate(request); }
            catch(cause) {
                state=await readReceipt();
                if (cause instanceof WorkspaceManagerError && cause.rejected && !state.receipt
                    && (state.status==='settled'||cause.message==='WORKSPACE_PLAN_EXPIRED_OR_BLOCKED')) {
                    await persist(null);
                    throw cause;
                }
            }
            state=await readReceipt();
        }
        if (!valid()) return;
        if (state.status!=='settled' || state.receipt?.state!=='removed') {
            if (state.status==='settled' && entry.phase==='pending') await persist(null);
            throw Error(state.error ?? state.receipt?.reason ?? 'WORKSPACE_RESULT_UNKNOWN');
        }
        if (state.receipt.planID!==request.confirmedPlanID || state.receipt.retainedRef!=='') throw Error('WORKSPACE_RESULT_UNKNOWN');
        if (!valid()) return;
        if (entry.phase!=='released') await persist({ ...entry,phase:'released' });
        if (!valid()) return;
        try {
            if (await dismiss(task)!=='dismissed') throw Error('hosted_task_discard_binding_changed');
            await persist({ ...entry,phase:'done' });
        } catch {
            if (valid()) setError('工作区已释放，尚未确认移出待办。可以单独补办移出。');
        }
    };
    const confirm = () => void run(async()=>{
        if (!preview) return;
        const { target,ticket }=preview;
        const latest=await readTarget();
        if (!valid()||latest.dismissed||!latest.target||!sameTarget(latest.target,target)) throw Error('WORKSPACE_TASK_DISCARD_BINDING');
        if (!ticket.plan.eligible||Date.now()>=ticket.plan.expiresAt) throw Error('WORKSPACE_PLAN_EXPIRED_OR_BLOCKED');
        const cached=await AsyncStorage.getItem(scopeKey);
        if (cached) {
            const existing=attemptSchema.parse(JSON.parse(cached));
            setPreview(undefined);
            setAttempt(existing);
            if (existing.phase!=='done') await reconcile(existing,false);
            return;
        }
        if (!valid()) return;
        const entry:Attempt={ phase:'pending',task:target.task, request:{ action:'discard',
            machineID:target.machineID,projectID:target.projectID,workspaceID:ticket.plan.workspaceID,
            operationID:randomUUID(),ticket:ticket.ticket,confirmedPlanID:ticket.plan.id } };
        await persist(entry);
        if (!valid()) return;
        setPreview(undefined);
        await reconcile(entry,true);
    });
    const button = (label:string, onPress:()=>void, danger=false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled:busy||!ready }}
            onPress={onPress} disabled={busy||!ready} style={{ minHeight:44, justifyContent:'center', alignSelf:'flex-start',
                paddingHorizontal:12, borderRadius:9, opacity:busy||!ready?0.5:1, backgroundColor:danger?'#973b37':colors.surfaceHigh }}>
            <Text style={{color:danger?'#fff':colors.text,fontWeight:'600'}}>{label}</Text>
        </Pressable>;
    const text={color:colors.textSecondary,lineHeight:22};
    if (!hasBinding && !attempt && ready)
        return dismissed ? null : <Text style={text}>没有可核实的专属工作区绑定。仍可普通移出待办。</Text>;
    return <View style={{ gap:8 }} testID="dot-work-discard">
        {error && <Text accessibilityRole="alert" style={text}>{error}</Text>}
        {busy && <Text accessibilityLiveRegion="polite" style={text}>正在核对工作区与原回执…</Text>}
        {attempt ? <>
            <Text style={text} accessibilityLiveRegion="polite">
                {attempt.phase==='done' ? '工作区已释放。恢复待办不会重建检出。'
                    : attempt.phase==='released' ? '工作区已释放，等待补办移出。' : '永久删除已确认，等待 Owner 回执。'}
            </Text>
            <Text selectable style={text}>Owner 回执 · {attempt.request.operationID}</Text>
            {attempt.phase==='released' && button('仅补办移出待办',()=>void run(()=>reconcile(attempt,false)))}
            {attempt.phase==='pending' && <View style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>
                {button('核对释放回执',()=>void run(()=>reconcile(attempt,false)))}
                {button('继续原删除请求',()=>void run(()=>reconcile(attempt,true)))}
            </View>}
        </> : preview ? <View style={{gap:8,padding:12,borderWidth:1,borderColor:colors.divider,borderRadius:10}}>
            <Text accessibilityRole="header" style={{color:colors.text,fontWeight:'600'}}>移出待办并永久删除工作区</Text>
            <Text style={text}>{preview.project}</Text>
            {preview.ticket.plan.eligible && preview.ticket.plan.discardTarget && preview.ticket.plan.branch ? <>
                <Text selectable style={text}>检出目录 · {preview.ticket.plan.discardTarget.directory}</Text>
                <Text selectable style={text}>专属临时目录 · {preview.ticket.plan.discardTarget.temporaryDirectory}</Text>
                <Text selectable style={text}>本地任务分支 · {preview.ticket.plan.branch}</Text>
                <Text style={text}>将丢弃该检出、暂存和未提交改动、专属临时文件及上述本地分支。Owner 确认释放后才移出待办。原回报与回执仍可查看。</Text>
                {button('确认删除并移出待办',confirm,true)}
            </> : preview.ticket.plan.reasons.map(reason=><Text key={reason} style={text}>{workspaceReason(reason)}</Text>)}
            {button('返回',()=>setPreview(undefined))}
        </View> : !dismissed && hasBinding && button('移出待办并删除工作区',prepare)}
    </View>;
}

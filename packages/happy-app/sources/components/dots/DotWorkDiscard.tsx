import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { randomUUID } from 'expo-crypto';
import { z } from 'zod';
import { useUnistyles } from 'react-native-unistyles';
import {
    workspaceDiscardCreateSchema, workspaceDiscardRequestSchema, workspaceDiscardTaskSchema, workspaceMutationResultSchema,
    workspaceScheduleDiscardRequestSchema, type WorkspaceDiscardCreate, type WorkspaceDiscardTask, type WorkspaceTicket,
} from '@slopus/happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import { readDotWorkDiscardTarget, type DotWorkDiscardBinding, type DotWorkDiscardTarget } from '@/sync/dotsWorkspaceRead';
import { WorkspaceManagerError, workspaceManagerRpcClient } from '@/sync/workspaceManagement';
import { workspaceReason } from './WorkspaceReclaimNotice';

const attemptSchema = z.strictObject({
    request: z.union([workspaceDiscardRequestSchema, workspaceScheduleDiscardRequestSchema]),
    task: workspaceDiscardTaskSchema.optional(),
    create: workspaceDiscardCreateSchema.optional(),
    phase: z.enum(['pending','released','done']),
});
type Attempt = z.infer<typeof attemptSchema>;
const sameTask = (a?: WorkspaceDiscardTask, b?: WorkspaceDiscardTask) =>
    a?.grantID === b?.grantID && a?.state === b?.state && a?.queueID === b?.queueID && a?.requestID === b?.requestID && a?.sessionID === b?.sessionID;
const sameCreate = (a?: WorkspaceDiscardCreate, b?: WorkspaceDiscardCreate) =>
    a?.grantID === b?.grantID && a?.state === b?.state && a?.createRequestID === b?.createRequestID && a?.sessionID === b?.sessionID;
const sameTarget = (a: DotWorkDiscardTarget, b: DotWorkDiscardTarget) =>
    a.machineID === b.machineID && a.projectID === b.projectID && sameTask(a.task, b.task) && sameCreate(a.create, b.create);

export function DotWorkDiscard({ binding, workspaceSessionId, accountScope, current, hasBinding, dismissed, dismiss, onReleased, failed = true }: {
    binding: DotWorkDiscardBinding; workspaceSessionId: string; accountScope: string;
    current: () => boolean; hasBinding: boolean; dismissed: boolean; failed?:boolean;
    dismiss: (task?: WorkspaceDiscardTask) => Promise<unknown>;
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

    const owner = (machineID: string) => workspaceManagerRpcClient(machineID,valid,
        (id,method,request)=>apiSocket.machineRPC(id,method,request));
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
        if (!project) throw Error('WORKSPACE_DISCARD_PROJECT_UNAVAILABLE');
        if (!project.allowApply) {
            setError('此项目暂未开启工作区操作。你仍可普通移出待办。');
            return;
        }
        if (!catalog.taskDiscard) {
            setError('此执行电脑的 Workspace Owner 尚未提供按原任务回执删除。');
            return;
        }
        const ticket = target.task
            ? await client.plan({ action:'task-discard-plan', machineID:target.machineID, projectID:target.projectID, task:target.task })
            : await client.plan({ action:'create-discard-plan', machineID:target.machineID, projectID:target.projectID, create:target.create! });
        if (valid()) setPreview({ target,ticket,project:project.name });
    });
    const reconcile = async (entry: Attempt) => {
        const { request, task, create }=entry;
        const state=workspaceMutationResultSchema.parse(await owner(request.machineID).result({action:'result',
            machineID:request.machineID,projectID:request.projectID,workspaceID:request.workspaceID,operationID:request.operationID,
            ...(task ? { task } : {}), ...(create ? { create } : {})}));
        if (!valid()) return;
        if (state.status==='pending') throw Error(request.action==='schedule-discard' ? 'scheduled_after_task_end' : 'WORKSPACE_DISCARD_PENDING');
        if (state.status!=='settled' || state.receipt?.state!=='removed') {
            if (state.status==='settled' && entry.phase==='pending') await persist(null);
            throw Error(state.error ?? state.receipt?.reason ?? 'WORKSPACE_RESULT_UNKNOWN');
        }
        if (request.action==='discard' && (state.receipt.planID!==request.confirmedPlanID || state.receipt.retainedRef!=='')) throw Error('WORKSPACE_RESULT_UNKNOWN');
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
            if (existing.phase!=='done') await reconcile(existing);
            return;
        }
        if (!valid()) return;
        const entry:Attempt={ phase:'pending', ...(target.task ? { task: target.task } : {}), ...(target.create ? { create: target.create } : {}),
            request:{ action:'discard', machineID:target.machineID, projectID:target.projectID, workspaceID:ticket.plan.workspaceID,
                operationID:randomUUID(), ticket:ticket.ticket, confirmedPlanID:ticket.plan.id } };
        await persist(entry);
        if (!valid()) return;
        setPreview(undefined);
        try { await owner(entry.request.machineID).mutate(entry.request); }
        catch (cause) {
            if (cause instanceof WorkspaceManagerError && cause.rejected) {
                await persist(null);
                throw cause;
            }
            // An ambiguous submission can only be reconciled against the original operation.
        }
        await reconcile(entry);
    });
    const scheduleAfterEnd = () => void run(async()=>{
        if (!preview) return;
        const { target, ticket } = preview;
        const entry:Attempt={ phase:'pending', ...(target.task ? { task: target.task } : {}), ...(target.create ? { create: target.create } : {}),
            request:{ action:'schedule-discard', machineID:target.machineID, projectID:target.projectID, workspaceID:ticket.plan.workspaceID,
                operationID:randomUUID(), ...(target.task ? { task: target.task } : {}), ...(target.create ? { create: target.create } : {}) } };
        await persist(entry);
        if (!valid()) return;
        setPreview(undefined);
        try {
            const res = await owner(entry.request.machineID).mutate(entry.request);
            if (res.status === 'settled' && res.receipt?.state === 'removed') {
                await reconcile(entry);
                return;
            }
        } catch (cause) {
            if (cause instanceof WorkspaceManagerError && cause.rejected) {
                await persist(null);
                throw cause;
            }
        }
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
                    : attempt.phase==='released' ? '工作区已释放，等待补办移出。'
                    : attempt.request.action==='schedule-discard' ? '已预约在任务结束后自动删除，条件满足后将沿同一回执自动执行。'
                    : '永久删除已确认，等待 Owner 回执。'}
            </Text>
            <Text selectable style={text}>回执编号 · {attempt.request.operationID}</Text>
            {attempt.phase==='released' && button('仅补办移出待办',()=>void run(()=>reconcile(attempt)))}
            {attempt.phase==='pending' && button('核对释放回执',()=>void run(()=>reconcile(attempt)))}
        </> : preview ? <View style={{gap:8,padding:12,borderWidth:1,borderColor:colors.divider,borderRadius:10}}>
            <Text accessibilityRole="header" style={{color:colors.text,fontWeight:'600'}}>移出待办并永久删除工作区</Text>
            <Text style={text}>{preview.project}</Text>
            {preview.ticket.plan.eligible && preview.ticket.plan.discardTarget && preview.ticket.plan.branch ? <>
                <Text selectable style={text}>检出目录 · {preview.ticket.plan.discardTarget.directory}</Text>
                <Text selectable style={text}>专属临时目录 · {preview.ticket.plan.discardTarget.temporaryDirectory}</Text>
                <Text selectable style={text}>本地分支 · {preview.ticket.plan.branch}</Text>
                {preview.ticket.plan.discardImpact?.dirty && <Text style={text}>包含未提交或未跟踪改动，确认后将放弃。</Text>}
                {preview.ticket.plan.discardImpact?.unmerged && <Text style={text}>包含未合入主干的本地提交，确认后将放弃。</Text>}
                {preview.ticket.plan.discardImpact?.absent && <Text style={text}>目录和 Git 登记已不存在；确认后将核销记录并清理残留分支/临时目录。</Text>}
                {preview.ticket.plan.discardImpact?.branchPreserved && <Text style={text}>非任务分支将保留，本次只移除物理检出目录。</Text>}
                <Text style={text}>将丢弃该检出、暂存和未提交改动、专属临时文件及任务分支。确认释放后自动移出待办。原回报与回执仍可查看。</Text>
                {button('确认删除并移出待办',confirm,true)}
            </> : <>
                {preview.ticket.plan.reasons.map(reason=><Text key={reason} style={text}>{workspaceReason(reason)}</Text>)}
                {preview.ticket.plan.canScheduleDiscard && <>
                    <Text style={text}>工作区仍在使用中。可以预约在任务结束后自动删除。</Text>
                    {button('任务结束后自动删除',scheduleAfterEnd,true)}
                </>}
            </>}
            {button('返回',()=>setPreview(undefined))}
        </View> : !dismissed && hasBinding && button(failed ? '移出待办并删除工作区' : '删除工作区',prepare)}
    </View>;
}
